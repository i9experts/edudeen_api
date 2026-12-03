/* eslint-disable prettier/prettier */
import { AlertOutboxService } from './alert-outbox.service';
import { alertBudget, backoffMs, clampSetting } from './alert-queue.util';
import { listUnsubscribeHeaders, signUnsubscribeToken, unsubscribeUrl, verifyUnsubscribeToken } from './unsubscribe-token.util';
import { alertEmailHtml } from './alert-email.template';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const UID = 'a'.repeat(24);

describe('alert queue maths', () => {
  it('budget = cap - reserve - sent in 24h, never negative', () => {
    expect(alertBudget(300, 100, 0)).toEqual({ allowed: 200, remaining: 200 });
    expect(alertBudget(300, 100, 150)).toEqual({ allowed: 200, remaining: 50 });
    expect(alertBudget(300, 100, 999)).toEqual({ allowed: 200, remaining: 0 });
    expect(alertBudget(300, 500, 0)).toEqual({ allowed: 0, remaining: 0 }); // reserve larger than cap
  });
  it('backoff grows and is capped at 6 h', () => {
    expect(backoffMs(1)).toBe(5 * 60_000);
    expect(backoffMs(3)).toBe(60 * 60_000);
    expect(backoffMs(50)).toBe(360 * 60_000);
  });
  it('clampSetting stays in range', () => {
    expect(clampSetting(99, 1, 5, 1)).toBe(5);
    expect(clampSetting('x', 1, 5, 2)).toBe(2);
  });
});

describe('unsubscribe token', () => {
  it('round-trips and rejects tampering', () => {
    const t = signUnsubscribeToken(UID, 'user');
    expect(verifyUnsubscribeToken(t)).toEqual({ userId: UID, role: 'user' });
    expect(verifyUnsubscribeToken(t.slice(0, -2) + 'zz')).toBeNull();
    const [body] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ u: 'b'.repeat(24), r: 'user' })).toString('base64url');
    expect(verifyUnsubscribeToken(`${forged}.${t.split('.')[1]}`)).toBeNull();
    expect(body.length).toBeGreaterThan(5);
    expect(verifyUnsubscribeToken('garbage')).toBeNull();
  });
  it('builds a List-Unsubscribe header pair', () => {
    const h = listUnsubscribeHeaders(unsubscribeUrl(UID, 'seller'));
    expect(h['List-Unsubscribe']).toMatch(/^<.*\/api\/alerts\/unsubscribe\/.+>$/);
    expect(h['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });
});

describe('alert e-mail template', () => {
  it('escapes product text and always carries the unsubscribe link', () => {
    const html = alertEmailHtml({
      preheader: 'p', title: 'T <b>', intro: 'i', campaign: 'c', unsubscribeUrl: 'https://x/unsub', reason: 'because',
      items: [{ name: '<script>alert(1)</script>', slug: 'a b', priceText: 'Rs 10' }],
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('https://x/unsub');
    expect(html).toContain('/product/a%20b');
    expect(html).toContain('utm_campaign=c');
  });
});

// ── outbox service with in-memory fakes ───────────────────────────────────────────────────────
function makeService(opts: { sent24h?: number; sendOk?: boolean; optedOut?: boolean; pending?: any[]; settings?: any } = {}) {
  const pending = (opts.pending ?? []).map((m, i) => ({ _id: `m${i}`, status: 'pending', attempts: 0, priority: 1, kind: 'search_alert', to: `u${i}@x.com`, subject: 's', html: 'h', userId: `${i}`.padStart(24, '0'), ...m }));
  const updates: any[] = [];
  const outbox: any = {
    updateMany: jest.fn(async () => ({ modifiedCount: 0 })),
    countDocuments: jest.fn(async (f: any) => (f?.status === 'sent' ? (opts.sent24h ?? 0) : pending.length)),
    findOneAndUpdate: jest.fn(async () => pending.shift() ?? null),
    updateOne: jest.fn(async (_f: any, u: any) => { updates.push(u); return {}; }),
  };
  const settings: any = { get: async () => ({ buyerSearchAlerts: true, subscriberDigest: true, sellerDigest: true, dailyCap: 300, transactionalReserve: 100, maxPerUserPerDay: 1, maxProductsPerEmail: 5, searchWindowDays: 14, ...(opts.settings ?? {}) }) };
  const email: any = { sendMail: jest.fn(async () => opts.sendOk !== false) };
  const db: any = { repositories: { notificationPreferenceModel: { findOne: () => ({ select: () => ({ lean: async () => (opts.optedOut ? { prefs: { emailAlerts: false } } : { prefs: {} }) }) }) } } };
  const svc = new AlertOutboxService(outbox, {} as any, settings, email, {} as any, db);
  return { svc, outbox, email, updates };
}

describe('AlertOutboxService.drain', () => {
  it('sends within the budget and marks mail sent', async () => {
    const { svc, email, updates } = makeService({ pending: [{}, {}] });
    const r = await svc.drain();
    expect(r.sent).toBe(2);
    expect(email.sendMail).toHaveBeenCalledTimes(2);
    expect(updates.every((u) => u.$set.status === 'sent')).toBe(true);
  });

  it('sends nothing (and drops nothing) when the 24h budget is used up', async () => {
    const { svc, email, outbox } = makeService({ sent24h: 200, pending: [{}, {}] });
    const r = await svc.drain();
    expect(r.sent).toBe(0);
    expect(email.sendMail).not.toHaveBeenCalled();
    expect(outbox.findOneAndUpdate).not.toHaveBeenCalled(); // nothing claimed: mail stays pending
  });

  it('stops after the remaining budget is spent', async () => {
    const { svc, email } = makeService({ sent24h: 198, pending: [{}, {}, {}, {}] });
    const r = await svc.drain();
    expect(r.sent).toBe(2);
    expect(email.sendMail).toHaveBeenCalledTimes(2);
  });

  it('a failed send goes back to pending with a retry time; 3 failures in a row pause the run', async () => {
    const { svc, updates, email } = makeService({ sendOk: false, pending: [{}, {}, {}, {}, {}] });
    const r = await svc.drain();
    expect(r.failed).toBe(3);
    expect(email.sendMail).toHaveBeenCalledTimes(3);
    expect(updates.every((u) => u.$set.status === 'pending' && u.$set.attempts === 1 && u.$set.nextAttemptAt instanceof Date)).toBe(true);
  });

  it('gives up (failed) after the last attempt, visibly', async () => {
    const { svc, updates } = makeService({ sendOk: false, pending: [{ attempts: 5 }] });
    await svc.drain();
    expect(updates[0].$set.status).toBe('failed');
  });

  it('does not send to someone who opted out after the mail was queued', async () => {
    const { svc, email, updates } = makeService({ optedOut: true, pending: [{}] });
    const r = await svc.drain();
    expect(email.sendMail).not.toHaveBeenCalled();
    expect(r.expired).toBe(1);
    expect(updates[0].$set.lastError).toBe('recipient opted out');
  });

  it('pauses a kind the admin switched off', async () => {
    const { svc, outbox, email } = makeService({ settings: { buyerSearchAlerts: false, subscriberDigest: false, sellerDigest: false }, pending: [{}] });
    await svc.drain();
    expect(email.sendMail).not.toHaveBeenCalled();
    expect(outbox.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
