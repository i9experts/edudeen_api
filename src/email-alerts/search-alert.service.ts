/* eslint-disable prettier/prettier */
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { AlertProductEvent, AlertProductEventDocument } from './email-alerts.schemas';
import { AlertSettingsService } from './alert-settings.service';
import { AlertOutboxService } from './alert-outbox.service';
import { ProductLiveBridge } from './product-live.hooks';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { alertEmailHtml, type AlertItem } from './alert-email.template';
import { listUnsubscribeHeaders, unsubscribeUrl } from './unsubscribe-token.util';
import { formatAlertPrice, groupMatchesByUser, queryMatchesProduct, type UserMatch } from './search-match.util';
import { listingBlockReason } from './listing-eligibility.util';

const SETTLE_MS = 10 * 60_000;        // wait 10 min after going live (seller may still edit / unpublish; bursts merge into one e-mail)
const STALE_MS = 3 * 24 * 3600_000;   // an event not handled within 3 days is dropped (and counted as skipped)
const MAX_SEARCH_ROWS = 100_000;
const FOLLOWER_CAP = 2000;        // followers told per new product (in-app notices are cheap, but keep one run bounded)
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/**
 * "Something you searched for just arrived": when a NEW product goes live, buyers whose saved searches match it get one
 * e-mail with a link to the product. The e-mail goes through the alert outbox (daily budget, retries, opt-out re-check).
 * Only logged-in buyers have saved searches (guest searches are not stored), so only they can be matched.
 */
@Injectable()
export class SearchAlertService implements OnModuleInit {
  private readonly logger = new Logger(SearchAlertService.name);

