/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ProductsService } from '../products/products.service';
import { sanitizeDigitalForPublicView } from '../products/product-public-view.util';
import { filterRailEligible } from '../products/home-rail.util';
import { CURRICULA } from '../products/schemas/product.schema';
import { getDescendantIds } from '../categories/category-tree.util';
import { RedisService } from '../redis/redis.service';
import { guestCached } from '../common/guest-cache.util';
import { CuratedCollection, CuratedCollectionDocument } from './schemas/curated-collection.schema';
import { attachProducts, categoryRowOrder, clampPerRow, OVERVIEW_MAX_PICKS, type OverviewRow } from './collections-overview.util';

export const MAX_PICKED = 60;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** Validates the admin form; `partial` for PATCH. */
export function cleanCollectionInput(body: any, partial = false) {
  const out: any = {};
  if (!partial || body?.title !== undefined) {
    out.title = str(body?.title, 100);
    if (!out.title) throw new BadRequestException('Give the collection a title');
  }
  if (body?.slug !== undefined || !partial) {
    const slug = slugify(str(body?.slug, 80) || out.title || '');
    if (!slug) throw new BadRequestException('Give the collection a web address');
    out.slug = slug;
  }
  if (body?.subtitle !== undefined) out.subtitle = str(body.subtitle, 160);
  if (body?.description !== undefined) out.description = str(body.description, 2000);
  if (body?.image !== undefined) out.image = str(body.image, 1000) || null;
  if (body?.productIds !== undefined) {
    const ids = Array.isArray(body.productIds) ? [...new Set(body.productIds.filter((x: unknown) => typeof x === 'string' && isValidObjectId(x)))] as string[] : [];
    if (ids.length > MAX_PICKED) throw new BadRequestException(`Pick up to ${MAX_PICKED} products`);
    out.productIds = ids;
  }
  if (body?.rule !== undefined) {
    const r = body.rule ?? {};
    const curriculum = str(r.curriculum, 40) || null;
    if (curriculum && !(CURRICULA as readonly string[]).includes(curriculum)) throw new BadRequestException('Unknown exam board');
    out.rule = {
      educationLevel: str(r.educationLevel, 60) || null,
      curriculum,
      categoryId: isValidObjectId(r.categoryId) ? String(r.categoryId) : null,
      tags: Array.isArray(r.tags) ? r.tags.map((t: unknown) => str(t, 40).toLowerCase()).filter(Boolean).slice(0, 10) : [],
    };
  }
  if (body?.status !== undefined) out.status = body.status === 'active' ? 'active' : 'draft';
  if (typeof body?.showOnHome === 'boolean') out.showOnHome = body.showOnHome;
  if (body?.order !== undefined) out.order = Math.max(0, Math.min(999, Math.round(Number(body.order) || 0)));
  for (const k of ['startsAt', 'endsAt'] as const) {
    if (body?.[k] !== undefined) {
      const d = body[k] ? new Date(body[k]) : null;
      if (d && Number.isNaN(d.getTime())) throw new BadRequestException('Invalid date');
      out[k] = d;
    }
  }
  if (out.startsAt && out.endsAt && out.endsAt <= out.startsAt) throw new BadRequestException('The end date must be after the start date');
  return out;
}

const hasRule = (r: any) => !!(r && (r.educationLevel || r.curriculum || r.categoryId || r.tags?.length));

