import { createHash } from 'crypto';

/** A device id sent by the app/web (random string kept on the device). Anything else is ignored. */
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,80}$/;

export function cleanDeviceId(raw: unknown): string | undefined {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && DEVICE_ID_RE.test(v) ? v : undefined;
}

/** Stable, non-reversible id for a device. Without a device id from the client it falls back to the browser string
 *  (weak: two identical browsers look the same, but it never blocks a login, it only decides whether we send an alert). */
export function deviceHash(deviceId: string | undefined, userAgent: string | undefined): string {
  const base = deviceId ? `id:${deviceId}` : `ua:${String(userAgent ?? '').slice(0, 300)}`;
  return createHash('sha256').update(base).digest('hex').slice(0, 32);
}

/** "Chrome on Windows" style label from a User-Agent. Display only. */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = String(userAgent ?? '');
  if (!ua) return 'Unknown device';
  if (/Edudeen/i.test(ua) && /(okhttp|Dart|Expo|ReactNative)/i.test(ua)) return 'Edudeen app';
  const os = /Windows/i.test(ua) ? 'Windows'
    : /Android/i.test(ua) ? 'Android'
    : /(iPhone|iPad|iOS)/i.test(ua) ? 'iPhone/iPad'
    : /Mac OS X|Macintosh/i.test(ua) ? 'Mac'
    : /Linux/i.test(ua) ? 'Linux'
    : null;
  const browser = /Edg\//i.test(ua) ? 'Edge'
    : /OPR\/|Opera/i.test(ua) ? 'Opera'
    : /(Chrome|CriOS)\//i.test(ua) ? 'Chrome'
    : /(Firefox|FxiOS)\//i.test(ua) ? 'Firefox'
    : /Safari\//i.test(ua) ? 'Safari'
    : /(okhttp|Dart|ReactNative)/i.test(ua) ? 'App'
    : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Unknown device';
}

export type KnownDevice = { h: string; label: string; ip: string; first: number; last: number };
export type SessionRecord = {
  jti: string;
  /** The access token currently used by this session (a Redis key), so it can be revoked. */
  ak: string;
  h: string;
  label: string;
  ip: string;
  created: number;
  last: number;
};

export const MAX_KNOWN_DEVICES = 20;
export const MAX_SESSIONS = 20;

/** Adds/refreshes a device in the list. Returns the new list and whether the device was unseen. */
export function touchDevice(list: KnownDevice[], d: Omit<KnownDevice, 'first' | 'last'>, now = Date.now()) {
  const found = list.find((x) => x.h === d.h);
  if (found) {
    found.last = now;
    found.ip = d.ip || found.ip;
    return { list, isNew: false };
  }
  const next = [...list, { ...d, first: now, last: now }];
  next.sort((a, b) => b.last - a.last);
  return { list: next.slice(0, MAX_KNOWN_DEVICES), isNew: true };
}
