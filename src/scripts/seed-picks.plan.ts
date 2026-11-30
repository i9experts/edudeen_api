/* eslint-disable prettier/prettier */
/**
 * Pure helpers for scripts/seed-picks.ts (no database access, no imports, so the script can load this file with
 * `node --experimental-strip-types`). Unit-tested in seed-picks.plan.spec.ts.
 */

export const MAX_PICKED = 60;
export const PREVIEW_NAMES = 15;

export interface PickSeed {
  title: string;
  slug: string;
  subtitle: string;
  order: number;
  /** Product-name phrases (case-insensitive, whole words; spaces and hyphens are interchangeable). */
  names: string[];
  /** Rule tags: keep topping the pick up with newly tagged listings after it is created. */
  tags: string[];
}

export const PICKS: PickSeed[] = [
  {
    title: 'Duas & Adhkar', slug: 'duas-adhkar', order: 1,
    subtitle: 'Pocket duas, azkar and namaz books for every day.',
    names: ['Safar ky Adab o Azkar', 'Sone ke Azkar', 'Sonay ke Azkar', 'Qurani Duain', 'Qurani Duaain', 'Namaz-e-Janaza', 'Namaz Janaza', 'Hisn ul Muslim', 'Hisnul Muslim', 'Masnoon Duain', 'Azkar', 'Dua'],
    tags: ['dua', 'duas', 'azkar', 'adhkar'],
  },
  {
    title: "Qur'an & Tafseer", slug: 'quran-tafseer', order: 2,
    subtitle: 'Mushaf, word-by-word translations, Tafseer and Hadith collections.',
    names: ['Al Quran', 'Quran', 'Tafseer', 'Tafsir', 'Lafzi Tarjama', 'Sahih Bukhari', 'Sahih Muslim', 'Hadith', 'Mushaf'],
    tags: [],
  },
  {
    title: 'Creative play & crafts', slug: 'creative-play-crafts', order: 3,
    subtitle: 'Dough, slime, loom bands and hands-on learning kits.',
    names: ['Jolly Dough', 'Dough', 'Slime', 'Rainbow Loom', 'Loom', 'Craft', 'DIY', 'Clay'],
    tags: [],
  },
  {
    title: 'Sunnah essentials', slug: 'sunnah-essentials', order: 4,
    subtitle: 'Everyday Sunnah items: surma, miswak, attar and more.',
    names: ['Surma', 'Ithmid', 'Miswak', 'Attar', 'Itr', 'Tasbeeh', 'Tasbih', 'Prayer mat', 'Topi', 'Rehal'],
    tags: [],
  },
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One regex source for all of a pick's phrases: whole words, case handled by the caller's `i` flag, and any run of
 *  spaces/hyphens matches any other ("Namaz-e-Janaza" = "Namaz e Janaza"). */
export function nameRegexSource(names: string[]): string {
  const parts = names
    .map((n) => n.trim().split(/[\s-]+/).filter(Boolean).map(escapeRe).join('[\\s-]*'))
    .filter(Boolean);
  return `(^|[^a-z0-9])(${parts.join('|')})($|[^a-z0-9])`;
}

export const matchesPick = (name: unknown, pick: Pick<PickSeed, 'names'>): boolean =>
  typeof name === 'string' && new RegExp(nameRegexSource(pick.names), 'i').test(name);

export interface Candidate { _id: unknown; name?: string; purchaseCount?: number; averageRating?: number; createdAt?: unknown }

const time = (v: unknown) => { const t = v ? new Date(v as string).getTime() : 0; return Number.isFinite(t) ? t : 0; };

/** Best sellers first, then best rated, then newest; capped at what a pick can hold. */
export function rankCandidates<T extends Candidate>(rows: T[], cap = MAX_PICKED): T[] {
  return [...rows]
    .sort((a, b) => (b.purchaseCount ?? 0) - (a.purchaseCount ?? 0) || (b.averageRating ?? 0) - (a.averageRating ?? 0) || time(b.createdAt) - time(a.createdAt))
    .slice(0, cap);
}

/** What the script will do for one pick: skip it when the address is taken, otherwise insert it as a draft. */
export function planPick(pick: PickSeed, candidates: Candidate[], existingSlugs: Set<string>) {
  const matched = candidates.filter((c) => matchesPick(c.name, pick));
  const ranked = rankCandidates(matched);
  return {
    slug: pick.slug,
    action: existingSlugs.has(pick.slug) ? ('skip' as const) : ('create' as const),
    matched: matched.length,
    productIds: ranked.map((c) => String(c._id)),
    preview: ranked.slice(0, PREVIEW_NAMES).map((c) => String(c.name ?? '')),
  };
}

/** The curatedcollections document, matching CuratedCollectionSchema's fields and defaults. */
export function pickDocument(pick: PickSeed, productIds: string[], now: Date) {
  return {
    title: pick.title,
    slug: pick.slug,
    subtitle: pick.subtitle,
    description: '',
    image: null,
    productIds: productIds.slice(0, MAX_PICKED),
    rule: { educationLevel: null, curriculum: null, categoryId: null, tags: pick.tags },
    status: 'draft',
    showOnHome: true,
    order: pick.order,
    startsAt: null,
    endsAt: null,
    createdAt: now,
    updatedAt: now,
    __v: 0,
  };
}
