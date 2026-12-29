/* eslint-disable prettier/prettier */
import { blockedIdsFor } from '../common/blocked-sellers.util';
import { isValidObjectId } from 'mongoose';
import { cleanCodEnabled, cleanShipFrom, cleanStoreProductTypes } from './store-settings.util';
import { courierDeliveryEnabled } from 'src/checkout/courier-settings.util';
import { DISPATCH_DAYS_DEFAULT, parseDispatchDays } from 'src/common/dispatch.util';
import { cleanDeliveryDays } from './delivery-days.util';
import { getDescendantIds } from '../categories/category-tree.util';
import { sanitizeDigitalForPublicView, clampInt, queryString } from 'src/products/product-public-view.util';
import { assertSafePublicJson, escapeRegex, searchTerm } from 'src/common/query-safety.util';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { promises as dns } from 'dns';
import { DatabaseService } from 'src/database/databaseservice';
import { cleanStorePremiumDiscount } from 'src/premium/premium.util';
import { SellerType, resolveTools, SELECTABLE_STORE_PRODUCT_TYPES, STORE_ANNOUNCEMENT_TYPES, MAX_STORE_CATEGORIES, MAX_STORES_PER_SELLER } from './schemas/store.schema';
import { UploadedAssetsService } from 'src/upload/uploaded-assets.service';
import { UploadService } from 'src/upload/upload.service';
import { SUPPORTED_CURRENCIES } from 'src/exchange-rate/schemas/exchange-rate.schema';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { EntitlementsService } from 'src/platform-plans/entitlements.service';
import { SellerPlatformSubscriptionsService } from 'src/platform-plans/seller-platform-subscriptions.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';
import { RedisService } from 'src/redis/redis.service';
import { MarketingService } from 'src/marketing/marketing.service';
import { applyCampaignsToVariants, pickPrimaryCampaignForBadge } from 'src/marketing/campaign-pricing.util';
import { campaignsForProduct } from 'src/marketing/campaign-eligibility.util';
import { AdminConfigService } from 'src/admin-config/admin-config.service';
import { StoreThemeService } from '../store-theme/store-theme.service';
import { StorePagesService } from '../store-pages/store-pages.service';
import { CollectionsService } from '../collections/collections.service';
import { featuredStoreFilter, featuredScore, selectFeatured } from './featured-stores.util';
import { shapePublicStoreStats } from './store-public-stats.util';
import { publicTrust, TRUST_MIN_SAMPLES } from '../messaging/response-stats.util';
import { parseCatalogParams, classFacetCounts } from './store-catalog-query.util';
import { cleanFaqs, cleanProductSeries, cleanShippingNote } from './store-policies.util';
import { cleanHolidayInput, holidayActive, holidayDateLabel, publicHoliday } from './store-holiday.util';
import { RealtimeService } from 'src/realtime/realtime.service';
import { cleanEducatorProfile, cleanStoreContactEmail, cleanStoreContactPhone, cleanStoreProfileText } from './store-page.util';

// Store slugs render at the site root (`edudeen.com/:slug`) — these are the
// frontend's top-level static route segments (router/index.tsx), reserved so
// a store can never claim a URL that collides with a real app page.
const RESERVED_STORE_SLUGS = new Set([
  'pricing', 'sellers', 'faq', 'privacy-policy', 'terms-of-service', 'seller-terms', 'store-invite', 'content-policy', 'report-violation', 'cookie-policy',
  'contact-us', 'account', 'marketplace', 'cart', 'checkout', 'order-success',
  'educationmarketplace', 'education', 'product', 'maintenance', 'login', 'register', 'onboard',
  'forgot-password', 'verify-otp', 'new-password', 'seller', 'admin', 'store', 'blog', 'careers', 'guides', 'courses', 'free', 'resources',
]);

// The CNAME target every seller's custom domain must point at — the ONE
// source of truth for this string, shown verbatim in the seller-facing DNS
// instructions (`DomainWhiteLabelCard`, kept in sync by hand since the
// frontend can't import a backend constant) and checked against in
// `verifyCustomDomain`. Changing this value requires actually re-pointing
// the platform's real infrastructure at it too (see that method's docblock
// for the ops step this does NOT automate).
export const CUSTOM_DOMAIN_CNAME_TARGET = 'stores.edudeen.com';

