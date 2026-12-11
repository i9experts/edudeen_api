/**
 * "Recommended for you" rail: pure, rule-based scoring (no AI, no I/O). The service gathers the signals
 * (recently viewed, wishlist, paid orders, recent searches, a child's class) and the candidate products;
 * everything that decides WHAT is recommended lives here so it can be unit tested.
 */
import { CLASS_LEVELS, CLASS_VALUES, classIndex, LEVEL_CLASSES } from './class-levels';

export interface SignalProduct {
  _id: unknown;
  categoryId?: unknown;
  subCategoryId?: unknown;
  classFrom?: string | null;
  classTo?: string | null;
  educationLevel?: string | null;
  /** How strongly this signal counts (recency x kind). */
  weight: number;
}

export interface RecoProfile {
  categories: Map<string, number>;
  subCategories: Map<string, number>;
  classes: Map<string, number>;
  /** Lower-case search words (3+ letters) from recent searches. */
  terms: string[];
  classHint: string | null;
  /** True when at least one product signal (not only a class hint / search) exists. */
  hasProductSignals: boolean;
}

export interface RecoCandidate {
  _id: unknown;
  name?: string;
  storeId?: unknown;
  categoryId?: unknown;
  subCategoryId?: unknown;
  classFrom?: string | null;
  classTo?: string | null;
  educationLevel?: string | null;
  purchaseCount?: number;
  averageRating?: number;
}

export type RecoReasonKind = 'viewed' | 'activity' | 'class';

const str = (v: unknown): string | null => (v == null || v === '' ? null : String(v));

/** Classes a product covers (its range, else its coarse level). Capped so a "nursery-university" range stays cheap. */
export function coveredClasses(p: { classFrom?: string | null; classTo?: string | null; educationLevel?: string | null }): string[] {
  if (p.classFrom || p.classTo) {
    const from = classIndex(p.classFrom ?? p.classTo);
    const to = classIndex(p.classTo ?? p.classFrom);
    if (from < 0 || to < 0 || to < from) return [];
    return CLASS_VALUES.slice(from, Math.min(to, from + 14) + 1);
  }
  return p.educationLevel ? [...(LEVEL_CLASSES[p.educationLevel] ?? [])] : [];
}

/** Weight of a signal by its position in a newest-first list (1 for the newest, ~0.35 after 20 items). */
export function recencyWeight(index: number, kindWeight = 1): number {
  return kindWeight * Math.pow(0.95, Math.max(0, index));
}

const WORD = /[\p{L}\p{N}]+/gu;
const STOP = new Set(['the', 'and', 'for', 'class', 'book', 'books', 'grade', 'with', 'pdf', 'free', 'notes']);

export function searchWords(queries: string[], max = 6): string[] {
  const out: string[] = [];
  for (const q of queries) {
    for (const w of (String(q ?? '').toLowerCase().match(WORD) ?? [])) {
      if (w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w) && !out.includes(w)) out.push(w);
      if (out.length >= max) return out;
    }
  }
  return out;
}

function bump(m: Map<string, number>, key: string | null, w: number) {
  if (key) m.set(key, (m.get(key) ?? 0) + w);
}

export function buildProfile(signals: SignalProduct[], opts: { searchQueries?: string[]; classHint?: string | null } = {}): RecoProfile {
  const categories = new Map<string, number>();
  const subCategories = new Map<string, number>();
  const classes = new Map<string, number>();
  for (const s of signals) {
    bump(categories, str(s.categoryId), s.weight);
    bump(subCategories, str(s.subCategoryId), s.weight);
    const cls = coveredClasses(s);
    // A product for 5 classes says less about one class than a single-class product does.
    for (const c of cls) bump(classes, c, s.weight / Math.sqrt(cls.length || 1));
  }
  const hint = opts.classHint && CLASS_VALUES.includes(opts.classHint) ? opts.classHint : null;
  return {
    categories, subCategories, classes,
    terms: searchWords(opts.searchQueries ?? []),
    classHint: hint,
    hasProductSignals: signals.length > 0,
  };
}

export function profileIsEmpty(p: RecoProfile): boolean {
  return !p.hasProductSignals && !p.classHint;
}

/** Top keys of a weight map (used to build the candidate query). */
export function topKeys(m: Map<string, number>, n: number): string[] {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
}

function normalised(m: Map<string, number>): (k: string | null) => number {
  const max = Math.max(0, ...m.values());
  return (k) => (k && max > 0 ? (m.get(k) ?? 0) / max : 0);
}

export function scoreCandidate(profile: RecoProfile, c: RecoCandidate): number {
  const cat = normalised(profile.categories);
  const sub = normalised(profile.subCategories);
  const cls = normalised(profile.classes);
  let score = 3 * cat(str(c.categoryId)) + 4 * sub(str(c.subCategoryId));
  const covered = coveredClasses(c);
  if (covered.length) {
    score += 2 * Math.max(...covered.map((x) => cls(x)));
    if (profile.classHint && covered.includes(profile.classHint)) score += 3;
  }
  if (profile.terms.length && c.name) {
    const name = c.name.toLowerCase();
    score += Math.min(2, profile.terms.filter((t) => name.includes(t)).length) * 1.5;
  }
  // Popularity only breaks ties between equally relevant products.
  // Capped below MIN_RELEVANCE so it can never qualify a product on its own.
  score += Math.min(1, Math.log1p(Math.max(0, Number(c.purchaseCount) || 0)) * 0.2 + Math.max(0, Number(c.averageRating) || 0) * 0.05);
  return score;
}

export const MIN_RELEVANCE = 1.5;

/**
 * Best candidates first. Drops excluded ids, products with no real overlap (popularity alone is never a reason),
 * and keeps at most `perStore` from one store so a single seller cannot fill the rail.
 */
export function pickRecommended(
  profile: RecoProfile,
  candidates: RecoCandidate[],
  excludeIds: Iterable<string>,
  max: number,
  perStore = 3,
): string[] {
  const skip = new Set([...excludeIds].map(String));
  const scored = candidates
    .filter((c) => !skip.has(String(c._id)))
    .map((c) => ({ c, s: scoreCandidate(profile, c) }))
    .filter((x) => x.s >= MIN_RELEVANCE)
    .sort((a, b) => b.s - a.s);
  const perStoreCount = new Map<string, number>();
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { c } of scored) {
    const id = String(c._id);
    if (seen.has(id)) continue;
    const st = String(c.storeId ?? '');
    if (st && (perStoreCount.get(st) ?? 0) >= perStore) continue;
    perStoreCount.set(st, (perStoreCount.get(st) ?? 0) + 1);
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

export function classLabel(value: string): string | null {
  return CLASS_LEVELS.find((c) => c.value === value)?.label ?? null;
}

/** Short rail subtitle. A class hint wins only when the buyer has no browsing signals of their own. */
export function reasonFor(profile: RecoProfile, hadViewed: boolean): { kind: RecoReasonKind; label: string } {
  if (profile.classHint && !profile.hasProductSignals) {
    return { kind: 'class', label: `For ${classLabel(profile.classHint) ?? profile.classHint}` };
  }
  return hadViewed
    ? { kind: 'viewed', label: 'Based on what you viewed' }
    : { kind: 'activity', label: 'Based on your wishlist and orders' };
}
