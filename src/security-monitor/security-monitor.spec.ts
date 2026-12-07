import { SecurityMonitorService } from './security-monitor.service';
import {
  DEFAULT_THRESHOLDS, breaches, classify, normalizePath, thresholdsFromEnv, topEntries, windowId, WINDOW_SECONDS,
} from './security-monitor.util';

describe('security-monitor rules', () => {
  it('classifies responses into the right counters', () => {
    expect(classify(500, '/api/x')).toEqual(['server_error']);
    expect(classify(503, '/api/x')).toEqual(['server_error']);
    expect(classify(403, '/api/x')).toEqual(['forbidden']);
    expect(classify(429, '/api/x')).toEqual(['throttled']);
    expect(classify(401, '/api/orders')).toEqual(['unauthorized']);
    expect(classify(401, '/api/auth/login')).toEqual(['unauthorized', 'login_failed']);
    expect(classify(200, '/api/auth/login')).toEqual([]);
    expect(classify(404, '/api/x')).toEqual([]);
    expect(classify(400, '/api/x')).toEqual([]);
  });

  it('never keeps ids or query strings in a path', () => {
    expect(normalizePath('/api/orders/65f0a1b2c3d4e5f6a7b8c9d0/items?token=abc')).toBe('/api/orders/:id/items');
    expect(normalizePath('/api/products/12345')).toBe('/api/products/:id');
    expect(normalizePath('/api/auth/login')).toBe('/api/auth/login');
  });

  it('judges windows by their own size and flags only kinds at or over their level', () => {
    const t = thresholdsFromEnv({});
    expect(t).toEqual(DEFAULT_THRESHOLDS);
    expect(breaches({ server_error: 24, forbidden: 99 }, t)).toEqual([]);
    expect(breaches({ server_error: 25, login_failed: 80 }, t).map((b) => b.kind)).toEqual(['server_error', 'login_failed']);
    expect(windowId(0)).toBe(0);
    expect(windowId(WINDOW_SECONDS * 1000 * 3 + 5)).toBe(3);
  });

  it('thresholds can be overridden by env, bad values are ignored', () => {
    const t = thresholdsFromEnv({ SECURITY_ALERT_SERVER_ERROR: '5', SECURITY_ALERT_FORBIDDEN: 'abc', SECURITY_ALERT_THROTTLED: '-2' });
    expect(t.server_error).toBe(5);
    expect(t.forbidden).toBe(DEFAULT_THRESHOLDS.forbidden);
    expect(t.throttled).toBe(DEFAULT_THRESHOLDS.throttled);
  });

  it('topEntries lists the busiest paths first', () => {
    const m = new Map([['/a', 3], ['/b', 9], ['/c', 1], ['/d', 5]]);
    expect(topEntries(m, 2)).toEqual([{ path: '/b', count: 9 }, { path: '/d', count: 5 }]);
    expect(topEntries(undefined)).toEqual([]);
  });
});

describe('SecurityMonitorService', () => {
  const NOW = WINDOW_SECONDS * 1000 * 1000 + 10_000; // inside window 1000

  const build = (opts: { connected?: boolean } = {}) => {
    const kv = new Map<string, string>();
    const redis: any = {
      isConnected: opts.connected ?? true,
      incrWithTtl: jest.fn(async (k: string) => { const n = (Number(kv.get(k)) || 0) + 1; kv.set(k, String(n)); return n; }),
      get: jest.fn(async (k: string) => kv.get(k) ?? null),
      setNx: jest.fn(async (k: string) => { if (kv.has(k)) return false; kv.set(k, '1'); return true; }),
      withLock: jest.fn(async (_k: string, _t: number, fn: () => Promise<void>) => { await fn(); return 'ran'; }),
    };
    const sent: any[] = [];
    const logged: any[] = [];
    const db: any = { repositories: { adminModel: { find: jest.fn(() => ({ select: () => ({ lean: async () => [{ email: 'owner@edudeen.com' }, { email: null }] }) })) } } };
    const activity: any = { log: jest.fn(async (e: any) => { logged.push(e); return true; }) };
    const email: any = { sendMail: jest.fn(async (...a: any[]) => { sent.push(a); }) };
    const svc = new SecurityMonitorService(redis, db, activity, email);
    return { svc, redis, db, logged, sent, kv };
  };
  const flush = () => new Promise((r) => setImmediate(r));

  beforeEach(() => { process.env.SECURITY_ALERT_SERVER_ERROR = '3'; });
  afterEach(() => { delete process.env.SECURITY_ALERT_SERVER_ERROR; });

  it('counts only interesting responses, per window', async () => {
    const { svc, kv } = build();
    svc.record(200, '/api/x', NOW);
    svc.record(404, '/api/x', NOW);
    svc.record(500, '/api/orders/65f0a1b2c3d4e5f6a7b8c9d0', NOW);
    svc.record(500, '/api/orders/65f0a1b2c3d4e5f6a7b8c9d1', NOW);
    await flush();
    expect([...kv.keys()]).toEqual(['secmon:server_error:1000']);
    expect(kv.get('secmon:server_error:1000')).toBe('2');
  });

  it('alerts (log + owner e-mail only) once the LAST COMPLETED window reaches the level, then stays quiet for the cooldown', async () => {
    const { svc, logged, sent, db } = build();
    for (let i = 0; i < 3; i++) svc.record(500, '/api/orders/65f0a1b2c3d4e5f6a7b8c9d0/pay', NOW);
    await flush();

    expect(await svc.evaluate(NOW)).toEqual([]); // window 1000 is still running: nothing yet

    const next = NOW + WINDOW_SECONDS * 1000; // window 1001 -> judges 1000
    const fresh = await svc.evaluate(next);
    expect(fresh.map((b) => b.kind)).toEqual(['server_error']);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ category: 'security', action: 'security_spike', isSecurityAlert: true });
    expect(logged[0].description).toContain('/api/orders/:id/pay');
    expect(JSON.stringify(logged[0])).not.toContain('65f0a1b2c3d4e5f6a7b8c9d0'); // no ids
    expect(sent).toHaveLength(1); // the owner with an address only
    expect(sent[0][0]).toBe('owner@edudeen.com');
    expect(db.repositories.adminModel.find).toHaveBeenCalledWith({ isStaff: { $ne: true } }); // never staff

    expect(await svc.evaluate(next + 1000)).toEqual([]); // cooldown: same kind not alerted twice
    expect(logged).toHaveLength(1);
  });

  it('does nothing without Redis and never throws from record()', async () => {
    const { svc, logged } = build({ connected: false });
    expect(await svc.evaluate(NOW)).toEqual([]);
    expect(logged).toHaveLength(0);
    expect(() => svc.record(500, undefined as any, NOW)).not.toThrow();
  });
});
