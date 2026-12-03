/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { AlertOutbox, AlertOutboxDocument, OUTBOX_KINDS, OutboxKind } from './email-alerts.schemas';
import { AlertSettingsService } from './alert-settings.service';
import { EmailService } from '../otp/services/email.service';
import { RedisService } from '../redis/redis.service';
import { DatabaseService } from '../database/databaseservice';
import { NewsletterSubscriber, NewsletterSubscriberDocument } from '../newsletter/schemas/newsletter-subscriber.schema';
import { EXPIRY_MS, KIND_PRIORITY, KIND_SWITCH, MAX_ATTEMPTS, alertBudget, backoffMs } from './alert-queue.util';

export interface EnqueueInput {
  kind: OutboxKind;
  to: string;
  subject: string;
  html: string;
  headers?: Record<string, string>;
  userId?: string | null;
  role?: 'user' | 'seller' | null;
  dedupeKey?: string;
}
export type EnqueueResult = 'queued' | 'duplicate' | 'rejected';

const PER_RUN = 60; // at most this many mails per minute (the day's budget is the real limit)
const MAX_BACKLOG = 20_000;

/**
 * Alert e-mails are never sent from the request that triggered them. They are written to `alert_outbox`, and this
 * service sends them from a cron within the daily budget (Brevo free = 300 per rolling 24 h, minus a reserve for OTP /
 * order mail). Over the budget a mail simply stays pending until there is room again - it is not dropped. See
 * email-alerts.schemas.ts for the status meanings.
 */
@Injectable()
export class AlertOutboxService {
  private readonly logger = new Logger(AlertOutboxService.name);

  constructor(
    @InjectModel(AlertOutbox.name) private readonly outbox: Model<AlertOutboxDocument>,
    @InjectModel(NewsletterSubscriber.name) private readonly subscribers: Model<NewsletterSubscriberDocument>,
    private readonly settings: AlertSettingsService,
    private readonly email: EmailService,
    private readonly redis: RedisService,
    private readonly db: DatabaseService,
  ) {}

  async enqueue(i: EnqueueInput): Promise<EnqueueResult> {
    const to = (i.to ?? '').trim().toLowerCase();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return 'rejected';
    try {
      if ((await this.outbox.countDocuments({ status: { $in: ['pending', 'sending'] } })) >= MAX_BACKLOG) {
        this.logger.warn('Alert outbox backlog is full - not queueing more until it drains');
        return 'rejected';
      }
      await this.outbox.create({
        kind: i.kind, priority: KIND_PRIORITY[i.kind], to, userId: i.userId ?? null, role: i.role ?? null,
        subject: i.subject.slice(0, 200), html: i.html, headers: i.headers,
        ...(i.dedupeKey ? { dedupeKey: i.dedupeKey } : {}),
      });
      return 'queued';
    } catch (err: any) {
      if (err?.code === 11000) return 'duplicate';
      this.logger.error(`Could not queue alert mail: ${err?.message}`);
      return 'rejected';
    }
  }

  /** Alert mail already queued or sent to this person for this kind in the last 24 h (for the per-person daily limit). */
  countRecentForUser(userId: string, kind: OutboxKind, since = new Date(Date.now() - 24 * 3600_000)) {
    return this.outbox.countDocuments({ userId, kind, createdAt: { $gte: since }, status: { $in: ['pending', 'sending', 'sent'] } });
  }

