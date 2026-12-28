/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { actingStaffPlugin } from '../../common/acting-staff.context';
import { attachProductLiveHooks } from '../../email-alerts/product-live.hooks';
import { Document } from 'mongoose';
import { SeoMeta, SeoMetaSchema } from 'src/seo/schemas/seo-meta.schema';
import { AUDIENCES, CURRICULA, PRODUCT_LANGUAGES, type Audience, type ProductLanguage } from 'src/common/edu-filters.const';

// The lists now live in common/edu-filters.const.ts (grouped by region for a global marketplace); re-exported so existing imports keep working.
export { CURRICULA, AUDIENCES } from 'src/common/edu-filters.const';
export type { Curriculum, Audience } from 'src/common/edu-filters.const';

export type ProductDocument = Product & Document;

export enum ProductType {
  PHYSICAL = 'physical',
  DIGITAL = 'digital',
  // EDUCATIONAL was retired: those products are migrated to digital. educationLevel/customLevel below are legacy read-only data (class matching for old rows).
}

export enum EducationLevel {
  PRESCHOOL             = 'preschool',
  PRIMARY_SCHOOL        = 'primary_school',
  MIDDLE_SCHOOL         = 'middle_school',
  SECONDARY_SCHOOL      = 'secondary_school',
  COLLEGE               = 'college',
  UNIVERSITY            = 'university',
  PROFESSIONAL_COURSES  = 'professional_courses',
  ISLAMIC_EDUCATION     = 'islamic_education',
  OTHER                 = 'other',
}

export enum LicenseType {
  PERSONAL = 'personal',                 // Personal Use Only
  SINGLE_CLASSROOM = 'single_classroom', // One teacher, one classroom
  SCHOOL = 'school',                     // Entire school building
  COMMERCIAL = 'commercial',             // Use in their business
}

export enum DownloadLimit {
  UNLIMITED = 'unlimited',
  ONE = '1',
  THREE = '3',
  FIVE = '5',
}

// ---- digital sub-schemas (sirf digital/educational ke liye) ----

@Schema({ _id: false })
export class DigitalFile {
  @Prop({ required: true })
  url: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: Number, default: null })
  size: number | null; // bytes

  @Prop({ type: String, default: null })
  mimeType: string | null;

  // PDF page count, filled in best-effort after save (null = unknown / not a PDF)
  @Prop({ type: Number, default: null })
  pageCount?: number | null;
}
export const DigitalFileSchema = SchemaFactory.createForClass(DigitalFile);

@Schema({ _id: false })
export class DigitalPreview {
  @Prop({ default: false })
  enabled: boolean;

  // index into DigitalConfig.files — which uploaded file the preview is derived from
  @Prop({ type: Number, default: null })
  sourceFileIndex: number | null;

  // ── server-managed only (never set directly by the seller-facing request body) ──
  // PDFs/audio are stored as resource_type 'raw' (see UploadService.getResourceType),
  // but Cloudinary can only rasterize PDF pages / trim clips on 'image'/'video'
  // resource types. These two fields point at a lazily-created shadow copy of the
  // source asset under a transform-capable resource type, prepared once when the
  // seller enables preview (see ProductsService.prepareDigitalPreview). Stay null
  // for image/video source files, which are already transform-capable in place.
  @Prop({ type: String, default: null })
  previewSourcePublicId: string | null;

  @Prop({ type: String, enum: ['image', 'video'], default: null })
  previewSourceResourceType: 'image' | 'video' | null;

  // url of the file the preview was built from (the seller's free sample, else files[sourceFileIndex])
  @Prop({ type: String, default: null })
  previewSourceUrl: string | null;
}
export const DigitalPreviewSchema = SchemaFactory.createForClass(DigitalPreview);

@Schema({ _id: false })
export class DigitalConfig {
  @Prop({ type: [DigitalFileSchema], default: [] })
  files: DigitalFile[];

  // Sum of the PDF pages of iles (public as digital.pageCount); null = unknown
  @Prop({ type: Number, default: null })
  pageCount?: number | null;

  @Prop({ type: String, enum: Object.values(DownloadLimit), default: DownloadLimit.UNLIMITED })
  downloadLimit: DownloadLimit;

