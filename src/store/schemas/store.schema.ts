/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type StoreDocument = Store & Document;

export const MAX_STORE_CATEGORIES = 3;
export const MAX_STORES_PER_SELLER = 5;

export enum SellerType {
  CREATOR = 'creator',
  EDUCATOR = 'educator',
  RETAILER = 'retailer',
  BRAND_BUSINESS = 'brand_business',
  FREELANCER = 'freelancer',
  MIX = 'mix',
}

export enum ProductType {
  PHYSICAL_PRODUCTS = 'physical_products',
  DIGITAL_DOWNLOADS = 'digital_downloads',
  EDUCATIONAL_RESOURCES = 'educational_resources',
  SERVICES_BOOKINGS = 'services_bookings',
  SUBSCRIPTIONS = 'subscriptions',
  IN_PERSON_POS = 'in_person_pos',
}

export enum StorePlan {
  STARTER = 'starter',
  BASIC = 'basic',
  PRO = 'pro',
  ENTERPRISE = 'enterprise',
}

export enum StoreTool {
  // physical
  INVENTORY_MANAGER = 'inventory_manager',
  SHIPPING_MANAGER = 'shipping_manager',
  // digital
  DIGITAL_DELIVERY = 'digital_delivery',
  // educational
  EDU_RESOURCE_TOOLS = 'edu_resource_tools',
  AI_WORKSHEET_BUILDER = 'ai_worksheet_builder',
  // services
  BOOKING_CALENDAR = 'booking_calendar',
  // subscriptions
  SUBSCRIPTIONS = 'subscriptions',
  // pos
  POS_REGISTER = 'pos_register',
  // universal (hamesha on)
  AI_STUDIO = 'ai_studio',
  MARKETPLACE_LISTING = 'marketplace_listing',
}

// Types a seller may pick for a NEW choice on Edudeen. SERVICES_BOOKINGS has
// no bookings module behind it and IN_PERSON_POS was removed with the POS
// module — both stay in the enum only so existing store documents still load.
export const SELECTABLE_STORE_PRODUCT_TYPES: string[] = [
  ProductType.PHYSICAL_PRODUCTS,
  ProductType.DIGITAL_DOWNLOADS,
  ProductType.EDUCATIONAL_RESOURCES,
  ProductType.SUBSCRIPTIONS,
];

// product type -> uske tools (universal yahan nahi)
export const PRODUCT_TYPE_TOOLS: Record<ProductType, StoreTool[]> = {
  [ProductType.PHYSICAL_PRODUCTS]:     [StoreTool.INVENTORY_MANAGER, StoreTool.SHIPPING_MANAGER],
  [ProductType.DIGITAL_DOWNLOADS]:     [StoreTool.DIGITAL_DELIVERY],
  [ProductType.EDUCATIONAL_RESOURCES]: [StoreTool.EDU_RESOURCE_TOOLS, StoreTool.AI_WORKSHEET_BUILDER],
  [ProductType.SERVICES_BOOKINGS]:     [StoreTool.BOOKING_CALENDAR],
  [ProductType.SUBSCRIPTIONS]:         [StoreTool.SUBSCRIPTIONS],
  [ProductType.IN_PERSON_POS]:         [StoreTool.POS_REGISTER],
};

// ye dono har product type ke saath on rehte hain
export const UNIVERSAL_TOOLS: StoreTool[] = [
  StoreTool.AI_STUDIO,
  StoreTool.MARKETPLACE_LISTING,
];

// selected product types se final tool list nikaalo
export function resolveTools(productTypes: ProductType[]): StoreTool[] {
  const tools = new Set<StoreTool>();
  for (const type of productTypes) {
    PRODUCT_TYPE_TOOLS[type]?.forEach((t) => tools.add(t));
  }
  UNIVERSAL_TOOLS.forEach((t) => tools.add(t));
  return [...tools];
}

@Schema({ _id: true })
export class Register {
  @Prop({ required: true })
  name: string;                 // "Register 1"

  @Prop({ type: Number, default: 100 })
  defaultFloatCash: number;     // shuruaati float

  @Prop({ enum: ['active', 'inactive'], default: 'active' })
  status: string;

