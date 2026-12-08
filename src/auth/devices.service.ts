import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import { RedisService } from '../redis/redis.service';
import { sendMail } from '../common/mailer.util';
import { brandedEmailHtml, escapeEmailText } from '../common/branded-email.util';
import {
  KnownDevice,
  MAX_SESSIONS,
  SessionRecord,
  deviceHash,
  deviceLabel,
  touchDevice,
} from './devices.util';

const KNOWN_TTL = 400 * 24 * 60 * 60; // a device not seen for ~13 months is forgotten
const SESSION_TTL = 7 * 24 * 60 * 60; // same as the refresh token

export type SessionMeta = {
  deviceId?: string;
  userAgent?: string;
  ip?: string;
  /** Refresh: the jti being replaced, so the session keeps its device and start time. */
  prevJti?: string;
};

/** Known devices + live sessions per account, kept in Redis (no schema, no migration).
 *  Everything here is BEST EFFORT: without Redis, or on any error, sign-in simply works as before. */
@Injectable()
export class DevicesService {
  private readonly logger = new Logger(DevicesService.name);

  constructor(private readonly redis: RedisService) {}

  private knownKey(role: string, id: string) {
    return `kd:${role}:${id}`;
  }
  private sessKey(role: string, id: string) {
    return `sess:${role}:${id}`;
  }

