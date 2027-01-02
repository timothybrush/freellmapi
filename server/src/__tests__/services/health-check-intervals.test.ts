import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Scheduler } from '../../lib/scheduler.js';

// #2752: how often keys are checked, per provider. An idle gateway asked every
// provider about every key each 5 minutes, and the only setting was one server
// variable for all of them.
const validateKey = vi.fn();
vi.mock('../../providers/index.js', async (importOriginal) => ({
  ...(await importOriginal() as any),
  resolveProvider: (platform: string) => ({
    name: platform,
    supportsKeyPolling: platform !== 'exa',
    supportsKeyValidation: true,
    hasQuotaProbe: false,
    validateKey,
  }),
}));

const { initDb, getDb, setSetting } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { checkAllKeys, probeKeyValidity, startHealthChecker, stopHealthChecker, rescheduleHealthChecker } = await import('../../services/health.js');
const { getHealthCheckIntervals, healthCheckIntervalFor, healthPassIntervalMs, updateHealthCheckIntervals } = await import('../../services/health-intervals.js');

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('check times per provider (#2752)', () => {
  let nextId = 275200;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare("DELETE FROM settings WHERE key = 'health_check_intervals'").run();
    validateKey.mockReset();
    validateKey.mockResolvedValue(true);
    for (const level of ['error', 'warn', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });

  afterEach(() => {
    stopHealthChecker();
    vi.restoreAllMocks();
  });

  /** ageMs null = never checked. */
  function seedKey(platform: string, status: string, ageMs: number | null): number {
    const id = ++nextId;
    const enc = encrypt(`${platform}-${id}`);
    const checkedAt = ageMs === null ? null : new Date(Date.now() - ageMs).toISOString().replace('T', ' ').slice(0, 19);
    getDb().prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status, last_checked_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, platform, `k${id}`, enc.encrypted, enc.iv, enc.authTag, status, checkedAt);
    return id;
  }
  const pass = async (opts = {}) => (await checkAllKeys({ minSpacingMs: 0, ...opts })).checkedKeyIds.sort();

  it('nothing saved: every provider is checked every 5 minutes, as before', async () => {
    expect(getHealthCheckIntervals()).toEqual({ defaultMs: 5 * MIN, platforms: {} });
    expect(healthPassIntervalMs()).toBe(5 * MIN);
    const ids = [seedKey('ainative', 'healthy', 5 * MIN), seedKey('groq', 'healthy', 5 * MIN)];
    expect(await pass()).toEqual(ids);
  });

  it('only on a click: one provider is left alone, the others keep their time', async () => {
    updateHealthCheckIntervals({ platforms: { ainative: 0 } });
    const ainative = seedKey('ainative', 'healthy', 30 * 24 * HOUR);
    const groq = seedKey('groq', 'healthy', 5 * MIN);

    expect(await pass()).toEqual([groq]);
    // The automatic pass after a wake leaves it alone too; "Check all" does not.
    expect(await pass({ force: true })).toEqual([groq]);
    expect(await probeKeyValidity(ainative)).toBe('error');
    expect(validateKey).toHaveBeenCalledTimes(2);
    expect(await pass({ force: true, manual: true })).toEqual([ainative, groq]);
  });

  it('only on a click: a new key is checked once, and a failed key every hour', async () => {
    updateHealthCheckIntervals({ defaultMs: 0 });
    expect(healthPassIntervalMs()).toBe(HOUR);
    const fresh = seedKey('groq', 'unknown', null);
    const failed = seedKey('ainative', 'error', HOUR);
    seedKey('mistral', 'error', 10 * MIN);
    expect(await pass()).toEqual([fresh, failed]);
  });

  it('a provider with a longer time waits for its own turn', async () => {
    updateHealthCheckIntervals({ platforms: { ainative: 6 * HOUR } });
    expect(healthPassIntervalMs()).toBe(5 * MIN);
    seedKey('ainative', 'healthy', 5 * HOUR);
    expect(await pass()).toEqual([]);
    expect(await pass({ force: true })).toEqual([]);
    const due = seedKey('ainative', 'healthy', 6 * HOUR);
    const failed = seedKey('ainative', 'error', HOUR);
    expect(await pass()).toEqual([due, failed]);
  });

  it('a provider can be checked more often than the default', async () => {
    updateHealthCheckIntervals({ defaultMs: 24 * HOUR, platforms: { groq: 15 * MIN } });
    expect(healthPassIntervalMs()).toBe(15 * MIN);
    seedKey('mistral', 'healthy', 2 * HOUR);
    const groq = seedKey('groq', 'healthy', 15 * MIN);
    expect(await pass()).toEqual([groq]);
  });

  it('a provider that must not be polled keeps its single check, whatever is saved', async () => {
    updateHealthCheckIntervals({ platforms: { exa: 5 * MIN } });
    seedKey('exa', 'healthy', 24 * HOUR);
    expect(await pass()).toEqual([]);
  });

  it('null goes back to the default, and a broken setting reads as nothing saved', () => {
    updateHealthCheckIntervals({ defaultMs: HOUR, platforms: { groq: 0, mistral: 15 * MIN } });
    updateHealthCheckIntervals({ platforms: { groq: null } });
    expect(getHealthCheckIntervals()).toEqual({ defaultMs: HOUR, platforms: { mistral: 15 * MIN } });
    expect(healthCheckIntervalFor('groq')).toBe(HOUR);
    for (const broken of ['not json', 'null', '{"defaultMs":5,"platforms":{"groq":-1}}']) {
      setSetting('health_check_intervals', broken);
      expect(getHealthCheckIntervals(), broken).toEqual({ defaultMs: 5 * MIN, platforms: {} });
    }
  });

  it('a changed time replaces the armed timer, and never leaves two', async () => {
    const timers: { ms: number; fn: () => void | Promise<void>; cancel: ReturnType<typeof vi.fn> }[] = [];
    const scheduler: Scheduler = {
      every: () => vi.fn(),
      after(ms, fn) { const cancel = vi.fn(); timers.push({ ms, fn, cancel }); return cancel; },
    };
    updateHealthCheckIntervals({ defaultMs: 0 });
    startHealthChecker(scheduler);
    expect(timers[0].ms).toBeGreaterThanOrEqual(0.8 * HOUR);

    updateHealthCheckIntervals({ defaultMs: 5 * MIN });
    rescheduleHealthChecker();
    expect(timers[0].cancel).toHaveBeenCalledOnce();
    expect(timers[1].ms).toBeLessThanOrEqual(6 * MIN);

    // Changed while a pass runs: the change arms the next one, the pass does not.
    const running = timers[1].fn();
    rescheduleHealthChecker();
    await running;
    expect(timers).toHaveLength(3);
    await timers[2].fn();
    expect(timers).toHaveLength(4);
  });
});