  // Which physical branch (StoreLocation) this register belongs to — null
  // means unassigned/legacy (predates multi-location POS), grouped under an
  // "Unassigned" bucket in per-location reports rather than requiring a migration.
  @Prop({ type: String, default: null })
  locationId: string | null;
}
export const RegisterSchema = SchemaFactory.createForClass(Register);

@Schema({ _id: true })
export class Shift {
  @Prop({ required: true })
  name: string;                 // "Morning shift"

  @Prop({ required: true })
  startTime: string;            // "08:00"

  @Prop({ required: true })
  endTime: string;              // "16:00"

  @Prop({ type: [Number], default: [1, 2, 3, 4, 5] })
  daysOfWeek: number[];         // 0=Sun … 6=Sat

  @Prop({ enum: ['active', 'inactive'], default: 'active' })
  status: string;
}
export const ShiftSchema = SchemaFactory.createForClass(Shift);

// Store's own SEO embed — a superset of the shared `SeoMeta` shape (see
// seo/schemas/seo-meta.schema.ts) with two store-only additions: `checklist`
// (Technical Checklist — automated-check results merged with manual
// seller-ticked items at read time by StoreSeoService) and `pages` (per
// page-builder-page meta override, keyed by the page id already present in
// `builderConfig`). Deliberately a separate class rather than extending
// SeoMeta via inheritance — Mongoose subdocument inheritance has enough
// footguns that duplicating ~9 fields is the safer, more readable choice.
@Schema({ _id: false })
export class StoreSeoChecklistItem {
  @Prop({ required: true }) key: string; // e.g. 'https_enabled', 'sitemap_submitted'
  @Prop({ type: Boolean, default: false }) done: boolean;
  @Prop({ type: Date, default: null }) completedAt: Date | null;
}
export const StoreSeoChecklistItemSchema = SchemaFactory.createForClass(StoreSeoChecklistItem);

@Schema({ _id: false })
export class StoreSeo {
  @Prop({ type: String, default: null }) metaTitle: string | null;
  @Prop({ type: String, default: null }) metaDescription: string | null;
  @Prop({ type: String, default: null }) ogImage: string | null;
  @Prop({ type: String, default: null }) ogTitle: string | null;
  @Prop({ type: String, default: null }) ogDescription: string | null;
  @Prop({ type: String, enum: ['summary', 'summary_large_image'], default: 'summary_large_image' })
  twitterCard: string;
  @Prop({ type: String, default: null }) canonicalUrlOverride: string | null;
  @Prop({ type: Boolean, default: false }) noindex: boolean;
  @Prop({ type: [String], default: [] }) keywords: string[];
  @Prop({ type: Boolean, default: false }) aiGenerated: boolean;
  @Prop({ type: Date, default: null }) updatedAt: Date | null;

  @Prop({ type: [StoreSeoChecklistItemSchema], default: [] })
  checklist: StoreSeoChecklistItem[];

  // Record<pageId, seo-meta-shaped object>, stored as a plain Object since
  // builder-config page ids are frontend-generated and open-ended.
  @Prop({ type: Object, default: () => ({}) })
  pages: Record<string, {
    metaTitle?: string | null;
    metaDescription?: string | null;
    ogImage?: string | null;
    noindex?: boolean;
  }>;
}
export const StoreSeoSchema = SchemaFactory.createForClass(StoreSeo);

export const STORE_ANNOUNCEMENT_TYPES = ['info', 'sale', 'coupon', 'warning', 'shipping', 'holiday'] as const;
export type StoreAnnouncementType = (typeof STORE_ANNOUNCEMENT_TYPES)[number];

// Seller-controlled dismissible bar on their own storefront — distinct from the
// admin-managed platform-wide `Announcement` (comman/ui `AnnouncementBanner`).
@Schema({ _id: false })
export class StoreAnnouncementBar {
  @Prop({ type: String, default: null }) message: string | null;
  @Prop({ type: String, enum: STORE_ANNOUNCEMENT_TYPES, default: 'info' })
  type: StoreAnnouncementType;
  @Prop({ type: String, default: null }) ctaLabel: string | null;
  @Prop({ type: String, default: null }) ctaLink: string | null;
  @Prop({ type: Boolean, default: false }) isActive: boolean;
  @Prop({ type: Date, default: null }) startAt: Date | null;
  @Prop({ type: Date, default: null }) endAt: Date | null;
}
export const StoreAnnouncementBarSchema = SchemaFactory.createForClass(StoreAnnouncementBar);