@Injectable()
export class StoreService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly entitlementsService: EntitlementsService,
    private readonly sellerPlatformSubscriptionsService: SellerPlatformSubscriptionsService,
    private readonly notificationsService: NotificationsService,
    private readonly redisService: RedisService,
    private readonly marketingService: MarketingService,
    private readonly adminConfigService: AdminConfigService,
    private readonly uploadService: UploadService,
    private readonly storeThemeService: StoreThemeService,
    private readonly storePagesService: StorePagesService,
    private readonly collectionsService: CollectionsService,
    private readonly uploadedAssets: UploadedAssetsService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-');
  }

  // A store's category must be one of the admin-curated main categories —
  // not a subcategory, and not an arbitrary/made-up id.
  private async assertValidRootCategory(categoryId: string) {
    const category = await this.databaseService.repositories.categoryModel.findOne({
      _id: categoryId,
      status: 'active',
      isDelete: false,
    });
    if (!category) throw new BadRequestException('Selected category not found');
    if (category.parentId) throw new BadRequestException('Store category must be a main category, not a subcategory');
  }

  /** `store.categoryIds`, falling back to the legacy scalar `categoryId` for a store that predates the
   *  array field (its own write path syncs `categoryId` from `categoryIds[0]`, so this only matters for
   *  a row nothing has re-saved since — see migrate-backfill-store-category-ids.ts). */
  private effectiveCategoryIds(store: { categoryIds?: string[] | null; categoryId?: string | null }): string[] {
    return store.categoryIds?.length ? store.categoryIds : (store.categoryId ? [store.categoryId] : []);
  }

  /** Up to MAX_STORE_CATEGORIES main categories, each validated like assertValidRootCategory, no duplicates. */
  private async assertValidRootCategories(categoryIds: string[]) {
    if (!categoryIds.length) throw new BadRequestException('Select at least one category');
    if (categoryIds.length > MAX_STORE_CATEGORIES) throw new BadRequestException(`You can pick up to ${MAX_STORE_CATEGORIES} categories`);
    if (new Set(categoryIds).size !== categoryIds.length) throw new BadRequestException('Categories must be different from each other');
    await Promise.all(categoryIds.map((id) => this.assertValidRootCategory(id)));
  }

  async createStore(sellerId: string, body: any) {
    const { name, logo, description, sellerType, productTypes, baseCurrency } = body;
    // `categoryIds` (up to MAX_STORE_CATEGORIES) is the source of truth; a lone `categoryId` (older
    // caller) is still accepted and normalised into a one-item array.
    const categoryIds: string[] = Array.isArray(body.categoryIds)
      ? body.categoryIds
      : body.categoryId ? [body.categoryId] : [];

    if (!name) throw new BadRequestException('Store name is required');

    // Pricing currency is chosen once, here, and is locked forever the
    // moment this store has its first product (see ProductVariantsService/
    // ProductsService, which stamp every new variant's currency from this
    // field rather than letting it be picked per-product) — this is what
    // prevents a seller's price number from ever being silently
    // reinterpreted under a different currency later. The frontend
    // onboarding flow suggests a default from the seller's detected
    // country, but never forces it — this validation only enforces that
    // whatever was chosen is one of the currencies Edudeen actually
    // supports today.
    if (!baseCurrency || !SUPPORTED_CURRENCIES.includes(baseCurrency)) {
      throw new BadRequestException(
        `baseCurrency is required and must be one of: ${SUPPORTED_CURRENCIES.join(', ')}`,
      );
    }

    if (categoryIds.length) await this.assertValidRootCategories(categoryIds);

    if (sellerType && !Object.values(SellerType).includes(sellerType)) {
      throw new BadRequestException('Invalid sellerType');
    }

    if (productTypes && Array.isArray(productTypes)) {
      for (const pt of productTypes) {
        if (!SELECTABLE_STORE_PRODUCT_TYPES.includes(pt)) {
          throw new BadRequestException(
            `Invalid productType: ${pt}. Allowed: ${SELECTABLE_STORE_PRODUCT_TYPES.join(', ')}`,
          );
        }
      }
    }

    // Up to MAX_STORES_PER_SELLER stores per seller — each one its own independent workspace.
    const storeCount = await this.databaseService.repositories.storeModel.countDocuments({ sellerId, isDelete: false });
    if (storeCount >= MAX_STORES_PER_SELLER) throw new ConflictException(`You already have ${MAX_STORES_PER_SELLER} stores — that's the most one seller account can run`);

    const baseSlug = this.generateSlug(name);
    let slug = baseSlug;
    let count = 1;

    while (
      RESERVED_STORE_SLUGS.has(slug) ||
      (await this.databaseService.repositories.storeModel.findOne({ slug }))
    ) {
      slug = `${baseSlug}-${count}`;
      count++;
    }

    const finalProductTypes = productTypes ?? [];

    // Self-serve activation: a seller who completed the onboarding wizard's
    // Payment step already has a verified card on file (see
    // SellerPlatformSubscriptionsService.confirmOnboardingPaymentMethod) —
    // there's nothing left for an admin to gate, so the store goes straight
    // to `active` instead of the pending/admin-review Leads queue. A store
    // created any other way (e.g. a future non-onboarding path with no
    // payment method on file) still starts `pending`, same as before.
    //
    // Edudeen is a curated education-only marketplace, so by default EVERY
    // new store starts `pending` and goes live only when an admin approves it
    // through the Leads review (AdminMarketplaceService.approveLead) — that
    // review is the only point where a human confirms the store actually
    // sells educational resources. Set STORE_SELF_SERVE_ACTIVATION=true to
    // restore the previous "card on file ⇒ live immediately" behaviour.
    // Business verification was removed (15 Oct): every new store is live immediately. Admin suspension / rejection still applies.
    const selfServeActivation = true;
    // A seller whose KYC is already approved gets the Verified badge on every new store too (KycService keeps it in sync after).
    const kycOwner: any = await this.databaseService.repositories.sellerModel.findOne({ _id: sellerId }).select('kycStatus').lean();

    const store = await this.databaseService.repositories.storeModel.create({
      sellerId,
      name,
      slug,
      logo: logo ?? null,
      categoryId: categoryIds[0] ?? null,
      categoryIds,
      description: description ?? null,
      sellerType: sellerType ?? null,
      productTypes: finalProductTypes,
      enabledTools: resolveTools(finalProductTypes),
      baseCurrency,
      status: selfServeActivation ? 'active' : 'pending',
      ...(selfServeActivation ? { reviewedAt: new Date() } : {}),
      ...(kycOwner?.kycStatus === 'approved' ? { badges: ['verified'] } : {}),
    });

    // Post-insert setup. If any step fails, roll the store back (soft
    // delete) and rethrow — otherwise the seller sees a 500 while the store
    // row survives, and every retry leaves another orphan store behind.
    try {
      // ✅ seller pe sirf onboarded mark — storeId nahi rakhte (source of truth = Store.sellerId)
      // onboardingDraft cleared too — nothing left to resume once the store is real.
      await this.databaseService.repositories.sellerModel.findByIdAndUpdate(sellerId, {
        isOnboarded: true,
        onboardingDraft: null,
      });

    } catch (err) {
      // The seller could not be marked onboarded — roll the store back so a retry starts clean.
      await this.databaseService.repositories.storeModel
        .updateOne({ _id: store._id }, { $set: { isDelete: true } })
        .catch(() => undefined);
      throw err;
    }

    // The store itself now exists — the setup steps below must never turn
    // that into a 500 (the seller would retry and end up with a duplicate
    // store). Each is an idempotent upsert that is also re-run later (the
    // dashboard/builder ensure the theme and home page on load), so a failure
    // here is logged and retried rather than failing store creation.
    const storeId = store._id.toString();
    const setupSteps: [string, () => Promise<unknown>][] = [
      // Every store always has exactly one platform-plan subscription — auto
      // start on the free tier so onboarding has zero friction (see EntitlementsService).
      ['platform subscription', () => this.sellerPlatformSubscriptionsService.ensureDefaultSubscription(storeId, sellerId)],
      // Storefront chrome (theme/header/footer) and a home page seeded at
      // creation time, not lazily on first public visit — lazy-on-a-public-GET
      // would let two simultaneous buyer visits race on creating the same page.
      ['storefront theme', () => this.storeThemeService.ensureDefaultTheme(storeId)],
      ['home page', () => this.storePagesService.ensureHomePage(storeId)],
    ];
    for (const [label, run] of setupSteps) {
      try {
        await run();
      } catch (err: any) {
        console.error(`[createStore] ${label} setup failed for store ${storeId}: ${err?.name ?? ''} ${err?.message ?? err}`);
      }
    }

    return {
      success: true,
      message: 'Store created successfully',
      data: store,
    };
  }

  /** Platform-owned hostnames a store must never claim (PLATFORM_DOMAINS env adds more, comma separated). */
  private isPlatformHost(host: string): boolean {
    const platform = new Set<string>(['edudeen.com']);
    const target = CUSTOM_DOMAIN_CNAME_TARGET.toLowerCase().split('.');
    if (target.length >= 2) platform.add(target.slice(-2).join('.'));
    for (const d of (process.env.PLATFORM_DOMAINS ?? '').split(',')) {
      const v = d.trim().toLowerCase();
      if (v) platform.add(v);
    }
    return [...platform].some((d) => host === d || host.endsWith(`.${d}`));
  }

  /** Platform-plan-gated: only stores on a plan with `customDomainAllowed` may set a custom domain. */
  async setCustomDomain(sellerId: string, storeId: string, domain: string | null) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    const normalized = domain ? domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '') : null;
    if (normalized) {
      await this.entitlementsService.assertFeatureAllowed(storeId, 'customDomainAllowed', 'Custom domain');
      if (normalized.length > 253 || normalized.split('.').some((label) => label.length > 63)) {
        throw new BadRequestException('Enter a valid domain, e.g. shop.yourbrand.com');
      }
      if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(normalized)) {
        throw new BadRequestException('Enter a valid domain, e.g. shop.yourbrand.com');
      }
      // Never let a store claim the platform's own hostnames (edudeen.com, api.edudeen.com, another store's
      // <slug>.edudeen.com ...): with a wildcard DNS record those would pass CNAME verification and hijack them.
      if (this.isPlatformHost(normalized)) {
        throw new BadRequestException('This domain belongs to the platform and cannot be used as a custom domain');
      }
      const clash = await this.databaseService.repositories.storeModel.findOne({
        customDomain: normalized, _id: { $ne: storeId }, isDelete: false,
      }).lean();
      if (clash) throw new BadRequestException('This domain is already connected to another store');
    }

    // Any change to the domain string invalidates whatever verification
    // already existed — a seller changing the value must re-prove control
    // of the NEW domain before it can serve as a live storefront.
    if (normalized !== store.customDomain) store.customDomainStatus = 'unverified';
    store.customDomain = normalized;
    try {
      await store.save();
    } catch (err) {
      // The partial unique index on customDomain is the real guard against two concurrent claims.
      if ((err as { code?: number })?.code === 11000) {
        throw new BadRequestException('This domain is already connected to another store');
      }
      throw err;
    }

    this.activityLogService.log({
      storeId, category: 'settings', action: 'custom_domain_updated',
      description: normalized ? `Custom domain set to ${normalized}` : 'Custom domain removed',
      actorId: sellerId, actorRole: 'seller',
    });

    return {
      success: true, message: 'Custom domain updated',
      data: { customDomain: store.customDomain, customDomainStatus: store.customDomainStatus, cnameTarget: CUSTOM_DOMAIN_CNAME_TARGET },
    };
  }

  /**
   * Confirms the seller actually controls the domain they entered by
   * checking its real DNS — the domain's CNAME chain must resolve to
   * `CUSTOM_DOMAIN_CNAME_TARGET`. Only a 'verified' domain is ever matched
   * by the public `getPublicStoreByDomain` lookup, so an unproven domain
   * claim can never serve as a live storefront.
   *
   * **Deliberately out of scope here (real infra/ops work, not application
   * logic):** this method only checks DNS — it does NOT provision anything.
   * For a verified custom domain to actually SERVE the storefront over
   * HTTPS, the platform's edge/reverse-proxy (whatever that is in
   * production — a CDN's custom-hostname feature, an nginx/Caddy config
   * with on-demand TLS, etc.) must separately be configured to (a) accept
   * traffic for arbitrary incoming Host headers pointed at
   * `CUSTOM_DOMAIN_CNAME_TARGET`, and (b) obtain a TLS certificate for each
   * one (e.g. via ACME DNS-01/HTTP-01 automation). That step depends on
   * whichever hosting provider is actually used and isn't something this
   * application code can wire up blindly.
   */
  async verifyCustomDomain(sellerId: string, storeId: string) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');
    if (!store.customDomain) throw new BadRequestException('No custom domain is set for this store yet');

    let verified = false;
    let reason = '';
    try {
      const cnames = await dns.resolveCname(store.customDomain);
      verified = cnames.some(c => c.toLowerCase().replace(/\.$/, '') === CUSTOM_DOMAIN_CNAME_TARGET);
      if (!verified) reason = `Found a CNAME, but it doesn't point to ${CUSTOM_DOMAIN_CNAME_TARGET} yet.`;
    } catch {
      reason = `No CNAME record found for ${store.customDomain} yet — DNS changes can take a few minutes to a few hours to propagate.`;
    }

    store.customDomainStatus = verified ? 'verified' : 'unverified';
    await store.save();

    this.activityLogService.log({
      storeId, category: 'settings', action: 'custom_domain_verify_attempted',
      description: verified ? `Custom domain ${store.customDomain} verified` : `Custom domain verification failed: ${reason}`,
      actorId: sellerId, actorRole: 'seller',
    });

    return {
      success: true,
      data: { customDomainStatus: store.customDomainStatus, verified, reason: verified ? null : reason, cnameTarget: CUSTOM_DOMAIN_CNAME_TARGET },
    };
  }

  /** Platform-plan-gated: only stores on a plan with `whiteLabelAllowed` may hide Edudeen branding. */
  async setWhiteLabel(sellerId: string, storeId: string, enabled: boolean) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    if (enabled) {
      await this.entitlementsService.assertFeatureAllowed(storeId, 'whiteLabelAllowed', 'White-label branding');
    }

    store.whiteLabelEnabled = enabled;
    await store.save();

    return { success: true, message: 'White-label setting updated', data: { whiteLabelEnabled: store.whiteLabelEnabled } };
  }

  async updatePinnedProducts(sellerId: string, storeId: string, productIds: string[]) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    if (!Array.isArray(productIds) || productIds.some((id) => typeof id !== 'string' || !isValidObjectId(id))) {
      throw new BadRequestException('productIds must be an array of product ids');
    }
    const limit = await this.adminConfigService.getPlacementLimit('storeFeaturedProducts');
    const requested = [...new Set(productIds)].slice(0, limit);
    // Only THIS store's live products may be pinned (any id from anywhere used to be stored and rendered publicly).
    const owned = await this.databaseService.repositories.productModel
      .find({ _id: { $in: requested }, storeId, isDelete: false, status: 'active' }).select('_id').lean();
    const ownedIds = new Set(owned.map((p: { _id: { toString(): string } }) => p._id.toString()));
    store.pinnedProductIds = requested.filter((id) => ownedIds.has(id));
    await store.save();

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'pinned_products_updated',
      description: `Pinned products updated (${store.pinnedProductIds.length} product(s))`,
      actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Pinned products updated', data: { pinnedProductIds: store.pinnedProductIds } };
  }

  async updateAnnouncementBar(sellerId: string, storeId: string, body: any) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    // Rendered on the public storefront: constrain everything. A ctaLink of `javascript:...` used to be stored
    // verbatim; an invalid date or type surfaced as a 500.
    const str = (v: unknown, field: string, max: number): string | null => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || v.length > max) throw new BadRequestException(`${field} must be text of at most ${max} characters`);
      return v;
    };
    const message = str(body.message, 'message', 300);
    const ctaLabel = str(body.ctaLabel, 'ctaLabel', 60);
    const ctaLink = str(body.ctaLink, 'ctaLink', 2048);
    if (ctaLink && !/^https?:\/\/[^\s]+$/i.test(ctaLink)) throw new BadRequestException('ctaLink must be an http(s) URL');
    const type = body.type ?? 'info';
    if (!(STORE_ANNOUNCEMENT_TYPES as readonly string[]).includes(type)) throw new BadRequestException('Invalid announcement type');
    const date = (v: unknown, field: string): Date | null => {
      if (!v) return null;
      const d = new Date(v as string);
      if (Number.isNaN(d.getTime())) throw new BadRequestException(`${field} is not a valid date`);
      return d;
    };

    store.announcementBar = {
      message,
      type,
      ctaLabel,
      ctaLink,
      isActive: body.isActive === true,
      startAt: date(body.startAt, 'startAt'),
      endAt: date(body.endAt, 'endAt'),
    };
    await store.save();

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'announcement_bar_updated',
      description: store.announcementBar.isActive ? 'Store announcement bar activated' : 'Store announcement bar updated',
      actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Announcement bar updated', data: store.announcementBar };
  }

  /**
   * Holiday mode (owner only). Physical orders pause; digital follows `digitalStillSells`. The cart and checkout
   * read the stored holiday through `holidayBlocks` (store-holiday.util.ts); nothing here touches payments.
   * The audit entry is awaited so a switch on/off is never silent.
   */
  async setHoliday(sellerId: string, storeId: string, body: any) {
    const { storeModel } = this.databaseService.repositories;
    const store: any = await storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId status holiday').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store');
    if (store.status === 'suspended') throw new BadRequestException('This store is suspended and cannot be edited');

    const next = cleanHolidayInput(body);
    // Switching off clears the return day; the message and the digital choice are kept so the seller does not retype them.
    await storeModel.updateOne({ _id: storeId }, { $set: { holiday: next } });

    const wasOn = holidayActive(store.holiday);
    const isOn = holidayActive(next);
    if (wasOn !== isOn || (isOn && (store.holiday?.message ?? null) !== next.message)) {
      await this.activityLogService.log({
        storeId, category: 'settings', action: isOn ? 'holiday_enabled' : 'holiday_disabled',
        description: isOn
          ? `Holiday mode switched on${next.returnDate ? ` until ${holidayDateLabel(next.returnDate)}` : ''}${next.digitalStillSells ? ' (digital products still sell)' : ' (digital products paused too)'}`
          : 'Holiday mode switched off',
        actorId: sellerId, actorRole: 'seller', targetId: storeId, targetType: 'store',
        metadata: { returnDate: next.returnDate, digitalStillSells: next.digitalStillSells },
      });
    }
    // 'storefront' is public so open buyer pages re-read; 'store' is for the seller's own pages.
    this.realtime?.emit('store', 'storefront');

    return {
      success: true,
      message: isOn ? 'Holiday mode is on' : 'Holiday mode is off',
      data: { enabled: next.enabled, returnDate: next.returnDate ? next.returnDate.toISOString() : null, message: next.message, digitalStillSells: next.digitalStillSells },
    };
  }

  // seller ke saare stores
  async getMyStores(sellerId: string) {
    const { storeModel, sellerModel, productModel, orderModel } =
      this.databaseService.repositories;

    const stores = await storeModel.find({ sellerId, isDelete: false }).lean();

    const seller = await sellerModel.findById(sellerId).select('name email').lean();

    // Products use string storeIds (created via `store._id.toString()`), and
    // sellerOrders.storeId is a string too — match with string ids.
    const storeIds = stores.map((s: any) => s._id.toString());

    // Per-store product counts — one grouped aggregation instead of N counts.
    const productCounts = storeIds.length
      ? await productModel.aggregate([
          { $match: { storeId: { $in: storeIds }, isDelete: false } },
          { $group: { _id: '$storeId', count: { $sum: 1 } } },
        ])
      : [];
    const productCountByStore = new Map<string, number>(
      productCounts.map((r: any) => [r._id, r.count]),
    );

    // Per-store all-time sales — same revenue formula the seller analytics
    // uses (non-cancelled sellerOrders, item totals minus item refunds).
    const salesRows = storeIds.length
      ? await orderModel.aggregate([
          { $match: { isDelete: false } },
          { $unwind: '$sellerOrders' },
          {
            $match: {
              'sellerOrders.storeId': { $in: storeIds },
              'sellerOrders.status': { $ne: 'cancelled' },
            },
          },
          {
            $project: {
              storeId: '$sellerOrders.storeId',
              gross: { $sum: '$sellerOrders.items.totalPrice' },
              refunds: { $sum: '$sellerOrders.items.refundedAmount' },
            },
          },
          {
            $group: {
              _id: '$storeId',
              gross: { $sum: '$gross' },
              refunds: { $sum: '$refunds' },
            },
          },
        ])
      : [];
    const round = (n: number) => Math.round(n * 100) / 100;
    const salesByStore = new Map<string, number>(
      salesRows.map((r: any) => [r._id, round((r.gross ?? 0) - (r.refunds ?? 0))]),
    );

    const data = stores.map((store: any) => {
      const id = store._id.toString();
      return {
        ...store,
        sellerName: seller?.name ?? null,
        sellerEmail: seller?.email ?? null,
        productCount: productCountByStore.get(id) ?? 0,
        totalSalesUSD: salesByStore.get(id) ?? 0,
      };
    });

    // Header strip on the "Your Stores" screen — totals across every store.
    const summary = {
      storeCount: data.length,
      totalProducts: data.reduce((sum, s: any) => sum + s.productCount, 0),
      totalRevenueUSD: round(data.reduce((sum, s: any) => sum + s.totalSalesUSD, 0)),
    };

    return {
      success: true,
      count: data.length,
      summary,
      data,
    };
  }

  // `requestingUserId` is only ever non-null via `OptionalJwtAuthGuard` — this
  // endpoint itself has no mandatory auth (POS pin-login and other
  // shared-device flows fetch a store before any seller session exists), so
  // the seller-only contact/stat fields below must stay opt-in and
  // ownership-checked rather than always included, or they'd leak a seller's
  // email/phone to anyone who knows a storeId.
  async getStoreById(storeId: string, requestingUserId?: string | null) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    });

    if (!store) throw new NotFoundException('Store not found');

    if (!requestingUserId || store.sellerId !== requestingUserId) {
      // Anyone who is not the owner gets ONLY the public storefront shape, and only for a live store. This
      // route is unauthenticated and used to hand back the raw document (plan, aiCredits, rejectionReason,
      // verificationStatus, customDomain, POS registers/shifts, seller id...) for stores in ANY status.
      if (store.status !== 'active') throw new NotFoundException('Store not found');
      const shaped = await this.shapePublicStoreResponse(store.toObject());
      return { ...shaped, data: { ...shaped.data, _id: store._id } };
    }

    const { sellerModel, productModel, orderModel } = this.databaseService.repositories;

    const [seller, productCount, activeProductCount, orderAgg] = await Promise.all([
      sellerModel.findById(store.sellerId).select('name email phone').lean(),
      productModel.countDocuments({ storeId, isDelete: false }),
      productModel.countDocuments({ storeId, isDelete: false, status: 'active', isTest: { $ne: true } }),
      orderModel.aggregate([
        { $match: { isDelete: false } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.storeId': storeId, 'sellerOrders.status': { $ne: 'cancelled' } } },
        // Two-stage project-then-group — same convention as `getMyStores`'
        // `salesRows` aggregation: `$sum` on an array field (`items.totalPrice`)
        // only flattens/sums correctly as a `$project` expression, not as a
        // `$group` accumulator, so gross/refunds must be computed per-document
        // first and then accumulated across documents in a second stage.
        {
          $project: {
            gross: { $sum: '$sellerOrders.items.totalPrice' },
            refunds: { $sum: '$sellerOrders.items.refundedAmount' },
          },
        },
        {
          $group: {
            _id: null,
            orderCount: { $sum: 1 },
            gross: { $sum: '$gross' },
            refunds: { $sum: '$refunds' },
          },
        },
      ]),
    ]);

    const agg = orderAgg[0] as { orderCount?: number; gross?: number; refunds?: number } | undefined;
    const round = (n: number) => Math.round(n * 100) / 100;

    return {
      success: true,
      data: {
        ...store.toObject(),
        sellerName: seller?.name ?? null,
        sellerEmail: seller?.email ?? null,
        sellerPhone: seller?.phone ?? null,
        productCount,
        // Live (buyer-visible) products only: 0 = the store is 'Not visible yet' (hidden from marketplace search, noindex).
        activeProductCount,
        orderCount: agg?.orderCount ?? 0,
        totalSalesUSD: round((agg?.gross ?? 0) - (agg?.refunds ?? 0)),
      },
    };
  }

  // ✅ ab storeId se update hota hai (multiple stores ke liye zaroori)
  // `status` is deliberately never read from `body` here — it's a lifecycle
  // field (active/inactive/suspended) that only admin actions or future
  // recovery flows should be able to change. Accepting it from the request
  // body would let a seller un-suspend their own store (see
  // usersService.deleteSellerAccount, which suspends stores on delete).
  async updateStore(sellerId: string, storeId: string, body: any) {
    const { name, logo, coverImage, description, tagline, contactEmail, contactPhone, sellerType, productTypes, codEnabled, fulfillmentMode } = body;

    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    });

    if (!store) throw new NotFoundException('Store not found');

    if (store.sellerId !== sellerId)
      throw new UnauthorizedException('You are not authorized to edit this store');

    // A suspended store is frozen — the admin action must not be editable around (name, logo, category, domain...).
    if (store.status === 'suspended') throw new BadRequestException('This store is suspended and cannot be edited');

    // Every editable field is text of a sane size (body is untyped: `{}` / arrays used to cast-error into a 500,
    // and nothing bounded lengths or checked that logo/cover were real https URLs).
    const text = (v: unknown, field: string, max: number, { required = false } = {}) => {
      if (typeof v !== 'string' || v.length > max || (required && !v.trim())) {
        throw new BadRequestException(`${field} must be text of at most ${max} characters`);
      }
    };
    const httpsUrl = (v: unknown, field: string) => {
      if (v === null || v === '') return;
      text(v, field, 2048);
      if (!/^https:\/\/[^\s]+$/i.test(v as string)) throw new BadRequestException(`${field} must be an https URL`);
    };
    // Name / tagline / description / phone / e-mail: ONE shared validator (store-page.util), the same one the
    // Customize Store draft uses. New limits only bite when the value CHANGED, so a legacy store (description up to
    // 5000 chars, a free-text phone) can still save its other fields. Cleaned values are what get stored.
    const cleaned: Record<string, string | null> = {};
    if (name !== undefined) cleaned.name = cleanStoreProfileText('name', name, store.name);
    if (description !== undefined) cleaned.description = cleanStoreProfileText('description', description, store.description);
    if (tagline !== undefined) cleaned.tagline = cleanStoreProfileText('tagline', tagline, (store as any).tagline);
    if (contactPhone !== undefined) cleaned.contactPhone = cleanStoreContactPhone(contactPhone, (store as any).contactPhone);
    if (contactEmail !== undefined) cleaned.contactEmail = cleanStoreContactEmail(contactEmail, (store as any).contactEmail);
    if (logo !== undefined) httpsUrl(logo, 'logo');
    if (coverImage !== undefined) httpsUrl(coverImage, 'coverImage');

    if (sellerType && !Object.values(SellerType).includes(sellerType)) {
      throw new BadRequestException('Invalid sellerType');
    }

    const cleanProductTypes = productTypes !== undefined ? cleanStoreProductTypes(productTypes, SELECTABLE_STORE_PRODUCT_TYPES) : undefined;

    const updateData: any = {};

    // Store.slug is the seller's live subdomain/custom-domain identity
    // (hello.edudeen.com) — unlike a Product's slug, breaking it takes
    // down the seller's entire storefront, not just one shared link.
    // Deliberately NOT regenerated when the display name changes any more;
    // it's only ever assigned once, at store creation (see createStore
    // above). A silent regeneration here previously broke a seller's DNS
    // subdomain/custom domain the moment they edited their store name.
    if (cleaned.name && cleaned.name !== store.name) {
      updateData.name = cleaned.name;
    }

    if (logo !== undefined) updateData.logo = logo;
    if (coverImage !== undefined) updateData.coverImage = coverImage;
    if (description !== undefined) updateData.description = cleaned.description;
    if (tagline !== undefined) updateData.tagline = cleaned.tagline;
    if (contactEmail !== undefined) updateData.contactEmail = cleaned.contactEmail;
    if (contactPhone !== undefined) updateData.contactPhone = cleaned.contactPhone;
    if (sellerType !== undefined) updateData.sellerType = sellerType;
    if (codEnabled !== undefined) updateData.codEnabled = cleanCodEnabled(codEnabled);
    // Seller-funded Edudeen Premium member price { enabled, percent 1-70 }; null clears it.
    {
      const pd = cleanStorePremiumDiscount(body.premiumDiscount);
      if (pd !== undefined) updateData.premiumDiscount = pd;
    }
    if (fulfillmentMode !== undefined) {
      if (fulfillmentMode !== 'seller' && fulfillmentMode !== 'platform') {
        throw new BadRequestException("fulfillmentMode must be 'seller' or 'platform'");
      }
      // A seller can only ever choose to ship their own orders. Edudeen-fulfilled ('platform') is granted by
      // an admin (PATCH /api/admin/marketplace/stores/:id/fulfillment-mode) because it makes the platform
      // responsible for delivery and for collecting COD cash. Re-sending the store's current value (a form
      // that submits every field) is not a change and is allowed.
      if (fulfillmentMode === 'platform' && store.fulfillmentMode !== 'platform') {
        throw new BadRequestException(
          'Edudeen-fulfilled shipping can only be enabled by the Edudeen team. Contact support to request it.',
        );
      }
      updateData.fulfillmentMode = fulfillmentMode; // affects NEW orders only (snapshotted per order)
    }

    // Teacher profile shown on the store page and product pages.
    if (body.educatorProfile !== undefined) {
      // Shared with the Customize-store draft (store-page.util). Not sent introVideoUrl = keep the stored video.
      updateData.educatorProfile = cleanEducatorProfile(body.educatorProfile, (store as any).educatorProfile?.introVideoUrl);
    }

    // Seller shipping note + FAQ for the public store page (plain text; platform rules are unaffected).
    if (body.shippingNote !== undefined) updateData.shippingNote = cleanShippingNote(body.shippingNote);
    if (body.faqs !== undefined) updateData.faqs = cleanFaqs(body.faqs);
    if (body.productSeries !== undefined) updateData.productSeries = cleanProductSeries(body.productSeries);

    // Seller-stated return policy (advisory; shown on product pages).
    if (body.returnPolicy !== undefined) {
      const rp = body.returnPolicy;
      if (rp === null) updateData.returnPolicy = null;
      else {
        if (typeof rp !== 'object' || Array.isArray(rp)) throw new BadRequestException('returnPolicy must be an object');
        if (typeof rp.returnsAccepted !== 'boolean') throw new BadRequestException('returnPolicy.returnsAccepted must be true or false');
        const days = rp.windowDays ?? 0;
        if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 90) {
          throw new BadRequestException('returnPolicy.windowDays must be a whole number from 0 to 90');
        }
        if (rp.returnsAccepted && days < 1) throw new BadRequestException('returnPolicy.windowDays must be at least 1 day when returns are accepted');
        if (rp.note !== undefined && rp.note !== null) text(rp.note, 'returnPolicy.note', 300);
        if (rp.digitalNote !== undefined && rp.digitalNote !== null) text(rp.digitalNote, 'returnPolicy.digitalNote', 300);
        updateData.returnPolicy = {
          returnsAccepted: rp.returnsAccepted,
          windowDays: rp.returnsAccepted ? days : 0,
          note: typeof rp.note === 'string' && rp.note.trim() ? rp.note.trim() : null,
          // The older return-policy card never sends digitalNote: keep what is stored unless it is sent.
          digitalNote: rp.digitalNote === undefined
            ? (store as any).returnPolicy?.digitalNote ?? null
            : typeof rp.digitalNote === 'string' && rp.digitalNote.trim() ? rp.digitalNote.trim() : null,
        };
      }
    }

    // Seller-written About text (store About tab).
    if (body.aboutBio !== undefined) {
      if (body.aboutBio === null || body.aboutBio === '') updateData.aboutBio = null;
      else {
        text(body.aboutBio, 'aboutBio', 1500);
        updateData.aboutBio = (body.aboutBio as string).trim() || null;
      }
    }

    // Seller delivery charge + gift wrap charge (store currency).
    const money = (v: unknown, label: string): number => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10_000_000) throw new BadRequestException(`${label} must be a number from 0 to 10,000,000`);
      return Math.round(v * 100) / 100;
    };
    if (body.deliverySettings !== undefined) {
      const ds = body.deliverySettings;
      if (ds === null) updateData.deliverySettings = null;
      else {
        if (typeof ds !== 'object' || Array.isArray(ds)) throw new BadRequestException('deliverySettings must be an object');
        if (typeof ds.enabled !== 'boolean') throw new BadRequestException('deliverySettings.enabled must be true or false');
        updateData.deliverySettings = {
          enabled: ds.enabled,
          fee: money(ds.fee ?? 0, 'Delivery charge'),
          freeOverAmount: ds.freeOverAmount == null || ds.freeOverAmount === '' ? null : money(ds.freeOverAmount, 'Free delivery amount'),
        };
      }
    }
    if (body.deliveryMethod !== undefined) {
      const dm = body.deliveryMethod;
      if (dm === null || dm === '') updateData.deliveryMethod = null;
      else if (typeof dm === 'string' && ['tcs', 'leopards', 'postex', 'auto'].includes(dm) && !courierDeliveryEnabled()) {
        throw new BadRequestException('Courier delivery (TCS, Leopards, PostEx) is coming soon. Choose "I deliver myself" for now.');
      } else if (typeof dm === 'string' && ['self', 'tcs', 'leopards', 'postex', 'auto'].includes(dm)) updateData.deliveryMethod = dm;
      else throw new BadRequestException('deliveryMethod must be self, tcs, leopards, postex, auto or empty');
    }
    if (body.shipFrom !== undefined) updateData.shipFrom = cleanShipFrom(body.shipFrom);
    // Optional transit days per route (display only on the product page; no fee logic).
    if (body.deliveryDays !== undefined) updateData.deliveryDays = cleanDeliveryDays(body.deliveryDays);
    // Dispatch time (working days, Sundays not counted). Only NEW orders use it: each order snapshots its own value.
    let newDispatchDays: number | null = null;
    if (body.dispatchDays !== undefined) {
      const dd = parseDispatchDays(body.dispatchDays);
      if (dd === null || typeof body.dispatchDays !== 'number') throw new BadRequestException('Dispatch time must be a whole number of days from 1 to 7');
      updateData.dispatchDays = dd;
      newDispatchDays = dd;
    }
    if (body.giftWrap !== undefined) {
      const gw = body.giftWrap;
      if (gw === null) updateData.giftWrap = null;
      else {
        if (typeof gw !== 'object' || Array.isArray(gw)) throw new BadRequestException('giftWrap must be an object');
        if (typeof gw.enabled !== 'boolean') throw new BadRequestException('giftWrap.enabled must be true or false');
        updateData.giftWrap = { enabled: gw.enabled, fee: money(gw.fee ?? 0, 'Gift wrap charge') };
      }
    }

    // productTypes change ho to enabledTools bhi refresh
    if (cleanProductTypes !== undefined) {
      updateData.productTypes = cleanProductTypes;
      updateData.enabledTools = resolveTools(cleanProductTypes as any);
    }

    // `categoryIds` (up to MAX_STORE_CATEGORIES) is the field to send; a lone `categoryId` is still
    // accepted from an older caller and normalised into a one-item array.
    const nextCategoryIds: string[] | undefined = body.categoryIds !== undefined
      ? body.categoryIds
      : body.categoryId !== undefined ? (body.categoryId ? [body.categoryId] : []) : undefined;
    if (nextCategoryIds !== undefined) {
      const currentCategoryIds = this.effectiveCategoryIds(store);
      const unchanged = nextCategoryIds.length === currentCategoryIds.length
        && nextCategoryIds.every((id) => currentCategoryIds.includes(id));
      if (!unchanged) {
        if (!Array.isArray(nextCategoryIds) || nextCategoryIds.some((id) => typeof id !== 'string')) {
          throw new BadRequestException('categoryIds must be a list of category ids');
        }
        if (nextCategoryIds.length) await this.assertValidRootCategories(nextCategoryIds);
        // A product's default categoryId comes from the store's category at the moment it was added
        // (see ProductsService.resolveRootCategoryId) — changing the store's categories under existing
        // products would leave them pointing at a set the store no longer advertises.
        const hasProducts = await this.databaseService.repositories.productModel.exists({ storeId, isDelete: false });
        if (hasProducts) {
          throw new BadRequestException('The store\'s categories cannot be changed once the store has products');
        }
        updateData.categoryIds = nextCategoryIds;
        updateData.categoryId = nextCategoryIds[0] ?? null;
      }
    }

    const updated = await this.databaseService.repositories.storeModel.findByIdAndUpdate(
      store._id,
      updateData,
      { returnDocument: 'after' },
    );

    if (newDispatchDays !== null && newDispatchDays !== ((store as any).dispatchDays ?? DISPATCH_DAYS_DEFAULT)) {
      this.activityLogService.log({
        storeId, category: 'orders', action: 'dispatch_days_updated',
        description: `Dispatch time changed from ${(store as any).dispatchDays ?? DISPATCH_DAYS_DEFAULT} to ${newDispatchDays} working day(s)`,
        actorId: sellerId, actorRole: 'seller', targetId: storeId, targetType: 'store',
      });
    }

    return {
      success: true,
      message: 'Store updated successfully',
      data: updated,
    };
  }

  // ── 1. Save builder config ────────────────────────────────────────────────
  async saveBuilderConfig(sellerId: string, body: any) {
    const { storeId, builderConfig, coverImage } = body;

    if (!storeId) throw new BadRequestException('storeId is required');
    if (!builderConfig) throw new BadRequestException('builderConfig is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');
    // Same freeze as updateStore: a suspended store must not be able to keep editing its public storefront.
    if (store.status === 'suspended') throw new BadRequestException('This store is suspended and cannot be edited');

    // Opaque JSON served to every visitor: bound size/depth and reject javascript:/data: links; the cover image
    // gets the same https-only rule as updateStore.
    assertSafePublicJson(builderConfig, 'builderConfig');
    const updateData: any = { builderConfig };
    if (coverImage !== undefined) {
      if (coverImage !== null && (typeof coverImage !== 'string' || coverImage.length > 2048 || !/^https:\/\/\S+$/i.test(coverImage))) {
        throw new BadRequestException('coverImage must be an https URL');
      }
      updateData.coverImage = coverImage;
    }

    const updated = await this.databaseService.repositories.storeModel.findByIdAndUpdate(
      storeId,
      updateData,
      { returnDocument: 'after' },
    );

    return { success: true, message: 'Builder config saved', data: updated };
  }

  // ── 2. Get builder config ─────────────────────────────────────────────────
  async getBuilderConfig(sellerId: string, storeId: string) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    }).lean();
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    return {
      success: true,
      data: {
        builderConfig: store.builderConfig ?? null,
        coverImage: store.coverImage ?? null,
        storeName: store.name,
        description: store.description,
      },
    };
  }

  // ── 3. Public store by slug ───────────────────────────────────────────────
  async getPublicStore(slug: string) {
    if (!slug) throw new BadRequestException('slug is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      slug,
      isDelete: false,
      status: 'active',
    }).lean();
    if (!store) throw new NotFoundException('Store not found');

    return this.shapePublicStoreResponse(store);
  }

  /** Same public shape as `getPublicStore`, resolved by a seller's VERIFIED
   *  custom domain instead of their `edudeen.com` subdomain slug — this is
   *  what lets a request arriving on an arbitrary hostname (once the
   *  platform's edge is actually routing it here — see `verifyCustomDomain`'s
   *  docblock) still load the right store. An unverified domain never
   *  matches, so merely claiming a domain string is never enough to serve
   *  as a live storefront. */
  async getPublicStoreByDomain(host: string) {
    if (!host) throw new BadRequestException('host is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      customDomain: host.trim().toLowerCase(),
      customDomainStatus: 'verified',
      isDelete: false,
      status: 'active',
    }).lean();
    if (!store) throw new NotFoundException('No store is connected to this domain');

    // The plan entitlement was only checked when the domain was SET. A store that has since been downgraded
    // (or dropped its plan) must stop serving on its custom domain.
    const limits = await this.entitlementsService.getLimits(store._id.toString());
    if (!limits.customDomainAllowed) throw new NotFoundException('No store is connected to this domain');

    return this.shapePublicStoreResponse(store);
  }

  private async publicStoreRawStats(storeId: string): Promise<{ products: number; sold: number }> {
    const key = `store:public-stats:${storeId}`;
    try {
      const hit = await this.redisService.get(key);
      if (hit) return JSON.parse(hit);
    } catch { /* optional cache */ }
    const rows: any[] = await this.databaseService.repositories.productModel.aggregate([
      { $match: { storeId, isDelete: false, status: 'active', isTest: { $ne: true } } },
      { $group: { _id: null, products: { $sum: 1 }, sold: { $sum: { $ifNull: ['$purchaseCount', 0] } } } },
    ]);
    const out = { products: rows[0]?.products ?? 0, sold: rows[0]?.sold ?? 0 };
    try { await this.redisService.set(key, JSON.stringify(out), 300); } catch { /* optional cache */ }
    return out;
  }

  private async shapePublicStoreResponse(store: any) {
    // ONE grouped read (published products + units sold), cached 5 min; replaces the old exists() probe.
    const rawStats = await this.publicStoreRawStats(String(store._id));
    const hasActiveProducts = rawStats.products > 0;
    const campaigns = await this.marketingService.getActiveCampaignsForStore(store._id.toString());
    const primaryCampaign = pickPrimaryCampaignForBadge(campaigns);

    const bar = store.announcementBar;
    const now = Date.now();
    const announcementActive = !!bar?.isActive
      && (!bar.startAt || new Date(bar.startAt).getTime() <= now)
      && (!bar.endAt || new Date(bar.endAt).getTime() >= now);

    return {
      success: true,
      data: {
        storeId: store._id,
        sellerId: store.sellerId,
        name: store.name,
        slug: store.slug,
        logo: store.logo,
        coverImage: store.coverImage ?? null,
        description: store.description,
        tagline: store.tagline ?? null,
        contactEmail: store.contactEmail ?? null,
        // contactPhone is private (owner settings + the buyer's own order invoice only): never in the public storefront shape.
        // Deprecated — always categoryIds[0], kept for an older frontend build.
        categoryId: store.categoryId ?? null,
        categoryIds: this.effectiveCategoryIds(store),
        // false = no live product yet: the storefront page sets noindex (the store is also left out of marketplace store search + sitemap).
        hasActiveProducts,
        followersCount: store.followersCount ?? 0,
        averageRating: store.averageRating ?? 0,
        reviewCount: store.reviewCount ?? 0,
        builderConfig: store.builderConfig ?? null,
        // Every product in this storefront is priced in this same currency
        // (locked per store, stamped onto every variant at creation) — the
        // frontend uses this to convert every listed price into the
        // buyer's own chosen display currency.
        baseCurrency: store.baseCurrency ?? 'PKR',
        sellerType: store.sellerType ?? null,
        badges: store.badges ?? [],
        // Set by KycService when the owner's identity verification is approved.
        sellerVerified: (store.badges ?? []).includes('verified'),
        educatorProfile: store.educatorProfile ?? null,
        gradesServed: store.gradesServed ?? [],
        subjects: store.subjects ?? [],
        teachingLanguages: store.teachingLanguages ?? [],
        returnPolicy: store.returnPolicy ?? null,
        shippingNote: store.shippingNote ?? null,
        faqs: store.faqs ?? [],
        // Only enabled / returnDate / message / digitalStillSells, and only while a holiday is in force.
        holiday: publicHoliday(store),
        responseStats: store.responseStats?.medianReplyMinutes != null && store.responseStats.sampleSize >= TRUST_MIN_SAMPLES
          ? { medianReplyMinutes: store.responseStats.medianReplyMinutes, sampleSize: store.responseStats.sampleSize }
          : null,
        // Cached by the hourly ResponseStatsService job; pct is null below the minimum sample (UI says "Not enough data").
        trust: publicTrust(store),
        aboutBio: store.aboutBio ?? null,
        // Public numbers only: products when >= 1, sold when >= 10 (null = hide). No revenue, no buyer data.
        stats: shapePublicStoreStats(rawStats.products, rawStats.sold),
        createdAt: store.createdAt,
        announcementBar: announcementActive ? { message: bar.message, type: bar.type, ctaLabel: bar.ctaLabel, ctaLink: bar.ctaLink } : null,
        activeCampaign: primaryCampaign ? {
          campaignId: primaryCampaign.campaignId,
          name: primaryCampaign.name,
          discountType: primaryCampaign.discountType,
          discountValue: primaryCampaign.discountValue,
          currency: primaryCampaign.currency,
          endDate: primaryCampaign.endDate,
        } : null,
      },
    };
  }

  private shapeStoreListItem(
    store: any,
    productCount: number | null = null,
    activeCampaign: ReturnType<typeof pickPrimaryCampaignForBadge> = null,
  ): any {
    return {
      storeId: store._id,
      name: store.name,
      slug: store.slug,
      logo: store.logo ?? null,
      coverImage: store.coverImage ?? null,
      description: store.description ?? null,
      categoryId: store.categoryId ?? null,
      categoryIds: this.effectiveCategoryIds(store),
      followersCount: store.followersCount ?? 0,
      averageRating: store.averageRating ?? 0,
      reviewCount: store.reviewCount ?? 0,
      sellerType: store.sellerType ?? null,
      badges: store.badges ?? [],
      ...(productCount !== null ? { productCount } : {}),
      activeCampaign: activeCampaign ? {
        campaignId: activeCampaign.campaignId,
        name: activeCampaign.name,
        discountType: activeCampaign.discountType,
        discountValue: activeCampaign.discountValue,
        currency: activeCampaign.currency,
        endDate: activeCampaign.endDate,
      } : null,
    };
  }

  // ── 3b. Public stores — browse / search ───────────────────────────────────
  // Backs both the buyer "Stores" browse screen and `api/search/stores`
  // (SearchService.searchStores delegates straight into this).
  async listPublicStores(query: any, viewerId?: string | null) {
    const { storeModel, productModel } = this.databaseService.repositories;

    const page = Math.max(1, clampInt(query.page, 1, 1, 100000));
    const limit = Math.min(50, clampInt(query.limit, 20, 1, 100));
    const skip = (page - 1) * limit;

    const filter: any = { status: 'active', isDelete: false };
    // A signed-in buyer does not see stores of sellers they blocked.
    const blockedSellers = await blockedIdsFor(this.databaseService, viewerId);
    if (blockedSellers.length) filter.sellerId = { $nin: blockedSellers };
    // A store with no live product is 'Not visible yet': it stays out of marketplace store search.
    filter._id = { $in: await productModel.distinct('storeId', { isDelete: false, status: 'active', isTest: { $ne: true } }) };
    // $or matches a migrated store (categoryIds contains it) and a not-yet-migrated one (only the legacy
    // scalar field is set) — see migrate-backfill-store-category-ids.ts.
    if (query.categoryId && query.categoryId !== 'all') {
      filter.$or = [{ categoryIds: query.categoryId }, { categoryId: query.categoryId }];
    }

    const term = (query.q || '').trim();
    if (term) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.name = new RegExp(escaped, 'i');
    }

    const sortMap: Record<string, any> = {
      rating: { averageRating: -1, reviewCount: -1 },
      followers: { followersCount: -1 },
      newest: { createdAt: -1 },
    };
    const sort = sortMap[query.sort] ?? sortMap.followers;

    const total = await storeModel.countDocuments(filter);
    const stores = await storeModel.find(filter).sort(sort).skip(skip).limit(limit).lean();

    const storeIds = stores.map((s: any) => s._id.toString());
    const productCounts = storeIds.length
      ? await productModel.aggregate([
          { $match: { storeId: { $in: storeIds }, isDelete: false, status: 'active', isTest: { $ne: true } } },
          { $group: { _id: '$storeId', count: { $sum: 1 } } },
        ])
      : [];
    const productCountByStore = new Map<string, number>(productCounts.map((r: any) => [r._id, r.count]));
    const campaignsByStore = await this.marketingService.getActiveCampaignsForStores(storeIds);

    return {
      success: true,
      data: {
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        stores: stores.map((s: any) =>
          this.shapeStoreListItem(
            s,
            productCountByStore.get(s._id.toString()) ?? 0,
            pickPrimaryCampaignForBadge(campaignsByStore.get(s._id.toString()) ?? []),
          ),
        ),
      },
    };
  }

  // ── 3c. Top stores — cached for the home-screen row ───────────────────────
  async getTopStores(limit: number) {
    const cacheKey = `top-stores:v6:${limit}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      return { success: true, data: { stores: JSON.parse(cached) } };
    }

    const { storeModel, categoryModel } = this.databaseService.repositories;
    const scored = await this.scoreFeaturedCandidates(
      await storeModel.find(featuredStoreFilter()).sort({ averageRating: -1, followersCount: -1 }).limit(300).lean(),
    );
    const stores = selectFeatured(scored, limit);
    const storeIds = stores.map((r) => r.storeId);
    const campaignsByStore = await this.marketingService.getActiveCampaignsForStores(storeIds);

    const catIds = [...new Set(stores.flatMap((r) => r.categoryIds ?? []))];
    const cats = catIds.length ? await categoryModel.find({ _id: { $in: catIds } }).select('name').lean() : [];
    const catName = new Map<string, string>(cats.map((c: any) => [String(c._id), c.name]));

    const shaped = stores.map((r) => ({
      ...this.shapeStoreListItem(r.store, r.publishedProducts, pickPrimaryCampaignForBadge(campaignsByStore.get(r.storeId) ?? [])),
      topProducts: r.topProducts,
      soldCount: r.soldCount,
      // Deprecated — the first category's name, kept for an older frontend build.
      categoryName: r.categoryIds[0] ? catName.get(r.categoryIds[0]) ?? null : null,
      categoryNames: r.categoryIds.map((id: string) => catName.get(id)).filter(Boolean),
      featuredRank: r.featuredRank ?? null,
    }));
    await this.redisService.set(cacheKey, JSON.stringify(shaped), 600);

    return { success: true, data: { stores: shaped } };
  }

  /** Per-store signals (published products, sales, newest activity, best-selling covers) + featuredScore. Shared with the admin list. */
  async scoreFeaturedCandidates(candidates: any[]) {
    const { productModel } = this.databaseService.repositories;
    const ids = candidates.map((s: any) => String(s._id));
    const rows: any[] = ids.length
      ? await productModel.aggregate([
          { $match: { storeId: { $in: ids }, isDelete: false, status: 'active', isTest: { $ne: true } } },
          { $sort: { purchaseCount: -1, _id: -1 } },
          {
            $group: {
              _id: '$storeId',
              count: { $sum: 1 },
              sold: { $sum: { $ifNull: ['$purchaseCount', 0] } },
              last: { $max: '$createdAt' },
              tops: { $push: { $cond: [{ $gt: [{ $size: { $ifNull: ['$images', []] } }, 0] }, { id: { $toString: '$_id' }, name: '$name', image: { $arrayElemAt: ['$images', 0] }, coverStyle: '$coverStyle', imageFit: '$imageFit' }, '$$REMOVE'] } },
            },
          },
          { $project: { count: 1, sold: 1, last: 1, tops: { $slice: ['$tops', 3] } } },
        ])
      : [];
    const byStore = new Map<string, any>(rows.map((r) => [String(r._id), r]));
    return candidates.map((s: any) => {
      const storeId = String(s._id);
      const r = byStore.get(storeId);
      const signals = {
        averageRating: s.averageRating, reviewCount: s.reviewCount, followersCount: s.followersCount,
        logo: s.logo, coverImage: s.coverImage, description: s.description, categoryIds: this.effectiveCategoryIds(s).map(String),
        featuredRank: typeof s.featuredRank === 'number' ? s.featuredRank : null,
        publishedProducts: r?.count ?? 0, soldCount: r?.sold ?? 0,
        lastActivityAt: r?.last ? new Date(r.last).getTime() : null,
      };
      return {
        ...signals, store: s, storeId, score: featuredScore(signals),
        topProducts: (r?.tops ?? []) as Array<{ id: string; name: string; image: string; coverStyle: string | null; imageFit?: string | null }>,
      };
    });
  }

  // ── 3d. Platform-wide stats — homepage stat strip (real numbers, cached) ──
  async getPlatformStats() {
    const cacheKey = 'platform-stats:v2';
    const cached = await this.redisService.get(cacheKey);
    if (cached) return { success: true, data: JSON.parse(cached) };

    const { sellerModel, storeModel, userModel, orderModel, ratingModel, productModel } = this.databaseService.repositories;

    const [storesCount, sellersCount, buyersCount, gmvAgg, ratingAgg, productsCount] = await Promise.all([
      storeModel.countDocuments({ isDelete: false, status: 'active' }),
      sellerModel.countDocuments({ isDelete: false, status: 'active' }),
      userModel.countDocuments({ isDelete: false }),
      orderModel.aggregate([
        { $match: { isPaid: true } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
      ratingModel.aggregate([
        { $match: { isDelete: false, rating: { $ne: null } } },
        { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
      ]),
      // Published, non-test listings only (the homepage stats thresholds read this).
      productModel.countDocuments({ status: 'active', isDelete: false, isTest: { $ne: true } }),
    ]);

    const data = {
      storesCount,
      sellersCount,
      buyersCount,
      productsCount,
      gmv: gmvAgg[0]?.total ?? 0,
      avgRating: ratingAgg[0]?.avg ?? 0,
      ratingCount: ratingAgg[0]?.count ?? 0,
    };

    await this.redisService.set(cacheKey, JSON.stringify(data), 600);
    return { success: true, data };
  }

  // ── 4. Public store products ──────────────────────────────────────────────
  async getPublicStoreProducts(storeId: string, query: any, customerId?: string | null) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
      status: 'active',
    }).lean();
    if (!store) throw new NotFoundException('Store not found');
    if (customerId && (await blockedIdsFor(this.databaseService, customerId)).includes(String((store as any).sellerId))) {
      throw new NotFoundException('Store not found');
    }

    // Bounded, and coerced from untrusted query values: limit was uncapped (?limit=100000 dumped the whole
    // catalog with a variant query per page), page could be negative (Mongo error) or huge (skip overflow),
    // and `?type[$ne]=x` style objects flowed straight into the filter.
    const page  = clampInt(query.page, 1, 1, 1000);
    const limit = clampInt(query.limit, 12, 1, 100);
    const skip  = (page - 1) * limit;
    const cp = parseCatalogParams(query, (m) => new BadRequestException(m), (v) => isValidObjectId(v));

    const qType = queryString(query.type);
    const qCategory = queryString(query.categoryId);
    const qTag = queryString(query.tag);
    const qCollection = queryString(query.collectionId);
    const qSort = cp.sort;

    const filter: any = { storeId, isDelete: false, status: 'active', isTest: { $ne: true } };
    if (qType && qType !== 'all') filter.type = qType;
    // Buyer-facing kind filter: physical | digital (downloads only) | course.
    const qKind = queryString(query.kind);
    if (qKind === 'physical') filter.type = 'physical';
    else if (qKind === 'digital') { filter.type = 'digital'; filter.deliveryFormat = { $ne: 'course' }; }
    else if (qKind === 'course') filter.deliveryFormat = 'course';
    // A store can sell across more than one main category (up to MAX_STORE_CATEGORIES), so a product's
    // `categoryId` is no longer always the same single value across the whole store — matching only
    // `subCategoryId` would silently miss anything filed directly at a root level. This param is still
    // named `categoryId` everywhere it's set (section settings, nav links, this query string) since a
    // seller only ever picks from the store's own categories/subcategories, but it must match a
    // product's OWN categoryId OR subCategoryId to catch both cases.
    if (qCategory && qCategory !== 'all') {
      if (isValidObjectId(qCategory)) {
        // A category chip also covers everything filed under its deeper sub-categories.
        const ids = await getDescendantIds(this.databaseService.repositories.categoryModel, qCategory);
        filter.$or = [{ categoryId: { $in: ids } }, { subCategoryId: { $in: ids } }];
      } else {
        filter.subCategoryId = qCategory;
      }
    }
    if (qTag && qTag !== 'all') filter.tags = qTag;
    // In-store search (`q`, or the older `search`): escaped, case-insensitive, any script (Urdu titles included).
    if (cp.q) filter.name = { $regex: escapeRegex(cp.q), $options: 'i' };
    let collectionOrder: string[] | null = null;
    const andClauses: any[] = [];
    if (cp.classClause) andClauses.push(cp.classClause);
    // Subject = a category/sub-category of this store's products, with everything filed under it.
    if (cp.subject) {
      andClauses.push({ subCategoryId: { $in: await getDescendantIds(this.databaseService.repositories.categoryModel, cp.subject) } });
    }
    if (andClauses.length) filter.$and = andClauses;
    // Collection membership — resolved via CollectionsService (manual: the
    // seller's own ordered pick; automatic: category/tag rule, evaluated
    // fresh) so this endpoint's existing variant/seller/campaign-pricing
    // shaping pipeline is reused as-is rather than duplicated inside the
    // collections module.
    if (qCollection && qCollection !== 'all') {
      const resolved = await this.collectionsService.resolveForStore(storeId, qCollection);
      const ids = resolved.ids;
      filter._id = { $in: ids.length ? ids : ['__none__'] };
      // The seller chose a sort for this collection and the buyer did not pick one: keep the collection's order.
      if (resolved.useOrder && !queryString(query.sort)) collectionOrder = ids;
    }
    // Same real "on sale" definition the product card's own discount badge
    // already uses (compareAtPrice > price). compareAtPrice/price live on
    // ProductVariant, not Product, so this resolves the matching product ids
    // up front (before pagination) rather than post-filtering the page —
    // otherwise `total`/skip/limit would silently disagree with what's
    // actually returned.
    if (query.onSale === true || query.onSale === 'true') {
      const storeProductIds = (
        await this.databaseService.repositories.productModel.find({ storeId, isDelete: false, status: 'active', isTest: { $ne: true } }).select('_id').lean()
      ).map((p: any) => p._id.toString());
      const onSaleVariants = await this.databaseService.repositories.productVariantModel
        .find({ productId: { $in: storeProductIds }, status: 'active', isDelete: false, $expr: { $gt: ['$compareAtPrice', '$price'] } })
        .select('productId')
        .lean();
      const onSaleIds = [...new Set(onSaleVariants.map((v: any) => v.productId))];
      const already: string[] | undefined = filter._id?.$in;
      filter._id = { $in: already ? already.filter((id: string) => onSaleIds.includes(id)) : (onSaleIds.length ? onSaleIds : ['__none__']) };
    }

    // Price lives on variants (never on Product), so a price range / price sort works on each product's
    // CHEAPEST active variant, in the store's own currency (the price the card shows before any sale).
    const priceSort = qSort === 'price_asc' || qSort === 'price_desc';
    let total: number;
    let products: any[];
    const { productModel, productVariantModel } = this.databaseService.repositories;
    if (collectionOrder && cp.min === undefined && cp.max === undefined) {
      // Collection order: filter the ordered ids by the other filters, then page — same ids as the count/preview.
      const kept = new Set((await productModel.find(filter).select('_id').lean()).map((p: any) => String(p._id)));
      const ordered = collectionOrder.filter((id) => kept.has(id));
      total = ordered.length;
      const pageIds = ordered.slice(skip, skip + limit);
      const docs = pageIds.length ? await productModel.find({ _id: { $in: pageIds } }).lean() : [];
      const byId = new Map(docs.map((d: any) => [String(d._id), d]));
      products = pageIds.map((id) => byId.get(id)).filter(Boolean);
    } else if (cp.min !== undefined || cp.max !== undefined || priceSort) {
      const ids = (await productModel.find(filter).select('_id').lean()).map((p: any) => String(p._id));
      const rows: { _id: string; min: number }[] = ids.length
        ? await productVariantModel.aggregate([
            { $match: { productId: { $in: ids }, status: 'active', isDelete: false } },
            { $group: { _id: '$productId', min: { $min: '$price' } } },
          ])
        : [];
      const list = rows.filter((r) => (cp.min === undefined || r.min >= cp.min) && (cp.max === undefined || r.min <= cp.max));
      if (priceSort) {
        list.sort((a, b) => (qSort === 'price_asc' ? a.min - b.min : b.min - a.min) || (a._id < b._id ? -1 : 1));
        total = list.length;
        const pageIds = list.slice(skip, skip + limit).map((r) => r._id);
        const docs = pageIds.length ? await productModel.find({ _id: { $in: pageIds } }).lean() : [];
        const byId = new Map(docs.map((d: any) => [String(d._id), d]));
        products = pageIds.map((id) => byId.get(id)).filter(Boolean);
      } else {
        // A price range only narrows the set; ordering/paging stay on the plain path below.
        filter._id = { $in: list.length ? list.map((r) => r._id) : ['__none__'] };
        const sort = qSort === 'best_rated' ? { averageRating: -1, createdAt: -1 } : { createdAt: -1 };
        [total, products] = await Promise.all([
          productModel.countDocuments(filter),
          productModel.find(filter).sort(sort as any).skip(skip).limit(limit).lean(),
        ]);
      }
    } else {
      const sort = qSort === 'best_rated' ? { averageRating: -1, createdAt: -1 } : { createdAt: -1 };
      [total, products] = await Promise.all([
        productModel.countDocuments(filter),
        productModel.find(filter).sort(sort as any).skip(skip).limit(limit).lean(),
      ]);
    }

    // Cheapest active variant per product — powers the card price and, when
    // the buyer has an active subscription to this store, the member price.
    // Variants, the seller badge and the store's running campaigns are independent: fetched together (one round trip).
    const productIds = products.map((p: any) => p._id.toString());
    const [variants, seller, storeCampaigns] = await Promise.all([
      this.databaseService.repositories.productVariantModel.find({
        productId: { $in: productIds }, status: 'active', isDelete: false,
      }).sort({ price: 1 }).lean(),
      // Every product on this page belongs to the same store/seller — one lookup, not per-product. Same
      // `sellerName`/`sellerVerified` fields the generic `ProductCard` (app) reads on every other listing endpoint.
      this.databaseService.repositories.sellerModel.findById(store.sellerId).select('name isVerified').lean(),
      // Same active-campaign resolution checkout pricing uses, once for the page.
      this.marketingService.getActiveCampaignsForStore(storeId),
    ]);
    const cheapestByProduct = new Map<string, any>();
    // Every active variant per product — the shared `variants[]` shape every
    // other listing endpoint returns (getProductsByCategoryId, search,
    // getShapedProductsByIds). `ProductModel`/`ProductCard` on the app side
    // derive price/currency/discount from THIS array, not from the flat
    // `defaultVariantPrice`/`compareAtPrice` fields below — omitting it here
    // silently rendered every storefront product card as "PKR 0".
    const variantsByProduct = new Map<string, any[]>();
    for (const v of variants) {
      if (!cheapestByProduct.has(v.productId)) cheapestByProduct.set(v.productId, v);
      if (!variantsByProduct.has(v.productId)) variantsByProduct.set(v.productId, []);
      variantsByProduct.get(v.productId)!.push(v);
    }

    // Strict per-product participation (marketing/campaign-eligibility.util.ts): only products ticked for the campaign
    // carry it, priced from the LIST price (owner rule R1) per variant.
    const enrichedProducts = products.map((p: any) => {
      const variant = cheapestByProduct.get(p._id.toString());
      const productCampaigns = campaignsForProduct(storeCampaigns, p.campaignIds ?? []);
      const applied = applyCampaignsToVariants(productCampaigns, variantsByProduct.get(p._id.toString()) ?? []);
      const primaryCampaign = applied.primary
        ?? pickPrimaryCampaignForBadge(productCampaigns.filter((c) => c.discountType == null || c.discountValue == null));
      const activeCampaignBadge = primaryCampaign ? {
        campaignId: primaryCampaign.campaignId,
        name: primaryCampaign.name,
        discountType: primaryCampaign.discountType,
        discountValue: primaryCampaign.discountValue,
        currency: primaryCampaign.currency,
        endDate: primaryCampaign.endDate,
      } : null;
      // While the campaign's sale runs on a variant, the seller's own markdown is hidden (applyCampaignsToVariants).
      const hideMarkdown = applied.primary != null;
      const productVariants = applied.variants;
      const { campaignIds: _own, ...pubProduct } = p;
      const base: any = {
        ...pubProduct,
        variants:            productVariants,
        sellerName:          seller ? seller.name : null,
        storeName:           (store as any).name ?? null,
        sellerVerified:      seller ? !!seller.isVerified : false,
        defaultVariantPrice: variant?.price ?? null,
        variantId:           variant?._id ?? null,
        stock:               variant?.stock ?? null,
        compareAtPrice:      hideMarkdown ? null : (variant?.compareAtPrice ?? null),
        activeCampaign:      activeCampaignBadge,
        ...(applied.appliedPrice != null ? { campaignPrice: applied.appliedPrice } : {}),
      };
      return sanitizeDigitalForPublicView(base);
    });

    return {
      success: true,
      data: {
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        products: enrichedProducts,
      },
    };
  }

  // ── 5. Public store filters (tags) ───────────────────────────────────────
  async getPublicStoreFilters(storeId: string) {
    // Same 600s Redis TTL convention as getTopStores/getPlatformStats — a
    // store's tag/category facets change only as often as products are
    // added/edited, so a request-per-page-view cost here is pure waste.
    if (typeof storeId !== 'string' || !isValidObjectId(storeId)) throw new NotFoundException('Store not found');
    const liveStore = await this.databaseService.repositories.storeModel.exists({ _id: storeId, isDelete: false, status: 'active' });
    if (!liveStore) throw new NotFoundException('Store not found');
    const cacheKey = `store-filters:v1:${storeId}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) return { success: true, data: JSON.parse(cached) };

    const { productModel, categoryModel } = this.databaseService.repositories;
    const tags: string[] = await productModel.distinct('tags', {
      storeId,
      isDelete: false,
      status: 'active',
      isTest: { $ne: true },
    });

    // Which subcategories this store's own active catalog actually uses —
    // powers both `featured_category_grid` and a "shop by category" facet
    // on the new /category browse route (Store Builder plan, Phase 11).
    // Deliberately NOT admin-root categories (a store only ever belongs to
    // one root — see assertValidRootCategory — so faceting by root would
    // always return exactly one, useless, entry).
    const categoryAgg = await productModel.aggregate([
      { $match: { storeId, isDelete: false, status: 'active', isTest: { $ne: true }, subCategoryId: { $ne: null } } },
      { $group: { _id: '$subCategoryId', count: { $sum: 1 } } },
    ]);
    const categoryIds = categoryAgg.map((c) => c._id).filter(Boolean);
    const categories = categoryIds.length
      ? await categoryModel.find({ _id: { $in: categoryIds }, isDelete: false }).select('name slug').lean()
      : [];
    const countById = new Map(categoryAgg.map((c) => [c._id, c.count]));
    const categoryFacets = categories
      .map((c: any) => ({ id: String(c._id), name: c.name, slug: c.slug, count: countById.get(String(c._id)) ?? 0 }))
      .sort((a, b) => b.count - a.count);

    const data = { tags: tags.filter(Boolean).sort(), categories: categoryFacets };
    await this.redisService.set(cacheKey, JSON.stringify(data), 600);
    return { success: true, data };
  }

  // ── 5b. Public catalog facets (class / subject / price / kind / collections) ─
  // Only options this store's own live catalog has. One $facet over products + one variant aggregation,
  // cached 60 s (the same numbers feed the filter UI and, later, the collections picker).
  async getCatalogFacets(storeId: string) {
    if (typeof storeId !== 'string' || !isValidObjectId(storeId)) throw new NotFoundException('Store not found');
    const { storeModel, productModel, productVariantModel, categoryModel } = this.databaseService.repositories;
    const store: any = await storeModel.findOne({ _id: storeId, isDelete: false, status: 'active' }).select('baseCurrency').lean();
    if (!store) throw new NotFoundException('Store not found');
    const cacheKey = `store-catalog-facets:v1:${storeId}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) return { success: true, data: JSON.parse(cached) };

    const base = { storeId, isDelete: false, status: 'active', isTest: { $ne: true } };
    const [agg] = await productModel.aggregate([
      { $match: base },
      { $facet: {
        classes: [{ $group: { _id: { classFrom: '$classFrom', classTo: '$classTo', educationLevel: '$educationLevel', normalizedCustomLevel: '$normalizedCustomLevel' }, count: { $sum: 1 } } }],
        subjects: [{ $match: { subCategoryId: { $ne: null } } }, { $group: { _id: '$subCategoryId', count: { $sum: 1 } } }],
        kinds: [{ $group: { _id: { type: '$type', deliveryFormat: '$deliveryFormat' }, count: { $sum: 1 } } }],
        ids: [{ $project: { _id: 1 } }],
      } },
    ]);
    const ids: string[] = (agg?.ids ?? []).map((d: any) => String(d._id));
    const idSet = new Set(ids);

    const kinds = { physical: 0, digital: 0, course: 0 };
    for (const k of agg?.kinds ?? []) {
      if (k._id?.deliveryFormat === 'course') kinds.course += k.count;
      else if (k._id?.type === 'physical') kinds.physical += k.count;
      else if (k._id?.type === 'digital') kinds.digital += k.count;
    }

    const subjectRows: { _id: string; count: number }[] = agg?.subjects ?? [];
    const cats: any[] = subjectRows.length
      ? await categoryModel.find({ _id: { $in: subjectRows.map((s) => s._id) }, isDelete: false }).select('name slug').lean()
      : [];
    const catById = new Map(cats.map((c) => [String(c._id), c]));
    const subjects = subjectRows
      .filter((s) => catById.has(String(s._id)))
      .map((s) => ({ id: String(s._id), name: catById.get(String(s._id)).name, slug: catById.get(String(s._id)).slug, count: s.count }))
      .sort((a, b) => b.count - a.count);

    const priceRows: { _id: null; min: number; max: number }[] = ids.length
      ? await productVariantModel.aggregate([
          { $match: { productId: { $in: ids }, status: 'active', isDelete: false } },
          { $group: { _id: '$productId', p: { $min: '$price' } } },
          { $group: { _id: null, min: { $min: '$p' }, max: { $max: '$p' } } },
        ])
      : [];
    const price = priceRows[0] ? { min: priceRows[0].min, max: priceRows[0].max, currency: store.baseCurrency ?? null } : null;

    const colList = ((await this.collectionsService.listPublic(storeId)).data as any[]).slice(0, 20);
    const collections = (await Promise.all(colList.map(async (c) => {
      const members = await this.collectionsService.resolveProductIds(storeId, String(c._id));
      return { id: String(c._id), name: c.name, nameUr: c.nameUr ?? null, slug: c.slug, count: members.filter((id) => idSet.has(id)).length };
    }))).filter((c) => c.count > 0);

    const data = { total: ids.length, classes: classFacetCounts(agg?.classes ?? []), subjects, kinds, price, collections };
    await this.redisService.set(cacheKey, JSON.stringify(data), 60);
    return { success: true, data };
  }

  // ── 6. Follow / Unfollow store ────────────────────────────────────────────
  async followStore(userId: string, storeId: string) {
    if (!storeId || !isValidObjectId(storeId)) throw new BadRequestException('storeId is required');

    // Only live stores can be followed (pending/suspended stores used to collect followers).
    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
      status: 'active',
    });
    if (!store) throw new NotFoundException('Store not found');

    const { storeFollowerModel, storeModel } = this.databaseService.repositories;

    // Unfollow: decrement ONLY if this call actually removed the row, so two concurrent unfollows
    // can't both decrement (followersCount used to be able to go negative).
    const removed = await storeFollowerModel.deleteOne({ userId, storeId });
    if (removed.deletedCount === 1) {
      await storeModel.findByIdAndUpdate(storeId, { $inc: { followersCount: -1 } });
      return { success: true, message: 'Unfollowed', data: { following: false } };
    }

    // Follow: the unique index makes a concurrent double-tap fail on one side; treat that as "already following".
    try {
      await storeFollowerModel.create({ userId, storeId });
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) return { success: true, message: 'Following', data: { following: true } };
      throw err;
    }
    await storeModel.findByIdAndUpdate(storeId, { $inc: { followersCount: 1 } });

    this.notificationsService.notify({
      recipientId: store.sellerId,
      recipientRole: 'seller',
      type: NOTIFICATION_TYPES.NEW_FOLLOWER,
      title: 'New follower',
      body: `Someone just started following ${store.name}.`,
      data: { storeId },
    }).catch(() => {});

    return { success: true, message: 'Following', data: { following: true } };
  }

  // ── 6. Get follow status ──────────────────────────────────────────────────
  async getFollowStatus(userId: string, storeId: string) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const existing = await this.databaseService.repositories.storeFollowerModel.findOne({
      userId,
      storeId,
    }).lean();

    return {
      success: true,
      data: { following: !!existing },
    };
  }
}
