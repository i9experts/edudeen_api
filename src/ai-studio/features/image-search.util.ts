/* eslint-disable prettier/prettier */

/** What Claude reads from a buyer's photo. Everything is optional text; nothing here is trusted as a query. */
export const IMAGE_SEARCH_SCHEMA = {
  type: 'object',
  properties: {
    isLearningProduct: { type: 'boolean', description: 'true when the photo shows a book, worksheet, notebook, stationery, educational toy, flash cards, course material or similar. false for people, food, scenery, screenshots, etc.' },
    kind: { type: 'string', enum: ['book', 'worksheet', 'stationery', 'toy', 'course', 'other'] },
    titleText: { type: 'string', description: 'The main title printed on the item (cover text), exactly as read, any language. Empty string when none is readable.' },
    authorText: { type: 'string', description: 'Author / publisher printed on the item, or empty string.' },
    subject: { type: 'string', description: 'Subject or topic in 1-3 English words (e.g. "maths", "quran tajweed", "urdu handwriting").' },
    classLevel: { type: 'string', description: 'Class / grade if visible or clearly implied (e.g. "class 5", "nursery"), else empty string.' },
    keywords: { type: 'array', items: { type: 'string' }, description: '5 to 10 short search words, lowercase: English first, add Urdu script or Roman Urdu equivalents when natural. Describe what the item IS, not its colours.' },
  },
  required: ['isLearningProduct', 'keywords'],
  additionalProperties: false,
};

export interface ImageReading {
  isLearningProduct: boolean;
  kind: string;
  titleText: string;
  authorText: string;
  subject: string;
  classLevel: string;
  keywords: string[];
}

const KINDS = ['book', 'worksheet', 'stationery', 'toy', 'course', 'other'];
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Pure: sanitise the model's JSON into a strict reading. Never throws. */
export function normalizeReading(raw: any): ImageReading {
  const kws = Array.isArray(raw?.keywords) ? raw.keywords : [];
  const keywords = [...new Set(kws.map((k: any) => clean(k, 40).toLowerCase()).filter((k: string) => k.length >= 2))].slice(0, 10) as string[];
  return {
    isLearningProduct: raw?.isLearningProduct !== false,
    kind: KINDS.includes(raw?.kind) ? raw.kind : 'other',
    titleText: clean(raw?.titleText, 150),
    authorText: clean(raw?.authorText, 100),
    subject: clean(raw?.subject, 60).toLowerCase(),
    classLevel: clean(raw?.classLevel, 30).toLowerCase(),
    keywords,
  };
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const words = (s: string) => norm(s).split(' ').filter((w) => w.length >= 3);

/**
 * Does the (already normalised) text contain `needle` at the START of a word? A needle that ends in a digit must also end
 * its word, so "class 5" matches "class 5 maths" but not "class 59" or "class 50".
 */
function hasTerm(hay: string, needle: string): boolean {
  if (!needle) return false;
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^| )' + esc + (/\d$/.test(needle) ? '( |$)' : '')).test(hay);
}

/** Search words used to fetch candidates: title words + subject + class + keywords (all lowercase, <= 14). */
export function searchTermsFromReading(r: ImageReading): string[] {
  const out = [...words(r.titleText), ...words(r.authorText), ...words(r.subject), ...(r.classLevel ? [r.classLevel] : []), ...r.keywords];
  return [...new Set(out.map((t) => t.slice(0, 40)).filter((t) => t.length >= 2))].slice(0, 14);
}

/** The printed-title words (3+ letters), used to ask the database for products that contain ALL of them first. */
export function titleWordsOf(r: ImageReading): string[] {
  return [...new Set(words(r.titleText))].slice(0, 6);
}

export interface ScorableProduct { name?: string; nameUr?: string | null; tags?: string[]; description?: string; author?: string | null; publisher?: string | null }

/**
 * Pure: how well one product matches the reading. Printed title is the strongest signal, then keywords in the name,
 * tags, author, and description. Higher = closer to the photo.
 */
export function scoreProduct(p: ScorableProduct, r: ImageReading): number {
  const name = norm(`${p.name ?? ''} ${p.nameUr ?? ''}`);
  const tags = (p.tags ?? []).map(norm).join(' ');
  const desc = norm(p.description).slice(0, 1500);
  const author = norm(`${p.author ?? ''} ${p.publisher ?? ''}`);
  let s = 0;
  const title = norm(r.titleText);
  if (title.length >= 4) {
    if (hasTerm(name, title) || (name.length >= 4 && title.includes(name))) s += 12;
    const tw = words(r.titleText);
    if (tw.length) s += 6 * (tw.filter((w) => hasTerm(name, w)).length / tw.length);
  }
  const aw = words(r.authorText);
  if (aw.length) s += 4 * (aw.filter((w) => hasTerm(author, w) || hasTerm(name, w)).length / aw.length);
  for (const k of r.keywords.map(norm).filter(Boolean)) {
    if (hasTerm(name, k)) s += 3;
    else if (hasTerm(tags, k)) s += 2;
    else if (hasTerm(desc, k)) s += 1;
  }
  const sub = norm(r.subject);
  if (sub && (hasTerm(name, sub) || hasTerm(tags, sub))) s += 3;
  const cls = norm(r.classLevel);
  if (cls && (hasTerm(name, cls) || hasTerm(tags, cls))) s += 2;
  return Math.round(s * 100) / 100;
}

export const MIN_IMAGE_SCORE = 3;

/** Pure: rank candidates by score (desc, ties keep the incoming popularity order), drop weak matches. */
export function rankByReading<T extends ScorableProduct & { id: string }>(items: T[], r: ImageReading, limit = 48): Array<{ id: string; score: number }> {
  return items
    .map((p, i) => ({ id: p.id, score: scoreProduct(p, r), i }))
    .filter((x) => x.score >= MIN_IMAGE_SCORE)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map(({ id, score }) => ({ id, score }));
}
