/* eslint-disable prettier/prettier */
import { CLASS_VALUES, classIndex } from '../products/class-levels';
import { cleanImageUrls } from '../common/media-url.util';

/**
 * SEO guide pages (/guides/:slug): pure helpers. Guide text is "markdown-lite": paragraphs separated by a blank line,
 * "- " bullet lines, **bold**, and [text](/internal-path) links to Edudeen pages only. Never raw HTML.
 */

export interface GuideSection { heading: string; body: string }
export interface GuideFaq { q: string; a: string }
export interface GuidePicks { categorySlugs: string[]; classFrom: string | null; classTo: string | null; keywords: string[]; limit: number }

export interface GuideInput {
  slug?: unknown; title?: unknown; metaTitle?: unknown; metaDescription?: unknown; targetKeyword?: unknown; keywords?: unknown;
  intro?: unknown; sections?: unknown; faqs?: unknown; picks?: unknown; topic?: unknown;
  coverImage?: unknown; authorName?: unknown; excerpt?: unknown; category?: unknown; ctaType?: unknown;
}

/** 'seller' = show the "Start selling on Edudeen" card under a blog post. Anything else (or missing) = no card. */
export const ctaTypeOf = (v: unknown): 'none' | 'seller' => (v === 'seller' ? 'seller' : 'none');

/** A page is either a keyword SEO guide (/guides) or an editorial blog post (/blog). Old documents have no kind = guide. */
export type GuideKind = 'guide' | 'post';
export const guideKindOf = (v: unknown): GuideKind => (v === 'post' ? 'post' : 'guide');

export const LIMITS = { title: 110, metaTitle: 70, metaDescription: 170, keyword: 80, keywords: 15, intro: 700, heading: 120, body: 6000, sections: 12, faqs: 10, q: 200, a: 900, topic: 600, author: 80, excerpt: 300, category: 40 };
/** Minimum to publish: thin pages hurt more than they help. */
export const PUBLISH_RULES = { minWords: 450, minSections: 2, minFaqs: 3 };
/** Blog posts are editorial: shorter, no FAQ or product picks needed. */
export const POST_PUBLISH_RULES = { minWords: 150, minSections: 1, minFaqs: 0 };

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, n) : '');

