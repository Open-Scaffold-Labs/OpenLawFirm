// STD-62: fresh step-up (password re-verification) before IOLTA money-out.
// Token = base64url(payload) + '.' + base64url(HMAC-SHA256(STEPUP_SECRET, payload)).
// Bound to user id, session (hash of the presenting JWT signature), action and
// amount in cents. Valid 5 minutes, single use (jti recorded in the database).
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { validateBody } = require('./validate');

const TTL_SECONDS = 5 * 60;
const MIN_SECRET_LENGTH = 32;
const ACTIONS = ['trust.disbursement'];

// Read per call so a missing/short secret fails closed (never a fallback).
function getSecret() {
  const s = process.env.STEPUP_SECRET;
  return s && s.length >= MIN_SECRET_LENGTH ? s : null;
}

// "100", "100.0", 100 and "100.00" all normalize to 10000. Returns null if
// not a positive amount with at most 2 decimal places.
function toCents(amount) {
  if (typeof amount !== 'number' && typeof amount !== 'string') return null;
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(amount).trim());
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  return cents > 0 ? cents : null;
}

const amountField = z.union([z.number(), z.string()])
  .refine(v => toCents(v) !== null, 'amount must be positive with at most 2 decimals');

function sessionBinding(req) {
  const jwt = String(req.headers.authorization || '').replace('Bearer ', '');
  return crypto.createHash('sha256').update(jwt.split('.')[2] || jwt).digest('hex');
}

const b64 = buf => Buffer.from(buf).toString('base64url');
const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest();

function issueToken(secret, { uid, sb, act, cents }, now = Date.now()) {
  const payload = b64(JSON.stringify({
    uid, sb, act, amt: cents,
    jti: crypto.randomBytes(16).toString('hex'),
    exp: Math.floor(now / 1000) + TTL_SECONDS,
  }));
  return `${payload}.${b64(sign(secret, payload))}`;
}

// 403 (not 401) throughout: the client treats 401 as an expired session and logs out.
// Returns { status, error } on failure or { claims } on success. Does not consume.
function verifyToken(secret, token, { uid, sb, act, cents }, now = Date.now()) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 2) return { status: 403, error: 'Step-up token required' };
  const given = Buffer.from(parts[1], 'base64url');
  const expected = sign(secret, parts[0]);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return { status: 403, error: 'Invalid step-up token' };
  }
  let c;
  try { c = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); } catch { c = null; }
  if (!c || typeof c.jti !== 'string' || !Number.isFinite(c.exp)) {
    return { status: 403, error: 'Invalid step-up token' };
  }
  if (c.exp * 1000 <= now) return { status: 403, error: 'Step-up token expired' };
  if (c.uid !== uid || c.sb !== sb || c.act !== act || c.amt !== cents) {
    return { status: 403, error: 'Step-up token does not match this request' };
  }
  return { claims: c };
}

// Atomic single-use: only the first INSERT of a jti succeeds.
async function consumeJti(pool, claims) {
  const r = await pool.query(
    `INSERT INTO olf_stepup_used_jti (jti, user_id, expires_at)
     VALUES ($1, $2, to_timestamp($3)) ON CONFLICT (jti) DO NOTHING RETURNING jti`,
    [claims.jti, claims.uid, claims.exp]
  );
  return r.rowCount === 1;
}

// Gate for money-out routes. Mount AFTER body validation so req.body.amount is
// trusted, and BEFORE the handler so nothing is written without a valid token.
function requireStepUp(pool, action) {
  return async (req, res, next) => {
    const secret = getSecret();
    if (!secret) return res.status(503).json({ error: 'Step-up verification unavailable' });
    try {
      const r = verifyToken(secret, req.get('X-Step-Up-Token'), {
        uid: req.user.id, sb: sessionBinding(req), act: action, cents: toCents(req.body?.amount),
      });
      if (r.error) return res.status(r.status).json({ error: r.error, code: 'STEP_UP_REQUIRED' });
      if (!(await consumeJti(pool, r.claims))) {
        return res.status(403).json({ error: 'Step-up token already used', code: 'STEP_UP_REQUIRED' });
      }
      next();
    } catch (err) {
      console.error('Step-up check error:', err);
      res.status(503).json({ error: 'Step-up verification unavailable' });
    }
  };
}

const stepUpBody = z.object({
  password: z.string().min(1).max(200),
  action: z.enum(ACTIONS),
  amount: amountField,
}).strict();

// POST /api/auth/step-up (mount after `auth`)
function stepUpRoute(pool, logAudit) {
  return [validateBody(stepUpBody), async (req, res) => {
    const secret = getSecret();
    if (!secret) return res.status(503).json({ error: 'Step-up verification unavailable' });
    try {
      const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
      const hash = rows[0] && (rows[0].passwordHash || rows[0].password);
      if (!hash || !(await bcrypt.compare(req.body.password, hash))) {
        await logAudit('user', req.user.id, req.user.id, 'step_up_failed', req.body.action);
        return res.status(403).json({ error: 'Invalid credentials' });
      }
      const token = issueToken(secret, {
        uid: req.user.id, sb: sessionBinding(req), act: req.body.action, cents: toCents(req.body.amount),
      });
      await logAudit('user', req.user.id, req.user.id, 'step_up_issued', req.body.action);
      res.json({ token, expires_in: TTL_SECONDS });
    } catch (err) {
      console.error('Step-up error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  }];
}

module.exports = { requireStepUp, stepUpRoute, toCents, amountField, getSecret, MIN_SECRET_LENGTH };
