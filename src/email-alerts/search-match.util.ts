/* eslint-disable prettier/prettier */
import { buildSearchRegex, normalizeSearchText, searchWords } from '../search/search-terms.util';

/** Words that match half the catalogue. A search made ONLY of these never triggers an alert ("book", "class 5"...). */
export const GENERIC_WORDS = new Set([
  'book', 'books', 'kitab', 'kitaab', 'pdf', 'free', 'notes', 'note', 'class', 'grade', 'level', 'for', 'the', 'and', 'of', 'in', 'to', 'a',
  'new', 'best', 'course', 'courses', 'paper', 'papers', 'urdu', 'english', 'ebook', 'download', 'worksheet', 'worksheets',
]);

export interface MatchableProduct {
  name?: string | null;
  nameUr?: string | null;
  tags?: string[] | null;
  author?: string | null;
  publisher?: string | null;
}

/**
 * Does a saved buyer search match a new product? Stricter than the site search on purpose (an e-mail is more intrusive than
 * a result list): every word must be in the product's NAME, TAGS, author or publisher (not the description), the search must
 * be at least 3 characters, and it needs at least one word that is not generic. Synonyms / Roman-Urdu variants still count.
 */
/** A search worth acting on: at least 3 characters and at least one word that is not generic or a bare number. */
export function isMeaningfulQuery(query: string): boolean {
  const q = normalizeSearchText(query);
  if (q.length < 3) return false;
  const words = searchWords(q).filter((w) => w.length >= 2);
  return words.length > 0 && !words.every((w) => GENERIC_WORDS.has(w) || /^\d+$/.test(w));
}

export function queryMatchesProduct(query: string, p: MatchableProduct): boolean {
  if (!isMeaningfulQuery(query)) return false;
  const q = normalizeSearchText(query);
  const words = searchWords(q).filter((w) => w.length >= 2);
  const hay = normalizeSearchText([p.name, p.nameUr, ...(p.tags ?? []), p.author, p.publisher].filter(Boolean).join(' | '));
  if (!hay) return false;
  return words.every((w) => buildSearchRegex(w).test(hay));
}

/**
 * A "new" listing = never seen by buyers before. A product approved long ago (or already viewed / sold) that is merely switched
 * back to active is not new and does not trigger alerts.
 */
export function isFreshListing(p: { approvedAt?: Date | string | null; createdAt?: Date | string | null; viewCount?: number | null; purchaseCount?: number | null }, now = new Date()): boolean {
  const day = 24 * 3600_000;
  if (p.approvedAt) return now.getTime() - new Date(p.approvedAt).getTime() < 2 * day;
  return (p.viewCount ?? 0) === 0 && (p.purchaseCount ?? 0) === 0;
}

/** "Rs 1,440" for PKR, "$12.50" for USD, otherwise "EUR 12.00". 0 = "Free". */
export function formatAlertPrice(amount: number, currency: string | null | undefined): string {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return 'Free';
  const c = (currency || 'USD').toUpperCase();
  if (c === 'PKR') return `Rs ${Math.round(n).toLocaleString('en-US')}`;
  if (c === 'USD') return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${c} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface UserMatch { userId: string; productId: string; query: string }

/** One entry per person: their matched products (each once, first matching search kept), capped at `cap` products. */
export function groupMatchesByUser(matches: UserMatch[], cap: number): Map<string, { productId: string; query: string }[]> {
  const out = new Map<string, { productId: string; query: string }[]>();
  for (const m of matches) {
    const list = out.get(m.userId) ?? [];
    if (list.length >= cap || list.some((x) => x.productId === m.productId)) { out.set(m.userId, list); continue; }
    list.push({ productId: m.productId, query: m.query });
    out.set(m.userId, list);
  }
  return out;
}
