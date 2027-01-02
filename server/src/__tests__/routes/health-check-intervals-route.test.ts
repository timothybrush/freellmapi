import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { healthRouter } from '../../routes/health.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('/api/health/check-intervals (#2752)', () => {
  let server: Server;
  let url: string;
  let token: string;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    token = mintDashboardToken();
    const app = express();
    app.use(express.json());
    app.use('/api/health', requireAuth, healthRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health/check-intervals`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare("DELETE FROM settings WHERE key = 'health_check_intervals'").run();
  });

  const call = async (method: string, body?: unknown, auth = `Bearer ${token}`) => {
    const res = await fetch(url, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any };
  };

  it('starts at the default, saves one provider at a time, and clears it with null', async () => {
    expect((await call('GET')).json).toEqual({ defaultMs: 300_000, platforms: {}, neverPolled: [] });
    await call('PUT', { platforms: { ainative: 0 } });
    expect((await call('PUT', { platforms: { groq: 3_600_000 } })).json.platforms).toEqual({ ainative: 0, groq: 3_600_000 });
    expect((await call('PUT', { platforms: { ainative: null } })).json.platforms).toEqual({ groq: 3_600_000 });
    expect((await call('PUT', { defaultMs: 86_400_000 })).json).toMatchObject({ defaultMs: 86_400_000, platforms: { groq: 3_600_000 } });
    expect((await call('GET')).json.defaultMs).toBe(86_400_000);
  });

  it('names the providers that are never checked on a schedule', async () => {
    for (const platform of ['exa', 'groq']) {
      const enc = encrypt('sk-test');
      getDb().prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, 'k', ?, ?, ?, 'healthy', 1)")
        .run(platform, enc.encrypted, enc.iv, enc.authTag);
    }
    expect((await call('GET')).json.neverPolled).toEqual(['exa']);
  });

  it('refuses a time out of range, an unknown provider, an unknown field and a caller without a session', async () => {
    for (const body of [{ defaultMs: 1000 }, { defaultMs: 30 * 86_400_000 }, { platforms: { groq: 1.5 } }, { platforms: { nosuch: 0 } }, { interval: 0 }]) {
      expect((await call('PUT', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('PUT', { defaultMs: 0 }, 'Bearer nope')).status).toBe(401);
    expect((await call('GET')).json.defaultMs).toBe(300_000);
  });
});