// ── Seller business verification (KYC-style Leads review) ──────────────────
// Three genuinely separate concepts, each its own field — never collapsed
// into one status string (see verification-requirements.config.ts for why):
//   Store.status          — marketplace listing lifecycle (is it live?)
//   Store.verificationStatus — where the KYC review itself stands
//   Store.verificationLevel  — which requirement set applies (server-derived
//                              from businessType, never client-supplied)
export const BUSINESS_TYPES = ['individual', 'company', 'partnership'] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const ID_DOCUMENT_TYPES = ['cnic', 'passport', 'national_id'] as const;
export type IdDocumentType = (typeof ID_DOCUMENT_TYPES)[number];

export const VERIFICATION_STATUSES = ['not_started', 'pending', 'under_review', 'verified', 'rejected'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const VERIFICATION_LEVELS = ['basic', 'business', 'enhanced'] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];

// Valid forward transitions — a rejected submission must go back through
// `pending` (resubmit) rather than jumping straight to `verified`, and a
// fresh store can't be marked `verified` without ever having submitted.
const VERIFICATION_TRANSITIONS: Record<VerificationStatus, VerificationStatus[]> = {
  not_started: ['pending'],
  pending: ['under_review', 'verified', 'rejected'],
  under_review: ['verified', 'rejected'],
  verified: [],
  rejected: ['pending'],
};
export function assertValidVerificationTransition(from: VerificationStatus, to: VerificationStatus) {
  if (from === to) return; // idempotent no-ops (e.g. marking under_review twice) are fine
  if (!VERIFICATION_TRANSITIONS[from]?.includes(to)) {
    throw new Error(`Invalid verification transition: ${from} -> ${to}`);
  }
}

// businessType determines the applicable level today — 'enhanced' is
// architecturally supported (see verification-requirements.config.ts) but
// nothing in Edudeen's real business rules assigns it yet, so it's never
// auto-selected. This is a pure function of server-known data, never a
// client-supplied value, per the "backend is the source of truth" rule.
export function determineVerificationLevel(businessType: BusinessType | null): VerificationLevel {
  return businessType === 'company' || businessType === 'partnership' ? 'business' : 'basic';
}

// One row per uploaded document. `publicId`/`resourceType` (never a bare
// `url`) is deliberate — these are sensitive documents (ID, tax certs), so
// they're stored via UploadService.uploadPrivateFile (Cloudinary `type:
// 'private'`), which returns no directly-usable URL at all. Viewing one
// always goes through UploadService.generateSignedUrl at request time
// (short-lived, admin/owner-only) — never a permanent public URL.
export const VERIFICATION_DOCUMENT_TYPES = [
  'business_registration', // Business registration/license
  'tax_registration',      // Tax/NTN registration certificate
  'address_proof',         // Proof of business address
  'owner_id',              // Government ID/passport/CNIC of the owner or authorized rep
  'authorization_proof',   // Authorization/ownership proof (e.g. rep isn't the owner)
] as const;
export type VerificationDocumentType = (typeof VERIFICATION_DOCUMENT_TYPES)[number];

@Schema({ _id: false })
export class VerificationDocument {
  @Prop({ type: String, enum: VERIFICATION_DOCUMENT_TYPES, required: true })
  type: VerificationDocumentType;
  @Prop({ required: true }) publicId: string;
  @Prop({ type: String, default: 'raw' }) resourceType: string;
  @Prop({ required: true }) fileName: string;
  @Prop({ type: Date, default: () => new Date() }) uploadedAt: Date;
}
export const VerificationDocumentSchema = SchemaFactory.createForClass(VerificationDocument);