export function slugify(v: unknown): string {
  return str(v, 120).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function classOrNull(v: unknown): string | null {
  return typeof v === 'string' && classIndex(v) >= 0 ? v : null;
}

export function normalisePicks(v: any): GuidePicks {
  const slugs = Array.isArray(v?.categorySlugs) ? v.categorySlugs : [];
  const kws = Array.isArray(v?.keywords) ? v.keywords : [];
  let classFrom = classOrNull(v?.classFrom);
  let classTo = classOrNull(v?.classTo);
  if (classFrom && classTo && classIndex(classFrom) > classIndex(classTo)) [classFrom, classTo] = [classTo, classFrom];
  const limit = Number(v?.limit);
  return {
    categorySlugs: [...new Set(slugs.map((s: unknown) => slugify(s)).filter(Boolean))].slice(0, 12) as string[],
    classFrom, classTo,
    keywords: [...new Set(kws.map((k: unknown) => str(k, 40).toLowerCase()).filter(Boolean))].slice(0, 8) as string[],
    limit: Number.isFinite(limit) ? Math.min(Math.max(Math.round(limit), 4), 24) : 12,
  };
}

/** Cleans an admin / AI payload. Only fields that were sent come back (for partial updates). */
export type GuideFields = { slug?: string; title?: string; [k: string]: unknown };
export function normaliseGuide(b: GuideInput): GuideFields {
  const out: GuideFields = {};
  if (b.slug !== undefined) out.slug = slugify(b.slug);
  if (b.title !== undefined) out.title = str(b.title, LIMITS.title);
  if (b.metaTitle !== undefined) out.metaTitle = str(b.metaTitle, LIMITS.metaTitle);
  if (b.metaDescription !== undefined) out.metaDescription = str(b.metaDescription, LIMITS.metaDescription);
  if (b.targetKeyword !== undefined) out.targetKeyword = str(b.targetKeyword, LIMITS.keyword);
  if (b.topic !== undefined) out.topic = str(b.topic, LIMITS.topic);
  if (b.keywords !== undefined) {
    const list = Array.isArray(b.keywords) ? b.keywords : typeof b.keywords === 'string' ? b.keywords.split(',') : [];
    out.keywords = [...new Set(list.map((k) => str(k, LIMITS.keyword)).filter(Boolean))].slice(0, LIMITS.keywords);
  }
  if (b.intro !== undefined) out.intro = str(b.intro, LIMITS.intro);
  if (b.sections !== undefined) {
    out.sections = (Array.isArray(b.sections) ? b.sections : [])
      .map((s: any) => ({ heading: str(s?.heading, LIMITS.heading), body: str(s?.body, LIMITS.body) }))
      .filter((s) => s.heading || s.body).slice(0, LIMITS.sections);
  }
  if (b.faqs !== undefined) {
    out.faqs = (Array.isArray(b.faqs) ? b.faqs : [])
      .map((f: any) => ({ q: str(f?.q, LIMITS.q), a: str(f?.a, LIMITS.a) }))
      .filter((f) => f.q && f.a).slice(0, LIMITS.faqs);
  }
  if (b.picks !== undefined) out.picks = normalisePicks(b.picks);
  if (b.authorName !== undefined) out.authorName = str(b.authorName, LIMITS.author).replace(/[<>]/g, '');
  if (b.excerpt !== undefined) out.excerpt = str(b.excerpt, LIMITS.excerpt).replace(/[<>]/g, '');
  if (b.category !== undefined) out.category = str(b.category, LIMITS.category).replace(/[<>]/g, '');
  if (b.ctaType !== undefined) out.ctaType = ctaTypeOf(b.ctaType);
  if (b.coverImage !== undefined) {
    // '' / null removes the picture; otherwise it must be an image uploaded through Edudeen (same rule as review photos).
    out.coverImage = b.coverImage === '' || b.coverImage === null ? '' : (cleanImageUrls([b.coverImage], 1, 'cover image')[0] ?? '');
  }
  return out;
}

export function wordCount(g: { intro?: string | null; sections?: GuideSection[] | null; faqs?: GuideFaq[] | null }): number {
  const text = [g.intro ?? '', ...(g.sections ?? []).flatMap((s) => [s.heading, s.body]), ...(g.faqs ?? []).flatMap((f) => [f.q, f.a])].join(' ');
  return text.replace(/[*#[\]()-]/g, ' ').split(/\s+/).filter(Boolean).length;
}

/** What still stops a guide from being published (empty = ready). */
export function publishProblems(g: { kind?: string; slug?: string; title?: string; metaTitle?: string; metaDescription?: string; excerpt?: string; intro?: string; sections?: GuideSection[]; faqs?: GuideFaq[] }): string[] {
  const p: string[] = [];
  if (guideKindOf(g.kind) === 'post') {
    if (!g.slug) p.push('Add a web address (slug)');
    if (!g.title) p.push('Add a title');
    if (!g.excerpt || g.excerpt.length < 40) p.push('Write a short summary of at least 40 characters (shown on the blog list and in Google)');
    const secs = (g.sections ?? []).filter((s) => s.heading && s.body);
    if (secs.length < POST_PUBLISH_RULES.minSections) p.push('Add at least 1 section with a heading and text');
    const w = wordCount(g);
    if (w < POST_PUBLISH_RULES.minWords) p.push(`Write at least ${POST_PUBLISH_RULES.minWords} words (now ${w})`);
    return p;
  }
  if (!g.slug) p.push('Add a web address (slug)');
  if (!g.title) p.push('Add a title');
  if (!g.metaTitle) p.push('Add a Google title');
  if (!g.metaDescription || g.metaDescription.length < 70) p.push('Write a Google description of at least 70 characters');
  if (!g.intro || g.intro.length < 80) p.push('Write a short answer at the top (at least 80 characters)');
  const sections = (g.sections ?? []).filter((s) => s.heading && s.body);
  if (sections.length < PUBLISH_RULES.minSections) p.push(`Add at least ${PUBLISH_RULES.minSections} sections with a heading and text`);
  if ((g.faqs ?? []).length < PUBLISH_RULES.minFaqs) p.push(`Add at least ${PUBLISH_RULES.minFaqs} questions and answers`);
  const words = wordCount(g);
  if (words < PUBLISH_RULES.minWords) p.push(`Write at least ${PUBLISH_RULES.minWords} words (now ${words})`);
  return p;
}

// ── markdown-lite → HTML (crawler page; the web app renders the same rules as React) ──

export function esc(v: string | number | null | undefined): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Only links to Edudeen's own pages are kept (path starting with a single "/"); anything else stays plain text. */
export function safeInternalPath(href: string): string | null {
  const h = href.trim();
  return /^\/(?!\/)[A-Za-z0-9\-._~/?#=&%]*$/.test(h) ? h : null;
}

function inline(text: string, origin: string): string {
  let out = '';
  const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    out += esc(text.slice(last, m.index));
    if (m[1] !== undefined) out += `<strong>${esc(m[1])}</strong>`;
    else {
      const path = safeInternalPath(m[3]);
      out += path ? `<a href="${esc(origin + path)}">${esc(m[2])}</a>` : esc(m[2]);
    }
    last = re.lastIndex;
  }
  return out + esc(text.slice(last));
}

export function bodyToHtml(body: string, origin: string): string {
  return body.split(/\n\s*\n/).map((block) => {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return '';
    if (lines.every((l) => /^[-*•]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^[-*•]\s+/, ''), origin)}</li>`).join('')}</ul>`;
    return `<p>${inline(lines.join(' '), origin)}</p>`;
  }).join('\n');
}

export function plainText(body: string): string {
  return body.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^[-*•]\s+/gm, '').replace(/\s+/g, ' ').trim();
}

/** Classes a guide's picks cover (for linking it from /browse/:class pages). */
export function coveredClasses(p: Pick<GuidePicks, 'classFrom' | 'classTo'>): string[] {
  const from = classIndex(p.classFrom ?? p.classTo);
  const to = classIndex(p.classTo ?? p.classFrom);
  if (from < 0 || to < 0) return [];
  return CLASS_VALUES.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/** Does a guide belong on /browse/:cls[/:subject]? Subject must be one of its categories; a class must be in its range (or the guide has none). */
export function guideMatchesBrowse(g: { picks?: GuidePicks | null }, cls: string, subject: string | null, subjectAncestors: string[] = []): boolean {
  const p = g.picks;
  if (!p) return false;
  const classes = coveredClasses(p);
  if (classes.length && !classes.includes(cls)) return false;
  if (!subject) return classes.length > 0;
  return p.categorySlugs.includes(subject) || subjectAncestors.some((s) => p.categorySlugs.includes(s));
}
