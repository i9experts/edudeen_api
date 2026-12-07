import { of, lastValueFrom } from 'rxjs';
import { createCookieAuthMiddleware } from './cookie-auth.middleware';
import { AuthCookieInterceptor } from './auth-cookie.interceptor';
import { WsAuthService } from '../common/ws-auth.service';
import { COOKIE_ACCESS, COOKIE_CSRF, COOKIE_REFRESH, jwtLifetimeSeconds, parseCookieHeader, safeEqual, setSessionCookies } from './cookie-auth.util';

const jwt = (ttl: number) => {
  const b = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ iat: 1000, exp: 1000 + ttl })}.sig`;
};

const run = (mw: any, req: any) => {
  const res: any = { statusCode: 200, body: null, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
  const next = jest.fn();
  mw({ headers: {}, cookies: {}, method: 'POST', originalUrl: '/api/orders/x', ...req }, res, next);
  return { res, next };
};

describe('cookie-auth middleware', () => {
  const mw = createCookieAuthMiddleware((origin) => origin === 'https://edudeen.com' || origin === 'https://www.edudeen.com');
  const good = { origin: 'https://www.edudeen.com', 'x-csrf-token': 'tok123' };
  const cookies = { [COOKIE_ACCESS]: 'ACCESS.JWT', [COOKIE_CSRF]: 'tok123' };

  it('does nothing without any cookie session (login, register, public pages) and leaves Authorization alone', () => {
    const a = run(mw, {});
    expect(a.next).toHaveBeenCalled();
    const req: any = { headers: { authorization: 'Bearer abc' }, cookies, method: 'POST' };
    const b = run(mw, req);
    expect(b.next).toHaveBeenCalled();
    expect(req.headers.authorization).toBe('Bearer abc'); // explicit Bearer wins and is not CSRF-checked
  });

  it('bridges the access cookie into Authorization for reads (no CSRF needed)', () => {
    const req: any = { headers: {}, cookies, method: 'GET' };
    const { next } = run(mw, req);
    expect(next).toHaveBeenCalled();
    expect(req.headers.authorization).toBe('Bearer ACCESS.JWT');
  });

  it('lets a write through only with an allowed Origin AND a matching CSRF header', () => {
    const req: any = { headers: { ...good }, cookies, method: 'POST' };
    const { next, res } = run(mw, req);
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(req.headers.authorization).toBe('Bearer ACCESS.JWT');
  });

  it.each([
    ['no Origin and no Referer', { 'x-csrf-token': 'tok123' }],
    ['a foreign Origin', { origin: 'https://evil.example', 'x-csrf-token': 'tok123' }],
    ['a missing CSRF header', { origin: 'https://www.edudeen.com' }],
    ['a wrong CSRF header', { origin: 'https://www.edudeen.com', 'x-csrf-token': 'nope' }],
  ])('blocks a cookie write with %s (403 CSRF)', (_n, headers) => {
    const { res, next } = run(mw, { headers, cookies, method: 'DELETE' });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('CSRF');
  });

  it('accepts a Referer when Origin is absent', () => {
    const { next } = run(mw, { headers: { referer: 'https://edudeen.com/cart', 'x-csrf-token': 'tok123' }, cookies, method: 'PATCH' });
    expect(next).toHaveBeenCalled();
  });

  it('sign-in style routes need an allowed Origin but NOT the CSRF token (a stale cookie must not block login)', () => {
    const stale = { [COOKIE_REFRESH]: 'OLD', [COOKIE_ACCESS]: 'OLD' }; // no csrf cookie at all
    const login = run(mw, { headers: { origin: 'https://www.edudeen.com' }, cookies: stale, method: 'POST', originalUrl: '/api/auth/login' });
    expect(login.next).toHaveBeenCalled();
    const foreign = run(mw, { headers: { origin: 'https://evil.example' }, cookies: stale, method: 'POST', originalUrl: '/api/auth/login' });
    expect(foreign.res.statusCode).toBe(403);
    // refresh is NOT an entry point: it keeps the full check
    const refresh = run(mw, { headers: { origin: 'https://www.edudeen.com' }, cookies: stale, method: 'POST', originalUrl: '/api/auth/refresh' });
    expect(refresh.res.statusCode).toBe(403);
  });

  it('a refresh cookie alone (access cookie expired) gets the same write checks', () => {
    const only = { [COOKIE_REFRESH]: 'RT', [COOKIE_CSRF]: 'tok123' };
    expect(run(mw, { headers: { origin: 'https://evil.example', 'x-csrf-token': 'tok123' }, cookies: only, method: 'POST' }).res.statusCode).toBe(403);
    const req: any = { headers: { ...good }, cookies: only, method: 'POST' };
    expect(run(mw, req).next).toHaveBeenCalled();
    expect(req.headers.authorization).toBeUndefined(); // nothing to bridge without the access cookie
  });
});

describe('AuthCookieInterceptor', () => {
  const ctx = (headers: any, res: any) => ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ headers }), getResponse: () => res }) }) as any;
  const mkRes = () => ({ cookies: [] as any[], cookie(name: string, value: string, opts: any) { this.cookies.push({ name, value, opts }); } });
  const tokens = { accessToken: jwt(7200), refreshToken: jwt(604800) };
  const handler = (body: any) => ({ handle: () => of(body) }) as any;
  const intercept = (headers: any, body: any, res: any) => lastValueFrom(new AuthCookieInterceptor().intercept(ctx(headers, res), handler(body)));

  it('leaves responses untouched for Bearer clients (mobile app, scripts)', async () => {
    const res = mkRes();
    const body = { success: true, data: { token: tokens } };
    expect(await intercept({}, body, res)).toBe(body);
    expect(res.cookies).toHaveLength(0);
  });

  it('cookie mode: tokens move into 3 cookies and are removed from the body', async () => {
    const res = mkRes();
    const out: any = await intercept({ 'x-auth-mode': 'cookie' }, { success: true, data: { user: { id: 1 }, token: tokens } }, res);
    expect(out.data.token).toEqual({ accessToken: null, refreshToken: null });
    expect(out.data.sessionMode).toBe('cookie');
    expect(out.data.user).toEqual({ id: 1 });
    expect(JSON.stringify(out)).not.toContain(tokens.accessToken);
    const by = Object.fromEntries(res.cookies.map((c) => [c.name, c]));
    expect(by[COOKIE_ACCESS].opts).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/', maxAge: 7200 * 1000 });
    expect(by[COOKIE_REFRESH].opts).toMatchObject({ httpOnly: true, path: '/api/auth', maxAge: 604800 * 1000 });
    expect(by[COOKIE_CSRF].opts.httpOnly).toBe(false); // readable on purpose (double-submit)
    expect(by[COOKIE_CSRF].value.length).toBeGreaterThanOrEqual(32);
  });

  it('handles a top-level token (store-team accept) and does not mutate the service object', async () => {
    const res = mkRes();
    const original = { user: { id: 2 }, token: { ...tokens } };
    const out: any = await intercept({ 'x-auth-mode': 'cookie' }, original, res);
    expect(out.token.accessToken).toBeNull();
    expect(original.token.accessToken).toBe(tokens.accessToken);
  });

  it('"remember me" off = session cookies (no maxAge)', async () => {
    const res = mkRes();
    await intercept({ 'x-auth-mode': 'cookie', 'x-auth-remember': '0' }, { data: { token: tokens } }, res);
    for (const c of res.cookies) expect(c.opts.maxAge).toBeUndefined();
  });

  it('responses without a session are passed through even in cookie mode', async () => {
    const res = mkRes();
    const body = { success: true, data: { items: [1, 2] } };
    expect(await intercept({ 'x-auth-mode': 'cookie' }, body, res)).toBe(body);
    expect(res.cookies).toHaveLength(0);
  });
});

describe('cookie helpers', () => {
  it('reads the lifetime from the JWT and falls back safely', () => {
    expect(jwtLifetimeSeconds(jwt(7200), 1)).toBe(7200);
    expect(jwtLifetimeSeconds('garbage', 99)).toBe(99);
  });
  it('safeEqual is strict', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('', '')).toBe(false);
    expect(safeEqual(undefined, 'x')).toBe(false);
  });
  it('parses a Cookie header', () => {
    expect(parseCookieHeader('a=1; edu_at=TOK%2Fen; b=2', 'edu_at')).toBe('TOK/en');
    expect(parseCookieHeader('a=1', 'edu_at')).toBeNull();
    expect(parseCookieHeader(undefined, 'edu_at')).toBeNull();
  });
  it('setSessionCookies sets Secure only in production', () => {
    const prev = process.env.NODE_ENV;
    const res: any = { c: [] as any[], cookie(n: string, v: string, o: any) { this.c.push(o); } };
    process.env.NODE_ENV = 'test';
    setSessionCookies(res, { accessToken: jwt(60), refreshToken: jwt(60) });
    expect(res.c[0].secure).toBe(false);
    process.env.NODE_ENV = 'production';
    res.c = [];
    setSessionCookies(res, { accessToken: jwt(60), refreshToken: jwt(60) });
    expect(res.c[0]).toMatchObject({ secure: true, domain: '.edudeen.com' });
    process.env.NODE_ENV = prev;
  });
});

describe('WsAuthService cookie handshake', () => {
  const svc = new WsAuthService({} as any, {} as any, {} as any);
  const client = (headers: any, auth: any = {}) => ({ handshake: { auth, headers, query: {} } }) as any;

  it('accepts the access cookie only from our own origins', () => {
    const cookie = `${COOKIE_ACCESS}=TOK`;
    expect(svc.extractToken(client({ cookie, origin: 'https://www.edudeen.com' }))).toBe('TOK');
    expect(svc.extractToken(client({ cookie, origin: 'https://store1.edudeen.com' }))).toBe('TOK');
    expect(svc.extractToken(client({ cookie, origin: 'https://evil.example' }))).toBeNull();
    expect(svc.extractToken(client({ cookie }))).toBeNull(); // no Origin at all
  });

  it('auth.token (mobile app) and Authorization still win', () => {
    expect(svc.extractToken(client({}, { token: 'APPTOK' }))).toBe('APPTOK');
    expect(svc.extractToken(client({ authorization: 'Bearer HDR', cookie: `${COOKIE_ACCESS}=COOK`, origin: 'https://edudeen.com' }))).toBe('HDR');
  });
});
