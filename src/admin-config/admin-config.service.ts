/* eslint-disable prettier/prettier */
import { auditDiff } from './config-audit.util';
import { JwtService } from '@nestjs/jwt';
import { blockingScope, maintenanceState, normalizeMaintenance, type MaintenanceSettings } from './maintenance.util';
import { UpdateMaintenanceDto } from './dto/update-maintenance.dto';
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { DatabaseService } from '../database/databaseservice';
import { isPublicStoreUrl, publicHomeContent, sanitizeHomeContact, sanitizeHomeUrdu, sanitizeStatsThresholds } from './home-content.util';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { UpdateFeatureFlagsDto } from './dto/update-feature-flags.dto';
import { UpdateAiConfigDto } from './dto/update-ai-config.dto';
import { UpdateEmailConfigDto } from './dto/update-email-config.dto';
import { UpdatePlacementLimitsDto } from './dto/update-placement-limits.dto';
import { UpdatePromotionPricingDto } from './dto/update-promotion-pricing.dto';
import { PlacementLimitKey } from '../common/promotion-placements.const';
import { UpdatePayoutConfigDto } from './dto/update-payout-config.dto';
import { UpdateManualPaymentConfigDto } from './dto/update-manual-payment-config.dto';
import { UpdateFxConfigDto } from './dto/update-fx-config.dto';
import { UpdateSocialLinksDto } from './dto/update-social-links.dto';
import { UpdatePlatformFeesDto } from './dto/update-platform-fees.dto';
import { UpdateCodConfigDto } from './dto/update-cod-config.dto';
import { SOCIAL_LINK_KEYS } from './schemas/platform-config.schema';
import { sanitizeSellerPage } from './seller-page.util';
import { effectiveChatbot, sanitizeChatbot } from '../chatbot/chatbot.config';
import { configuredHostedProviderIds } from '../payment/providers/hosted-providers.registry';
import { isStripeCheckoutEnabled } from '../payment/stripe-checkout.flag';

const PUBLIC_CONFIG_KEY = 'platform-config:public:v1';
const PUBLIC_CONFIG_TTL_S = 30;

export type FeatureFlagKey =
  | 'aiStudio' | 'marketplace' | 'digitalUploads' | 'affiliateProgram'
  | 'giftCards' | 'posMode' | 'storeBuilder' | 'bulkProductImport' | 'promotions'
  | 'storefrontBlog';

interface AuditMeta {
  adminId: string;
  ip?: string;
  userAgent?: string;
}

