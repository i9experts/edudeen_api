/* eslint-disable prettier/prettier */
import { Injectable, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { GuidesService } from 'src/guides/guides.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { DatabaseService } from 'src/database/databaseservice';
import { QUEUE_NAMES, SEO_SITEMAP_REGENERATE_JOB } from 'src/queues/queue.constants';
import { SITEMAP_URL_LIMIT_PER_CHUNK, SitemapType } from '../schemas/seo-sitemap-cache.schema';

import { RESOURCE_TYPE_LABELS, STATIC_PAGES } from './seo-prerender.service';
import { buildBrowseCombos } from './browse-combos.util';
import { SITE_ORIGIN } from '../site-origin';

const PLATFORM_ORIGIN = SITE_ORIGIN;

/**
 * Chunked sitemap generation — see architecture plan Refinement #7. Each
 * `SeoSitemapCache` document holds one chunk of at most
 * `SITEMAP_URL_LIMIT_PER_CHUNK` URLs; `getSitemapIndex()` lists every chunk
 * across every type/store so `/sitemap.xml` can reference them all.
 * Regeneration always runs on the `seo-sitemap` queue (never inline in an
 * HTTP request) since a full-catalog rebuild can take real time.
 */
@Injectable()
export class SeoSitemapService implements OnApplicationBootstrap {
  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(QUEUE_NAMES.SEO_SITEMAP) private readonly sitemapQueue: Queue,
    @Optional() private readonly guides?: GuidesService,
  ) {}

  /** Called by the admin/seller "regenerate" endpoint and by the daily cron — always queues, never runs inline. */
  async enqueueRegenerate(scope: { type?: SitemapType; storeId?: string } = {}): Promise<{ queued: true }> {
    // BullMQ silently ignores add() when a job with the same id is still kept (completed jobs are kept), so a fixed id
    // meant only the very first rebuild ever ran. The minute bucket still merges double clicks / several instances.
    await this.sitemapQueue.add(SEO_SITEMAP_REGENERATE_JOB, scope, {
      jobId: `regen-${scope.type ?? 'all'}-${scope.storeId ?? 'platform'}-${Math.floor(Date.now() / 60_000)}`,
    });
    return { queued: true };
  }

  /** After a deploy or restart: rebuild at once when the sitemap is missing or more than a day old. */
  async onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test') return;
    try {
      const latest: any = await this.db.repositories.seoSitemapCacheModel.findOne({}).sort({ generatedAt: -1 }).select('generatedAt').lean();
      const at = latest?.generatedAt ? new Date(latest.generatedAt).getTime() : 0;
      if (Date.now() - at > 24 * 3600_000) await this.enqueueRegenerate();
    } catch {
      // Never block start-up on the sitemap; the daily cron tries again.
    }
  }

  async getStatus() {
    const chunks = await this.db.repositories.seoSitemapCacheModel
      .find({})
      .select('type storeId chunkIndex urlCount generatedAt')
      .lean();
    const totalUrls = chunks.reduce((sum, c: any) => sum + (c.urlCount ?? 0), 0);
    const lastGeneratedAt = chunks.reduce((latest: Date | null, c: any) => {
      if (!c.generatedAt) return latest;
      return !latest || c.generatedAt > latest ? c.generatedAt : latest;
    }, null as Date | null);
    return { chunkCount: chunks.length, totalUrls, lastGeneratedAt, chunks };
  }

  /** Invoked by SeoSitemapProcessor — does the real work off the request path. */
  async regenerate(scope: { type?: SitemapType; storeId?: string } = {}): Promise<void> {
    const types: SitemapType[] = scope.type ? [scope.type] : ['products', 'stores', 'categories', 'pages', 'storefront_content'];
    for (const type of types) {
      if (type === 'products') await this.regenerateProducts(scope.storeId);
      else if (type === 'stores') await this.regenerateStores();
      else if (type === 'categories') await this.regenerateCategories();
      else if (type === 'pages') await this.regeneratePages();
      else if (type === 'storefront_content') await this.regenerateStorefrontContent();
    }
  }

  private async regenerateProducts(storeId?: string) {
    const { productModel } = this.db.repositories;
    // Live, non-test, non-noindex products only (drafts, scheduled, pending review, rejected and hidden are excluded).
    const filter: Record<string, any> = { status: 'active', isDelete: false, isTest: { $ne: true }, 'seo.noindex': { $ne: true } };
    // Only products of LIVE stores are indexed (suspended/pending stores' products used to be listed).
    const liveStores = await this.db.repositories.storeModel
      .find({ status: 'active', isDelete: false, ...(storeId ? { _id: storeId } : {}) }).select('_id').lean();
    filter.storeId = { $in: liveStores.map((st: { _id: { toString(): string } }) => st._id.toString()) };

    const cursor = productModel.find(filter).select('slug updatedAt').lean().cursor();
    const urls: Array<{ loc: string; lastmod?: Date }> = [];
    for await (const doc of cursor as any) {
      urls.push({ loc: `${PLATFORM_ORIGIN}/product/${doc.slug}`, lastmod: doc.updatedAt });
    }
    await this.writeChunks('products', storeId ?? null, urls);
  }

  private async regenerateStores() {
    const { storeModel, productModel } = this.db.repositories;
    // Stores with no live product are 'Not visible yet' -> not in the sitemap.
    const withProducts = await productModel.distinct('storeId', { isDelete: false, status: 'active', isTest: { $ne: true } });
    const stores = await storeModel.find({ _id: { $in: withProducts }, status: 'active', isDelete: false, 'seo.noindex': { $ne: true } }).select('slug updatedAt').lean();
    // The storefront lives at /shop/<slug> on edudeen.com (the canonical URL the prerender also uses).
    const urls = stores.map((s: any) => ({ loc: `${PLATFORM_ORIGIN}/shop/${s.slug}`, lastmod: s.updatedAt }));
    await this.writeChunks('stores', null, urls);
  }

  private async regenerateCategories() {
    const { categoryModel } = this.db.repositories;
    // Pre-migration categories without a slug yet (backfilled lazily on next
    // read via CategoriesService.ensureSlug) are skipped here rather than
    // emitting a broken `/marketplace/undefined` sitemap entry.
    const categories = await categoryModel
      .find({ status: 'active', isDelete: false, slug: { $exists: true, $ne: null }, 'seo.noindex': { $ne: true } })
      .select('slug updatedAt')
      .lean();
    const urls = categories.map((c: any) => ({ loc: `${PLATFORM_ORIGIN}/c/${c.slug}`, lastmod: c.updatedAt }));
    await this.writeChunks('categories', null, urls);
  }

  private async regeneratePages() {
    const { seoLandingPageModel } = this.db.repositories;
    const pages = await seoLandingPageModel.find({ status: 'published', isDelete: false }).select('slug updatedAt').lean();
    // The home page and the public static pages always come first.
    const staticUrls = [{ loc: `${PLATFORM_ORIGIN}/` }, ...Object.values(STATIC_PAGES).map((p) => ({ loc: `${PLATFORM_ORIGIN}${p.path}` }))];
    const browseUrls = (await this.browseCombos()).map((c) => ({ loc: `${PLATFORM_ORIGIN}/browse/${c.cls}${c.slug ? `/${c.slug}` : ''}` }));
    const guides = this.guides ? await this.guides.publishedForSitemap().catch(() => []) : [];
    const guideUrls = guides.length
      ? [{ loc: `${PLATFORM_ORIGIN}/guides` }, ...guides.map((g) => ({ loc: `${PLATFORM_ORIGIN}/guides/${g.slug}`, lastmod: g.updatedAt ?? undefined }))]
      : [];
    const posts = this.guides ? await this.guides.publishedForSitemap('post').catch(() => []) : [];
    const blogUrls = posts.length
      ? [{ loc: `${PLATFORM_ORIGIN}/blog` }, ...posts.map((g) => ({ loc: `${PLATFORM_ORIGIN}/blog/${g.slug}`, lastmod: g.updatedAt ?? undefined }))]
      : [];
    const landingUrls = (await this.landingPaths()).map((p) => ({ loc: `${PLATFORM_ORIGIN}${p}` }));
    const urls = [...staticUrls, ...landingUrls, ...guideUrls,...blogUrls, ...pages.map((p: any) => ({ loc: `${PLATFORM_ORIGIN}/pages/${p.slug}`, lastmod: p.updatedAt })), ...browseUrls];
    await this.writeChunks('pages', null, urls);
  }

  /** `/free`, `/courses` and `/resources/:type`, only the ones that have >= 1 live product. A failure must not break the sitemap. */
  private async landingPaths(): Promise<string[]> {
    try {
      const { productModel, productVariantModel, storeModel } = this.db.repositories;
      const liveStores = await storeModel.find({ status: 'active', isDelete: false }).select('_id').lean();
      const live = { status: 'active', isDelete: false, isTest: { $ne: true }, 'seo.noindex': { $ne: true }, storeId: { $in: liveStores.map((s: any) => String(s._id)) } };
      const freeIds = await productVariantModel.distinct('productId', { price: 0, isDelete: false });
      const hasFree = freeIds.length ? await productModel.exists({ ...live, _id: { $in: freeIds } }) : null;
      const hasCourse = await productModel.exists({ ...live, deliveryFormat: 'course' });
      const types: unknown[] = await productModel.distinct('resourceType', live);
      return [
        ...(hasFree ? ['/free'] : []),
        ...(hasCourse ? ['/courses'] : []),
        ...Object.keys(RESOURCE_TYPE_LABELS).filter((t) => types.includes(t)).map((t) => `/resources/${t}`),
      ];
    } catch {
      return [];
    }
  }

  /** `/browse/:class[/:subject]` pages that have >= 1 live product (capped).A failure here must not break the rest of the sitemap. */
  private async browseCombos() {
    try {
      const { productModel, categoryModel, storeModel } = this.db.repositories;
      const liveStores = await storeModel.find({ status: 'active', isDelete: false }).select('_id').lean();
      const rows: any[] = await productModel.aggregate([
        { $match: { status: 'active', isDelete: false, isTest: { $ne: true }, 'seo.noindex': { $ne: true }, classFrom: { $ne: null }, storeId: { $in: liveStores.map((s: any) => String(s._id)) } } },
        { $group: { _id: { categoryId: '$categoryId', subCategoryId: '$subCategoryId', classFrom: '$classFrom', classTo: '$classTo' }, n: { $sum: 1 } } },
      ]);
      const cats: any[] = await categoryModel.find({ status: 'active', isDelete: false, slug: { $exists: true, $ne: null }, 'seo.noindex': { $ne: true } }).select('slug parentId').lean();
      return buildBrowseCombos(rows.map((r) => ({ ...r._id, n: r.n })), cats);
    } catch {
      return [];
    }
  }

  /** Seller-authored storefront content — custom `StorePage`s and `BlogPost`s, scoped to `status:'active'` stores only (a suspended/rejected store's pages/posts shouldn't be indexed even if individually marked published). */
  private async regenerateStorefrontContent() {
    const { storeModel, storePageModel, blogPostModel } = this.db.repositories;
    const stores = await storeModel.find({ status: 'active', isDelete: false }).select('_id slug').lean();
    const slugById = new Map(stores.map((s: any) => [s._id.toString(), s.slug]));
    const storeIds = stores.map((s: any) => s._id.toString());
    if (storeIds.length === 0) { await this.writeChunks('storefront_content', null, []); return; }

    const [pages, posts] = await Promise.all([
      storePageModel.find({ storeId: { $in: storeIds }, type: 'custom', status: 'published', isDelete: false }).select('storeId slug updatedAt').lean(),
      blogPostModel.find({ storeId: { $in: storeIds }, status: 'published', isDelete: false }).select('storeId slug updatedAt').lean(),
    ]);

    const urls = [
      ...pages
        .filter((p: any) => slugById.has(p.storeId))
        .map((p: any) => ({ loc: `${PLATFORM_ORIGIN}/shop/${slugById.get(p.storeId)}/${p.slug}`, lastmod: p.updatedAt })),
      ...posts
        .filter((p: any) => slugById.has(p.storeId))
        .map((p: any) => ({ loc: `${PLATFORM_ORIGIN}/shop/${slugById.get(p.storeId)}/blog/${p.slug}`, lastmod: p.updatedAt })),
    ];
    await this.writeChunks('storefront_content', null, urls);
  }

  private async writeChunks(type: SitemapType, storeId: string | null, urls: Array<{ loc: string; lastmod?: Date }>) {
    const { seoSitemapCacheModel } = this.db.repositories;
    const chunkCount = Math.max(1, Math.ceil(urls.length / SITEMAP_URL_LIMIT_PER_CHUNK));

    for (let i = 0; i < chunkCount; i++) {
      const slice = urls.slice(i * SITEMAP_URL_LIMIT_PER_CHUNK, (i + 1) * SITEMAP_URL_LIMIT_PER_CHUNK);
      const xml = buildUrlsetXml(slice);
      await seoSitemapCacheModel.findOneAndUpdate(
        { type, storeId, chunkIndex: i },
        { $set: { xml, urlCount: slice.length, generatedAt: new Date() } },
        { upsert: true },
      );
    }
    // Drop any now-stale chunks beyond the new count (catalog shrank since last regen).
    await seoSitemapCacheModel.deleteMany({ type, storeId, chunkIndex: { $gte: chunkCount } });
  }

  async getChunkXml(type: SitemapType, storeId: string | null, chunkIndex: number): Promise<string | null> {
    const chunk = await this.db.repositories.seoSitemapCacheModel.findOne({ type, storeId, chunkIndex }).lean();
    return (chunk as any)?.xml ?? null;
  }

  async getSitemapIndexXml(): Promise<string> {
    const chunks = await this.db.repositories.seoSitemapCacheModel.find({}).select('type storeId chunkIndex generatedAt').lean();
    const entries = chunks.map((c: any) => {
      const suffix = c.storeId ? `${c.type}-${c.storeId}-${c.chunkIndex}` : `${c.type}-${c.chunkIndex}`;
      return `  <sitemap>\n    <loc>${PLATFORM_ORIGIN}/sitemap-${suffix}.xml</loc>\n    <lastmod>${(c.generatedAt ?? new Date()).toISOString()}</lastmod>\n  </sitemap>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</sitemapindex>`;
  }
}

function buildUrlsetXml(urls: Array<{ loc: string; lastmod?: Date }>): string {
  const entries = urls.map((u) => {
    const lastmod = u.lastmod ? `\n    <lastmod>${new Date(u.lastmod).toISOString()}</lastmod>` : '';
    return `  <url>\n    <loc>${escapeXml(u.loc)}</loc>${lastmod}\n  </url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