  @Prop({ type: Number, default: null })
  linkExpiryDays: number | null; // null = never expires

  @Prop({ default: false })
  pdfStampingEnabled: boolean;

  @Prop({ type: String, enum: Object.values(LicenseType), default: LicenseType.PERSONAL })
  licenseType: LicenseType;

  @Prop({ type: String, default: null })
  buyerDeliveryMessage: string | null;

  @Prop({ type: DigitalPreviewSchema, default: () => ({}) })
  preview: DigitalPreview;

  // A free sample anyone can download before buying (a few pages, one
  // worksheet). Kept separate from `files`, which only buyers ever get.
  @Prop({ type: DigitalFileSchema, default: null })
  sampleFile: DigitalFile | null;
}
export const DigitalConfigSchema = SchemaFactory.createForClass(DigitalConfig);


/** License a buyer can choose when the seller offers more than one (stored as a variant option). */
export const LICENSE_OPTION_NAME = 'License';
export const LICENSE_OPTION_LABEL: Record<string, string> = {
  personal: 'Personal use',
  single_classroom: 'One classroom',
  school: 'Whole school',
  commercial: 'Commercial',
};

export const DELIVERY_FORMATS = ['download', 'course'] as const;
export type DeliveryFormat = (typeof DELIVERY_FORMATS)[number];

// ---- main product ----

@Schema({ timestamps: true })
export class Product {

