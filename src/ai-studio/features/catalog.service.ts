/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { DatabaseService } from 'src/database/databaseservice';
import { AUDIENCES, CURRICULA } from 'src/common/edu-filters.const';

export const EDUCATION_LEVELS = ['preschool', 'primary_school', 'middle_school', 'secondary_school', 'college', 'university', 'professional_courses', 'islamic_education', 'other'];
export const PRODUCT_TYPES = ['physical', 'digital'];
export const CURRICULA_KEYS: string[] = [...CURRICULA];
export const AUDIENCE_KEYS: string[] = [...AUDIENCES];

export interface SearchFilters {
  keywords: string[];
  educationLevel?: string;
  productType?: string;
  curricula?: string[];
  audiences?: string[];
  age?: number;
  minPrice?: number;
  maxPrice?: number;
  sort?: 'newest' | 'price_asc' | 'price_desc' | 'rating' | 'popularity';
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pure: sanitise filters coming from the model (or the user) into the strict shape we query with. */
/** Below this many text-index hits the regex fallback also runs (partial words, tiny catalogues). */
const TEXT_ENOUGH = 20;
/** Words that appear in thousands of listings and say nothing about WHICH book it is. */
const GENERIC_TERMS = new Set(['class', 'grade', 'level', 'book', 'books', 'guide', 'edition', 'for', 'the', 'and', 'with', 'new']);

export function normalizeFilters(raw: any): SearchFilters {
  const f: SearchFilters = { keywords: [] };
  const kws = Array.isArray(raw?.keywords) ? raw.keywords : typeof raw?.keywords === 'string' ? raw.keywords.split(/\s+/) : [];
  f.keywords = [...new Set(kws.map((k: any) => String(k).trim().toLowerCase().slice(0, 40)).filter((k: string) => k.length >= 2))].slice(0, 8) as string[];
  if (EDUCATION_LEVELS.includes(raw?.educationLevel)) f.educationLevel = raw.educationLevel;
  if (PRODUCT_TYPES.includes(raw?.productType)) f.productType = raw.productType;
  if (Array.isArray(raw?.curricula)) {
    const c = raw.curricula.filter((x: any) => CURRICULA_KEYS.includes(x));
    if (c.length) f.curricula = c;
  }
  if (Array.isArray(raw?.audiences)) {
    const a = [...new Set(raw.audiences.filter((x: any) => AUDIENCE_KEYS.includes(x)))] as string[];
    if (a.length) f.audiences = a;
  }
  const age = Number(raw?.age);
  if (Number.isFinite(age) && age >= 2 && age <= 25) f.age = Math.round(age);
  const min = Number(raw?.minPrice); const max = Number(raw?.maxPrice);
  if (Number.isFinite(min) && min > 0) f.minPrice = min;
  if (Number.isFinite(max) && max > 0 && (!f.minPrice || max >= f.minPrice)) f.maxPrice = max;
  if (['newest', 'price_asc', 'price_desc', 'rating', 'popularity'].includes(raw?.sort)) f.sort = raw.sort;
  return f;
}

/**
 * Pure: Mongo filter for the structured search. Keywords are matched (OR) against name, description and tags
 * (plus categories matched by name via `categoryIds`). No raw model text is ever put in the query unescaped.
 * Semantic (embedding) ranking is merged on top of this by SmartSearchService (see embeddings/semantic-index.service.ts).
 */
export function buildProductFilter(f: SearchFilters, activeStoreIds: string[], categoryIds: string[] = []): Record<string, any> {
  const q: Record<string, any> = { status: 'active', isDelete: false, isTest: { $ne: true }, storeId: { $in: activeStoreIds } };
  if (f.keywords.length) {
    const ors: any[] = [];
    for (const k of f.keywords) {
      const re = new RegExp(escapeRe(k), 'i');
      ors.push({ name: re }, { tags: re }, { description: re }, { nameUr: re });
    }
    if (categoryIds.length) ors.push({ categoryId: { $in: categoryIds } });
    q.$or = ors;
  }
  if (f.educationLevel) q.educationLevel = f.educationLevel;
  if (f.productType) q.productType = f.productType;
  if (f.curricula?.length) q.curricula = { $in: f.curricula };
  if (f.audiences?.length) q.audiences = { $in: f.audiences };
  if (f.age != null) {
    q.$and = [
      { $or: [{ ageMin: null }, { ageMin: { $lte: f.age } }] },
      { $or: [{ ageMax: null }, { ageMax: { $gte: f.age } }] },
    ];
  }
  return q;
}

export interface ProductCard {
  id: string; slug: string; name: string; nameUr: string | null; image: string | null;
  price: number | null; currency: string | null; rating: number; ratingCount: number;
  productType: string; educationLevel: string | null; url: string;
}

/** Read-only catalogue access shared by smart search and the shopping assistant. */
@Injectable()
export class AiCatalogService {
  constructor(private readonly db: DatabaseService) {}
  private get r() { return this.db.repositories; }

