import { randomBytes, timingSafeEqual } from 'crypto';

/**
 * Cookie-mode sessions (HttpOnly). The WEB app opts in with the request header `X-Auth-Mode: cookie`; everything else
 * (mobile app, scripts, local dev) keeps using Bearer tokens exactly as before.
 *
 *  edu_at   access token   HttpOnly, path /            (JavaScript can never read it, so an XSS cannot steal it)
 *  edu_rt   refresh token  HttpOnly, path /api/auth    (only sent to the auth routes)
 *  edu_csrf CSRF token     readable, path /            (double-submit: the web copies it into the X-CSRF-Token header)
 */
export const COOKIE_ACCESS = 'edu_at';
export const COOKIE_REFRESH = 'edu_rt';
export const COOKIE_CSRF = 'edu_csrf';
export const HEADER_AUTH_MODE = 'x-auth-mode';
export const HEADER_REMEMBER = 'x-auth-remember';
export const HEADER_CSRF = 'x-csrf-token';

export const isCookieMode = (req: any): boolean => String(req?.headers?.[HEADER_AUTH_MODE] ?? '').toLowerCase() === 'cookie';

/** Shared across *.edudeen.com in production (override with AUTH_COOKIE_DOMAIN); host-only elsewhere (dev). */
export function cookieDomain(): string | undefined {
  const fromEnv = process.env.AUTH_COOKIE_DOMAIN?.trim();
  if (fromEnv) return fromEnv;
  const prod = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
  return prod ? '.edudeen.com' : undefined;
}

const isSecure = () => process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;

/** Lifetime in seconds from the JWT's own iat/exp (we just signed it, so no verification needed here). */
export function jwtLifetimeSeconds(token: string, fallback: number): number {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const n = Number(p.exp) - Number(p.iat);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

/** Sets the three cookies. `remember=false` makes them session cookies (gone when the browser closes). */
export function setSessionCookies(res: any, tokens: { accessToken: string; refreshToken: string }, remember = true): void {
  const base = { secure: isSecure(), sameSite: 'lax' as const, domain: cookieDomain() };
  const atSec = jwtLifetimeSeconds(tokens.accessToken, 24 * 3600);
  const rtSec = jwtLifetimeSeconds(tokens.refreshToken, 7 * 24 * 3600);
  res.cookie(COOKIE_ACCESS, tokens.accessToken, { ...base, httpOnly: true, path: '/', ...(remember ? { maxAge: atSec * 1000 } : {}) });
  res.cookie(COOKIE_REFRESH, tokens.refreshToken, { ...base, httpOnly: true, path: '/api/auth', ...(remember ? { maxAge: rtSec * 1000 } : {}) });
  res.cookie(COOKIE_CSRF, randomBytes(24).toString('hex'), { ...base, httpOnly: false, path: '/', ...(remember ? { maxAge: rtSec * 1000 } : {}) });
}

export function clearSessionCookies(res: any): void {
  const base = { secure: isSecure(), sameSite: 'lax' as const, domain: cookieDomain() };
  res.clearCookie(COOKIE_ACCESS, { ...base, httpOnly: true, path: '/' });
  res.clearCookie(COOKIE_REFRESH, { ...base, httpOnly: true, path: '/api/auth' });
  res.clearCookie(COOKIE_CSRF, { ...base, httpOnly: false, path: '/' });
}

/** Constant-time string equality (CSRF tokens). */
export function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Minimal Cookie header parser (socket handshakes have no cookie-parser). */
export function parseCookieHeader(header: unknown, name: string): string | null {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}