  private async readJson<T>(key: string): Promise<T[]> {
    try {
      const raw = await this.redis.get(key);
      const v = raw ? JSON.parse(raw) : [];
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }

  /** Records a sign-in. Returns `isNewDevice` = this device was never seen for the account AND the account already had
   *  other devices (a brand-new account's first sign-in is not "new device"). */
  async recordSession(
    role: string,
    accountId: string,
    jti: string,
    accessKey: string,
    meta: SessionMeta = {},
  ): Promise<{ isNewDevice: boolean; label: string }> {
    const label = deviceLabel(meta.userAgent);
    if (!this.redis.isConnected) return { isNewDevice: false, label };
    try {
      const now = Date.now();
      const h = deviceHash(meta.deviceId, meta.userAgent);

      // 1) known devices
      const known = await this.readJson<KnownDevice>(this.knownKey(role, accountId));
      const hadDevices = known.length > 0;
      const t = touchDevice(known, { h, label, ip: meta.ip ?? '' }, now);
      await this.redis.set(this.knownKey(role, accountId), JSON.stringify(t.list), KNOWN_TTL);

      // 2) live sessions
      let sessions = await this.readJson<SessionRecord>(this.sessKey(role, accountId));
      const prev = meta.prevJti ? sessions.find((s) => s.jti === meta.prevJti) : undefined;
      sessions = sessions.filter((s) => s.jti !== meta.prevJti);
      sessions.push({
        jti,
        ak: accessKey,
        h: prev?.h ?? h,
        label: prev?.label ?? label,
        ip: meta.ip || prev?.ip || '',
        created: prev?.created ?? now,
        last: now,
      });
      sessions.sort((a, b) => b.last - a.last);
      for (const dropped of sessions.slice(MAX_SESSIONS)) await this.killSession(role, dropped);
      await this.redis.set(this.sessKey(role, accountId), JSON.stringify(sessions.slice(0, MAX_SESSIONS)), SESSION_TTL);

      return { isNewDevice: t.isNew && hadDevices && !prev, label };
    } catch (e: any) {
      this.logger.warn(`recordSession failed: ${e?.message ?? e}`);
      return { isNewDevice: false, label };
    }
  }

  private async killSession(role: string, s: SessionRecord) {
    await this.redis.del(`${role === 'admin' ? 'admin-rt' : 'rt'}:${s.jti}`);
    if (s.ak) await this.redis.del(s.ak);
  }

  /** Sessions for the "Where you're signed in" list. `currentAccessKey` = the caller's access token. */
  async list(role: string, accountId: string, currentAccessKey?: string) {
    const sessions = await this.readJson<SessionRecord>(this.sessKey(role, accountId));
    return sessions
      .sort((a, b) => b.last - a.last)
      .map((s) => ({
        id: s.jti,
        device: s.label,
        ip: s.ip,
        signedInAt: new Date(s.created).toISOString(),
        lastActiveAt: new Date(s.last).toISOString(),
        current: !!currentAccessKey && s.ak === currentAccessKey,
      }));
  }

  /** Signs ONE session out. Returns false when it is not one of the account's sessions. */
  async revoke(role: string, accountId: string, jti: string): Promise<boolean> {
    const sessions = await this.readJson<SessionRecord>(this.sessKey(role, accountId));
    const target = sessions.find((s) => s.jti === jti);
    if (!target) return false;
    await this.killSession(role, target);
    await this.redis.set(
      this.sessKey(role, accountId),
      JSON.stringify(sessions.filter((s) => s.jti !== jti)),
      SESSION_TTL,
    );
    return true;
  }

  /** Forgets every tracked session of an account (used when all tokens are revoked by a tokenVersion bump). */
  async clearSessions(role: string, accountId: string) {
    if (!this.redis.isConnected) return;
    const sessions = await this.readJson<SessionRecord>(this.sessKey(role, accountId));
    for (const s of sessions) await this.killSession(role, s);
    await this.redis.del(this.sessKey(role, accountId));
  }

  /** Is this device one the account already used? `hasAny` = the account has at least one remembered device (without it
   *  there is nothing to compare against, e.g. right after deploy, so no code is asked). */
  async knownState(role: string, accountId: string, meta: SessionMeta = {}): Promise<{ hasAny: boolean; known: boolean }> {
    const list = await this.readJson<KnownDevice>(this.knownKey(role, accountId));
    const h = deviceHash(meta.deviceId, meta.userAgent);
    return { hasAny: list.length > 0, known: list.some((d) => d.h === h) };
  }

  // ── e-mail code for a new device ─────────────────────────────────────────
  static readonly CODE_TTL_SECONDS = 10 * 60;
  static readonly CODE_MAX_TRIES = 5;
  static readonly CODE_RESEND_SECONDS = 45;

  private codeKey(role: string, id: string) {
    return `devcode:${role}:${id}`;
  }
  private hashCode(role: string, id: string, code: string) {
    return createHash('sha256')
      .update(`${process.env.JWT_SECRET ?? ''}:${role}:${id}:${String(code).trim()}`)
      .digest('hex');
  }

  /** Sends a 6-digit code to the account e-mail. Returns false if it could not be sent (caller fails closed). Sending
   *  again within 45 s is refused silently (the earlier code is still valid) and counts as sent. */
  async sendDeviceCode(opts: { role: string; accountId: string; to: string; name?: string; label: string }): Promise<boolean> {
    const key = this.codeKey(opts.role, opts.accountId);
    try {
      const raw = await this.redis.get(key);
      const cur = raw ? JSON.parse(raw) : null;
      if (cur && Date.now() - Number(cur.sentAt) < DevicesService.CODE_RESEND_SECONDS * 1000) return true;
      const code = String(randomInt(100000, 1000000));
      await this.redis.set(
        key,
        JSON.stringify({ h: this.hashCode(opts.role, opts.accountId, code), tries: 0, sentAt: Date.now() }),
        DevicesService.CODE_TTL_SECONDS,
      );
      const html = brandedEmailHtml({
        title: 'Confirm this sign-in',
        preheader: `Your code is ${code}`,
        bodyHtml: `<p>Hi ${escapeEmailText(opts.name || 'there')},</p>
<p>Someone is signing in to your Edudeen account from a new device (<strong>${escapeEmailText(opts.label)}</strong>). Enter this code to continue:</p>
<p style="font-size:30px; letter-spacing:6px; font-weight:bold; color:#152D43; margin:18px 0;">${escapeEmailText(code)}</p>
<p>The code works for 10 minutes. <strong>If this is not you</strong>, do not share the code and change your password.</p>`,
      });
      await sendMail({ to: opts.to, subject: `${code} is your Edudeen sign-in code`, html });
      return true;
    } catch (e: any) {
      this.logger.warn(`device code e-mail failed: ${e?.code ?? ''} ${e?.message ?? e}`);
      await this.redis.del(key).catch(() => undefined);
      return false;
    }
  }

  /** 'ok' (code burnt), 'invalid' (wrong, tries left), 'locked' (too many tries, code burnt) or 'missing' (none / expired). */
  async checkDeviceCode(role: string, accountId: string, code: string): Promise<'ok' | 'invalid' | 'locked' | 'missing'> {
    const key = this.codeKey(role, accountId);
    const raw = await this.redis.get(key);
    if (!raw) return 'missing';
    let cur: { h: string; tries: number; sentAt: number };
    try {
      cur = JSON.parse(raw);
    } catch {
      await this.redis.del(key);
      return 'missing';
    }
    const a = Buffer.from(this.hashCode(role, accountId, code));
    const b = Buffer.from(String(cur.h));
    if (a.length === b.length && timingSafeEqual(a, b)) {
      await this.redis.del(key);
      return 'ok';
    }
    const tries = (cur.tries ?? 0) + 1;
    if (tries >= DevicesService.CODE_MAX_TRIES) {
      await this.redis.del(key);
      return 'locked';
    }
    await this.redis.set(key, JSON.stringify({ ...cur, tries }), DevicesService.CODE_TTL_SECONDS);
    return 'invalid';
  }

  private webUrl() {
    return (process.env.WEB_APP_URL || 'https://edudeen.com').replace(/\/+$/, '');
  }

  private pkTime(ms = Date.now()) {
    try {
      return new Date(ms).toLocaleString('en-GB', {
        timeZone: 'Asia/Karachi',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return new Date(ms).toISOString();
    }
  }

  /** "New sign-in" alert. Best effort: a mail failure never blocks the login. */
  async sendNewDeviceEmail(opts: { to: string; role: string; name?: string; label: string; ip?: string }) {
    try {
      const link = opts.role === 'seller' ? `${this.webUrl()}/login` : `${this.webUrl()}/account/security`;
      const html = brandedEmailHtml({
        title: 'New sign-in to your account',
        preheader: `Signed in from ${opts.label}`,
        bodyHtml: `<p>Hi ${escapeEmailText(opts.name || 'there')},</p>
<p>Your Edudeen account was just signed in to from a device we have not seen before.</p>
<p><strong>Device:</strong> ${escapeEmailText(opts.label)}<br>
<strong>IP address:</strong> ${escapeEmailText(opts.ip || 'unknown')}<br>
<strong>Time:</strong> ${escapeEmailText(this.pkTime())} (Pakistan time)</p>
<p><strong>If this was you</strong>, nothing to do.<br>
<strong>If it was not you</strong>, change your password now and use "Sign out of all other devices" in Account &rarr; Security.</p>`,
        button: { label: opts.role === 'seller' ? 'Sign in and secure my account' : 'Open security settings', url: link },
        note: 'We send this message whenever an account is used on a new device.',
      });
      await sendMail({ to: opts.to, subject: 'New sign-in to your Edudeen account', html });
    } catch (e: any) {
      this.logger.warn(`new-device e-mail failed: ${e?.code ?? ''} ${e?.message ?? e}`);
    }
  }

  async sendPasswordChangedEmail(opts: { to: string; role: string; name?: string }) {
    try {
      const link = opts.role === 'seller' ? `${this.webUrl()}/login` : `${this.webUrl()}/account/security`;
      const html = brandedEmailHtml({
        title: 'Your password was changed',
        preheader: 'Your Edudeen password was just changed',
        bodyHtml: `<p>Hi ${escapeEmailText(opts.name || 'there')},</p>
<p>The password of your Edudeen account was changed on ${escapeEmailText(this.pkTime())} (Pakistan time).</p>
<p>If this was you, nothing to do. <strong>If it was not you</strong>, reset your password straight away from the sign-in page ("Forgot password") and contact support.</p>`,
        button: { label: 'Open Edudeen', url: link },
      });
      await sendMail({ to: opts.to, subject: 'Your Edudeen password was changed', html });
    } catch (e: any) {
      this.logger.warn(`password-changed e-mail failed: ${e?.code ?? ''} ${e?.message ?? e}`);
    }
  }
}
