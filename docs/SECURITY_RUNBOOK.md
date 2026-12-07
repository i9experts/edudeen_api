# Edudeen security runbook

Short, practical. Keep it in step with the code (`CLAUDE.md` has the history of every change).

## 1. Secrets: what exists, how often to rotate, what breaks

Check the current state any time (read-only, prints no secret): `npm run check:secrets`.
**Run it with the REAL (Railway) environment, not a local `.env`**: `railway run npm run check:secrets`
(a local `.env` can hold different keys than production and give a false "FAIL").

| Secret | Rotate | Impact | How |
|---|---|---|---|
| `JWT_SECRET` | yearly, and at once after any suspected leak | **every user, seller and admin is signed out** (tokens, OTP codes in flight, download links) | First run `check:secrets`: it must say "nothing depends on JWT_SECRET". Set the new value on Railway, redeploy API. Tell users to expect one sign-in. |
| `PAYOUT_ENCRYPTION_KEY`, `SEO_TOKEN_ENCRYPTION_KEY` | **do not change** | stored payout account numbers / authenticator secrets / SEO tokens become unreadable | No automated rotation exists yet (a re-encrypt script is the TODO). Until then: keep them, back them up outside GitHub/Railway (password manager). |
| Stripe secret key + webhook secret | every 6-12 months, or on a leak | card payments fail until both sides match | Stripe Dashboard: roll the key, update Railway, redeploy; roll the webhook secret the same way. |
| Cloudinary / R2 / B2 keys | every 6-12 months | uploads/downloads fail until updated | Create a NEW key, update Railway, redeploy, check an upload and a download, then delete the old key. |
| SMTP / Brevo key | yearly | e-mails (OTP, orders) stop | New key, update Railway, redeploy, send a test OTP. |
| MongoDB user password | yearly | API cannot connect | Atlas: add a second user with the new password, switch `MONGO_URI`, redeploy, remove the old user. |
| Redis password | yearly | sessions and rate limits unavailable | Same two-step approach. |
| Backup keys (GitHub secrets `BACKUP_*`, `MONGO_URI`) | yearly | nightly backup fails (it fails loudly) | Update the GitHub repository secrets. `BACKUP_ENCRYPTION_KEY` must ALSO be stored outside GitHub or old backups cannot be opened. |
| Owner admin password | every 6 months | owner signs in again | `npm run admin:reset-password` (dry-run first). |
| Staff accounts | on leaving / role change | - | Admin -> Collaboration: suspend or remove (their sessions end at once). |

Calendar: put the dates above in a shared calendar. A secret that was ever pasted in a chat, ticket or screenshot counts as leaked: rotate it.

## 2. Automatic alerts (what the API already does)

`src/security-monitor`: every 5 minutes the last finished 5-minute window is checked. A burst of any of these raises an
Activity Log entry (category security, shown as a security alert in Admin -> Activity Log) AND an e-mail to the OWNER
accounts (never staff), at most once per 30 minutes per kind:

| Kind | Default level (per 5 min) | Usually means |
|---|---|---|
| Server errors (5xx) | 25 | outage, bad release, database / Redis / Stripe down |
| Forbidden (403) | 100 | someone probing routes, blocked CSRF, permission errors |
| Rate-limited / locked out (429) | 300 | scraping, brute force, a client in a retry loop |
| Unauthorized (401) | 500 | mass expired sessions (after a JWT rotation: expected) or token stuffing |
| Failed sign-ins (401 on login) | 60 | password guessing / credential stuffing |

Change a level with the env var `SECURITY_ALERT_SERVER_ERROR`, `_FORBIDDEN`, `_THROTTLED`, `_UNAUTHORIZED`, `_LOGIN_FAILED`
(whole number). Needs Redis. Nothing but counts and id-free paths is stored.
Optional extra: set `SENTRY_DSN` (and `npm i @sentry/node`) for stack traces; set an uptime monitor (e.g. UptimeRobot, free) on `GET https://api.edudeen.com/health/ready`.

## 3. If you suspect a breach

1. **Contain**: rotate `JWT_SECRET` (signs everyone out). If admin access is suspected, also run `admin:reset-password` and suspend staff in Collaboration.
2. **Find out what happened**: Admin -> Activity Log (filter Security, by actor / target / date), staff audit tab, Railway logs for the same minutes.
3. **Money**: pause payouts (do not approve any), check Finance -> payout queue and recent payment proofs for anything you did not approve.
4. **Rotate** every secret that could have been exposed (table above); Stripe first.
5. **Tell people** (sellers/buyers) if their data was exposed; keep a dated note of what you found and did.
6. **Afterwards**: add a test for the hole and an entry in `CLAUDE.md`.

## 4. Penetration test (quarterly, or after a big release)

* **Where**: a copy of the stack (local harness / staging with dummy keys), never the live database or live Stripe keys.
* **Who**: an outside tester under a written scope, or an internal pass with the checklist below.
* **Scope checklist** (highest value first):
  1. Auth: login lock, refresh/logout revoke, OTP brute force, social-login takeover, password reset, cookie mode (HttpOnly flags, CSRF double-submit, Origin check) once `VITE_COOKIE_AUTH` is on.
  2. Authorization: another seller's store id on every `/api/store/:id`, `/api/orders`, `/api/finance` route (IDOR); buyer token on seller/admin routes; staff without the right on `/api/admin/*`; path tricks (`/API/admin//x/`).
  3. Money: coupon/gift-card reuse, price tampering, double payment, payout approval without re-auth, webhook replay.
  4. Uploads: HTML/SVG/script behind a safe extension, oversized files, direct-to-storage upload (`/api/upload/private-file/init|complete`) for another seller's key.
  5. Input: NoSQL operators in JSON bodies, regex DoS in search, huge pages/limits, CSV formula injection in exports.
  6. Web: XSS in product/store text, open redirects (`afterAuthPath`, banner links), CSP report log, clickjacking.
  7. Infra: exposed `.env`/backup files, Swagger in production, CORS with credentials, subdomain takeover, dependency advisories (`npm audit`).
* **Report**: severity, steps to reproduce, fix, retest result. Fixes go through the normal tests + `CLAUDE.md` entry.

## 5. Reporting a vulnerability

`/.well-known/security.txt` on the website lists the contact. Acknowledge within 3 working days, fix by severity, do not
take legal action against good-faith reporters.

## 6. CSP

The web app sends `Content-Security-Policy-Report-Only` (see `vercel.json`); violations arrive at `POST /api/analytics/csp-report`
and appear in the API log as `CSP violation ...`. After a week without legitimate violations, rename the header to
`Content-Security-Policy` to enforce it.
