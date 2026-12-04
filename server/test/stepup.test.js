// STD-62 attack-harness tests. No real DB: pg pool is mocked.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = 'j'.repeat(40);
const STEPUP_SECRET = 's'.repeat(40);
const PASSWORD = 'correct-horse-battery';

const usedJti = new Set();
let trustWrites = 0;
const users = {
  1: { id: 1, username: 'a', role: 'partner', name: 'A', passwordHash: bcrypt.hashSync(PASSWORD, 4) },
  2: { id: 2, username: 'b', role: 'partner', name: 'B', passwordHash: bcrypt.hashSync(PASSWORD, 4) },
};

const fakeClient = {
  async query(sql) {
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
    if (/SELECT balance FROM olf_client_trust_ledger/.test(sql)) return { rows: [{ balance: '10000' }] };
    if (/UPDATE olf_trust_accounts/.test(sql)) { trustWrites++; return { rows: [{ balance: '9000' }] }; }
    if (/INSERT INTO olf_trust_transactions/.test(sql)) { trustWrites++; return { rows: [{ id: 7 }] }; }
    return { rows: [], rowCount: 0 };
  },
  release() {},
};
const fakePool = {
  async connect() { return fakeClient; },
  async query(sql, params) {
    if (/FROM users WHERE id/.test(sql)) return { rows: [users[params[0]]].filter(Boolean) };
    if (/INSERT INTO olf_stepup_used_jti/.test(sql)) {
      if (usedJti.has(params[0])) return { rowCount: 0, rows: [] };
      usedJti.add(params[0]);
      return { rowCount: 1, rows: [{ jti: params[0] }] };
    }
    return { rows: [], rowCount: 1 };
  },
};

// Inject the mock before index.js loads ./db
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool, initDb: async () => {} } };

let server, base;
before(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  const { app } = require('../src/index');
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.STEPUP_SECRET = STEPUP_SECRET;
  usedJti.clear();
  trustWrites = 0;
});

