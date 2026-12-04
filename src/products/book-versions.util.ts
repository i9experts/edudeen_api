import { BadRequestException } from '@nestjs/common';

/**
 * Book versions: an original book, its translations (Urdu / English ...), a commentary (sharh) or a summary can be
 * listed by different sellers. They are linked by `workKey` = the ORIGINAL book's title + ORIGINAL author, normalised.
 * Deliberately strict: BOTH title and author are needed (a common title alone, e.g. "Tafseer", links nothing).
 */

export const BOOK_TYPES = ['original', 'translation', 'commentary', 'summary'] as const;
export type BookType = (typeof BOOK_TYPES)[number];

export const BOOK_VERSION_LIMITS = { originalTitle: 150, originalAuthor: 120, translator: 120, commentator: 120 } as const;
export const VERSIONS_MAX_ROWS = 8;

// Honorific / filler words that do not identify a person or a title.
const AUTHOR_NOISE = new Set([
  'dr', 'doctor', 'prof', 'professor', 'mr', 'mrs', 'ms', 'sheikh', 'shaykh', 'shaikh', 'sheik', 'imam', 'imaam', 'hazrat', 'hazrath',
  'maulana', 'moulana', 'maulvi', 'mawlana', 'mufti', 'allama', 'allamah', 'hafiz', 'qari', 'syed', 'sayyid', 'al', 'ul', 'el', 'the', 'by', 'ra', 'rh', 'rahimahullah',
  'ڈاکٹر', 'مولانا', 'مفتی', 'علامہ', 'حضرت', 'شیخ', 'امام', 'حافظ', 'قاری', 'سید', 'ال',
]);
const TITLE_NOISE = new Set(['the', 'a', 'an', 'al', 'el', 'ul']);

/** Lower-case, strip Arabic marks, unify look-alike Arabic/Urdu letters, drop punctuation, split into words. */
function tokens(input: string): string[] {
  const t = input
    .normalize('NFKD')
    .replace(/[̀-ًͯ-ٰٟـ]/g, '') // latin accents, Arabic harakat, tatweel
    .toLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ةھه]/g, 'ہ').replace(/ۃ/g, 'ہ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return t ? t.split(/\s+/) : [];
}

export function normalizeBookTitle(title: string | null | undefined): string {
  if (!title) return '';
  return tokens(title).filter((w) => !TITLE_NOISE.has(w)).join(' ');
}

/** Author words are sorted so "Ali Sallabi" and "Sallabi Ali" match; honorifics and "al" are ignored. */
export function normalizeBookAuthor(author: string | null | undefined): string {
  if (!author) return '';
  return tokens(author).filter((w) => !AUTHOR_NOISE.has(w)).sort().join(' ');
}

const MIN_KEY_PART = 3;

/** null unless BOTH parts are meaningful (>= 3 letters each). */
export function buildWorkKey(originalTitle: string | null | undefined, originalAuthor: string | null | undefined): string | null {
  const t = normalizeBookTitle(originalTitle);
  const a = normalizeBookAuthor(originalAuthor);
  if (t.length < MIN_KEY_PART || a.length < MIN_KEY_PART) return null;
  return `${t}|${a}`.slice(0, 300);
}

/**
 * Edit sends only the keys the form touched. When the title or the author of the original book is part of the update,
 * recompute the key from the merged values (update wins over the stored product). Returns the update unchanged otherwise.
 */
export function withWorkKey<T extends Record<string, any>>(update: T, current?: Record<string, any> | null): T & { workKey?: string | null } {
  if (!('originalTitle' in update) && !('originalAuthor' in update) && !('bookType' in update)) return update;
  const pick = (k: string) => (k in update ? update[k] : current?.[k]);
  // Safeguard: linking needs ALL of original title, original author and an explicit book type (the seller confirms what
  // the listing is). A missing piece means NO link, never a guess.
  const type = pick('bookType');
  const key = (BOOK_TYPES as readonly unknown[]).includes(type) ? buildWorkKey(pick('originalTitle'), pick('originalAuthor')) : null;
  return { ...update, workKey: key };
}

const VERSION_KEYS = ['bookType', 'originalTitle', 'originalAuthor', 'translator', 'commentator'] as const;

/** First problem when a listing type is chosen (null = fine / no type). Pure; used by the API and the Excel reader. */
export function bookVersionProblem(v: { bookType?: string | null; originalTitle?: string | null; originalAuthor?: string | null; translator?: string | null; commentator?: string | null }): string | null {
  if (!v.bookType) return null;
  if (!(v.originalTitle ?? '').trim()) return 'Original book title is required when a book type is chosen';
  if (!(v.originalAuthor ?? '').trim()) return 'Original author is required when a book type is chosen';
  if (v.bookType === 'translation' && !(v.translator ?? '').trim()) return 'Translator is required for a translation';
  if (v.bookType === 'commentary' && !(v.commentator ?? '').trim()) return 'Commentator (who wrote the sharh) is required for a commentary';
  return null;
}

/**
 * Choosing a book type means the names must be there. Checked on the merged values (update over the stored product),
 * and only when the update touches one of these fields, so an old listing that is saved for another reason is never blocked.
 */
export function assertBookVersionComplete(update: Record<string, any>, current?: Record<string, any> | null): void {
  if (!VERSION_KEYS.some((k) => k in update)) return;
  const pick = (k: string) => (k in update ? update[k] : current?.[k]);
  const msg = bookVersionProblem({ bookType: pick('bookType'), originalTitle: pick('originalTitle'), originalAuthor: pick('originalAuthor'), translator: pick('translator'), commentator: pick('commentator') });
  if (msg) throw new BadRequestException(msg);
}

/**
 * Extra safeguard when listing versions: a row with the SAME ISBN as the viewed product is the same edition (a duplicate
 * listing or a mislabelled one), not another version, so it is left out. Rows without an ISBN are never excluded.
 */
export function isSameEdition(current: { isbn?: string | null; _id?: unknown }, other: { isbn?: string | null; _id?: unknown }): boolean {
  if (String(current._id) === String(other._id)) return false;
  return !!current.isbn && !!other.isbn && current.isbn === other.isbn;
}

/** Label for one row of the "other versions" table (English; the web translates it). */
export function bookTypeOf(v: unknown): BookType {
  return (BOOK_TYPES as readonly unknown[]).includes(v) ? (v as BookType) : 'original';
}