// Singleton settings document — always the same (only) row in the collection,
// fetched/created lazily via upsert so there's no separate "seed" step.
@Injectable()
export class AdminConfigService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get model() {
    return this.databaseService.repositories.platformConfigModel;
  }

  // FeatureFlagGuard and the maintenance-mode middleware both call this on
  // (almost) every request — a short in-memory cache avoids a DB round trip
  // per request while still picking up an admin's change within a few
  // seconds. Invalidated eagerly on every write below anyway.
  private cached: { config: any; expiresAt: number } | null = null;
  private readonly CACHE_TTL_MS = 5000;

  private async getRawConfig() {
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.config;
    const config = await this.model.findOneAndUpdate({}, {}, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.cached = { config, expiresAt: Date.now() + this.CACHE_TTL_MS };
    return config;
  }

  private invalidateCache() {
    this.cached = null;
    // The shared (all-instances) public copy goes too, so an admin edit shows on the next read.
    void this.redis?.del(PUBLIC_CONFIG_KEY).catch(() => undefined);
  }

  async getConfig() {
    const config = await this.getRawConfig();
    return { success: true, data: config };
  }

  /** Used by FeatureFlagGuard — true unless an admin has explicitly turned this flag off. */
  async isFeatureEnabled(flag: FeatureFlagKey): Promise<boolean> {
    const config = await this.getRawConfig();
    return config.featureFlags?.[flag] !== false;
  }

  /** True while maintenance is actually blocking something (armed and past its start time). */
  async isMaintenanceMode(): Promise<boolean> {
    return maintenanceState(await this.getMaintenance()) === 'active';
  }

  async getMaintenance(): Promise<MaintenanceSettings> {
    const config = await this.getRawConfig();
    return normalizeMaintenance(config.maintenance, config.maintenanceMode);
  }

  /** Public, safe-to-show view for the maintenance page and the site-wide notice banner. */
  async getPublicMaintenance() {
    const m = await this.getMaintenance();
    const state = maintenanceState(m);
    return { success: true, data: { state, ...(state === 'off' ? {} : { scopes: m.scopes, type: m.type, title: m.title, message: m.message, scopeMessages: m.scopeMessages, startsAt: m.startsAt, endsAt: m.endsAt, statusNote: m.statusNote, updatedAt: m.updatedAt }) } };
  }

  private verifier = new JwtService({ secret: process.env.JWT_SECRET });

  /** The 503 body for a request that maintenance blocks, or null. Admins (valid admin token) browse normally. */
  async maintenanceBlockFor(method: string, path: string, authorization?: string) {
    const m = await this.getMaintenance();
    const scope = blockingScope(m, method, path);
    if (!scope) return null;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : null;
    if (token) {
      try { if ((this.verifier.verify(token) as any)?.role === 'admin') return null; } catch { /* not a valid token — treated as a visitor */ }
    }
    return { statusCode: 503, maintenanceMode: true, scope, scopes: m.scopes, type: m.type, title: m.scopeMessages[scope]?.title || m.title, message: m.scopeMessages[scope]?.message || m.message, endsAt: m.endsAt, statusNote: m.statusNote };
  }

  /** How many banners may be simultaneously visible for a given placement — read-side cap only, never a create-time limit. */
  async getPlacementLimit(key: PlacementLimitKey): Promise<number> {
    const config = await this.getRawConfig();
    return config.placementLimits?.[key] ?? 4;
  }

  /** The admin-configured rate card for a placement (hourly/daily/weekly/monthly + multipliers + festival overrides), or {} if unset. */
  async getPromotionPricing(placement: string): Promise<Record<string, any>> {
    const config = await this.getRawConfig();
    return config.promotionPricing?.[placement] ?? {};
  }

  /** Used by FinanceService to gate on-demand withdrawals and the scheduled auto-payout batch per currency. */
  async getPayoutMinimum(currency: string): Promise<number> {
    const config = await this.getRawConfig();
    return currency === 'PKR' ? config.payoutConfig?.minPayoutPKR ?? 1500 : config.payoutConfig?.minPayoutUSD ?? 5;
  }

  /** Platform payout policy — the frequency new seller payout schedules start on ('monthly' unless an admin changed it). */
  async getPayoutFrequency(): Promise<string> {
    const config = await this.getRawConfig();
    return config.payoutConfig?.payoutFrequency ?? 'monthly';
  }

  /** Used by checkout (to decide whether to offer the option) and by the manual-payments module (bank details + FX rate shown to the buyer). */
  async getManualPaymentConfig() {
    const config = await this.getRawConfig();
    return config.manualPaymentConfig;
  }

  async isManualPaymentEnabled(): Promise<boolean> {
    const config = await this.getRawConfig();
    return config.manualPaymentConfig?.enabled === true;
  }

  /** The platform's bank/wallet account every bank transfer is paid into, or null when the admin has not
   *  filled any in (or explicitly switched the option off). Checkout offers bank transfer iff this is non-null. */
  async getPlatformTransferDetails() {
    const mp = (await this.getRawConfig()).manualPaymentConfig;
    if (!mp || mp.enabled === false) return null;
    const has = [mp.accountNumber, mp.iban, mp.jazzcashNumber, mp.easypaisaNumber].some((v) => typeof v === 'string' && v.trim());
    return has ? mp : null;
  }

  async isManualTransferAvailable(): Promise<boolean> {
    return (await this.getPlatformTransferDetails()) !== null;
  }

  /** Platform fee per product type, validated; null when not configured (legacy commission rules then apply). */
  async getPlatformFees(): Promise<{ digital?: { mode: 'percentage' | 'fixed'; value: number }; physical?: { mode: 'percentage' | 'fixed'; value: number } } | null> {
    const raw = (await this.getRawConfig()).platformFees;
    if (!raw || typeof raw !== 'object') return null;
    const out: any = {};
    for (const t of ['digital', 'physical']) {
      const r = raw[t];
      if (r && (r.mode === 'percentage' || r.mode === 'fixed') && Number.isFinite(r.value) && r.value >= 0) out[t] = { mode: r.mode, value: r.value };
    }
    return Object.keys(out).length ? out : null;
  }

  /** Used by ExchangeRateService's cron refresh + sanity/abnormal-jump checks. */
  async getFxConfig() {
    const config = await this.getRawConfig();
    return config.fxConfig;
  }

  private async logChange(action: string, description: string, meta: AuditMeta, metadata?: Record<string, unknown>) {
    this.activityLogService.log({
      storeId: 'platform',
      category: 'settings',
      action,
      description,
      actorId: meta.adminId,
      actorRole: 'admin',
      ip: meta.ip,
      userAgent: meta.userAgent,
      ...(metadata ? { metadata } : {}),
    });
  }

  /** Current stored section (bypasses the cache) so the audit shows the real 'before'. */
  private async currentSection(path: string): Promise<Record<string, any> | null> {
    const doc: any = await this.model.findOne().lean();
    return (doc?.[path] as Record<string, any>) ?? null;
  }

  async updateFeatureFlags(dto: UpdateFeatureFlagsDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`featureFlags.${key}`] = value;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('feature_flags_updated', `Feature flags updated: ${JSON.stringify(dto)}`, meta);
    return { success: true, message: 'Feature flags updated', data: config };
  }

  async updateAiConfig(dto: UpdateAiConfigDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    if (dto.monthlyCreditLimit !== undefined) set['aiConfig.monthlyCreditLimit'] = dto.monthlyCreditLimit;
    if (dto.aiModel !== undefined) set['aiConfig.aiModel'] = dto.aiModel;
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('ai_config_updated', `AI config updated: ${JSON.stringify(dto)}`, meta);
    return { success: true, message: 'AI config updated', data: config };
  }

  async updateEmailConfig(dto: UpdateEmailConfigDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`emailConfig.${key}`] = value;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('email_config_updated', `Email config updated: ${JSON.stringify(dto)}`, meta);
    return { success: true, message: 'Email config updated', data: config };
  }

  async updatePlacementLimits(dto: UpdatePlacementLimitsDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`placementLimits.${key}`] = value;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('placement_limits_updated', `Placement visible-count limits updated: ${JSON.stringify(dto)}`, meta);
    return { success: true, message: 'Placement limits updated', data: config };
  }

  async updatePromotionPricing(dto: UpdatePromotionPricingDto, meta: AuditMeta) {
    for (const [placement, card] of Object.entries(dto) as Array<[string, { festivalOverrides?: Array<{ name: string; startAt: string; endAt: string }> } | undefined]>) {
      for (const f of card?.festivalOverrides ?? []) {
        if (new Date(f.endAt) <= new Date(f.startAt)) {
          throw new BadRequestException(`Festival "${f.name}" on ${placement}: endAt must be after startAt`);
        }
      }
    }
    const set: Record<string, unknown> = {};
    for (const [placement, rateCard] of Object.entries(dto)) {
      if (rateCard !== undefined) set[`promotionPricing.${placement}`] = rateCard;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('promotion_pricing_updated', `Promotion pricing updated for: ${Object.keys(dto).join(', ')}`, meta);
    return { success: true, message: 'Promotion pricing updated', data: config };
  }

  async updatePayoutConfig(dto: UpdatePayoutConfigDto, meta: AuditMeta) {
    const diff = auditDiff(await this.currentSection('payoutConfig'), dto as any);
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`payoutConfig.${key}`] = value;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('payout_config_updated', `Payout config updated: ${diff.changed.join(', ') || 'no change'}`, meta, { before: diff.before, after: diff.after });
    return { success: true, message: 'Payout config updated', data: config };
  }

  async updateManualPaymentConfig(dto: UpdateManualPaymentConfigDto, meta: AuditMeta) {
    // The buyer is charged this rate on manual (PKR) orders. A typo (27.8 / 27800) silently under- or over-charges
    // every order, so it must sit inside the FX sanity band the admin already maintains.
    if (dto.usdToPkrRate !== undefined) {
      const fx = (await this.getFxConfig()) as { sanityBandMinPKR?: number; sanityBandMaxPKR?: number } | undefined;
      const min = fx?.sanityBandMinPKR;
      const max = fx?.sanityBandMaxPKR;
      if ((typeof min === 'number' && dto.usdToPkrRate < min) || (typeof max === 'number' && dto.usdToPkrRate > max)) {
        throw new BadRequestException(`usdToPkrRate must be between ${min ?? '-'} and ${max ?? '-'} (the FX sanity band). Update the FX config first if the market has really moved.`);
      }
    }
    const diff = auditDiff(await this.currentSection('manualPaymentConfig'), dto as any);
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`manualPaymentConfig.${key}`] = value;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    // Bank account numbers/IBAN intentionally omitted from the audit description — full values are in `dto`/DB, not duplicated into the activity log.
    await this.logChange('manual_payment_config_updated', `Platform payment account changed: ${diff.changed.join(', ') || 'no change'}`, meta, { before: diff.before, after: diff.after });
    return { success: true, message: 'Manual payment config updated', data: config };
  }

  async getPlatformFeesView() {
    return { success: true, data: { platformFees: (await this.getPlatformFees()) ?? { digital: null, physical: null } } };
  }

  async updatePlatformFees(dto: UpdatePlatformFeesDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    for (const type of ['digital', 'physical'] as const) {
      const rule = dto[type];
      if (!rule) continue;
      if (rule.mode === 'percentage' && rule.value > 100) throw new BadRequestException(`${type}: a percentage fee must be between 0 and 100`);
      if (!(rule.value >= 0)) throw new BadRequestException(`${type}: fee value must be 0 or more`);
      set[`platformFees.${type}`] = { mode: rule.mode, value: rule.value };
    }
    if (!Object.keys(set).length) throw new BadRequestException('Send a fee rule for digital and/or physical');
    const feesBefore = await this.currentSection('platformFees');
    // A null/non-object platformFees cannot take dotted $set paths — normalise it first.
    await this.model.updateOne({ platformFees: null }, { $set: { platformFees: {} } });
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('platform_fees_updated', `Platform fees updated: ${Object.keys(dto).filter((k) => (dto as any)[k]).join(', ')}`, meta, {
      before: { digital: feesBefore?.digital ?? null, physical: feesBefore?.physical ?? null },
      after: { digital: (config as any).platformFees?.digital ?? null, physical: (config as any).platformFees?.physical ?? null },
    });
    return { success: true, message: 'Platform fees updated', data: config };
  }

  /** COD guard rails (PKR, per package). Defaults = no limit, no fee, so nothing changes until an admin sets them. */
  async getCodConfig(): Promise<{ maxPerPackagePKR: number | null; feePerPackagePKR: number }> {
    const raw: any = (await this.getRawConfig()).cod;
    const max = raw && Number.isFinite(raw.maxPerPackagePKR) && raw.maxPerPackagePKR > 0 ? Number(raw.maxPerPackagePKR) : null;
    const fee = raw && Number.isFinite(raw.feePerPackagePKR) && raw.feePerPackagePKR > 0 ? Number(raw.feePerPackagePKR) : 0;
    return { maxPerPackagePKR: max, feePerPackagePKR: fee };
  }

  async getCodConfigView() {
    return { success: true, data: { cod: await this.getCodConfig() } };
  }

  async updateCodConfig(dto: UpdateCodConfigDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    if (dto.maxPerPackagePKR !== undefined) set['cod.maxPerPackagePKR'] = dto.maxPerPackagePKR;
    if (dto.feePerPackagePKR !== undefined) set['cod.feePerPackagePKR'] = dto.feePerPackagePKR;
    if (!Object.keys(set).length) throw new BadRequestException('Send maxPerPackagePKR and/or feePerPackagePKR');
    const before = await this.currentSection('cod');
    // A null/non-object cod cannot take dotted $set paths - normalise it first.
    await this.model.updateOne({ $or: [{ cod: null }, { cod: { $exists: false } }] }, { $set: { cod: {} } });
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    const after = { maxPerPackagePKR: (config as any).cod?.maxPerPackagePKR ?? null, feePerPackagePKR: (config as any).cod?.feePerPackagePKR ?? 0 };
    await this.logChange('cod_config_updated', `Cash on delivery settings updated: max per package ${after.maxPerPackagePKR ?? 'no limit'}, fee per package ${after.feePerPackagePKR}`, meta, {
      before: { maxPerPackagePKR: before?.maxPerPackagePKR ?? null, feePerPackagePKR: before?.feePerPackagePKR ?? 0 },
      after,
    });
    return { success: true, message: 'Cash on delivery settings updated', data: { cod: await this.getCodConfig() } };
  }

  async updateFxConfig(dto: UpdateFxConfigDto, meta: AuditMeta) {
    // Validate the band as it will be AFTER this partial update, not just the fields sent.
    if (dto.sanityBandMinPKR !== undefined || dto.sanityBandMaxPKR !== undefined) {
      const current = (await this.getFxConfig()) as { sanityBandMinPKR?: number; sanityBandMaxPKR?: number } | undefined;
      const min = dto.sanityBandMinPKR ?? current?.sanityBandMinPKR;
      const max = dto.sanityBandMaxPKR ?? current?.sanityBandMaxPKR;
      if (typeof min === 'number' && typeof max === 'number' && min >= max) {
        throw new BadRequestException('sanityBandMinPKR must be lower than sanityBandMaxPKR');
      }
    }
    const diff = auditDiff(await this.currentSection('fxConfig'), dto as any);
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`fxConfig.${key}`] = value;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('fx_config_updated', `FX config updated: ${diff.changed.join(', ') || 'no change'}`, meta, { before: diff.before, after: diff.after });
    return { success: true, message: 'FX config updated', data: config };
  }

  async updateSocialLinks(dto: UpdateSocialLinksDto, meta: AuditMeta) {
    const set: Record<string, unknown> = {};
    for (const key of SOCIAL_LINK_KEYS) {
      const value = dto[key];
      if (value === undefined) continue;
      const trimmed = typeof value === 'string' ? value.trim() : '';
      set[`socialLinks.${key}`] = trimmed ? trimmed : null;
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('social_links_updated', `Social links updated: ${Object.keys(set).map(k => k.replace('socialLinks.', '')).join(', ') || 'none'}`, meta);
    return { success: true, message: 'Social links updated', data: config };
  }

  /** Admin-editable homepage + legal-page text. Only known keys survive, trimmed and length-capped; a key left out of the request keeps its stored value, a blank clears it (the site falls back to its built-in default). */
  async updateHomeContent(body: Record<string, unknown>, meta: AuditMeta) {
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const src = body ?? {};
    const set: Record<string, unknown> = {};
    for (const key of ['heroEyebrow', 'heroTitle', 'heroHighlight', 'heroText', 'heroPrimaryLabel', 'heroSecondaryLabel', 'heroBadge', 'featureEyebrow', 'featureHeading', 'featureText', 'featureLinkLabel', 'featuredCategory', 'creatorEyebrow', 'creatorHeading', 'creatorText', 'creatorLinkLabel']) {
      if (src[key] !== undefined) set[`homeContent.${key}`] = str(src[key], 300);
    }
    for (const key of ['heroImageUrl', 'heroImageMobileUrl', 'googlePlayUrl', 'appStoreUrl']) {
      if (src[key] === undefined) continue;
      const v = str(src[key], 500);
      if (v && !/^https:\/\/\S+$/i.test(v)) throw new BadRequestException(`${key} must be a full https:// link`);
      // App-store links must be PUBLIC (no Play internal-test / TestFlight links).
      if (v && (key === 'googlePlayUrl' || key === 'appStoreUrl') && !isPublicStoreUrl(v)) throw new BadRequestException(`${key} must be a public https:// store link (internal-test and TestFlight links are not allowed)`);
      set[`homeContent.${key}`] = v;
    }
    if (src.statsThresholds !== undefined) set['homeContent.statsThresholds'] = sanitizeStatsThresholds(src.statsThresholds);
    if (src.contact !== undefined) set['homeContent.contact'] = sanitizeHomeContact(src.contact);
    if (src.ur !== undefined) set['homeContent.ur'] = sanitizeHomeUrdu(src.ur);
    if (src.promiseItems !== undefined) {
      set['homeContent.promiseItems'] = (Array.isArray(src.promiseItems) ? src.promiseItems : []).map(x => str(x, 80)).filter(Boolean).slice(0, 6);
    }
    if (src.trustItems !== undefined) {
      set['homeContent.trustItems'] = (Array.isArray(src.trustItems) ? src.trustItems : [])
        .map((x: any) => ({ label: str(x?.label, 60), sub: str(x?.sub, 120) })).filter(x => x.label).slice(0, 4);
    }
    if (src.about && typeof src.about === 'object') {
      const a = src.about as Record<string, any>;
      const about: Record<string, unknown> = {};
      for (const key of ['eyebrow', 'heading', 'approachEyebrow', 'approachHeading', 'headedEyebrow', 'headedHeading', 'ctaHeading', 'ctaButton']) about[key] = str(a[key], 200);
      for (const key of ['intro', 'approachText', 'headedText']) about[key] = str(a[key], 1200);
      about.pillars = (Array.isArray(a.pillars) ? a.pillars : []).map((x: any) => ({ title: str(x?.title, 60), desc: str(x?.desc, 300) })).slice(0, 4);
      set['homeContent.about'] = about;
    }
    if (src.legalPages && typeof src.legalPages === 'object') {
      for (const key of ['privacy-policy', 'terms-of-service', 'cookie-policy', 'returns']) {
        const page = (src.legalPages as Record<string, any>)[key];
        if (page === undefined) continue;
        set[`homeContent.legalPages.${key}`] = { text: str(page?.text, 40000), textUr: str(page?.textUr, 40000), lastUpdated: str(page?.lastUpdated, 40) };
      }
    }
    const config = await this.model.findOneAndUpdate({}, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('home_content_updated', 'Homepage content updated', meta);
    return { success: true, message: 'Homepage content updated', data: (config as any).homeContent };
  }
  /** Admin-editable /become-a-seller page content. Sections sent replace the stored section; omitted ones are kept; null resets one to the built-in default. */
  async updateSellerPage(body: Record<string, unknown>, meta: AuditMeta) {
    const { set, unset } = sanitizeSellerPage(body);
    if (!Object.keys(set).length && !Object.keys(unset).length) throw new BadRequestException('Send at least one section to update');
    // A null/non-object sellerPage cannot take dotted paths - normalise it first.
    await this.model.updateOne({ $or: [{ sellerPage: null }, { sellerPage: { $exists: false } }] }, { $set: { sellerPage: {} } });
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;
    const config = await this.model.findOneAndUpdate({}, update, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('seller_page_updated', `Become-a-seller page updated: ${[...Object.keys(set), ...Object.keys(unset)].map(k => k.replace('sellerPage.', '')).join(', ')}`, meta);
    return { success: true, message: 'Become-a-seller page updated', data: (config as any).sellerPage ?? {} };
  }

  /** Effective chat-widget config (stored overrides merged over the built-in defaults). Safe to expose publicly. */
  async getChatbotConfig() {
    const config = await this.getRawConfig();
    return effectiveChatbot((config as any).chatbot);
  }

  /** Admin-editable chat widget content. Keys left out keep their stored value; null / empty list resets to the built-in default. */
  async updateChatbot(body: Record<string, unknown>, meta: AuditMeta) {
    const { set, unset } = sanitizeChatbot(body);
    await this.model.updateOne({ $or: [{ chatbot: null }, { chatbot: { $exists: false } }] }, { $set: { chatbot: {} } });
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;
    const config = await this.model.findOneAndUpdate({}, update, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    this.invalidateCache();
    await this.logChange('chatbot_updated', `Chat widget content updated: ${[...Object.keys(set), ...Object.keys(unset)].map(k => k.replace('chatbot.', '')).join(', ')}`, meta);
    return { success: true, message: 'Chat widget updated', data: effectiveChatbot((config as any).chatbot) };
  }

  /**
   * Public, read-only slice of the platform config — ONLY fields that are safe
   * for anyone to see (no bank details, no email/AI/fx internals). Used by the
   * public site (footer social icons, seller marketing copy).
   */
  async getPublicConfig() {
    // Redis copy (30 s): this endpoint runs on every page load and used to run 3 extra DB reads each time. Cache only; falls back to a live read.
    try {
      const hit = await this.redis?.get(PUBLIC_CONFIG_KEY);
      if (hit) return JSON.parse(hit);
    } catch { /* cache miss */ }
    const fresh = await this.buildPublicConfig();
    try { await this.redis?.set(PUBLIC_CONFIG_KEY, JSON.stringify(fresh), PUBLIC_CONFIG_TTL_S); } catch { /* cache only */ }
    return fresh;
  }

  private async buildPublicConfig() {
    const config = await this.getRawConfig();
    const links = (config.socialLinks ?? {}) as Record<string, string | null | undefined>;
    const socialLinks: Record<string, string> = {};
    for (const key of SOCIAL_LINK_KEYS) {
      const v = links[key];
      if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) socialLinks[key] = v.trim();
    }
    return {
      success: true,
      data: {
        socialLinks,
        homeContent: publicHomeContent((config as any).homeContent),
        // Real, derived facts the homepage trust points may claim (never invented).
        commerce: { codAvailable: await this.isCodOffered(), paymentMethods: await this.publicPaymentMethods(config), cod: await this.getCodConfig() },
        sellerPage: (config as any).sellerPage ?? {},
        chatbot: effectiveChatbot((config as any).chatbot),
        payout: {
          frequency: config.payoutConfig?.payoutFrequency ?? 'monthly',
        },
      },
    };
  }

  /** Which payment methods the platform can really take right now (never a guess): card needs a Stripe key on the API, bank transfer needs the platform account filled in, JazzCash/Easypaisa need their provider credentials. */
  private async publicPaymentMethods(config: any) {
    const mp = config?.manualPaymentConfig;
    const bank = !!mp && mp.enabled !== false && [mp.accountNumber, mp.iban, mp.jazzcashNumber, mp.easypaisaNumber].some((v) => typeof v === 'string' && v.trim());
    const hosted = configuredHostedProviderIds('PKR');
    // Card is only "available" when BOTH Stripe keys exist: the secret key (creates the PaymentIntent) and the publishable key
    // (the buyer's browser needs the same key as VITE_STRIPE_PUBLISHABLE_KEY on the web build). `cardKeys` says which one is missing.
    const secretKey = !!(process.env.STRIPE_SECRET_KEY ?? '').trim();
    const publishableKey = !!(process.env.STRIPE_PUBLISHABLE_KEY ?? '').trim();
    return {
      card: isStripeCheckoutEnabled() && secretKey && publishableKey,
      cardKeys: { secretKey, publishableKey },
      bankTransfer: bank,
      jazzcash: hosted.includes('jazzcash'),
      easypaisa: hosted.includes('easypaisa'),
    };
  }

  /** True when at least one live store accepts cash on delivery (used for the homepage trust points). */
  async isCodOffered(): Promise<boolean> {
    try {
      return !!(await this.databaseService.repositories.storeModel.exists({ status: 'active', isDelete: false, codEnabled: { $ne: false } }));
    } catch {
      return false;
    }
  }

  async setMaintenanceMode(dto: UpdateMaintenanceDto, meta: AuditMeta) {
    const prev = await this.getMaintenance();
    const startsAt = dto.startsAt === undefined ? prev.startsAt : dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt === undefined ? prev.endsAt : dto.endsAt ? new Date(dto.endsAt) : null;
    if (startsAt && endsAt && endsAt <= startsAt) throw new BadRequestException('The expected end time must be after the start time');
    const next: MaintenanceSettings = normalizeMaintenance({
      enabled: dto.maintenanceMode,
      scopes: dto.scopes ?? prev.scopes,
      type: dto.type ?? prev.type,
      title: dto.title ?? prev.title,
      message: dto.message ?? prev.message,
      startsAt, endsAt,
      statusNote: dto.statusNote ?? prev.statusNote,
      scopeMessages: dto.scopeMessages ?? prev.scopeMessages,
      updatedAt: new Date(),
    });
    if (next.enabled && next.scopes.includes('all') && next.scopes.length > 1) next.scopes = ['all'];
    const config = await this.model.findOneAndUpdate(
      {},
      { $set: { maintenanceMode: next.enabled, maintenance: next } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    this.invalidateCache();
    const state = maintenanceState(next);
    await this.logChange('maintenance_mode_toggled', `Maintenance ${state === 'off' ? 'turned off' : state} — ${next.type}, affecting ${next.scopes.join(', ')}`, { ...meta });
    return { success: true, message: 'Maintenance mode updated', data: config };
  }
}