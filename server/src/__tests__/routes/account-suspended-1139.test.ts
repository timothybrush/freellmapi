import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Express } from 'express';

// #1139: NavyAI stopped its Free plan: every model of the key answers 403 "The
// Free plan is temporarily paused for all users." The client got a 429
// `key_quota` with a 24 h return time, as if the key had used up its allowance.
// Real router, real cooldown table, real request log; only the provider is fake.

const answers = new Map<string, () => Error | null>();
const calls: string[] = [];
const fakeProvider = {
  name: 'fake',
  async chatCompletion(apiKey: string) {
    calls.push(apiKey);
    const err = answers.get(apiKey)?.();
    if (err) throw err;
    return {
      id: 'c', object: 'chat.completion', created: 0, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: `served by ${apiKey}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };
  },
} as any;

vi.mock('../../providers/index.js', async (importOriginal) => ({
  ...(await importOriginal() as any),
  getProvider: () => fakeProvider,
  resolveProvider: () => fakeProvider,
}));
vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn().mockResolvedValue('healthy'),
  markKeyHealthyFromRequest: vi.fn(),
}));

const { createApp } = await import('../../app.js');
const { initDb, getDb, getUnifiedApiKey } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { setRoutingStrategy, clearAllPenalties } = await import('../../services/router.js');
const { clearCooldownsForKey } = await import('../../services/ratelimit.js');
const { resetModelFailureWindows } = await import('../../lib/fallback-loop.js');

const fail = (status: number, text: string, extra: object = {}) => () => Object.assign(new Error(text), { status, ...extra });
const PAUSED = fail(403, 'NavyAI API error 403: The Free plan is temporarily paused for all users.');
const RESTRICTED = fail(400, 'Groq API error 400: Organization has been restricted. Please reach out to support.');
const NO_CREDIT = fail(402, 'NavyAI API error 402: Insufficient credits');
const RATE_LIMITED = fail(429, 'Groq API error 429: Too many requests', { retryAfterMs: 5 * 60_000 });

let app: Express;
let unified: string;
let navy: { id: number; model_id: string }[];
let groq: { id: number; model_id: string };

function addKey(platform: string, apiKey: string): number {
  const { encrypted, iv, authTag } = encrypt(apiKey);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, apiKey, encrypted, iv, authTag).lastInsertRowid);
}

async function chat(model: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${unified}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  } finally {
    server.close();
  }
}

function expectSuspended(res: Awaited<ReturnType<typeof chat>>, quote: string): void {
  expect(res.status, JSON.stringify(res.json)).toBe(400);
  expect(res.json.error).toMatchObject({ type: 'permission_error', code: 'provider_account_action_required' });
  expect(res.json.error.message).toContain(quote);
  expect(res.json.error.message).toContain('When the provider allows it again, reset the cooldown');
  expect(res.json.error.retryAtMs).toBeUndefined();
  expect(res.headers.get('retry-after')).toBeNull();
  expect(res.headers.get('x-block-cause')).toBeNull();
}
const NAVY_SAYS = 'NavyAI says: "The Free plan is temporarily paused for all users."';

describe('a suspended or paused account reaches the client as what it is (#1139)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    unified = getUnifiedApiKey();
  });

  beforeEach(() => {
    const db = getDb();
    answers.clear();
    calls.length = 0;
    setRoutingStrategy('priority');
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    for (const { id } of db.prepare('SELECT id FROM api_keys').all() as { id: number }[]) clearCooldownsForKey(id);
    for (const table of ['api_keys', 'rate_limit_cooldowns', 'rate_limit_usage', 'requests']) db.prepare(`DELETE FROM ${table}`).run();
    clearAllPenalties();
    resetModelFailureWindows();
    db.prepare('UPDATE models SET enabled = 0').run();
    const pick = (platform: string, n: number) => db.prepare(
      'SELECT m.id, m.model_id FROM models m JOIN fallback_config f ON f.model_db_id = m.id WHERE m.platform = ? ORDER BY m.id LIMIT ?',
    ).all(platform, n) as { id: number; model_id: string }[];
    // Mistral stands in for NavyAI, which has no rows in the seeded catalog.
    navy = pick('mistral', 3);
    [groq] = pick('groq', 1);
    expect(navy).toHaveLength(3);
    for (const [priority, m] of [...navy, groq].entries()) {
      db.prepare('UPDATE models SET enabled = 1, rpm_limit = NULL, rpd_limit = NULL, tpm_limit = NULL, tpd_limit = NULL WHERE id = ?').run(m.id);
      db.prepare('UPDATE fallback_config SET enabled = 1, priority = ? WHERE model_db_id = ?').run(priority + 1, m.id);
    }
  });

  it('quotes the provider on every model of the key, after one upstream call', async () => {
    addKey('mistral', 'free');
    answers.set('free', PAUSED);
    for (const m of navy) expectSuspended(await chat(m.model_id), NAVY_SAYS);
    const auto = await chat('auto');
    expectSuspended(auto, NAVY_SAYS);
    expect(auto.json.error.message.split(NAVY_SAYS)).toHaveLength(2);
    expect(calls).toEqual(['free']);
  });

  it('a suspension sent as a 400 gets the same answer', async () => {
    addKey('groq', 'restricted');
    answers.set('restricted', RESTRICTED);
    for (let i = 0; i < 2; i++) expectSuspended(await chat(groq.model_id), 'Groq says: "Organization has been restricted.');
    expect(calls).toEqual(['restricted']);
  });

  it('auto moves on to another provider', async () => {
    addKey('mistral', 'free');
    addKey('groq', 'healthy');
    answers.set('free', PAUSED);
    for (let i = 0; i < 2; i++) expect((await chat('auto')).json.choices[0].message.content).toBe('served by healthy');
    expect(calls).toEqual(['free', 'healthy', 'healthy']);
  });

  it('is not final while another key of the provider is left: the next request uses it', async () => {
    addKey('mistral', 'free');
    addKey('mistral', 'paid');
    answers.set('free', PAUSED);
    const results = [await chat(navy[0].model_id), await chat(navy[0].model_id), await chat(navy[0].model_id)];
    expect(results.map(r => r.status)).not.toContain(400);
    expect(results[2].status).toBe(200);
    expect(calls.filter(k => k === 'free').length).toBeLessThanOrEqual(1);
  });

  it('is not final while a key for another model of the provider is left', async () => {
    addKey('mistral', 'free');
    const paid = addKey('mistral', 'paid');
    getDb().prepare('UPDATE api_keys SET model_scope_json = ? WHERE id = ?').run(JSON.stringify([navy[1].model_id]), paid);
    answers.set('free', PAUSED);
    const first = await chat('auto');
    expect(first.status).not.toBe(400);
    expect((await chat('auto')).json.choices[0].message.content).toBe('served by paid');
    expectSuspended(await chat(navy[0].model_id), NAVY_SAYS);
  });

  it('a chain with a rate limit keeps its 429, with the time of the rate limit', async () => {
    addKey('mistral', 'free');
    addKey('groq', 'busy');
    answers.set('free', PAUSED);
    answers.set('busy', RATE_LIMITED);
    for (let i = 0; i < 2; i++) {
      const res = await chat('auto');
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(280);
      expect(Number(res.headers.get('retry-after'))).toBeLessThanOrEqual(300);
    }
  });

  it('an empty wallet (402) keeps its 429', async () => {
    addKey('mistral', 'empty');
    answers.set('empty', NO_CREDIT);
    for (let i = 0; i < 2; i++) expect((await chat(navy[0].model_id)).status).toBe(429);
  });

  it('a reset of the key cooldown brings the models back', async () => {
    const key = addKey('mistral', 'free');
    answers.set('free', PAUSED);
    expectSuspended(await chat(navy[0].model_id), NAVY_SAYS);
    answers.delete('free');
    clearCooldownsForKey(key);
    expect((await chat(navy[1].model_id)).status).toBe(200);
  });
});