  constructor(
    @InjectModel(AlertProductEvent.name) private readonly events: Model<AlertProductEventDocument>,
    private readonly settings: AlertSettingsService,
    private readonly outbox: AlertOutboxService,
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  onModuleInit() {
    ProductLiveBridge.handler = (ids) => { void this.record(ids); };
  }

  /** Called by the Product schema hooks. One row per product, ever (unique productId): a re-activation never re-alerts. */
  async record(ids: string[]) {
    try {
      const unique = [...new Set(ids.filter((i) => /^[a-f0-9]{24}$/i.test(i)))];
      if (!unique.length) return;
      await this.events.bulkWrite(unique.map((productId) => ({ updateOne: { filter: { productId }, update: { $setOnInsert: { productId, status: 'new', notified: 0 } }, upsert: true } })), { ordered: false });
    } catch (err: any) {
      if (err?.code !== 11000) this.logger.warn(`Could not record live product: ${err?.message}`);
    }
  }

  @Cron('*/15 * * * *')
  async cron() {
    try {
      const r = await this.redis.withLock('cron-lock:search-alerts', 14 * 60_000, async () => { await this.run(); });
      if (r === 'lock_not_acquired') this.logger.debug('search alerts skipped (lock held or Redis down)');
    } catch (err: any) {
      this.logger.error(`search alerts failed: ${err?.message}`);
    }
  }

  async run(now = new Date()): Promise<{ products: number; mails: number }> {
    await this.events.updateMany({ status: 'new', createdAt: { $lt: new Date(now.getTime() - STALE_MS) } }, { $set: { status: 'skipped', reason: 'stale', processedAt: now } });
    const settings = await this.settings.get(true);
    if (!settings.buyerSearchAlerts) return { products: 0, mails: 0 }; // paused: events wait (until stale)

    const due: any[] = await this.events.find({ status: 'new', createdAt: { $lte: new Date(now.getTime() - SETTLE_MS) } }).sort({ createdAt: 1 }).limit(50).lean();
    if (!due.length) return { products: 0, mails: 0 };
    // Atomic claim: a second instance cannot take the same events.
    const claimed = await this.events.updateMany({ _id: { $in: due.map((e) => e._id) }, status: 'new' }, { $set: { status: 'processing' } });
    if (!claimed.modifiedCount) return { products: 0, mails: 0 };

    const r = this.db.repositories;
    const products: any[] = await r.productModel.find({ _id: { $in: due.map((e) => e.productId) } })
      .select('name nameUr tags author publisher slug images status isDelete isTest isListedOnEdudeen flags hiddenFromRecommendations description storeId sellerId approvedAt createdAt viewCount purchaseCount productType deliveryFormat classFrom classTo').lean();
    const stores: any[] = await r.storeModel.find({ _id: { $in: [...new Set(products.map((p) => String(p.storeId)))] } }).select('name status baseCurrency sellerId').lean();
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const variants: any[] = await r.productVariantModel.find({ productId: { $in: products.map((p) => String(p._id)) }, isDelete: { $ne: true } }).select('productId price compareAtPrice isDefault status').lean();

    const eligible: any[] = [];
    const finish = async (eventId: any, status: 'done' | 'skipped', extra: Record<string, unknown> = {}) =>
      this.events.updateOne({ _id: eventId }, { $set: { status, processedAt: new Date(), ...extra } });
    const byProductId = new Map(products.map((p) => [String(p._id), p]));
    for (const e of due) {
      const p = byProductId.get(String(e.productId));
      const store = p ? storeById.get(String(p.storeId)) : null;
      const vs = p ? variants.filter((v) => String(v.productId) === String(p._id) && v.status !== 'inactive') : [];
      const price = vs.length ? (vs.find((v) => v.isDefault) ?? vs[0]).price : null;
      const reason = listingBlockReason(p, store, price === null ? null : Number(price), { requireFresh: true, now });
      if (reason) { await finish(e._id, 'skipped', { reason }); continue; }
      eligible.push({ event: e, p, store, price: Number(price) });
    }
    if (!eligible.length) return { products: due.length, mails: 0 };

    // 1) Which recent searches match which new product?
    const since = new Date(now.getTime() - settings.searchWindowDays * 24 * 3600_000);
    const matches: UserMatch[] = [];
    const cursor = r.recentSearchModel.find({ updatedAt: { $gte: since } }).select('userId query').lean().cursor();
    let rows = 0;
    for await (const s of cursor as any) {
      if (++rows > MAX_SEARCH_ROWS) break;
      for (const el of eligible) if (queryMatchesProduct(s.query, el.p)) matches.push({ userId: String(s.userId), productId: String(el.p._id), query: s.query });
    }

    // 2) Keep only people we may e-mail.
    const userIds = [...new Set(matches.map((m) => m.userId))];
    const wanted = await this.filterRecipients(userIds, eligible, since, settings.maxPerUserPerDay);
    const kept = matches.filter((m) => wanted.users.has(m.userId) && !wanted.bought.has(`${m.userId}|${m.productId}`) && !wanted.ownStore.has(`${m.userId}|${m.productId}`));

    // 3) One e-mail per person (all their matched products, capped).
    const perUser = groupMatchesByUser(kept, settings.maxProductsPerEmail);
    const notified = new Map<string, number>();
    let mails = 0;
    for (const [userId, list] of perUser) {
      const user = wanted.users.get(userId)!;
      const items: AlertItem[] = list.map((m) => {
        const el = eligible.find((x) => String(x.p._id) === m.productId)!;
        return { name: el.p.name, slug: el.p.slug, imageUrl: el.p.images?.[0] ?? null, priceText: formatAlertPrice(el.price, el.store.baseCurrency), meta: [el.store.name, el.p.deliveryFormat === 'course' ? 'Online course' : el.p.productType === 'physical' ? 'Physical' : 'Digital download'].filter(Boolean).join(' · ') };
      });
      const first = list[0].query;
      const url = unsubscribeUrl(userId, 'user');
      const html = alertEmailHtml({
        preheader: `New on Edudeen: ${items[0].name}`,
        title: items.length === 1 ? 'Something you searched for just arrived' : `${items.length} new resources for your searches`,
        intro: items.length === 1 ? `You searched for "${first}" on Edudeen. A new listing matches it.` : `You searched for "${first}" and more on Edudeen. These new listings match.`,
        items,
        cta: { label: 'Browse more on Edudeen', path: '/' },
        campaign: 'search_alert',
        unsubscribeUrl: url,
        reason: 'You are getting this e-mail because you searched on Edudeen and a matching resource was just added.',
      });
      const subject = items.length === 1 ? `New on Edudeen: ${items[0].name}` : `${items.length} new resources for "${first}"`;
      const res = await this.outbox.enqueue({
        kind: 'search_alert', to: user.email, userId, role: 'user', subject, html, headers: listUnsubscribeHeaders(url),
        dedupeKey: `sa:${userId}:${list.map((l) => l.productId).sort().join(',')}`,
      });
      if (res === 'queued') { mails++; for (const l of list) notified.set(l.productId, (notified.get(l.productId) ?? 0) + 1); }
    }

    // Followers of the store: one in-app notice per new product + ONE e-mail per person (the event row is unique per product, so never twice).
    mails += await this.notifyFollowers(eligible, settings);

    for (const el of eligible) {
      const n = notified.get(String(el.p._id)) ?? 0;
      await finish(el.event._id, 'done', { notified: n });
      // Tell the seller (aggregate count only - never who). In-app; the weekly summary e-mail repeats it.
      if (n > 0 && el.p.sellerId) {
        void this.notifications?.notify({
          recipientId: String(el.p.sellerId), recipientRole: 'seller', type: NOTIFICATION_TYPES.LISTING_REACH,
          title: 'Buyers were told about your new listing',
          body: `${n} buyer${n === 1 ? '' : 's'} who searched for something similar ${n === 1 ? 'was' : 'were'} e-mailed about "${el.p.name}".`,
          data: { storeId: String(el.p.storeId), productId: String(el.p._id), link: `/store/${el.p.storeId}/products` },
        }).catch(() => undefined);
      }
    }
    this.logger.log(`search alerts: ${eligible.length} new product(s), ${mails} e-mail(s) queued`);
    return { products: due.length, mails };
  }

  /**
   * "New from a store you follow": an in-app notice per product, and ONE e-mail per person listing up to `maxProductsPerEmail`
   * of the new products from stores they follow. The e-mail goes through the alert outbox (daily budget, retries, opt-out
   * re-check) and shares the per-person daily limit of search alerts. Best effort: a failure never blocks the search alerts.
   * Returns how many e-mails were queued.
   */
  private async notifyFollowers(eligible: any[], settings: { maxPerUserPerDay: number; maxProductsPerEmail: number }): Promise<number> {
    let queued = 0;
    try {
      const r = this.db.repositories;
      // storeId -> follower user ids (capped per store)
      const followersByStore = new Map<string, string[]>();
      for (const sid of new Set(eligible.map((e) => String(e.p.storeId)))) {
        const rows: any[] = await r.storeFollowerModel.find({ storeId: sid }).select('userId').limit(FOLLOWER_CAP).lean();
        if (rows.length) followersByStore.set(sid, rows.map((f) => String(f.userId)));
      }
      const allIds = [...new Set([...followersByStore.values()].flat())];
      if (!allIds.length) return 0;

      const sellerIds = [...new Set(eligible.map((e) => String(e.store?.sellerId ?? e.p.sellerId)).filter(Boolean))];
      const sellers: any[] = sellerIds.length ? await r.sellerModel.find({ _id: { $in: sellerIds } }).select('email').lean() : [];
      const sellerEmail = new Map(sellers.map((s) => [String(s._id), String(s.email ?? '').toLowerCase()]));

      // person -> products (from stores they follow, never their own store)
      const perUser = new Map<string, { email: string; verified: boolean; els: any[] }>();
      for (const ids of chunk(allIds, 1000)) {
        const us: any[] = await r.userModel.find({ _id: { $in: ids }, isDelete: { $ne: true }, status: { $nin: ['deleted', 'suspended'] } }).select('email isVerified').lean();
        const prefs: any[] = await r.notificationPreferenceModel.find({ userId: { $in: ids } }).select('userId prefs.emailAlerts emailEnabled').lean();
        const off = new Set(prefs.filter((p) => p.prefs?.emailAlerts === false || p.emailEnabled === false).map((p) => String(p.userId)));
        const counts = await this.outbox.countsByUser(ids, 'search_alert');
        for (const u of us) {
          const id = String(u._id);
          const email = String(u.email ?? '').toLowerCase();
          const els = eligible.filter((e) => followersByStore.get(String(e.p.storeId))?.includes(id) && sellerEmail.get(String(e.store?.sellerId ?? e.p.sellerId)) !== email);
          if (!els.length) continue;
          const canMail = !!email && u.isVerified === true && !off.has(id) && (counts.get(id) ?? 0) < settings.maxPerUserPerDay;
          perUser.set(id, { email: canMail ? email : '', verified: canMail, els });
        }
      }

      for (const [userId, u] of perUser) {
        for (const el of u.els) {
          void this.notifications?.notify({
            recipientId: userId, recipientRole: 'user', type: NOTIFICATION_TYPES.STORE_NEW_PRODUCT,
            title: `New from ${el.store?.name ?? 'a store you follow'}`,
            body: `${el.p.name} was just added.`,
            // No data.storeId on purpose: that would file this buyer notice under the store scope instead of the account inbox.
            data: { link: `/product/${el.p.slug ?? el.p._id}`, productId: String(el.p._id) },
          }).catch(() => undefined);
        }
        if (!u.verified || !u.email) continue;
        const list = u.els.slice(0, settings.maxProductsPerEmail);
        const items: AlertItem[] = list.map((el) => ({
          name: el.p.name, slug: el.p.slug, imageUrl: el.p.images?.[0] ?? null, priceText: formatAlertPrice(el.price, el.store.baseCurrency),
          meta: [el.store.name, el.p.deliveryFormat === 'course' ? 'Online course' : el.p.productType === 'physical' ? 'Physical' : 'Digital download'].filter(Boolean).join(' · '),
        }));
        const storeName = list[0].store?.name ?? 'a store you follow';
        const single = items.length === 1;
        const url = unsubscribeUrl(userId, 'user');
        const html = alertEmailHtml({
          preheader: `New from ${storeName}: ${items[0].name}`,
          title: single ? `${storeName} added something new` : `${items.length} new resources from stores you follow`,
          intro: single ? `You follow ${storeName} on Edudeen. They just added a new resource.` : 'You follow these stores on Edudeen. They just added new resources.',
          items,
          cta: { label: 'Browse more on Edudeen', path: '/' },
          campaign: 'follow_alert',
          unsubscribeUrl: url,
          reason: 'You are getting this e-mail because you follow a store on Edudeen and it just added a new resource.',
        });
        const res = await this.outbox.enqueue({
          kind: 'search_alert', to: u.email, userId, role: 'user',
          subject: single ? `New from ${storeName}: ${items[0].name}` : `${items.length} new resources from stores you follow`,
          html, headers: listUnsubscribeHeaders(url),
          dedupeKey: `fl:${userId}:${list.map((l) => String(l.p._id)).sort().join(',')}`,
        });
        if (res === 'queued') queued++;
      }
    } catch (err: any) {
      this.logger.warn(`follower alerts failed: ${err?.message}`);
    }
    return queued;
  }

  /** Verified, active buyers with e-mail alerts on, not over today's per-person limit; plus who already bought / owns the product. */
  private async filterRecipients(userIds: string[], eligible: any[], _since: Date, maxPerDay: number) {
    const r = this.db.repositories;
    const users = new Map<string, { email: string }>();
    const bought = new Set<string>();
    const ownStore = new Set<string>();
    const productIds = eligible.map((e) => String(e.p._id));
    const ownerEmail = new Map<string, string>(); // storeId -> seller e-mail
    const sellerIds = [...new Set(eligible.map((e) => String(e.store.sellerId ?? e.p.sellerId)).filter(Boolean))];
    const sellers: any[] = sellerIds.length ? await r.sellerModel.find({ _id: { $in: sellerIds } }).select('email').lean() : [];
    const sellerEmail = new Map(sellers.map((s) => [String(s._id), String(s.email ?? '').toLowerCase()]));
    for (const el of eligible) ownerEmail.set(String(el.p._id), sellerEmail.get(String(el.store.sellerId ?? el.p.sellerId)) ?? '');

    for (const ids of chunk(userIds, 1000)) {
      const us: any[] = await r.userModel.find({ _id: { $in: ids }, isVerified: true, isDelete: { $ne: true }, status: { $nin: ['deleted', 'suspended'] }, email: { $exists: true, $ne: '' } }).select('email').lean();
      const okIds = us.map((u) => String(u._id));
      if (!okIds.length) continue;
      const prefs: any[] = await r.notificationPreferenceModel.find({ userId: { $in: okIds } }).select('userId prefs.emailAlerts emailEnabled').lean();
      const off = new Set(prefs.filter((p) => p.prefs?.emailAlerts === false || p.emailEnabled === false).map((p) => String(p.userId)));
      const counts = await this.outbox.countsByUser(okIds, 'search_alert');
      for (const u of us) {
        const id = String(u._id);
        if (off.has(id) || (counts.get(id) ?? 0) >= maxPerDay) continue;
        users.set(id, { email: String(u.email).toLowerCase() });
        for (const pid of productIds) if (ownerEmail.get(pid) && ownerEmail.get(pid) === String(u.email).toLowerCase()) ownStore.add(`${id}|${pid}`);
      }
      const orders: any[] = await r.orderModel.find({ userId: { $in: okIds }, 'sellerOrders.items.productId': { $in: productIds } }).select('userId sellerOrders.items.productId').lean();
      for (const o of orders) for (const so of o.sellerOrders ?? []) for (const it of so.items ?? []) if (productIds.includes(String(it.productId))) bought.add(`${o.userId}|${it.productId}`);
    }
    return { users, bought, ownStore };
  }
}