// Audit trail — every submit/resubmit/under-review/approve/reject event,
// surfaced to both the seller (their own timeline) and admin (review
// history) rather than only existing in the general ActivityLog stream.
@Schema({ _id: false })
export class VerificationHistoryEntry {
  @Prop({ required: true }) action: string; // 'submitted' | 'resubmitted' | 'under_review' | 'approved' | 'rejected'
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) actorId: string | null;
  @Prop({ type: String, enum: ['seller', 'admin'], default: 'seller' }) actorRole: string;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export const VerificationHistoryEntrySchema = SchemaFactory.createForClass(VerificationHistoryEntry);

@Schema({ _id: false })
export class AuthorizedContact {
  @Prop({ type: String, default: null }) name: string | null;
  @Prop({ type: String, default: null }) designation: string | null;
  @Prop({ type: String, default: null }) email: string | null;
  @Prop({ type: String, default: null }) phone: string | null;
}
export const AuthorizedContactSchema = SchemaFactory.createForClass(AuthorizedContact);

@Schema({ _id: false })
export class SellerVerification {
  // NOT here — `businessType` lives on `Store` itself (top-level, see
  // below), alongside `country`/`verificationLevel`/`verificationStatus`.
  // Those four are the classification/state fields requirement-calculation
  // and admin-list views need cheaply; everything below is the actual
  // sensitive submission data, which is why this whole subdocument stays
  // `select: false` on the parent Store schema.
  @Prop({ type: String, default: null }) legalBusinessName: string | null;
  @Prop({ type: String, default: null }) registrationNumber: string | null;
  @Prop({ type: String, default: null }) taxId: string | null;
  @Prop({ type: String, default: null }) businessAddress: string | null;
  @Prop({ type: String, enum: ID_DOCUMENT_TYPES, default: null }) idDocumentType: IdDocumentType | null;
  @Prop({ type: AuthorizedContactSchema, default: () => ({}) }) authorizedContact: AuthorizedContact;
  @Prop({ type: [VerificationDocumentSchema], default: [] }) documents: VerificationDocument[];
  @Prop({ type: [VerificationHistoryEntrySchema], default: [] }) history: VerificationHistoryEntry[];
  // Flips true the first time the seller submits (vs. still drafting during
  // onboarding) — lets the admin Leads list distinguish "seller hasn't
  // finished yet" from "ready to review" without inspecting every field.
  @Prop({ type: Boolean, default: false }) submitted: boolean;
}
export const SellerVerificationSchema = SchemaFactory.createForClass(SellerVerification);
// Required-document/field calculation lives in verification-requirements.config.ts
// (centralized, country + businessType + level aware) — not here.

// ── Managed sellers (MOU) ────────────────────────────────────────────────────
// 'self'    = the seller runs the store; Edudeen only supports them.
// 'managed' = the seller signed an MOU: Edudeen's team lists products and runs the store, and Edudeen's
//             share of every completed sale is the MOU commission (replaces the normal platform fee).
export const STORE_MANAGEMENT_TYPES = ['self', 'managed'] as const;
export type StoreManagementType = (typeof STORE_MANAGEMENT_TYPES)[number];
/** MOU commission bounds (fractions, like commission-rules): 20%–65%. */
export const MOU_RATE_MIN = 0.2;
export const MOU_RATE_MAX = 0.65;

