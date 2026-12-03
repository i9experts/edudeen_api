/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { NewsletterSubscriber, NewsletterSubscriberDocument } from '../newsletter/schemas/newsletter-subscriber.schema';
import { AlertSettingsService } from './alert-settings.service';
import { AlertOutboxService } from './alert-outbox.service';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { alertEmailHtml, type AlertItem } from './alert-email.template';
import { listUnsubscribeHeaders } from './unsubscribe-token.util';
import { formatAlertPrice } from './search-match.util';
import { listingBlockReason } from './listing-eligibility.util';

const DAY = 24 * 3600_000;
const MIN_ITEMS = 3;          // fewer than this = nothing worth sending this week
const DEALS_MAX = 4;
const BEST_MAX = 4;
const MIN_DEAL_PCT = 10;
const MIN_BEST_SALES = 10;

export interface DigestContent { sections: { heading: string; items: AlertItem[] }[]; count: number }

/** The Pakistan calendar date (YYYY-MM-DD) of `now` - one digest per Pakistan week-day-Friday, used as the dedupe key. */
export function pktDateKey(now: Date): string {
  return new Date(now.getTime() + 5 * 3600_000).toISOString().slice(0, 10);
}

/**
 * Weekly digest to newsletter subscribers, every Friday 10:00 Pakistan time: what is new this week, the best deals and the
 * bestsellers. Built from real data only (no invented numbers), through the same listing quality bar as the home page, and
 * not sent at all in a quiet week (fewer than 3 items).
 */
@Injectable()
export class DigestService {
  private readonly logger = new Logger(DigestService.name);

  constructor(
    @InjectModel(NewsletterSubscriber.name) private readonly subscribers: Model<NewsletterSubscriberDocument>,
    private readonly settings: AlertSettingsService,
    private readonly outbox: AlertOutboxService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  async buildContent(now = new Date(), maxNew = 5): Promise<DigestContent> {
    const r = this.db.repositories;
    const weekAgo = new Date(now.getTime() - 7 * DAY);
    const base = { status: 'active', isDelete: { $ne: true }, isTest: { $ne: true }, isListedOnEdudeen: { $ne: false }, flags: { $ne: 'needs_review' }, hiddenFromRecommendations: { $ne: true } };
    const fields = 'name nameUr slug images status isDelete isTest isListedOnEdudeen flags hiddenFromRecommendations description storeId productType deliveryFormat classFrom classTo purchaseCount createdAt approvedAt';

    const [fresh, best, dealVariants]: [any[], any[], any[]] = await Promise.all([
      r.productModel.find({ ...base, $or: [{ approvedAt: { $gte: weekAgo } }, { approvedAt: null, createdAt: { $gte: weekAgo } }] }).sort({ createdAt: -1 }).limit(60).select(fields).lean(),
      r.productModel.find({ ...base, purchaseCount: { $gte: MIN_BEST_SALES } }).sort({ purchaseCount: -1 }).limit(20).select(fields).lean(),
      r.productVariantModel.find({ isDelete: { $ne: true }, status: { $ne: 'inactive' }, compareAtPrice: { $gt: 0 } }).sort({ updatedAt: -1 }).limit(600).select('productId price compareAtPrice').lean(),
    ]);
    // Deals: biggest real discount first (compare-at vs price on the seller's own variant).
    const dealPct = new Map<string, number>();
    for (const v of dealVariants) {
      if (!(v.compareAtPrice > v.price) || v.price < 0) continue;
      const pct = Math.floor(((v.compareAtPrice - v.price) / v.compareAtPrice) * 100);
      if (pct >= MIN_DEAL_PCT && pct > (dealPct.get(String(v.productId)) ?? 0)) dealPct.set(String(v.productId), pct);
    }
    const dealIds = [...dealPct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([id]) => id);
    const deals: any[] = dealIds.length ? await r.productModel.find({ ...base, _id: { $in: dealIds } }).select(fields).lean() : [];

    const all = new Map<string, any>();
    for (const p of [...fresh, ...best, ...deals]) all.set(String(p._id), p);
    const ids = [...all.keys()];
    const stores: any[] = await r.storeModel.find({ _id: { $in: [...new Set([...all.values()].map((p) => String(p.storeId)))] } }).select('name status baseCurrency').lean();
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const vs: any[] = ids.length ? await r.productVariantModel.find({ productId: { $in: ids }, isDelete: { $ne: true }, status: { $ne: 'inactive' } }).select('productId price compareAtPrice isDefault').lean() : [];
    const priceOf = new Map<string, any>();
    for (const v of vs) { const k = String(v.productId); if (!priceOf.has(k) || v.isDefault) priceOf.set(k, v); }

    const toItem = (p: any): AlertItem | null => {
      const v = priceOf.get(String(p._id));
      const store = storeById.get(String(p.storeId));
      if (listingBlockReason(p, store, v ? Number(v.price) : null, { now })) return null;
      const onSale = v.compareAtPrice > v.price && dealPct.has(String(p._id));
      return {
        name: p.name, slug: p.slug, imageUrl: p.images?.[0] ?? null,
        priceText: formatAlertPrice(v.price, store.baseCurrency),
        wasText: onSale ? formatAlertPrice(v.compareAtPrice, store.baseCurrency) : undefined,
        meta: [store.name, p.deliveryFormat === 'course' ? 'Online course' : p.productType === 'physical' ? 'Physical' : 'Digital download'].filter(Boolean).join(' · '),
      };
    };
    const used = new Set<string>();
    const pick = (list: any[], max: number) => {
      const out: AlertItem[] = [];
      for (const p of list) {
        if (out.length >= max) break;
        const id = String(p._id);
        if (used.has(id)) continue;
        const it = toItem(p);
        if (!it) continue;
        used.add(id); out.push(it);
      }
      return out;
    };
    const dealsSorted = [...deals].sort((a, b) => (dealPct.get(String(b._id)) ?? 0) - (dealPct.get(String(a._id)) ?? 0));
    const sections = [
      { heading: 'New this week', items: pick(fresh, maxNew) },
      { heading: 'Deals', items: pick(dealsSorted, DEALS_MAX) },
      { heading: 'Bestsellers', items: pick(best, BEST_MAX) },
    ].filter((s) => s.items.length > 0);
    return { sections, count: sections.reduce((n, s) => n + s.items.length, 0) };
  }

  digestMail(content: DigestContent, unsubscribeUrl: string) {
    const newCount = content.sections.find((s) => s.heading === 'New this week')?.items.length ?? 0;
    return {
      subject: newCount > 0 ? `This week on Edudeen: ${newCount} new resource${newCount > 1 ? 's' : ''} & deals` : 'This week on Edudeen: deals & bestsellers',
      html: alertEmailHtml({
        preheader: 'New resources, deals and bestsellers from Edudeen',
        title: 'This week on Edudeen',
        intro: 'New resources, deals and bestsellers for teachers, parents and students.',
        sections: content.sections,
        cta: { label: 'Browse all resources', path: '/' },
        campaign: 'weekly_digest',
        unsubscribeUrl,
        reason: 'You are getting this e-mail because you subscribed to Edudeen deals and new arrivals.',
      }),
    };
  }

  /** What this week's digest would look like (admin preview; sends nothing). */
  async preview(now = new Date()) {
    const settings = await this.settings.get(true);
    const content = await this.buildContent(now, settings.maxProductsPerEmail);
    const mail = this.digestMail(content, `${(process.env.API_PUBLIC_URL || '').replace(/\/$/, '')}/api/newsletter/unsubscribe/preview`);
    return { subject: mail.subject, html: mail.html, itemCount: content.count, wouldSend: content.count >= MIN_ITEMS };
  }

  @Cron('0 10 * * 5', { timeZone: 'Asia/Karachi' })
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:weekly-digest', 30 * 60_000, async () => { await this.run(); });
      if (r === 'lock_not_acquired') this.logger.debug('weekly digest skipped (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`weekly digest failed: ${err?.message}`);
    }
  }

