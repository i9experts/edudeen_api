import { COOKIE_ACCESS, COOKIE_CSRF, COOKIE_REFRESH, HEADER_CSRF, safeEqual } from './cookie-auth.util';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Sign-in style entry points: they START a session, so a stale/expired cookie pair must never block them. They still
 *  need an allowed Origin (a foreign site cannot post a login form with the visitor's browser), just not the CSRF token. */
const SESSION_ENTRY = /^\/api\/(auth\/(login|register|social-login|verifyotp|resend-otp|forgot-password|reset-password)|store-team\/accept-(new|existing))\/?$/i;

/**
 * Cookie sessions, in ONE place, registered early in main.ts (before the staff / act-as / member / maintenance
 * middleware, so every one of them keeps reading `Authorization` unchanged):
 *
 *  1. A request with an explicit `Authorization` header is left alone (Bearer clients are not CSRF-able: a forged
 *     cross-site request cannot set that header).
 *  2. A request carrying the HttpOnly access cookie gets it copied into `Authorization: Bearer ...`, so the rest of the
 *     API (guards, strategy, staff rights, audit) cannot tell the difference.
 *  3. Every state-changing request (POST/PUT/PATCH/DELETE) that relies on a cookie must pass TWO checks, otherwise 403:
 *     the Origin (or Referer) is one of our own sites, AND the `X-CSRF-Token` header equals the `edu_csrf` cookie
 *     (double-submit). The refresh cookie alone (access cookie already expired) gets the same checks.
 */
export function createCookieAuthMiddleware(isAllowedOrigin: (origin: string, path: string) => boolean) {
  const deny = (res: any, why: string) =>
    res.status(403).json({ statusCode: 403, message: 'Request blocked (CSRF check failed)', code: 'CSRF', reason: why });

  return (req: any, res: any, next: any) => {
    if (req.headers.authorization) return next();
    const at = req.cookies?.[COOKIE_ACCESS];
    const rt = req.cookies?.[COOKIE_REFRESH];
    if (!at && !rt) return next(); // no cookie session at all: nothing to bridge or check (login, register, public pages)

    if (at) {
      req.headers.authorization = `Bearer ${at}`;
      req.authFromCookie = true;
    }
    if (SAFE_METHODS.has(req.method)) return next();

    const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];
    let origin: string | undefined = req.headers.origin;
    if (!origin && req.headers.referer) {
      try { origin = new URL(String(req.headers.referer)).origin; } catch { origin = undefined; }
    }
    if (!origin || !isAllowedOrigin(origin, path)) return deny(res, 'origin');
    if (SESSION_ENTRY.test(path)) return next();
    if (!safeEqual(req.headers[HEADER_CSRF], req.cookies?.[COOKIE_CSRF])) return deny(res, 'token');
    next();
  };
}