@Schema({ _id: false })
export class StoreMouHistoryEntry {
  @Prop({ required: true }) action: string; // 'set' | 'updated' | 'document_uploaded' | 'type_changed'
  @Prop({ type: Object, default: null }) changes: Record<string, unknown> | null;
  @Prop({ type: String, default: null }) actorId: string | null;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export const StoreMouHistoryEntrySchema = SchemaFactory.createForClass(StoreMouHistoryEntry);

@Schema({ _id: false })
export class StoreMou {
  /** Fraction 0.20–0.65 of the item price (shipping excluded). */
  @Prop({ type: Number, default: null }) commissionRate: number | null;
  @Prop({ type: Date, default: null }) startDate: Date | null;
  /** null = open-ended. */
  @Prop({ type: Date, default: null }) endDate: Date | null;
  @Prop({ type: String, default: null }) notes: string | null;
  // Signed MOU: private Cloudinary file, viewed only through a short-lived signed URL (admin only).
  @Prop({ type: Object, default: null }) document: { publicId: string; resourceType: string; fileName: string; uploadedAt: Date } | null;
  @Prop({ type: String, default: null }) updatedBy: string | null;
  @Prop({ type: Date, default: null }) updatedAt: Date | null;
  /** Last expiry notice sent ('expiring_soon' | 'expired' + endDate), so each notice goes out once. */
  @Prop({ type: String, default: null }) lastNotice: string | null;
  @Prop({ type: [StoreMouHistoryEntrySchema], default: [] }) history: StoreMouHistoryEntry[];
}
export const StoreMouSchema = SchemaFactory.createForClass(StoreMou);

@Schema({ timestamps: true })
export class Store {
  @Prop({ required: true })
  sellerId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: String, unique: true })
  slug: string;

  @Prop({ type: String, default: null })
  logo: string | null;

  // The currency this seller prices their products in — chosen once at
  // store creation (StoreService.createStore), suggested from the seller's
  // detected country but never forced. Locked immutable the moment this
  // store has its first product (enforced in service layer, not here) to
  // prevent a price number silently being reinterpreted under a different
  // currency later. Nullable at the schema level only so pre-existing
  // stores (created before this field existed) remain readable/writable —
  // the one-time backfill sets them all to 'PKR' (Edudeen was Pakistan-only
  // until this field was introduced).
  @Prop({ type: String, default: null })
  baseCurrency: string | null;

  // Bank / wallet details buyers pay into directly. Sale money goes straight to the
  // seller — Edudeen never holds it (sellers pay the platform a plan fee instead).
  @Prop({ type: Object, default: null })
  directPayment: Record<string, string | null> | null;

  // Seller-stated return policy shown on the product page (advisory: the return/refund
  // request APIs do not enforce windowDays; each request is reviewed by the seller).
  // Saved review-reply snippets (max 5), edited from the seller Reviews page.
  @Prop({ type: [Object], default: [] })
  reviewReplyTemplates: Array<{ id: string; title: string; text: string }>;

  // Chat quick replies live in the `quick_replies` collection; this flag stops the 3 defaults coming back after a delete.
  @Prop({ type: Boolean, default: false })
  quickRepliesSeeded: boolean;

  @Prop({ type: Object, default: null })
  // note = physical items; digitalNote = digital downloads (text only, the real digital rule is "refundable only before download").
  returnPolicy: { returnsAccepted: boolean; windowDays: number; note?: string | null; digitalNote?: string | null } | null;

  // Seller's own delivery charge (store currency). enabled=false/null -> the platform shipping-zone fee is used.
  // freeOverAmount: the store's items subtotal at or above which delivery is free (null = never).
  @Prop({ type: Object, default: null })
  deliverySettings: { enabled: boolean; fee: number; freeOverAmount: number | null } | null;

  // How this store delivers: 'self' (own flat fee), a courier id (Edudeen books it, buyer pays that courier's quote),
  // 'auto' (cheapest available courier) or null = the platform default (rate table / zone fee).
  @Prop({ type: String, default: null })
  deliveryMethod: 'self' | 'tcs' | 'leopards' | 'postex' | 'auto' | null;

  // Where this store's parcels leave from. Used to work out the delivery charge route (same city / province / rest).
  // null = unknown, charged at the nationwide rate.
  @Prop({ type: Object, default: null })
  shipFrom: { city: string; province: string | null } | null;

  // Optional transit days per route {sameCity, sameProvince, national} -> {min,max} whole days. Display only (no fee logic).
  @Prop({ type: Object, default: null })
  deliveryDays: Record<string, { min: number; max: number }> | null;

  // Working days (Sundays not counted) the seller has to mark a physical package shipped. 2 = the old 48 h rule.
  // Snapshotted onto each physical sellerOrder at creation; changing it never rewrites existing orders.
  @Prop({ type: Number, default: 2, min: 1, max: 7 })
  dispatchDays: number;

  // Gift wrap the seller offers on physical orders (store currency). null = offered for free (the original behaviour).
  @Prop({ type: Object, default: null })
  giftWrap: { enabled: boolean; fee: number } | null;

  // Computed hourly from buyer<->seller messages (ResponseStatsService). Null = not enough data.
  @Prop({ type: Object, default: null })
  responseStats: { medianReplyMinutes: number; sampleSize: number; updatedAt: Date } | null;

  // Cached by the same hourly job: response rate (answered within 24 h) + dispatch on time (shipped within 48 h of payment),
  // last 90 days. pct is null while a number has fewer than 10 data points. Never computed per page view.
  @Prop({ type: Object, default: null })
  trustStats: {
    responseRate: { pct: number | null; sample: number };
    dispatch: { pct: number | null; sample: number };
    updatedAt: Date;
  } | null;

  // Seller-written "About us" text for the store's About tab (max 1500). Qualifications / experience live in educatorProfile.
  @Prop({ type: String, default: null })
  aboutBio: string | null;

  // Deprecated — always `categoryIds[0]`, kept in sync for any reader not yet migrated to the array.
  @Prop({ type: String, default: null })
  categoryId!: string | null;

  // Up to 3 main (root) categories this store sells across — picking one covers its whole subtree,
  // so a seller isn't limited to a single subject/kind of product. Locked once the store has products
  // (see StoreService.updateStore), same as the old single categoryId was.
  @Prop({ type: [String], default: [] })
  categoryIds!: string[];

  @Prop({ type: String, default: null })
  description!: string | null;

  // ── Store Settings identity fields (Phase 7) — short marketing line,
  // buyer-facing contact info. Additive, optional, no migration needed.
  @Prop({ type: String, default: null })
  tagline!: string | null;
  @Prop({ type: String, default: null })
  contactEmail!: string | null;
  @Prop({ type: String, default: null })
  contactPhone!: string | null;

  @Prop({
    type: String,
    enum: Object.values(SellerType),
    default: null,
  })
  sellerType!: SellerType | null;

  @Prop({
    type: [String],
    enum: Object.values(ProductType),
    default: [],
  })
  productTypes!: ProductType[];

  /** Running product/variant number used to build this store's SKUs (see products/sku.util.ts). */
  @Prop({ type: Number, default: 0 })
  skuSeq!: number;

  @Prop({
    type: [String],
    enum: Object.values(StoreTool),
    default: [],
  })
  enabledTools!: StoreTool[];

  @Prop({
    type: String,
    enum: Object.values(StorePlan),
    default: StorePlan.STARTER,
  })
  plan!: StorePlan;

  @Prop({ type: Number, default: 100 })
  aiCredits!: number;

  @Prop({ type: [RegisterSchema], default: [] })
  registers: Register[];

  @Prop({ type: [ShiftSchema], default: [] })
  shifts: Shift[];

  @Prop({ type: Object, default: null })
  builderConfig: Record<string, any> | null;

  @Prop({ type: String, default: null })
  coverImage: string | null;

  // Platform-plan-gated features (see EntitlementsService) — dedicated fields
  // rather than buried inside the opaque `builderConfig` blob, so backend
  // enforcement doesn't depend on parsing arbitrary frontend-owned JSON.
  @Prop({ type: String, default: null })
  customDomain: string | null;

  // 'unverified' whenever `customDomain` is first set or changed — flips to
  // 'verified' only once `StoreService.verifyCustomDomain` confirms the
  // domain's own DNS actually CNAMEs to our platform target (see
  // `CUSTOM_DOMAIN_CNAME_TARGET`). Public storefront resolution by domain
  // (`getPublicStoreByDomain`) only ever matches a 'verified' domain, so an
  // unverified/unproven claim can never serve as a live storefront.
  @Prop({ type: String, enum: ['unverified', 'verified'], default: 'unverified' })
  customDomainStatus: 'unverified' | 'verified';

  @Prop({ type: Boolean, default: false })
  whiteLabelEnabled: boolean;

  @Prop({ type: Number, default: 0 })
  followersCount: number;

  /** Admin pin for the home Featured sellers rail: lower number = earlier; null = ranked by score only. */
  @Prop({ type: Number, default: null })
  featuredRank: number | null;

  /** Set when an admin created this store on behalf of a seller (the seller still owns it). */
  @Prop({ type: Object, default: null })
  createdByAdmin?: { adminId: string; at: Date } | null;

  @Prop({ type: String, enum: STORE_MANAGEMENT_TYPES, default: 'self', index: true })
  managementType: StoreManagementType;

  // Internal (notes, history, signed-document id): never in default store reads, so it cannot reach the seller or
  // public store payloads. Read it with an explicit select ('+mou' / 'mou').
  @Prop({ type: StoreMouSchema, default: null, select: false })
  mou: StoreMou | null;

  // Persisted rollup from Rating docs (storeId-scoped) — recalculated by
  // RatingService.recalcStoreRating(), same pattern as Product.averageRating.
  @Prop({ type: Number, default: 0 })
  averageRating: number;

  @Prop({ type: Number, default: 0 })
  reviewCount: number;

  // Marketplace LISTING lifecycle only — deliberately independent of
  // verification (see VerificationStatus below). New stores start 'pending'
  // (a Lead) and an admin must approve them via
  // AdminMarketplaceService.approveLead before they flip to 'active'; today
  // that admin action happens to move both this field and
  // `verificationStatus` together (Edudeen has one review action, not two),
  // but they remain separate fields so that's a business-process fact, not
  // a schema constraint. Every public/browse route already filters
  // `status: 'active'` (see StoreService.getStoreBySlug/discoverStores/
  // etc.), so anything else is automatically excluded from the marketplace
  // with no extra filtering needed. The seller's own dashboard
  // (getMyStores/getStoreById) does NOT filter by status, so the seller can
  // still see and prep their store while it's awaiting review.
  @Prop({ enum: ['pending', 'active', 'rejected', 'suspended'], default: 'pending' })
  status: string;

  // Set by AdminMarketplaceService.rejectLead — shown back to the seller so
  // a rejection isn't a silent dead end.
  @Prop({ type: String, default: null })
  rejectionReason: string | null;

  @Prop({ type: Date, default: null })
  reviewedAt: Date | null;

  // ── Verification classification/state — top-level (not `select: false`):
  // none of these four are sensitive on their own (no tax IDs, no document
  // refs), and `resolveSellerDestinationRemote`, the admin Leads list, and
  // requirement calculation all need them cheaply without opting into the
  // sensitive `verification` blob below. ──

  // Where the seller says they operate — drives requirement calculation
  // (see verification-requirements.config.ts). Defaults to Edudeen's home
  // market; genuinely different per-country legal rules can be added to
  // that config later without touching this field.
  @Prop({ type: String, default: 'PK' })
  country: string;

  @Prop({ type: String, enum: BUSINESS_TYPES, default: null })
  businessType: BusinessType | null;

  // Server-derived from `businessType` via `determineVerificationLevel` —
  // never accepted from the client. Recomputed every time businessType is
  // saved (see StoreService.updateVerification).
  @Prop({ type: String, enum: VERIFICATION_LEVELS, default: null })
  verificationLevel: VerificationLevel | null;

  // The KYC review's own state — independent of `status` above. See
  // `assertValidVerificationTransition` for the allowed transitions.
  @Prop({ type: String, enum: VERIFICATION_STATUSES, default: 'not_started' })
  verificationStatus: VerificationStatus;

  // Business verification (KYC-style) — deliberately `select: false` so it
  // never rides along on any public/storefront/product query by accident;
  // only the seller's own verification endpoints and the admin Leads detail
  // endpoint opt in via `.select('+verification')`. Contains sensitive
  // fields (tax id, ID document refs) that must never reach a public API
  // response.
  @Prop({ type: SellerVerificationSchema, default: () => ({}), select: false })
  verification: SellerVerification;

  // admin-granted badges, e.g. ['top_seller', 'verified', 'featured', 'verified_educator']
  @Prop({ type: [String], default: [] })
  badges: string[];

  // The teacher behind the store, shown to buyers: qualifications, years
  // teaching, subjects and where they've taught. Seller-written; the admin's
  // 'verified_educator' badge is what vouches for it.
  @Prop({
    type: {
      headline: { type: String, default: null },
      qualifications: { type: [String], default: [] },
      experienceYears: { type: Number, default: null },
      subjects: { type: [String], default: [] },
      institutions: { type: [String], default: [] },
      teachingLevels: { type: [String], default: [] },
      // Canonical YouTube / Vimeo watch URL only (validated in store-policies.util). Never raw HTML.
      introVideoUrl: { type: String, default: null },
    },
    default: null,
    _id: false,
  })
  educatorProfile: {
    headline: string | null;
    qualifications: string[];
    experienceYears: number | null;
    subjects: string[];
    institutions: string[];
    teachingLevels: string[];
    introVideoUrl?: string | null;
  } | null;

  // Storefront chips from FIXED lists (store/store-page.util.ts). Set through the Customize-store draft; Publish copies them here.
  @Prop({ type: [String], default: [] })
  gradesServed: string[];
  @Prop({ type: [String], default: [] })
  subjects: string[];
  @Prop({ type: [String], default: [] })
  teachingLanguages: string[];

  // Seller's own shipping text for the public store page (plain text, max 500). Cannot change real shipping rules.
  @Prop({ type: String, default: null })
  shippingNote: string | null;

  // Seller's own product series names (max 30). Offered as a dropdown in the product form; products keep their own `series` text.
  @Prop({ type: [String], default: [] })
  productSeries: string[];

  // Seller FAQ shown on the public store page (max 8, ordered).
  @Prop({ type: [Object], default: [] })
  faqs: Array<{ q: string; a: string }>;

  // Store on holiday (see store-holiday.util.ts). Physical orders pause; digital follows `digitalStillSells`.
  // Absent on old stores = no holiday. Not the announcement-bar type 'holiday'.
  @Prop({ type: Object, default: null })
  holiday: { enabled: boolean; returnDate: Date | null; message: string | null; digitalStillSells: boolean } | null;

  @Prop({ default: false })
  isDelete: boolean;

  // Per-seller Cash-on-Delivery opt-out (see PaymentService.codPayment) —
  // sellers uncomfortable with COD's non-payment/return risk can disable it
  // for their own store. No platform-wide order-value ceiling — COD is
  // available for any amount as long as the store allows it.
  @Prop({ type: Boolean, default: true })
  codEnabled: boolean;

  // The store's own cash-on-delivery rules on top of Edudeen's Trust & Safety check (trust/trust.util StoreCodRules).
  @Prop({ type: Object, default: null })
  codRules: { maxCodPKR: number | null; blockFrom: 'medium' | 'high' | null; alwaysOtp: boolean } | null;

  // Seller-funded "Edudeen Premium" member price. enabled + percent (1-70) apply to every product that has no
  // own Product.premiumDiscountPercent. The seller chooses this; the platform never discounts on their behalf.
  @Prop({ type: Object, default: null })
  premiumDiscount: { enabled: boolean; percent: number } | null;

  // Who ships this store's PHYSICAL orders. 'seller' (default — every existing
  // store): the seller's own courier delivers and collects any COD cash, and
  // the seller manages shipping status/tracking. 'platform': the platform ships
  // and collects COD, an admin manages shipping status/tracking and confirms COD
  // payment. Snapshotted onto each physical sellerOrder at order creation, so
  // changing it only affects NEW orders.
  @Prop({ type: String, enum: ['seller', 'platform'], default: 'seller' })
  fulfillmentMode: string;

  @Prop({ type: StoreSeoSchema, default: () => ({}) })
  seo: StoreSeo;

  // "Manual Pin"/"Seller Featured" collapsed into one mechanism — an ordered
  // list of product ids a seller pins to the top of their storefront. Capped
  // at read-time via PlatformConfig.placementLimits.storeFeaturedProducts.
  @Prop({ type: [String], default: [] })
  pinnedProductIds: string[];

  @Prop({ type: StoreAnnouncementBarSchema, default: () => ({}) })
  announcementBar: StoreAnnouncementBar;
}

export const StoreSchema = SchemaFactory.createForClass(Store);

StoreSchema.index({ sellerId: 1 });
StoreSchema.index({ name: 1 });
StoreSchema.index({ sellerType: 1 });
StoreSchema.index({ averageRating: -1 });
StoreSchema.index({ followersCount: -1 });
// A custom domain can belong to only one live store. Partial so stores WITHOUT a domain (null) and deleted stores don't collide.
StoreSchema.index({ customDomain: 1 }, { unique: true, partialFilterExpression: { customDomain: { $type: 'string' }, isDelete: false } });