  async run(now = new Date()): Promise<{ queued: number; skipped: string | null }> {
    const settings = await this.settings.get(true);
    if (!settings.subscriberDigest) return { queued: 0, skipped: 'switched off' };
    const content = await this.buildContent(now, settings.maxProductsPerEmail);
    if (content.count < MIN_ITEMS) { this.logger.log(`weekly digest: only ${content.count} item(s), not sending this week`); return { queued: 0, skipped: 'quiet week' }; }

    const week = pktDateKey(now);
    const apiBase = (process.env.API_PUBLIC_URL || '').replace(/\/$/, '');
    const dbUsers = this.db.repositories;
    let queued = 0;
    const cursor = this.subscribers.find({ isActive: true }).select('email unsubscribeToken').lean().cursor();
    let batch: any[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const emails = batch.map((s) => String(s.email).toLowerCase());
      // A subscriber who also has an account and switched alert e-mails off in Notifications is not mailed.
      const accounts: any[] = await dbUsers.userModel.find({ email: { $in: emails } }).select('email').lean();
      const idByEmail = new Map(accounts.map((u) => [String(u.email).toLowerCase(), String(u._id)]));
      const prefs: any[] = idByEmail.size ? await dbUsers.notificationPreferenceModel.find({ userId: { $in: [...idByEmail.values()] } }).select('userId prefs.emailAlerts emailEnabled').lean() : [];
      const offIds = new Set(prefs.filter((p) => p.prefs?.emailAlerts === false || p.emailEnabled === false).map((p) => String(p.userId)));
      for (const s of batch) {
        const email = String(s.email).toLowerCase();
        const uid = idByEmail.get(email);
        if (uid && offIds.has(uid)) continue;
        const url = `${apiBase}/api/newsletter/unsubscribe/${s.unsubscribeToken}`;
        const mail = this.digestMail(content, url);
        const res = await this.outbox.enqueue({ kind: 'subscriber_digest', to: email, userId: null, role: null, subject: mail.subject, html: mail.html, headers: listUnsubscribeHeaders(url), dedupeKey: `digest:${week}:${email}` });
        if (res === 'queued') queued++;
      }
      batch = [];
    };
    for await (const s of cursor as any) {
      batch.push(s);
      if (batch.length >= 500) await flush();
    }
    await flush();
    this.logger.log(`weekly digest ${week}: ${queued} e-mail(s) queued`);
    return { queued, skipped: null };
  }
}