  async search(f: SearchFilters, limit = 12): Promise<ProductCard[]> {
    const stores = await this.r.storeModel.find({ status: 'active', isDelete: false }, { _id: 1 }).lean();
    const activeIds = stores.map((s: any) => s._id.toString());
    let categoryIds: string[] = [];
    if (f.keywords.length) {
      const re = new RegExp(f.keywords.map(escapeRe).join('|'), 'i');
      const cats: any[] = await this.r.categoryModel.find({ name: re, isDelete: false }, { _id: 1 }).limit(10).lean();
      categoryIds = cats.map((c) => c._id.toString());
    }
    const filter = buildProductFilter(f, activeIds, categoryIds);
    const sortMap: Record<string, any> = {
      newest: { createdAt: -1 }, rating: { averageRating: -1, totalRatings: -1 },
      popularity: { purchaseCount: -1, viewCount: -1 }, price_asc: { createdAt: -1 }, price_desc: { createdAt: -1 },
    };
    const products: any[] = await this.r.productModel.find(filter).sort(sortMap[f.sort ?? 'popularity'] ?? { purchaseCount: -1 }).limit(60).lean();
    let cards = await this.toCards(products);
    if (f.minPrice != null) cards = cards.filter((c) => c.price != null && c.price >= f.minPrice!);
    if (f.maxPrice != null) cards = cards.filter((c) => c.price != null && c.price <= f.maxPrice!);
    if (f.sort === 'price_asc') cards.sort((a, b) => (a.price ?? 1e12) - (b.price ?? 1e12));
    if (f.sort === 'price_desc') cards.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));
    return cards.slice(0, limit);
  }

  /**
   * Raw live products that best match ANY of the keywords, best first: candidates for image-search scoring.
   * Stage 1 = MongoDB weighted text index (`product_text_search`: name > tags > author > description), ranked by relevance
   * INSIDE the database, so the cost does not grow with catalogue size (the cut is by relevance, never by popularity).
   * Stage 2 (only when the index finds fewer than `TEXT_ENOUGH` rows, i.e. partial words / tiny catalogues): bounded regex
   * lookup on name/tags, then descriptions. Store status is checked on the returned rows only, never by loading every store.
   */
  async keywordCandidates(keywords: string[], limit = 300, titleWords: string[] = []): Promise<any[]> {
    const kws = normalizeFilters({ keywords }).keywords;
    if (!kws.length) return [];
    const sel = 'name nameUr tags description author publisher storeId';
    const base = { status: 'active', isDelete: false, isTest: { $ne: true } };

    const terms = [...new Set(kws.join(' ').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length >= 2))].slice(0, 24);
    const textFind = async (search: string): Promise<any[]> => {
      try {
        return await this.r.productModel
          .find({ ...base, $text: { $search: search } }, { name: 1, nameUr: 1, tags: 1, description: 1, author: 1, publisher: 1, storeId: 1, score: { $meta: 'textScore' } })
          .sort({ score: { $meta: 'textScore' } })
          .limit(limit)
          .maxTimeMS(5000)
          .lean();
      } catch { return []; /* index still building or unavailable: the fallback below covers it */ }
    };
    let rows: any[] = [];
    // 1) Products whose text contains EVERY printed-title word (quoted words are AND-ed by MongoDB). The text score has no
    //    rarity weighting, so common words ("class", "social") would otherwise outrank the one product that has them all.
    const must = [...new Set(titleWords.map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')).filter((w) => w.length >= 3))].slice(0, 6);
    if (must.length >= 2) rows = await textFind(must.map((w) => `"${w}"`).join(' '));
    // 2) Any of the words, generic ones left out, ranked by relevance.
    const distinct = terms.filter((w) => !GENERIC_TERMS.has(w));
    if (distinct.length && rows.length < limit) {
      const seenIds = new Set(rows.map((p) => String(p._id)));
      rows = [...rows, ...(await textFind(distinct.join(' '))).filter((p) => !seenIds.has(String(p._id)))].slice(0, limit);
    }
    if (rows.length < TEXT_ENOUGH) {
      const sort = { purchaseCount: -1, viewCount: -1 } as const;
      const re = new RegExp(kws.map(escapeRe).join('|'), 'i');
      const cats: any[] = await this.r.categoryModel.find({ name: re, isDelete: false }, { _id: 1 }).limit(10).lean();
      const nameOrs: any[] = [];
      for (const k of kws) { const r = new RegExp(escapeRe(k), 'i'); nameOrs.push({ name: r }, { nameUr: r }, { tags: r }); }
      if (cats.length) nameOrs.push({ categoryId: { $in: cats.map((c) => c._id.toString()) } });
      const seen: any[] = rows.map((p) => p._id);
      const first: any[] = await this.r.productModel.find({ ...base, _id: { $nin: seen }, $or: nameOrs }).select(sel).sort(sort).limit(limit).maxTimeMS(4000).lean();
      rows = [...rows, ...first];
      if (rows.length < limit) {
        const descOrs = kws.map((k) => ({ description: new RegExp(escapeRe(k), 'i') }));
        const more: any[] = await this.r.productModel.find({ ...base, _id: { $nin: rows.map((p) => p._id) }, $or: descOrs }).select(sel).sort(sort).limit(limit - rows.length).maxTimeMS(4000).lean();
        rows = [...rows, ...more];
      }
    }

    // Only products of ACTIVE stores (one small lookup for the stores that actually appear in the result).
    const storeIds = [...new Set(rows.map((p) => String(p.storeId ?? '')).filter(Boolean))];
    const rowsWithStore: any[] = rows;
    let activeStores = new Set<string>();
    if (storeIds.length) {
      const ok: any[] = await this.r.storeModel.find({ _id: { $in: storeIds }, status: 'active', isDelete: false }, { _id: 1 }).lean();
      activeStores = new Set(ok.map((s) => String(s._id)));
    }
    return rowsWithStore
      .filter((p) => !p.storeId || activeStores.has(String(p.storeId)))
      .slice(0, limit)
      .map((p) => ({ ...p, id: p._id.toString(), description: String(p.description ?? '').slice(0, 1500) }));
  }
  /** Ids of active, buyable products that satisfy the structured filters (keywords ignored): the bounded candidate set for semantic ranking. */
  async candidateIds(f: SearchFilters, limit = 1500): Promise<string[]> {
    const stores = await this.r.storeModel.find({ status: 'active', isDelete: false }, { _id: 1 }).lean();
    const filter = buildProductFilter({ ...f, keywords: [] }, stores.map((s: any) => s._id.toString()));
    const rows: any[] = await this.r.productModel.find(filter).select('_id').sort({ purchaseCount: -1, viewCount: -1 }).limit(limit).lean();
    return rows.map((p) => p._id.toString());
  }

  /** Cards for specific ids (re-checks active/store status), returned in the order of `ids`; price filters applied. */
  async cardsByIds(ids: string[], f: Pick<SearchFilters, 'minPrice' | 'maxPrice'> = {}): Promise<ProductCard[]> {
    const valid = ids.filter((i) => Types.ObjectId.isValid(i));
    if (!valid.length) return [];
    const stores = await this.r.storeModel.find({ status: 'active', isDelete: false }, { _id: 1 }).lean();
    const products: any[] = await this.r.productModel.find({ _id: { $in: valid }, status: 'active', isDelete: false, isTest: { $ne: true }, storeId: { $in: stores.map((s: any) => s._id.toString()) } }).lean();
    const byId = new Map(products.map((p) => [p._id.toString(), p]));
    let cards = await this.toCards(valid.map((i) => byId.get(i)).filter(Boolean));
    if (f.minPrice != null) cards = cards.filter((c) => c.price != null && c.price >= f.minPrice!);
    if (f.maxPrice != null) cards = cards.filter((c) => c.price != null && c.price <= f.maxPrice!);
    return cards;
  }

  async getOne(idOrSlug: string): Promise<(ProductCard & { description: string; tags: string[]; ageMin: number | null; ageMax: number | null; curricula: string[] }) | null> {
    const filter: any = { status: 'active', isDelete: false, isTest: { $ne: true }, ...(Types.ObjectId.isValid(idOrSlug) ? { _id: idOrSlug } : { slug: idOrSlug }) };
    const p: any = await this.r.productModel.findOne(filter).lean();
    if (!p) return null;
    const [card] = await this.toCards([p]);
    return { ...card, description: String(p.description ?? '').slice(0, 1200), tags: p.tags ?? [], ageMin: p.ageMin ?? null, ageMax: p.ageMax ?? null, curricula: p.curricula ?? [] };
  }

  private async toCards(products: any[]): Promise<ProductCard[]> {
    if (!products.length) return [];
    const ids = products.map((p) => p._id.toString());
    const variants: any[] = await this.r.productVariantModel.find({ productId: { $in: ids }, isDelete: { $ne: true } }).select('productId price currency').lean();
    const min = new Map<string, { price: number; currency: string | null }>();
    for (const v of variants) {
      const cur = min.get(v.productId);
      if (!cur || v.price < cur.price) min.set(v.productId, { price: v.price, currency: v.currency ?? null });
    }
    return products.map((p) => {
      const id = p._id.toString();
      const m = min.get(id);
      return {
        id, slug: p.slug, name: p.name, nameUr: p.nameUr ?? null, image: p.images?.[0] ?? null,
        price: m?.price ?? null, currency: m?.currency ?? null,
        rating: Math.round((p.averageRating ?? 0) * 10) / 10, ratingCount: p.totalRatings ?? 0,
        productType: p.productType, educationLevel: p.educationLevel ?? null, url: `/product/${p.slug}`,
      };
    });
  }
}