  /** userId -> how many mails of this kind were queued/sent to them in the last 24 h (one query for many people). */
  async countsByUser(userIds: string[], kind: OutboxKind, since = new Date(Date.now() - 24 * 3600_000)): Promise<Map<string, number>> {
    if (!userIds.length) return new Map();
    const rows = await this.outbox.aggregate([
      { $match: { userId: { $in: userIds }, kind, createdAt: { $gte: since }, status: { $in: ['pending', 'sending', 'sent'] } } },
      { $group: { _id: '$userId', n: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r: any) => [String(r._id), r.n as number]));
  }

  async budget() {
    const s = await this.settings.get();
    const sent24h = await this.outbox.countDocuments({ status: 'sent', sentAt: { $gte: new Date(Date.now() - 24 * 3600_000) } });
    return { ...alertBudget(s.dailyCap, s.transactionalReserve, sent24h), sent24h, dailyCap: s.dailyCap, transactionalReserve: s.transactionalReserve };
  }

  async stats() {
    const by = await this.outbox.aggregate([{ $group: { _id: { status: '$status', kind: '$kind' }, n: { $sum: 1 } } }]);
    const totals: Record<string, number> = { pending: 0, sending: 0, sent: 0, failed: 0, expired: 0 };
    const perKind: Record<string, Record<string, number>> = {};
    for (const k of OUTBOX_KINDS) perKind[k] = { pending: 0, sent: 0, failed: 0, expired: 0 };
    for (const r of by) {
      totals[r._id.status] = (totals[r._id.status] ?? 0) + r.n;
      if (perKind[r._id.kind]) perKind[r._id.kind][r._id.status] = (perKind[r._id.kind][r._id.status] ?? 0) + r.n;
    }
    const oldest: any = await this.outbox.findOne({ status: 'pending' }).sort({ createdAt: 1 }).select('createdAt').lean();
    return { totals, perKind, oldestPendingAt: oldest?.createdAt ?? null, budget: await this.budget() };
  }

  /** Is this person still allowed to get alert mail? (They may have opted out after the mail was queued.) */
  private async stillWanted(m: any): Promise<boolean> {
    try {
      if (m.userId) {
        const prefs: any = await this.db.repositories.notificationPreferenceModel.findOne({ userId: m.userId }).select('prefs.emailAlerts emailEnabled').lean();
        return prefs?.prefs?.emailAlerts !== false && prefs?.emailEnabled !== false;
      }
      if (m.kind === 'subscriber_digest') {
        const s: any = await this.subscribers.findOne({ email: m.to }).select('isActive').lean();
        return !!s?.isActive;
      }
    } catch { /* cannot check: keep the mail (it still carries an unsubscribe link) */ }
    return true;
  }

  @Cron('* * * * *')
  async cronDrain() {
    try {
      const r = await this.redis.withLock('cron-lock:alert-outbox-drain', 55_000, async () => { await this.drain(); });
      if (r === 'lock_not_acquired') this.logger.debug('alert drain skipped (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`alert drain failed: ${err?.message}`);
    }
  }

  async drain(now = new Date()): Promise<{ sent: number; failed: number; expired: number; remaining: number }> {
    const settings = await this.settings.get(true);
    // 1) a mail stuck in `sending` (process died mid-send) goes back to pending
    await this.outbox.updateMany({ status: 'sending', sendingAt: { $lt: new Date(now.getTime() - 5 * 60_000) } }, { $set: { status: 'pending' } });
    // 2) too old to be useful -> expired (kept, counted, visible in the admin queue)
    let expired = 0;
    for (const kind of OUTBOX_KINDS) {
      const r = await this.outbox.updateMany({ status: 'pending', kind, createdAt: { $lt: new Date(now.getTime() - EXPIRY_MS[kind]) } }, { $set: { status: 'expired', lastError: 'too old to send' } });
      expired += r.modifiedCount ?? 0;
    }
    // 3) the day's budget
    const sent24h = await this.outbox.countDocuments({ status: 'sent', sentAt: { $gte: new Date(now.getTime() - 24 * 3600_000) } });
    let remaining = alertBudget(settings.dailyCap, settings.transactionalReserve, sent24h).remaining;
    const enabledKinds = OUTBOX_KINDS.filter((k) => settings[KIND_SWITCH[k]]);
    let sent = 0, failed = 0, consecutiveFails = 0;
    if (enabledKinds.length === 0) return { sent, failed, expired, remaining };

    for (let n = 0; n < PER_RUN && remaining > 0; n++) {
      const m: any = await this.outbox.findOneAndUpdate(
        { status: 'pending', kind: { $in: enabledKinds }, nextAttemptAt: { $lte: now } },
        { $set: { status: 'sending', sendingAt: new Date() } },
        { sort: { priority: 1, createdAt: 1 }, returnDocument: 'after' },
      );
      if (!m) break;
      if (!(await this.stillWanted(m))) {
        await this.outbox.updateOne({ _id: m._id }, { $set: { status: 'expired', lastError: 'recipient opted out' } });
        expired++;
        continue;
      }
      const ok = await this.email.sendMail(m.to, m.subject, m.html, m.headers);
      if (ok) {
        await this.outbox.updateOne({ _id: m._id }, { $set: { status: 'sent', sentAt: new Date() }, $unset: { lastError: 1 } });
        sent++; remaining--; consecutiveFails = 0;
      } else {
        const attempts = (m.attempts ?? 0) + 1;
        const final = attempts >= MAX_ATTEMPTS;
        await this.outbox.updateOne({ _id: m._id }, { $set: { status: final ? 'failed' : 'pending', attempts, lastError: 'send failed', nextAttemptAt: new Date(Date.now() + backoffMs(attempts)) } });
        failed++; consecutiveFails++;
        // The provider is probably down or rate limiting: stop for this minute instead of burning every attempt.
        if (consecutiveFails >= 3) break;
      }
    }
    if (sent || failed || expired) this.logger.log(`alert drain: sent ${sent}, failed ${failed}, expired ${expired}, budget left ${remaining}`);
    return { sent, failed, expired, remaining };
  }
}