const session = (id, sid) => jwt.sign({ id, role: 'partner', sid }, JWT_SECRET, { expiresIn: '1h' });
const call = (method, url, { jwtToken, token, body } = {}) => fetch(base + url, {
  method,
  headers: {
    'content-type': 'application/json',
    ...(jwtToken && { authorization: `Bearer ${jwtToken}` }),
    ...(token && { 'x-step-up-token': token }),
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const stepUp = async (jwtToken, amount = '100.00', password = PASSWORD) => {
  const r = await call('POST', '/api/auth/step-up', { jwtToken, body: { password, action: 'trust.disbursement', amount } });
  return { status: r.status, ...(await r.json()) };
};
const disb = (jwtToken, token, amount = 100) => call('POST', '/api/trust/disbursement', {
  jwtToken, token, body: { trust_account_id: 1, client_id: 1, matter_id: 1, amount, description: 'x' },
});
const forge = (claims) => {
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${p}.${crypto.createHmac('sha256', STEPUP_SECRET).update(p).digest('base64url')}`;
};

test('happy path: valid token allows disbursement exactly once', async () => {
  const s1 = session(1, 'a');
  const { token } = await stepUp(s1, '100.00');
  assert.ok(token);
  const ok = await disb(s1, token, 100); // "100" matches "100.00"
  assert.equal(ok.status, 201);
  assert.equal(trustWrites, 2);
  const again = await disb(s1, token, 100);
  assert.equal(again.status, 403);
  assert.equal(trustWrites, 2);
});

test('no step-up token -> rejected, no DB write', async () => {
  const r = await disb(session(1, 'a'), undefined);
  assert.equal(r.status, 403);
  assert.equal(trustWrites, 0);
});

test('expired token -> 403, no DB write', async () => {
  const s1 = session(1, 'a');
  const sb = crypto.createHash('sha256').update(s1.split('.')[2]).digest('hex');
  const token = forge({ uid: 1, sb, act: 'trust.disbursement', amt: 10000, jti: 'old', exp: Math.floor(Date.now() / 1000) - 1 });
  const r = await disb(s1, token);
  assert.equal(r.status, 403);
  assert.equal(trustWrites, 0);
});

test('token signed with the wrong secret (e.g. JWT_SECRET) -> 403', async () => {
  const s1 = session(1, 'a');
  const p = Buffer.from(JSON.stringify({ uid: 1, act: 'trust.disbursement', amt: 10000, jti: 'z', exp: 9e9 })).toString('base64url');
  const token = `${p}.${crypto.createHmac('sha256', JWT_SECRET).update(p).digest('base64url')}`;
  assert.equal((await disb(s1, token)).status, 403);
  assert.equal(trustWrites, 0);
});

test('replayed token -> rejected', async () => {
  const s1 = session(1, 'a');
  const { token } = await stepUp(s1);
  assert.equal((await disb(s1, token)).status, 201);
  trustWrites = 0;
  assert.equal((await disb(s1, token)).status, 403);
  assert.equal(trustWrites, 0);
});

test('token for a different amount -> rejected, token not burned', async () => {
  const s1 = session(1, 'a');
  const { token } = await stepUp(s1, '100.00');
  const r = await disb(s1, token, 5000);
  assert.equal(r.status, 403);
  assert.equal(trustWrites, 0);
  assert.equal((await disb(s1, token, 100)).status, 201); // still usable for the right amount
});

test('token issued for a different user -> rejected', async () => {
  const { token } = await stepUp(session(2, 'a'));
  const r = await disb(session(1, 'a'), token);
  assert.equal(r.status, 403);
  assert.equal(trustWrites, 0);
});

test('token bound to a different session -> rejected', async () => {
  const { token } = await stepUp(session(1, 'session-one'));
  const r = await disb(session(1, 'session-two'), token);
  assert.equal(r.status, 403);
  assert.equal(trustWrites, 0);
});

test('wrong password -> no token issued', async () => {
  const r = await stepUp(session(1, 'a'), '100.00', 'nope');
  assert.equal(r.status, 403);
  assert.equal(r.token, undefined);
});

test('unknown keys -> 400 (step-up and disbursement bodies)', async () => {
  const s1 = session(1, 'a');
  const r1 = await call('POST', '/api/auth/step-up', { jwtToken: s1, body: { password: PASSWORD, action: 'trust.disbursement', amount: 1, extra: 1 } });
  assert.equal(r1.status, 400);
  const { token } = await stepUp(s1);
  const r2 = await call('POST', '/api/trust/disbursement', { jwtToken: s1, token, body: { trust_account_id: 1, client_id: 1, matter_id: 1, amount: 100, evil: true } });
  assert.equal(r2.status, 400);
  assert.equal(trustWrites, 0);
});

test('missing/short STEPUP_SECRET -> 503 on step-up and disbursement', async () => {
  const s1 = session(1, 'a');
  for (const v of [undefined, 'short']) {
    if (v === undefined) delete process.env.STEPUP_SECRET; else process.env.STEPUP_SECRET = v;
    assert.equal((await stepUp(s1)).status, 503);
    assert.equal((await disb(s1, forge({ uid: 1 }))).status, 503);
    assert.equal(trustWrites, 0);
  }
  assert.equal((await call('GET', '/health')).status, 200);
});

test('missing JWT_SECRET -> app still boots, login 503, no fallback secret', async () => {
  delete process.env.JWT_SECRET;
  assert.equal((await call('GET', '/health')).status, 200);
  const login = await call('POST', '/api/auth/login', { body: { username: 'a', password: PASSWORD } });
  assert.equal(login.status, 503);
  assert.equal((await login.json()).token, undefined);
  assert.equal((await call('GET', '/api/auth/me', { jwtToken: session(1, 'a') })).status, 503);
  assert.equal((await stepUp(session(1, 'a'))).status, 503);
  process.env.JWT_SECRET = 'short';
  assert.equal((await call('POST', '/api/auth/login', { body: { username: 'a', password: PASSWORD } })).status, 503);
});
