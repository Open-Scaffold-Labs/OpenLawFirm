# Security decisions

## STD-62: fresh step-up before IOLTA trust disbursement

Draft PR: https://github.com/Open-Scaffold-Labs/open-scaffold-docs/pull/55

**Decision.** `POST /api/trust/disbursement` requires a fresh step-up token in the
`X-Step-Up-Token` header, in addition to the normal session JWT. A stolen or idle
session alone cannot move trust funds.

- `POST /api/auth/step-up` (authenticated) takes `{ password, action, amount }`
  (zod `.strict()`), re-verifies the password with bcrypt, and returns a token.
- Token: `base64url(payload).base64url(HMAC-SHA256(STEPUP_SECRET, payload))`,
  verified with `timingSafeEqual`. `STEPUP_SECRET` is separate from `JWT_SECRET`.
- Bound to user id, session (SHA-256 of the session JWT signature), action
  (`trust.disbursement`) and amount in cents (`100` equals `100.00`). Valid 5 minutes,
  random `jti`.
- Single use: the `jti` is inserted into `olf_stepup_used_jti` (primary key,
  `ON CONFLICT DO NOTHING`), so consumption is atomic and shared across instances.
- The check and consumption run before any disbursement DB write. A mismatched
  token is rejected without being consumed. A token consumed by a disbursement
  that later fails (for example insufficient balance) is burned; re-authorize.
- Failures return 403 (not 401, which the client treats as session expiry).
- Fail closed: `STEPUP_SECRET` missing or under 32 chars returns 503 from the
  step-up endpoint and the gated route. There is no fallback secret.
- Deposits and invoice payment recording are intentionally not gated. No other
  money-out routes exist today (no trust transfer, reversal, refund or payout
  routes); gate any new one with `requireStepUp`.
- Write bodies for step-up, trust deposit and trust disbursement use zod `.strict()`;
  unknown keys return 400.

**Secrets.** The `JWT_SECRET` dev fallback is removed. If it is missing or under
32 chars the server still boots and logs a warning naming the variable; login,
`/api/auth/me` and every authenticated route return 503. `/health` keeps working.
Demo credentials were removed from the login screen and Settings page.

**Limitations.**
- Step-up is password re-entry, not WebAuthn/passkey (none exists in this repo).
- No rate limiting on `/api/auth/step-up`; add before exposing broadly.
- Used `jti` rows are not purged (`expires_at` is stored for a later cleanup job).
- Rotating `STEPUP_SECRET` invalidates outstanding tokens (at most 5 minutes of impact).
- The MCP bridge (`mcp/`) still mints session JWTs from `OLF_JWT_SECRET`; its
  `.env.example` no longer ships a placeholder value, but a secret that was
  committed earlier should be treated as exposed and rotated.