  @Prop({ required: true })
  sellerId: string;

  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: String, unique: true })
  slug: string;

  @Prop({ type: String, required: true })
  description: string;

  @Prop({ type: String, enum: Object.values(ProductType), required: true })
  productType: ProductType;

  // hamesha 'physical' ya 'digital' — educational bhi digital count hota hai
  @Prop({ type: String, enum: ['physical', 'digital'], required: true })
  type: string;

  @Prop({ type: String, required: true })
  categoryId: string;

  @Prop({ type: String, default: null })
  subCategoryId: string | null;

  // sirf productType === 'educational' ke liye — controlled Tier-1 taxonomy (9 values)
  @Prop({ type: String, enum: Object.values(EducationLevel), default: null })
  educationLevel: EducationLevel | null;

  // sirf educationLevel === 'other' ke liye — seller ka raw free-text label
  @Prop({ type: String, default: null })
  customLevel: string | null;

  // customLevel se derive hota hai (regex + alias lookup) — sirf grouping/filtering ke liye,
  // buyer ko raw nahi dikhaya jata (see EducationLevelService.normalizeCustomLevel)
  @Prop({ type: String, default: null })
  normalizedCustomLevel: string | null;

  // Exam boards / syllabi this follows (see CURRICULA) — any product type.
  @Prop({ type: [String], enum: CURRICULA, default: [] })
  curricula: string[];

  // Who the resource is for (kids, parents, teachers, schools, ...). A buyer filter that sits beside the category
  // tree instead of inside it, so one product is not filed in several places. [] = not stated (old products).
  @Prop({ type: [String], enum: AUDIENCES, default: [] })
  audiences: Audience[];

  // Suitable ages, e.g. 6–8. Either end may be open.
  @Prop({ type: Number, default: null })
  ageMin: number | null;

  @Prop({ type: Number, default: null })
  ageMax: number | null;

  // Optional class range the product suits (values from class-levels.ts), e.g. class-2..class-4.
  // No class data = matched through its coarse educationLevel instead.
  @Prop({ type: String, default: null })
  classFrom: string | null;

  @Prop({ type: String, default: null })
  classTo: string | null;

  // Optional language of the content (shown in the product-page facts row). null = not stated (all old products).
  @Prop({ type: String, enum: PRODUCT_LANGUAGES, default: null })
  language: ProductLanguage | null;

  // Optional book details (Details tab / facts row). null = not stated; never required.
  @Prop({ type: String, maxlength: 120, default: null })
  author: string | null;

  @Prop({ type: String, maxlength: 120, default: null })
  publisher: string | null;

  @Prop({ type: String, maxlength: 60, default: null })
  edition: string | null;

  // Optional chapter / unit the resource covers ("Unit 3: Fractions"). null = not stated.
  @Prop({ type: String, maxlength: 80, default: null })
  unit: string | null;

  // Optional online practice (MCQ + short answer) for digital products: { questions[], previewCount }. Answers live here,
  // so public views only get counts (product-public-view.util). null = none.
  @Prop({ type: Object, default: null })
  practice: { questions: Record<string, unknown>[]; previewCount: number } | null;

  // More optional book details. null = not stated. isbn is stored as digits only (10 or 13, checksum-valid).
  @Prop({ type: Number, min: 1, default: null })
  pages: number | null;

  @Prop({ type: String, maxlength: 13, default: null })
  isbn: string | null;

  @Prop({ type: String, enum: ['paperback', 'hardcover', 'spiral'], default: null })
  binding: 'paperback' | 'hardcover' | 'spiral' | null;

  // Optional kind of resource (digital products; browse filter). null = not stated (all old products).
  @Prop({ type: String, enum: ['worksheet', 'lesson', 'assessment', 'activity_game', 'unit_plan', 'presentation', 'book_ebook', 'past_paper', 'notes', 'flashcards', 'printable', 'chart_poster', 'certificate', 'planner', 'other'], default: null })
  resourceType: 'worksheet' | 'lesson' | 'assessment' | 'activity_game' | 'unit_plan' | 'presentation' | 'book_ebook' | 'past_paper' | 'notes' | 'flashcards' | 'printable' | 'chart_poster' | 'certificate' | 'planner' | 'other' | null;

  // Optional series (e.g. "Maths Workbook"). Products of the SAME store with the same series name are listed in a table
  // on the product page, ordered by seriesOrder. Old products: null.
  @Prop({ type: String, maxlength: 80, default: null })
  series: string | null;

  @Prop({ type: Number, min: 1, max: 999, default: null })
  seriesOrder: number | null;

  // Book versions (all optional; null = not stated = a normal / original listing). `workKey` is derived on save from
  // originalTitle + originalAuthor (see book-versions.util.ts) and links versions of the same book across sellers.
  @Prop({ type: String, enum: ['original', 'translation', 'commentary', 'summary'], default: null })
  bookType: 'original' | 'translation' | 'commentary' | 'summary' | null;

  @Prop({ type: String, maxlength: 150, default: null })
  originalTitle: string | null;

  @Prop({ type: String, maxlength: 120, default: null })
  originalAuthor: string | null;

  @Prop({ type: String, maxlength: 120, default: null })
  translator: string | null;

  @Prop({ type: String, maxlength: 120, default: null })
  commentator: string | null;

  @Prop({ type: String, maxlength: 300, default: null, index: true })
  workKey: string | null;

  // How the product card is drawn: 'book' (book-cover shape) or 'flat' (plain photo, e.g. toys, stationery).
  // null = legacy listing, shown as a book like before. Required to publish new listings.
  @Prop({ type: String, enum: ['book', 'flat'], default: null })
  coverStyle: 'book' | 'flat' | null;

  // Physical products: what kind of parcel it is and its packed size (cm). Drives the weight-based delivery charge
  // (checkout/shipping-rate.util.ts). parcelType null = legacy product, treated as 'standard'.
  @Prop({ type: String, enum: ['document', 'standard', 'fragile', 'bulky'], default: null })
  parcelType: 'document' | 'standard' | 'fragile' | 'bulky' | null;

  // Physical products: optional dispatch time in working days (1-7) that overrides the store's. A package uses the largest value among its items.
  @Prop({ type: Number, default: null, min: 1, max: 7 })
  dispatchDaysOverride: number | null;

  @Prop({ type: Object, default: null })
  packageCm: { l: number; w: number; h: number } | null;

  // How a digital product reaches the buyer: files to download, an online
  // course built in the course builder.
  // No enum validator on purpose: retired legacy docs may still hold 'live_class'; input is checked by cleanDeliveryFormat.
  @Prop({ type: String, default: 'download' })
  deliveryFormat: DeliveryFormat;

  // product gallery / cover images (dono type ke liye)
  @Prop({ type: [String], default: [] })
  images: string[];

  // How photos sit in square tiles: 'cover' fills the tile (crops edges), 'contain' shows the whole photo
  // (letterboxed), for landscape/square shots such as page spreads.
  @Prop({ type: String, enum: ['cover', 'contain'], default: 'cover' })
  imageFit: 'cover' | 'contain';

  // Set when an Edudeen team member creates/edits this listing in a manage-as-seller session (acting-staff.context.ts).
  // Internal (select: false): never sent to buyers/sellers; team KPI reports select them explicitly.
  @Prop({ type: String, default: null, select: false })
  createdByStaffId: string | null;

  @Prop({ type: String, default: null, select: false })
  lastEditedByStaffId: string | null;

  @Prop({ type: Date, default: null, select: false })
  lastEditedByStaffAt: Date | null;

  // Optional product video: { url, posterUrl, frontFirst }. Cards always show a picture; the product page gallery plays it.
  @Prop({ type: Object, default: null })
  video: { url: string; posterUrl: string | null; frontFirst: boolean } | null;

  // Pictures the seller adds INSIDE the description (shown in the product page Description tab). Max 6.
  @Prop({ type: [String], default: [] })
  descriptionImages: string[];

  // Optional "Look inside" sample pages (book pages, worksheets). Array order = page order. Max 6. Old products: [].
  @Prop({ type: [String], default: [] })
  samplePages: string[];

  @Prop({ type: [String], default: [] })
  tags: string[];

  // digital/educational config — physical pe null rahega
  @Prop({ type: DigitalConfigSchema, default: null })
  digital: DigitalConfig | null;

  // analytics
  @Prop({ default: 0 })
  viewCount: number;

  @Prop({ default: 0 })
  wishlistCount: number;

  @Prop({ default: 0 })
  purchaseCount: number;

  @Prop({ default: 0 })
  averageRating: number;

  @Prop({ default: 0 })
  ratingSum: number;

  @Prop({ default: 0 })
  totalRatings: number;

  @Prop({ type: Date, default: null })
  lastViewedAt: Date | null;

  @Prop({ type: Date, default: null })
  lastPurchasedAt: Date | null;

  @Prop({ type: Date, default: null })
  lastWishlistedAt: Date | null;

  // pending_review / rejected come from the admin listing review (see
  // resolveSellerPublishStatus); every public query only shows 'active'.
  @Prop({ enum: ['active', 'inactive', 'draft', 'scheduled', 'pending_review', 'rejected'], default: 'draft' })
  status: string;

  // When an admin approved the listing; once set, the seller can publish and
  // unpublish freely without another review.
  @Prop({ type: Date, default: null })
  approvedAt: Date | null;

  // The reviewer's note to the seller (why it was rejected, what to fix).
  @Prop({ type: String, default: null })
  reviewNote: string | null;

  @Prop({ type: Date, default: null })
  reviewedAt: Date | null;

  @Prop({ type: Date, default: null })
  scheduledAt: Date | null;

  // early_access plan benefit — non-subscribers can't see this product until this passes
  @Prop({ type: Date, default: null })
  earlyAccessUntil: Date | null;

  @Prop({ default: false })
  isListedOnEdudeen: boolean;

  // Admin campaigns (sales) the seller chose for THIS product. See
  // marketing/campaign-eligibility.util.ts for the rule (strict opt-in: only ticked products are in a campaign).
  @Prop({ type: [String], default: [] })
  campaignIds: string[];

  // Seller-funded Edudeen Premium price: optional per-product override of Store.premiumDiscount.percent
  // (1-70). null = follow the store setting. Premium members only; the seller bears this discount.
  @Prop({ type: Number, default: null })
  premiumDiscountPercent: number | null;

  // The seller turned the Premium member discount OFF for this product (e.g. to join a platform sale, or to opt out of
  // a store-wide default). A product has EITHER a Premium offer OR a platform sale, never both.
  @Prop({ type: Boolean, default: false })
  premiumOptOut: boolean;

  // Seller's own "running low" line (whole 0..1000). null / missing = platform default 10 (see inventory/stock-threshold.util).
  @Prop({ type: Number, default: null })
  lowStockThreshold: number | null;

  // admin marketplace-management toggle — highlights the listing on the
  // marketplace homepage, separate from seller-controlled fields above
  @Prop({ default: false })
  isFeatured: boolean;

  // Admin-only QA flag: a test listing is hidden from EVERY public surface (browse, search, sitemap, rails...).
  // Unset on old documents, so public queries use { isTest: { $ne: true } }, never $eq false.
  @Prop({ default: false })
  isTest: boolean;

  // Old slugs after a rename (kept so old links still resolve and redirect to the current slug).
  @Prop({ type: [String], default: [] })
  previousSlugs: string[];

  // Review flags set by the server (e.g. 'contact_info' = the text shows a phone / WhatsApp / email). Cleared on admin approval.
  @Prop({ type: [String], default: [] })
  flags: string[];

  // The matched text behind the flags, shown to the admin reviewer.
  @Prop({ type: [String], default: [] })
  contactMatches: string[];

  @Prop({ type: String, default: null })
  flagReason: string | null;

  // "needs_review" quality flag (see product-quality.util.ts): the plain-text reasons, the signature of the reasons an
  // admin last approved (the same reasons are then not flagged again), and the admin's "please fix" note.
  @Prop({ type: [String], default: [] })
  qualityReasons: string[];

  @Prop({ type: String, default: null })
  qualityApprovedSig: string | null;

  @Prop({ type: Object, default: null })
  qualityFixRequest: { note: string; at: Date; by: string } | null;

  // Admin "hide from recommendations": out of the product-page rails and search, still reachable by direct URL and on the
  // store page. All optional with no default (a missing field = not hidden), so no migration. Reason/admin never public.
  @Prop({ type: Boolean })
  hiddenFromRecommendations?: boolean;

  @Prop({ type: String })
  recommendationHiddenReason?: string | null;

  @Prop({ type: String })
  recommendationHiddenBy?: string | null;

  @Prop({ type: Date })
  recommendationHiddenAt?: Date | null;

  // Seller edits to a LIVE (admin-approved) listing wait here until an admin approves them; the live fields stay as
  // they were. `changes` is a $set-ready object. Reject drops it; approve applies it (see AdminMarketplaceService).
  @Prop({ type: Object, default: null })
  pendingEdit: { changes: Record<string, unknown>; submittedAt: Date; fields: string[] } | null;

  // Why the last edit was sent back, so the seller can see it (cleared by the next submitted edit).
  @Prop({ type: Object, default: null })
  lastEditRejection: { reason: string; at: Date } | null;

  // Admin-assigned trust badges (set in the listing review; see products/trust-badges.util.ts).
  // Plain nested object, null until an admin sets something.
  @Prop({ type: Object, default: null })
  trust: { scholarReviewed: boolean; ageAppropriateMin: number | null; ageAppropriateMax: number | null; reviewedAt?: Date; reviewedBy?: string } | null;

  // Set while the store's platform plan is expired: the listing was live ('active' / 'scheduled')
  // and was hidden by plan-listing-sync; it is restored to this status when the store has a plan again.
  @Prop({ type: String, default: null })
  pausedFromStatus: string | null;

  @Prop({ type: Date, default: null })
  pausedByPlanAt: Date | null;

  // Set when the listing was hidden because the whole product ran out of stock (physical, not unlimited).
  // Separate from pausedFromStatus on purpose: the plan sync must never restore a stock-hidden product.
  // Only products carrying this marker are switched back on when stock returns.
  @Prop({ type: Date, default: null })
  pausedByStockAt: Date | null;

  @Prop({ type: String, default: null })
  statusBeforeStock: string | null;

  @Prop({ default: false })
  isDelete: boolean;

  // Set only by an admin takedown (policy / copyright). Distinguishes it from
  // a seller deleting their own listing: past buyers keep download access
  // after a seller delete, but not after an admin takedown.
  @Prop({ default: false })
  removedByAdmin: boolean;

  /** Why an admin removed the listing (also sent to the seller and kept in the activity log). */
  @Prop({ type: String, default: null })
  removalReason: string | null;

  // Urdu copy (AI-translated drafts the seller reviews; shown to buyers browsing in Urdu).
  @Prop({ type: String, default: null })
  nameUr: string | null;

  @Prop({ type: String, default: null })
  descriptionUr: string | null;

  // AI pre-moderation result for the admin listing review (advisory only, admin decides) and the cached review summary.
  @Prop({ type: Object, default: null })
  aiReview: Record<string, any> | null;

  @Prop({ type: Object, default: null })
  aiReviewSummary: Record<string, any> | null;

  // True for a draft created from an AI-generated worksheet/quiz (AI Studio "Save as digital product"). Seller reviews and publishes manually.
  @Prop({ type: Boolean, default: false })
  aiGenerated: boolean;

  // SEO overrides — see seo/schemas/seo-meta.schema.ts. Absent/empty until a
  // seller edits it or SeoAiService generates a suggestion; falls back to
  // category → store → global template via SeoResolutionService.
  @Prop({ type: SeoMetaSchema, default: () => ({}) })
  seo: SeoMeta;
}

