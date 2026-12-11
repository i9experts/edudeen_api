/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from 'src/database/databaseservice';
import { RedisService } from 'src/redis/redis.service';
import { PlatformSeoService } from './platform-seo-settings.service';
import { SeoSchemaGeneratorService } from './seo-schema-generator.service';
import { SITE_ORIGIN } from '../site-origin';

export type SeoEntityType = 'product' | 'category' | 'store';

export interface ResolvedSeoMeta {
  entityType: SeoEntityType;
  entityId: string;
  url: string;
  title: string;
  description: string;
  canonicalUrl: string;
  noindex: boolean;
  ogTitle: string;
  ogDescription: string;
  ogImage: string | null;
  twitterCard: string;
  jsonLd: Record<string, any>[];
}

const PLATFORM_ORIGIN = SITE_ORIGIN;
const CACHE_TTL_SECONDS = 600; // 10 min — same order of magnitude as analytics-cache.util's convention
const META_DESCRIPTION_MAX = 155;
const DEFAULT_DESCRIPTION = 'Edudeen is an education marketplace: worksheets, books, digital downloads and courses for home and classroom from verified sellers.';

/**
 * The meta-delivery engine (see architecture plan Refinement #1). Given
 * `(entityType, entityId)`, walks the fallback chain — entity override →
 * parent (category for products / nothing further for category-store) →
 * global token-templated default — and returns everything a page's `<head>`
 * needs: title, description, canonical, robots, Open Graph, Twitter Card,
 * and JSON-LD. Consumed by `SeoRenderController` (public) and by seller
 * preview endpoints (Phase 7).
 *
 * Redis-cached per entity, invalidated explicitly via `invalidate()` by
 * whatever service writes to that entity's `.seo` field — not on a bare TTL
 * alone, so an edit is reflected immediately rather than up to 10 minutes
 * later.
 */
