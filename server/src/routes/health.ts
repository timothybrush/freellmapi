import { Router } from 'express';
import { z } from 'zod';
import type { Request, Response } from 'express';
import { getDb, isKeyStoreDecryptable } from '../db/index.js';
import { checkKeyHealth, checkAllKeys, pollKeyQuota, rescheduleHealthChecker, supportsQuotaPolling, visibleHealthError } from '../services/health.js';
import { getHealthCheckIntervals, isCheckInterval, updateHealthCheckIntervals } from '../services/health-intervals.js';
import { getDegradationStatus } from '../services/degradation.js';
import { runModelProbePass } from '../services/model-probe.js';
import { hasProvider, resolveProvider } from '../providers/index.js';
import { getQuotaStateForKeys } from '../services/provider-quota.js';
import type { Platform } from '@freellmapi/shared/types.js';

export const healthRouter = Router();

// Get health status for all platforms
healthRouter.get('/', (_req: Request, res: Response) => {
  const db = getDb();

  const platforms = db.prepare(`
    SELECT
      platform,
      COUNT(*) as total_keys,
      SUM(CASE WHEN status = 'healthy' THEN 1 ELSE 0 END) as healthy_keys,
      SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END) as rate_limited_keys,
      SUM(CASE WHEN status = 'invalid' THEN 1 ELSE 0 END) as invalid_keys,
      SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error_keys,
      SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END) as unknown_keys,
      SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) as enabled_keys
    FROM api_keys
    GROUP BY platform
  `).all() as any[];

  const keys = db.prepare(`
    SELECT id, platform, base_url, label, status, enabled, created_at, last_checked_at, last_healthy_at, last_health_error
    FROM api_keys
    ORDER BY platform, created_at DESC
  `).all() as any[];

  res.json({
    platforms: platforms.map(p => ({
      platform: p.platform,
      hasProvider: hasProvider(p.platform),
      totalKeys: p.total_keys,
      healthyKeys: p.healthy_keys,
      rateLimitedKeys: p.rate_limited_keys,
      invalidKeys: p.invalid_keys,
      errorKeys: p.error_keys,
      unknownKeys: p.unknown_keys,
      enabledKeys: p.enabled_keys,
    })),
    keys: keys.map(k => ({
      id: k.id,
      platform: k.platform,
      label: k.label,
      status: k.status,
      enabled: k.enabled === 1,
      createdAt: k.created_at,
      lastCheckedAt: k.last_checked_at,
      lastHealthyAt: k.last_healthy_at ?? null,
      lastHealthError: visibleHealthError(k.platform, k.base_url, k.last_health_error),
    })),
    quotaStates: getQuotaStateForKeys(),
    degradation: getDegradationStatus(),
    // false means the encryption key no longer matches the stored ciphertext,
    // so every key below fails with a decrypt error for the same reason.
    keyStore: { decryptable: isKeyStoreDecryptable() },
  });
});

// Check a specific key
healthRouter.post('/check/:keyId', async (req: Request, res: Response) => {
  const keyId = parseInt(req.params.keyId as string, 10);
  if (isNaN(keyId)) {
    res.status(400).json({ error: { message: 'Invalid key ID' } });
    return;
  }

  const status = await checkKeyHealth(keyId);
  res.json({ keyId, status });
});

// Check all keys. Forced: someone pressed the button and wants an answer about
// every key now, so the scheduled pass' recency skip and provider spacing (#553)
// don't apply, and providers that must not be polled (#1599) are checked too.
healthRouter.post('/check-all', async (_req: Request, res: Response) => {
  await checkAllKeys({ force: true, manual: true });
  res.json({ success: true });
});

// How often the keys of each provider are checked (#2752). `neverPolled` names
// the providers of stored keys that are not checked on a schedule at all, so
// that the dashboard does not offer a time for them.
function checkIntervalsBody() {
  const stored = getDb().prepare('SELECT DISTINCT platform, base_url FROM api_keys').all() as { platform: string; base_url: string | null }[];
  const neverPolled = stored.filter(row => {
    const provider = resolveProvider(row.platform as Platform, row.base_url);
    return provider?.supportsKeyPolling === false || provider?.supportsKeyValidation === false;
  });
  return { ...getHealthCheckIntervals(), neverPolled: [...new Set(neverPolled.map(row => row.platform))] };
}

healthRouter.get('/check-intervals', (_req: Request, res: Response) => {
  res.json(checkIntervalsBody());
});

const checkIntervalSchema = z.number().refine(isCheckInterval, {
  message: 'A check time must be 0 (only on a click) or between 60000 and 604800000 ms',
}).nullable();
const checkIntervalsSchema = z.object({
  defaultMs: checkIntervalSchema.optional(),
  platforms: z.record(
    z.string().refine(p => p === 'custom' || hasProvider(p as Platform), { message: 'Unknown provider' }),
    checkIntervalSchema,
  ).optional(),
}).strict();

healthRouter.put('/check-intervals', (req: Request, res: Response) => {
  const parsed = checkIntervalsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid check times: ${parsed.error.issues.map(issue => issue.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  updateHealthCheckIntervals(parsed.data);
  rescheduleHealthChecker();
  res.json(checkIntervalsBody());
});

// Poll one key's provider-reported balance now (#1403). The health pass only
// piggybacks the quota probe at most once per 15 minutes; this is the manual
// override — an operator adding a key wants the balance immediately instead
// of waiting for the next healthy pass after the throttle. Returns what the
// probe recorded (or the fresh state when the provider reported nothing, so
// the caller can tell "no quota endpoint / probe failed" from "fresh number").
healthRouter.post('/quota/:keyId', async (req: Request, res: Response) => {
  const keyId = parseInt(req.params.keyId as string, 10);
  if (isNaN(keyId)) {
    res.status(400).json({ error: { message: 'Invalid key ID' } });
    return;
  }
  const db = getDb();
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId) as any;
  if (!row) {
    res.status(404).json({ error: { message: 'Key not found' } });
    return;
  }
  const provider = resolveProvider(row.platform as Platform, row.base_url);
  if (!provider || !supportsQuotaPolling(provider)) {
    res.status(400).json({ error: { message: `${row.platform} has no provider-reported quota endpoint` } });
    return;
  }
  // pollKeyQuota is failure-silent by design; its boolean tells us whether a
  // quota_api row was written, and the state query returns the fresh reading.
  const recorded = await pollKeyQuota(keyId, row, provider);
  const state = getQuotaStateForKeys().filter(
    q => q.keyId === keyId && q.source === 'quota_api',
  );
  res.json({ keyId, recorded, quotaStates: state });
});

// Run one proactive model-probe pass now (#1438 PR 1). The scheduled pass runs
// every 30 minutes; this is the manual override — an operator wanting fresh
// labels immediately instead of waiting for the next pass. Same shape as
// POST /check-all: the operator pressed the button, so run a full pass.
healthRouter.post('/probe-models', async (_req: Request, res: Response) => {
  const result = await runModelProbePass();
  res.json({
    probed: result.probed.map(c => ({
      platform: c.platform,
      modelId: c.modelId,
      keyId: c.keyId,
      endpointScope: c.endpointScope,
    })),
    outcomes: result.outcomes.map(o => ({
      platform: o.platform,
      modelId: o.modelId,
      keyId: o.keyId,
      status: o.outcome.status,
      latencyMs: o.outcome.latencyMs ?? null,
      error: o.outcome.error ?? null,
    })),
  });
});