export const ProductSchema = SchemaFactory.createForClass(Product);
// "Product went live" signal for the search-alert e-mails (email-alerts). Hooks only report ids; they never alter a write.
attachProductLiveHooks(ProductSchema);
ProductSchema.plugin(actingStaffPlugin, { createdField: 'createdByStaffId', editedField: 'lastEditedByStaffId', editedAtField: 'lastEditedByStaffAt' });
ProductSchema.index({ createdByStaffId: 1 }, { partialFilterExpression: { createdByStaffId: { $type: 'string' } } });

// Products hidden because they ran out of stock (small set; the stock sync looks them up every minute).
ProductSchema.index({ pausedByStockAt: 1 }, { partialFilterExpression: { pausedByStockAt: { $type: 'date' } } });

// Weighted text index for search by photo (ai-studio image-search): relevance-ranked over the WHOLE catalogue, so it keeps
// working at millions of products. `default_language: 'none'` = no stemming / stop words (Urdu, Roman Urdu, English alike).
// `language_override` MUST point at a field no product has: Product.language ('ur' | 'en' | 'ar' | 'mixed') would
// otherwise be read by MongoDB as a text-language override and reject the write.
ProductSchema.index(
  { name: 'text', nameUr: 'text', originalTitle: 'text', tags: 'text', author: 'text', publisher: 'text', description: 'text' },
  { name: 'product_text_search', default_language: 'none', language_override: '_textLangUnused', weights: { name: 10, nameUr: 10, originalTitle: 6, tags: 5, author: 3, publisher: 2, description: 1 } },
);

