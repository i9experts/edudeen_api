import * as crypto from 'crypto';

/**
 * Stateless, tamper-proof unsubscribe token for alert e-mails: `<base64url(json)>.<hmac>`.
 * No expiry on purpose: an unsubscribe link must keep working for as long as the e-mail exists.
 * Secret = first set of ALERT_UNSUBSCRIBE_SECRET, PAYOUT_ENCRYPTION_KEY, SEO_TOKEN_ENCRYPTION_KEY, JWT_SECRET.
 */
export type AlertRole = 'user' | 'seller';

function secret(): string {
  const s = process.env.ALERT_UNSUBSCRIBE_SECRET || process.env.PAYOUT_ENCRYPTION_KEY || process.env.SEO_TOKEN_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!s) throw new Error('No secret available to sign unsubscribe links');
  return s;
}

const sign = (body: string) => crypto.createHmac('sha256', secret()).update(`alert-unsub:${body}`).digest('hex').slice(0, 32);

export function signUnsubscribeToken(userId: string, role: AlertRole): string {
  const body = Buffer.from(JSON.stringify({ u: userId, r: role })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyUnsubscribeToken(token: string): { userId: string; role: AlertRole } | null {
  if (typeof token !== 'string' || token.length > 400) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  let expected: string;
  try { expected = sign(body); } catch { return null; }
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const j = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof j?.u !== 'string' || !/^[a-f0-9]{24}$/i.test(j.u) || (j.r !== 'user' && j.r !== 'seller')) return null;
    return { userId: j.u, role: j.r };
  } catch { return null; }
}

export function unsubscribeUrl(userId: string, role: AlertRole): string {
  const base = (process.env.API_PUBLIC_URL || '').replace(/\/$/, '');
  return `${base}/api/alerts/unsubscribe/${signUnsubscribeToken(userId, role)}`;
}

/** Headers that make Gmail/Yahoo show their own one-click Unsubscribe button (RFC 2369 + RFC 8058). */
export function listUnsubscribeHeaders(url: string): Record<string, string> {
  return { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}
