/* eslint-disable prettier/prettier */
/**
 * "Shop by collection" (GET /api/curated-collections/overview): the marketplace as rows instead of one flat grid —
 * every live Edudeen Pick first (in the admin's order), then the main categories that have products (biggest first).
 * Rows are cached as product ids (viewer-independent); prices are attached per request.
 */
export const OVERVIEW_PER_ROW_DEFAULT = 10;
export const OVERVIEW_MAX_PICKS = 8;
export const OVERVIEW_MAX_CATEGORIES = 12;

export interface OverviewRow {
  type: 'pick' | 'category';
  key: string;
  title: string;
  subtitle: string;
  slug: string;
  total: number;
  productIds: string[];
}

export const clampPerRow = (v: unknown): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(16, Math.max(4, n)) : OVERVIEW_PER_ROW_DEFAULT;
};

/** Main categories with products, biggest first (ties: admin sort order, then name), capped. */
export function categoryRowOrder<T extends { _id: unknown; name: string; sortOrder?: number }>(roots: T[], counts: Map<string, number>, cap = OVERVIEW_MAX_CATEGORIES): (T & { count: number })[] {
  return roots
    .map((r) => ({ ...r, count: counts.get(String(r._id)) ?? 0 }))
    .filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
    .slice(0, cap);
}

/** Attaches the viewer's shaped products to cached rows (in row order) and drops rows left empty. */
export function attachProducts<P extends { _id: unknown }>(rows: OverviewRow[], shaped: P[], keep: (p: P) => boolean = () => true) {
  const byId = new Map(shaped.map((p) => [String(p._id), p]));
  return rows
    .map(({ productIds, ...row }) => ({ ...row, products: productIds.map((id) => byId.get(id)).filter((p): p is P => !!p && keep(p)) }))
    .filter((r) => r.products.length > 0);
}