ProductSchema.index({ curricula: 1 });
ProductSchema.index({ audiences: 1 });
ProductSchema.index({ sellerId: 1 });
ProductSchema.index({ storeId: 1, campaignIds: 1 });
ProductSchema.index({ storeId: 1 });
ProductSchema.index({ name: 1 });
ProductSchema.index({ categoryId: 1 });
ProductSchema.index({ productType: 1 });
ProductSchema.index({ educationLevel: 1 });
ProductSchema.index({ classFrom: 1, classTo: 1 });
ProductSchema.index({ normalizedCustomLevel: 1 });
ProductSchema.index({ type: 1 });
ProductSchema.index({ purchaseCount: -1 });
ProductSchema.index({ viewCount: -1 });
ProductSchema.index({ tags: 1 });
ProductSchema.index({ status: 1 });
// perf: compound indexes for hot query paths (additive)
ProductSchema.index({ storeId: 1, status: 1, isDelete: 1 });
ProductSchema.index({ status: 1, isDelete: 1, createdAt: -1 });
ProductSchema.index({ isTest: 1 });
ProductSchema.index({ previousSlugs: 1 });
ProductSchema.index({ categoryId: 1, status: 1, isDelete: 1 });
ProductSchema.index({ scheduledAt: 1 });
// Public browse (products-by-category): the filter prefix + the default / popularity / rating sorts.
ProductSchema.index({ status: 1, isDelete: 1, isFeatured: -1, createdAt: -1 });
ProductSchema.index({ status: 1, isDelete: 1, purchaseCount: -1 });
ProductSchema.index({ status: 1, isDelete: 1, subCategoryId: 1 });