@Injectable()
export class SeoResolutionService {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly platformSeoService: PlatformSeoService,
    private readonly schemaGenerator: SeoSchemaGeneratorService,
  ) {}

  async resolve(entityType: SeoEntityType, entityIdOrSlug: string): Promise<ResolvedSeoMeta> {
    const cacheKey = this.cacheKey(entityType, entityIdOrSlug);
    if (this.redis.isConnected) {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        try { return JSON.parse(cached) as ResolvedSeoMeta; } catch { /* fall through and recompute */ }
      }
    }

    const resolved = await this.compute(entityType, entityIdOrSlug);
    if (this.redis.isConnected) {
      await this.redis.set(cacheKey, JSON.stringify(resolved), CACHE_TTL_SECONDS);
    }
    return resolved;
  }

  /** For a product slug that was renamed away: the CURRENT slug to 301 bots to (null when slug is current or unknown). */
  async currentSlugForOldProductSlug(slug: string): Promise<string | null> {
    if (typeof slug !== 'string' || !slug || /^[a-f0-9]{24}$/i.test(slug)) return null;
    const { productModel } = this.db.repositories;
    if (await productModel.exists({ slug, isDelete: false })) return null;
    const p: any = await productModel.findOne({ previousSlugs: slug, status: 'active', isDelete: false, isTest: { $ne: true } }).select('slug').lean();
    return p?.slug && p.slug !== slug ? p.slug : null;
  }

  /** Called by any service that writes to Product.seo/Category.seo/Store.seo — must be invoked with the real entityId (not a slug), since that's how the cache key is built for writes. */
  async invalidate(entityType: SeoEntityType, entityId: string): Promise<void> {
    await this.redis.del(this.cacheKey(entityType, entityId));
    // The public endpoint caches under whatever the caller used — the slug too. Deleting only the id key left the
    // slug entry stale for up to 10 minutes, so an unpublished / suspended / noindex-ed entity kept being served.
    try {
      const repos = this.db.repositories;
      const model: any = entityType === 'product' ? repos.productModel : entityType === 'category' ? repos.categoryModel : repos.storeModel;
      const doc = /^[a-f0-9]{24}$/i.test(entityId) ? await model.findById(entityId).select('slug').lean() : null;
      if (doc?.slug) await this.redis.del(this.cacheKey(entityType, doc.slug));
    } catch {
      // a cache-invalidation lookup must never fail the write that triggered it
    }
  }

  private cacheKey(entityType: SeoEntityType, entityIdOrSlug: string): string {
    return `seo:meta:${entityType}:${entityIdOrSlug}`;
  }

  private async compute(entityType: SeoEntityType, entityIdOrSlug: string): Promise<ResolvedSeoMeta> {
    if (entityType === 'product') return this.resolveProduct(entityIdOrSlug);
    if (entityType === 'category') return this.resolveCategory(entityIdOrSlug);
    return this.resolveStore(entityIdOrSlug);
  }

  private async resolveProduct(idOrSlug: string): Promise<ResolvedSeoMeta> {
    const { productModel, productVariantModel, categoryModel, storeModel } = this.db.repositories;
    // Only LIVE products of LIVE stores have public SEO metadata (drafts, scheduled, deleted and suspended-store
    // products used to be readable here: name, description, price).
    const product = await this.findByIdOrSlug(productModel, idOrSlug, 'slug', { status: 'active', isTest: { $ne: true } });
    if (!product) throw new NotFoundException('Product not found.');

    const [category, store, variants] = await Promise.all([
      product.categoryId ? categoryModel.findById(product.categoryId).lean() : null,
      storeModel.findById(product.storeId).lean(),
      productVariantModel.find({ productId: product._id.toString(), isDelete: false }).lean(),
    ]);
    if (!store || (store as any).status !== 'active') throw new NotFoundException('Product not found.');
    const defaultVariant = (variants as any[]).find((v) => v.isDefault) ?? (variants as any[])[0] ?? null;

    const settings = await this.platformSeoService.getSettings();
    const template = settings.metaTemplates?.find((t: any) => t.key === 'product');

    const seo = (product).seo ?? {};
    const categorySeo = (category as any)?.seo ?? {};
    const storeSeo = (store as any)?.seo ?? {};
    const storeName = (store as any)?.name ?? '';

    // Chain: seller meta -> category/store meta -> admin template -> product title / first 155 chars of the description -> Edudeen default.
    // firstText so a blank field never blocks the fallbacks.
    const title = firstText(
      seo.metaTitle, categorySeo.metaTitle, storeSeo.metaTitle,
      renderTemplate(template?.titleTemplate, { productName: product.name, storeName, categoryName: (category as any)?.name }),
      product.name ? `${product.name} | ${storeName || 'Edudeen'}` : '',
    ) || 'Edudeen - Educational resources, books & courses';

    const description = firstText(
      seo.metaDescription, categorySeo.metaDescription, storeSeo.metaDescription,
      renderTemplate(template?.descriptionTemplate, { productName: product.name, storeName }),
      truncate(plainText(product.description), META_DESCRIPTION_MAX),
    ) || DEFAULT_DESCRIPTION;

    const ogImage = firstImage(seo.ogImage, ...(product.images ?? []).slice(0, 1), storeSeo.ogImage, (store as any)?.logo);
    const canonicalUrl = firstText(seo.canonicalUrlOverride) || `${PLATFORM_ORIGIN}/product/${product.slug}`;

    const jsonLd = [
      this.schemaGenerator.buildProductSchema({
        productId: product._id.toString(),
        name: product.name,
        description: plainText(product.description),
        images: (product.images ?? []).filter((i: unknown) => typeof i === 'string' && i.trim()),
        slug: product.slug,
        price: defaultVariant?.price ?? null,
        availability: defaultVariant?.stock > 0 || product.type === 'digital' ? 'InStock' : 'OutOfStock',
        storeName,
        // Real data only: rating shows up in JSON-LD once there is at least one review.
        averageRating: product.averageRating,
        ratingCount: product.totalRatings,
        currency: defaultVariant?.currency ?? (store as any)?.baseCurrency ?? 'USD',
        book: { author: product.author, publisher: product.publisher, edition: product.edition, pages: product.pages, isbn: product.isbn, binding: product.binding, language: product.language, translator: product.translator, originalTitle: product.originalTitle, originalAuthor: product.originalAuthor, bookType: product.bookType },
      }),
      this.schemaGenerator.buildBreadcrumbSchema([
        { name: 'Home', url: PLATFORM_ORIGIN },
        ...(category ? [{ name: (category as any).name, url: `${PLATFORM_ORIGIN}/c/${(category as any).slug || (category as any)._id}` }] : []),
        { name: product.name, url: canonicalUrl },
      ]),
    ];

    return {
      entityType: 'product',
      entityId: product._id.toString(),
      url: canonicalUrl,
      title,
      description,
      canonicalUrl,
      noindex: !!seo.noindex,
      ogTitle: firstText(seo.ogTitle) || title,
      ogDescription: firstText(seo.ogDescription) || description,
      ogImage,
      twitterCard: seo.twitterCard ?? 'summary_large_image',
      jsonLd,
    };
  }

  /** Drops every cached meta entry (all products / stores / categories). Called when catalog or store data changes. */
  async invalidateAll(): Promise<void> {
    try {
      const keys = await this.redis.scanKeys('seo:meta:*', 5000);
      await Promise.all(keys.map((k) => this.redis.del(k)));
    } catch {
      // cache housekeeping must never break the write that triggered it
    }
  }

  private async resolveCategory(idOrSlug: string): Promise<ResolvedSeoMeta> {
    const { categoryModel } = this.db.repositories;
    // Deleted / inactive categories have no public metadata; a non-ObjectId is a 404, not a CastError 500.
    // Addressable by id or by its (full, nested) slug: the web links categories as /c/<slug>.
    if (typeof idOrSlug !== 'string' || !idOrSlug || idOrSlug.length > 200) throw new NotFoundException('Category not found.');
    const isId = /^[a-f0-9]{24}$/i.test(idOrSlug);
    const category = await categoryModel.findOne({ ...(isId ? { _id: idOrSlug } : { slug: idOrSlug }), isDelete: false, status: 'active' }).lean();
    if (!category) throw new NotFoundException('Category not found.');

    const settings = await this.platformSeoService.getSettings();
    const template = settings.metaTemplates?.find((t: any) => t.key === 'category');
    const seo = (category as any).seo ?? {};

    const title = seo.metaTitle
      ?? renderTemplate(template?.titleTemplate, { categoryName: (category as any).name })
      ?? `${(category as any).name} | Edudeen`;
    const description = seo.metaDescription
      ?? renderTemplate(template?.descriptionTemplate, { categoryName: (category as any).name })
      ?? `Shop ${(category as any).name} on Edudeen.`;
    const canonicalUrl = seo.canonicalUrlOverride ?? `${PLATFORM_ORIGIN}/c/${(category as any).slug || (category as any)._id}`;

    return {
      entityType: 'category',
      entityId: (category as any)._id.toString(),
      url: canonicalUrl,
      title,
      description,
      canonicalUrl,
      noindex: !!seo.noindex,
      ogTitle: seo.ogTitle ?? title,
      ogDescription: seo.ogDescription ?? description,
      ogImage: seo.ogImage ?? (category as any).image ?? null,
      twitterCard: seo.twitterCard ?? 'summary_large_image',
      jsonLd: [this.schemaGenerator.buildBreadcrumbSchema([
        { name: 'Home', url: PLATFORM_ORIGIN },
        { name: (category as any).name, url: canonicalUrl },
      ])],
    };
  }

  private async resolveStore(idOrSlug: string): Promise<ResolvedSeoMeta> {
    const { storeModel } = this.db.repositories;
    const store = await this.findByIdOrSlug(storeModel, idOrSlug, 'slug', { status: 'active' });
    if (!store) throw new NotFoundException('Store not found.');

    const settings = await this.platformSeoService.getSettings();
    const template = settings.metaTemplates?.find((t: any) => t.key === 'store');
    const seo = (store).seo ?? {};

    const title = firstText(
      seo.metaTitle,
      renderTemplate(template?.titleTemplate, { storeName: store.name }),
      store.name ? `${store.name} | Edudeen` : '',
    ) || 'Edudeen - Educational resources, books & courses';
    const description = firstText(
      seo.metaDescription,
      renderTemplate(template?.descriptionTemplate, { storeName: store.name }),
      truncate(plainText(store.description), META_DESCRIPTION_MAX),
      store.name ? `Shop ${store.name} on Edudeen.` : '',
    ) || DEFAULT_DESCRIPTION;
    const canonicalUrl = firstText(seo.canonicalUrlOverride) || `${PLATFORM_ORIGIN}/shop/${store.slug}`;

    return {
      entityType: 'store',
      entityId: store._id.toString(),
      url: canonicalUrl,
      title,
      description,
      canonicalUrl,
      noindex: !!seo.noindex,
      ogTitle: firstText(seo.ogTitle) || title,
      ogDescription: firstText(seo.ogDescription) || description,
      ogImage: firstImage(seo.ogImage, store.logo),
      twitterCard: seo.twitterCard ?? 'summary_large_image',
      jsonLd: [this.schemaGenerator.buildStoreSchema({
        storeId: store._id.toString(),
        name: store.name,
        slug: store.slug,
        description: store.description,
        logo: store.logo,
      })],
    };
  }

  /** Products/Stores are addressable by either Mongo _id or their unique slug — tries id first (cheap, indexed), falls back to slug. */
  private async findByIdOrSlug(model: any, idOrSlug: string, slugField = 'slug', extra: Record<string, unknown> = {}) {
    if (typeof idOrSlug !== 'string') return null;
    if (/^[a-f0-9]{24}$/i.test(idOrSlug)) {
      const byId = await model.findOne({ _id: idOrSlug, isDelete: false, ...extra }).lean();
      if (byId) return byId;
    }
    return model.findOne({ [slugField]: idOrSlug, isDelete: false, ...extra }).lean();
  }
}

function renderTemplate(template: string | undefined | null, tokens: Record<string, string | undefined>): string | null {
  if (!template) return null;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => tokens[key] ?? '');
}

/** First value that is real text. `??` keeps '' / '   ', so a blank seller meta field used to win over every fallback. */
export function firstText(...values: Array<unknown>): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** First usable absolute image URL (http/https); a site-relative path becomes absolute. Blank / junk is skipped. */
export function firstImage(...values: Array<unknown>): string | null {
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const s = v.trim();
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/') && !s.startsWith('//')) return `${PLATFORM_ORIGIN}${s}`;
  }
  return null;
}

/** Seller descriptions may hold HTML/entities: meta and JSON-LD need one line of plain text. */
export function plainText(text: string | null | undefined): string {
  if (!text) return '';
  return String(text)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text: string | null | undefined, maxLength: number): string {
  if (!text) return '';
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`;
}