@Injectable()
export class CuratedCollectionsService {
  constructor(
    @InjectModel(CuratedCollection.name) private readonly model: Model<CuratedCollectionDocument>,
    private readonly databaseService: DatabaseService,
    private readonly productsService: ProductsService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private readonly logger = new Logger(CuratedCollectionsService.name);

  private liveFilter() {
    const now = new Date();
    return {
      status: 'active',
      $and: [
        { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
        { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
      ],
    };
  }

  /** Products a pick's rule matches (live listings only), excluding the given ids. */
  private async ruleFilter(rule: any, exclude: unknown[]) {
    const filter: any = { status: 'active', isDelete: false, isTest: { $ne: true }, _id: { $nin: exclude } };
    if (rule.educationLevel) filter.educationLevel = rule.educationLevel;
    if (rule.curriculum) filter.curricula = rule.curriculum;
    if (rule.categoryId) {
      const catIds = isValidObjectId(rule.categoryId) ? await getDescendantIds(this.databaseService.repositories.categoryModel, String(rule.categoryId)) : [String(rule.categoryId)];
      filter.$or = [{ categoryId: rule.categoryId }, { subCategoryId: { $in: catIds } }];
    }
    if (rule.tags?.length) filter.tags = { $in: rule.tags };
    return filter;
  }

  /** Hand-picked products first (in the admin's order), then rule matches by sales. */
  private async resolveProducts(c: any, limit: number, viewerId?: string | null) {
    const picked = c.productIds?.length ? await this.productsService.getShapedProductsByIds(c.productIds.slice(0, limit), viewerId ?? null) : [];
    let products: any[] = picked;
    if (products.length < limit && hasRule(c.rule)) {
      const filter = await this.ruleFilter(c.rule, products.map((p: any) => p._id));
      const ids = (await this.databaseService.repositories.productModel.find(filter).sort({ purchaseCount: -1, averageRating: -1 }).limit(limit - products.length).select('_id').lean()).map((p: any) => String(p._id));
      products = [...products, ...(await this.productsService.getShapedProductsByIds(ids, viewerId ?? null))];
    }
    return products.map((p: any) => sanitizeDigitalForPublicView(p));
  }

  private shape(c: any) {
    return { _id: c._id, title: c.title, slug: c.slug, subtitle: c.subtitle, description: c.description, image: c.image };
  }

  // Signed-out visitors all see the same shelves, so their copy is shared for a minute (see guestCached).
  private static readonly GUEST_TTL_S = 60;
  private static readonly PICKS_VERSION_KEY = 'curated:ver';
  private guest<T>(viewerId: string | null | undefined, scope: string, keyParts: unknown, load: () => Promise<T>): Promise<T> {
    return guestCached(this.redis, {
      guest: !viewerId, scope, keyParts, ttlS: CuratedCollectionsService.GUEST_TTL_S,
      extraVersionKey: CuratedCollectionsService.PICKS_VERSION_KEY,
    }, load);
  }

  async homeShelves(viewerId?: string | null) {
    return this.guest(viewerId, 'curated:home', null, () => this.buildHomeShelves(viewerId));
  }

  private async buildHomeShelves(viewerId?: string | null) {
    const rows = await (this.model as any).find({ ...this.liveFilter(), showOnHome: true }).sort({ order: 1, createdAt: -1 }).limit(6).lean();
    const shelves = await Promise.all(rows.map(async c => ({ ...this.shape(c), products: filterRailEligible(await this.resolveProducts(c, 12, viewerId)) })));
    return { success: true, data: shelves.filter(s => s.products.length > 0) };
  }

  async bySlug(slug: string, viewerId?: string | null) {
    return this.guest(viewerId, 'curated:page', String(slug ?? ''), () => this.buildBySlug(slug, viewerId));
  }

  private async buildBySlug(slug: string, viewerId?: string | null) {
    const c = await (this.model as any).findOne({ ...this.liveFilter(), slug: String(slug ?? '') }).lean();
    if (!c) throw new NotFoundException('This collection is not available');
    return { success: true, data: { ...this.shape(c), products: await this.resolveProducts(c, MAX_PICKED, viewerId) } };
  }

  // ── Shop by collection ────────────────────────────────────────────────────
  private static readonly OVERVIEW_CACHE_TTL = 300;
  private overviewKey = (perRow: number) => `curated:overview:v1:${perRow}`;

  /** "Shop by collection": every live pick, then the main categories with products, each with its first products.
   *  The row list (ids only) is cached 5 minutes; products are shaped per viewer so prices and discounts stay theirs. */
  async overview(viewerId: string | null, perRowInput?: unknown) {
    const perRow = clampPerRow(perRowInput);
    return this.guest(viewerId, 'curated:overview-page', perRow, () => this.buildOverview(viewerId, perRow));
  }

  private async buildOverview(viewerId: string | null, perRow: number) {
    let rows: OverviewRow[] | null = null;
    try {
      const hit = await this.redis?.get(this.overviewKey(perRow));
      if (hit) rows = JSON.parse(hit);
    } catch (e) {
      this.logger.warn(`overview cache read failed: ${(e as Error)?.message}`);
    }
    if (!rows) {
      rows = await this.buildOverviewRows(perRow);
      try {
        await this.redis?.set(this.overviewKey(perRow), JSON.stringify(rows), CuratedCollectionsService.OVERVIEW_CACHE_TTL);
      } catch (e) {
        this.logger.warn(`overview cache write failed: ${(e as Error)?.message}`);
      }
    }
    const ids = [...new Set(rows.flatMap((r) => r.productIds))];
    const shaped = ids.length ? (await this.productsService.getShapedProductsByIds(ids, viewerId ?? null)).map((p: any) => sanitizeDigitalForPublicView(p)) : [];
    return { success: true, data: attachProducts(rows, shaped) };
  }

  private async buildOverviewRows(perRow: number): Promise<OverviewRow[]> {
    const { productModel, categoryModel, storeModel } = this.databaseService.repositories;
    const activeStoreIds = (await storeModel.find({ status: 'active', isDelete: false }, { _id: 1 }).lean()).map((s: any) => String(s._id));
    // Same visibility as the catalogue grid: live listing, not a test, sold by an active store.
    const base = { status: 'active', isDelete: false, isTest: { $ne: true }, storeId: { $in: activeStoreIds } };
    const rankSort = { purchaseCount: -1, averageRating: -1, createdAt: -1 } as const;
    const idsOf = (docs: any[]) => docs.map((d) => String(d._id));

    const picks = await (this.model as any).find(this.liveFilter()).sort({ order: 1, createdAt: -1 }).limit(OVERVIEW_MAX_PICKS).lean();
    const pickRows = await Promise.all(picks.map(async (c: any): Promise<OverviewRow> => {
      const wanted = (c.productIds ?? []).filter((id: unknown) => isValidObjectId(id)).slice(0, MAX_PICKED);
      const liveSet = new Set(wanted.length ? idsOf(await productModel.find({ ...base, _id: { $in: wanted } }).select('_id').lean()) : []);
      const picked = wanted.map(String).filter((id: string) => liveSet.has(id));
      let ruleIds: string[] = [];
      let ruleTotal = 0;
      if (hasRule(c.rule) && picked.length < MAX_PICKED) {
        const filter = { ...(await this.ruleFilter(c.rule, picked)), storeId: base.storeId };
        [ruleTotal, ruleIds] = await Promise.all([
          productModel.countDocuments(filter),
          picked.length < perRow ? productModel.find(filter).sort(rankSort).limit(perRow - picked.length).select('_id').lean().then(idsOf) : Promise.resolve([]),
        ]);
      }
      return {
        type: 'pick', key: `pick:${c.slug}`, title: c.title, subtitle: c.subtitle ?? '', slug: c.slug,
        total: Math.min(MAX_PICKED, picked.length + ruleTotal),
        productIds: [...picked.slice(0, perRow), ...ruleIds].slice(0, perRow),
      };
    }));

    const [roots, countRows] = await Promise.all([
      categoryModel.find({ parentId: null, status: 'active', isDelete: { $ne: true } }).select('_id name slug description sortOrder').lean(),
      productModel.aggregate([{ $match: base }, { $group: { _id: '$categoryId', count: { $sum: 1 } } }]),
    ]);
    const counts = new Map<string, number>((countRows ?? []).map((r: any) => [String(r._id), r.count]));
    const categoryRows = await Promise.all(categoryRowOrder(roots as any[], counts).map(async (cat: any): Promise<OverviewRow> => ({
      type: 'category', key: `category:${cat.slug}`, title: cat.name, subtitle: cat.description ?? '', slug: cat.slug, total: cat.count,
      productIds: idsOf(await productModel.find({ ...base, categoryId: String(cat._id) }).sort(rankSort).limit(perRow).select('_id').lean()),
    })));

    return [...pickRows, ...categoryRows].filter((r) => r.productIds.length > 0);
  }

  /** Admin edits to picks show up on the next request instead of after the 5-minute cache. */
  private async clearOverviewCache() {
    const redis = this.redis;
    if (!redis) return;
    try {
      await Promise.all([
        ...Array.from({ length: 13 }, (_, i) => redis.del(this.overviewKey(i + 4))),
        redis.incrBy(CuratedCollectionsService.PICKS_VERSION_KEY, 1, 86400), // guest copies of shelves + overview
      ]);
    } catch (e) {
      this.logger.warn(`overview cache clear failed: ${(e as Error)?.message}`);
    }
  }

  // ── Admin ─────────────────────────────────────────────────────────────────
  async adminList() {
    const rows = await this.model.find().sort({ order: 1, createdAt: -1 }).lean();
    return { success: true, data: rows };
  }

  async adminGet(id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Collection not found');
    const c = await this.model.findById(id).lean();
    if (!c) throw new NotFoundException('Collection not found');
    const products = c.productIds.length
      ? await this.databaseService.repositories.productModel.find({ _id: { $in: c.productIds } }).select('_id name slug images imageFit status').lean()
      : [];
    const byId = new Map(products.map((p: any) => [String(p._id), p]));
    return { success: true, data: { ...c, products: c.productIds.map(id => byId.get(id)).filter(Boolean) } };
  }

  async adminCreate(body: any) {
    const input = cleanCollectionInput(body);
    if (await this.model.exists({ slug: input.slug })) throw new BadRequestException('Another collection already uses that web address');
    const c = await this.model.create(input);
    await this.clearOverviewCache();
    return { success: true, message: 'Collection created', data: c };
  }

  async adminUpdate(id: string, body: any) {
    if (!isValidObjectId(id)) throw new NotFoundException('Collection not found');
    const input = cleanCollectionInput(body, true);
    if (input.slug && await this.model.exists({ slug: input.slug, _id: { $ne: id } })) throw new BadRequestException('Another collection already uses that web address');
    if (input.startsAt !== undefined || input.endsAt !== undefined) {
      // Check the window the shelf WOULD have, not just the fields sent (changing one end must respect the other).
      const cur: any = await this.model.findById(id).select('startsAt endsAt').lean();
      const s = input.startsAt !== undefined ? input.startsAt : cur?.startsAt ?? null;
      const e = input.endsAt !== undefined ? input.endsAt : cur?.endsAt ?? null;
      if (s && e && new Date(e) <= new Date(s)) throw new BadRequestException('The end date must be after the start date');
    }
    const c = await this.model.findByIdAndUpdate(id, { $set: input }, { returnDocument: 'after' });
    if (!c) throw new NotFoundException('Collection not found');
    await this.clearOverviewCache();
    return { success: true, message: 'Collection saved', data: c };
  }

  async adminDelete(id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Collection not found');
    const c = await this.model.findByIdAndDelete(id);
    if (!c) throw new NotFoundException('Collection not found');
    await this.clearOverviewCache();
    return { success: true, message: 'Collection deleted' };
  }

  /** Product search for the admin picker — name match across all live listings. */
  async adminSearchProducts(q: string) {
    const term = str(q, 60);
    if (term.length < 2) return { success: true, data: [] };
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const rows = await this.databaseService.repositories.productModel.find({ status: 'active', isDelete: false, isTest: { $ne: true }, name: rx }).select('_id name slug images imageFit storeId').limit(20).lean();
    return { success: true, data: rows.map((p: any) => ({ _id: String(p._id), name: p.name, slug: p.slug, image: p.images?.[0] ?? null })) };
  }
}
