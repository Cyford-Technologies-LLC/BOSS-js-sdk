const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createBossServer, BossApiError } = require('../src/server.js');

const recorder = (status = 200, payload = { success: true, data: { ok: 1 } }) => {
  const calls = [];
  return { calls, fetch: async (url, init) => { calls.push({ url, ...init }); return { ok: status < 400, status, json: async () => payload }; } };
};

test('signs the canonical request and sends an idempotency key on writes', async () => {
  const r = recorder();
  const boss = createBossServer({ clientId: 'id', clientSecret: 'secret', baseUrl: 'https://x.test/api/v2', fetch: r.fetch });
  await boss.communications.sendEmail({ to: 'a@b.co' }, 'my-key-12345');
  const { url, headers, body, method } = r.calls[0];
  assert.strictEqual(url, 'https://x.test/api/v2/communications/email');
  assert.strictEqual(headers['Idempotency-Key'], 'my-key-12345');
  const canonical = [method, '/communications/email', '', crypto.createHash('sha256').update(body).digest('hex'), headers['X-ZeroAI-Timestamp']].join('\n');
  assert.strictEqual(headers['X-ZeroAI-Signature'], crypto.createHmac('sha256', 'secret').update(canonical).digest('hex'));
});

test('sorts and encodes the query', async () => {
  const r = recorder();
  await createBossServer({ clientId: 'i', clientSecret: 's', fetch: r.fetch }).emailDomains.messages({ to: '2027-01-02', campaign_id: 'a b' });
  assert.ok(r.calls[0].url.endsWith('/email/messages?campaign_id=a%20b&to=2027-01-02'));
  assert.strictEqual(r.calls[0].body, undefined);
});

test('a refusal carries the code', async () => {
  const r = recorder(403, { success: false, error: { code: 'company_access_denied', message: 'no' } });
  const boss = createBossServer({ clientId: 'i', clientSecret: 's', fetch: r.fetch });
  await assert.rejects(boss.dns.zones(), (e) => e instanceof BossApiError && e.code === 'company_access_denied' && e.status === 403);
});
