/** Pure rules for the security monitor (no I/O), so they are easy to test. */

/** One counting window. Alerts are judged on the last COMPLETED window, so a half-filled one never raises a false alarm. */
export const WINDOW_SECONDS = 300;

export type SpikeKind = 'server_error' | 'forbidden' | 'throttled' | 'unauthorized' | 'login_failed';
export const SPIKE_KINDS: SpikeKind[] = ['server_error', 'forbidden', 'throttled', 'unauthorized', 'login_failed'];

/** Alert when a kind reaches this many responses inside one window. Tuned generously (expired sessions make 401 common);
 *  override any of them with env SECURITY_ALERT_SERVER_ERROR / _FORBIDDEN / _THROTTLED / _UNAUTHORIZED / _LOGIN_FAILED. */
export const DEFAULT_THRESHOLDS: Record<SpikeKind, number> = {
  server_error: 25,
  forbidden: 100,
  throttled: 300,
  unauthorized: 500,
  login_failed: 60,
};

export const LABELS: Record<SpikeKind, string> = {
  server_error: 'Server errors (5xx)',
  forbidden: 'Forbidden (403: blocked by permissions, CSRF or access rules)',
  throttled: 'Rate-limited / locked out (429)',
  unauthorized: 'Unauthorized (401)',
  login_failed: 'Failed sign-ins (401 on /api/auth/login: possible password guessing)',
};

export const windowId = (nowMs: number): number => Math.floor(nowMs / 1000 / WINDOW_SECONDS);

/** Which counters one finished response feeds. */
export function classify(status: number, path: string): SpikeKind[] {
  const out: SpikeKind[] = [];
  if (status >= 500 && status < 600) out.push('server_error');
  else if (status === 403) out.push('forbidden');
  else if (status === 429) out.push('throttled');
  else if (status === 401) {
    out.push('unauthorized');
    if (/^\/api\/auth\/login\/?$/i.test(path)) out.push('login_failed');
  }
  return out;
}

export function thresholdsFromEnv(env: Record<string, string | undefined> = process.env): Record<SpikeKind, number> {
  const t = { ...DEFAULT_THRESHOLDS };
  for (const k of SPIKE_KINDS) {
    const n = Number(env[`SECURITY_ALERT_${k.toUpperCase()}`]);
    if (Number.isInteger(n) && n > 0) t[k] = n;
  }
  return t;
}

export interface Breach { kind: SpikeKind; count: number; threshold: number }

export function breaches(counts: Partial<Record<SpikeKind, number>>, thresholds: Record<SpikeKind, number>): Breach[] {
  return SPIKE_KINDS.filter((k) => (counts[k] ?? 0) >= thresholds[k]).map((k) => ({ kind: k, count: counts[k] ?? 0, threshold: thresholds[k] }));
}

/** `/api/orders/65f0...c1/items?x=1` -> `/api/orders/:id/items` (ids and query strings never reach logs or e-mail). */
export function normalizePath(raw: string): string {
  const p = String(raw ?? '').split('?')[0].slice(0, 200);
  return p
    .split('/')
    .map((s) => (/^[0-9a-f]{24}$/i.test(s) || /^\d+$/.test(s) || /^[0-9a-f-]{32,}$/i.test(s) ? ':id' : s))
    .join('/');
}

export function topEntries(m: Map<string, number> | undefined, n = 3): { path: string; count: number }[] {
  if (!m) return [];
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([path, count]) => ({ path, count }));
}
