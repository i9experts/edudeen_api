/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { CLASS_LEVELS, CLASS_VALUES, classIndex } from '../products/class-levels';
import { Guide } from './guide.schema';
import { GUIDE_STARTERS } from './guide-starters';
import { GuideAiService } from './guide-ai.service';
import { coveredClasses, ctaTypeOf, guideKindOf, guideMatchesBrowse, normaliseGuide, normalisePicks, publishProblems, slugify, wordCount, type GuideKind, type GuidePicks } from './guide.util';

export interface GuideCard { name: string; slug: string; image: string | null; price: number | null; currency: string; store: string; storeSlug: string; rating: number; ratings: number }
interface Cat { _id: string; name: string; slug: string; parentId: string | null }

const TTL = 60_000;
const classLabel = (v: string | null) => CLASS_LEVELS.find((c) => c.value === v)?.label ?? null;

/**
 * SEO guide pages: the team writes (or AI-drafts, then edits) a guide; published guides are public at /guides/:slug,
 * served to crawlers as HTML, listed in the sitemap, and linked from the matching /browse class pages.
 * Product picks are read live from the catalogue, so they never go stale.
 */
@Injectable()
export class GuidesService {
  private readonly logger = new Logger('Guides');
  private cats: { at: number; list: Cat[] } | null = null;
  private pub = new Map<string, { at: number; value: unknown }>();

  constructor(
    @InjectModel(Guide.name) private readonly model: Model<Guide>,
    private readonly db: DatabaseService,
    private readonly ai: GuideAiService,
    private readonly moduleRef: ModuleRef,
  ) {}

  private get r() { return this.db.repositories; }

  private async cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.pub.get(key);
    if (hit && Date.now() - hit.at < TTL) return hit.value as T;
    const value = await fn();
    if (this.pub.size > 300) this.pub.clear();
    this.pub.set(key, { at: Date.now(), value });
    return value;
  }

  private changed() {
    this.pub.clear();
    // Publishing changes the sitemap: rebuild it (lazy lookup; the SEO module depends on this one).
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('../seo/services/seo-sitemap.service');
      void this.moduleRef.get(mod.SeoSitemapService, { strict: false })?.enqueueRegenerate({ type: 'pages' }).catch(() => undefined);
    } catch { /* sitemap module not loaded (tests) */ }
  }

  // ── categories ──────────────────────────────────────────────────────────────

  async categories(): Promise<Cat[]> {
    if (this.cats && Date.now() - this.cats.at < 5 * 60_000) return this.cats.list;
    const list: any[] = await this.r.categoryModel.find({ status: 'active', isDelete: false, slug: { $exists: true, $ne: null } }).select('name slug parentId').lean();
    const value = list.map((c) => ({ _id: String(c._id), name: String(c.name), slug: String(c.slug).toLowerCase(), parentId: c.parentId ? String(c.parentId) : null }));
    this.cats = { at: Date.now(), list: value };
    return value;
  }

  /** The categories' ids plus every sub-category below them. */
  private async categoryIds(slugs: string[]): Promise<{ ids: string[]; names: string[] }> {
    const all = await this.categories();
    const roots = all.filter((c) => slugs.includes(c.slug));
    const set = new Set(roots.map((c) => c._id));
    let grew = true;
    while (grew) { grew = false; for (const c of all) if (c.parentId && set.has(c.parentId) && !set.has(c._id)) { set.add(c._id); grew = true; } }
    return { ids: [...set], names: roots.map((c) => c.name) };
  }

  private async ancestorSlugs(slug: string): Promise<string[]> {
    const all = await this.categories();
    const out: string[] = [];
    let cur = all.find((c) => c.slug === slug);
    const seen = new Set<string>();
    while (cur?.parentId && !seen.has(cur._id)) {
      seen.add(cur._id);
      const parent = all.find((c) => c._id === cur!.parentId);
      if (!parent) break;
      out.push(parent.slug);
      cur = parent;
    }
    return out;
  }

  // ── live product picks ──────────────────────────────────────────────────────

  private async productFilter(p: GuidePicks): Promise<Record<string, any> | null> {
    const and: Record<string, any>[] = [];
    if (p.categorySlugs.length) {
      const { ids } = await this.categoryIds(p.categorySlugs);
      if (!ids.length) return null;
      and.push({ $or: [{ categoryId: { $in: ids } }, { subCategoryId: { $in: ids } }] });
    }
    const classes = coveredClasses(p);
    if (classes.length) {
      const from = classIndex(classes[0]);
      const to = classIndex(classes[classes.length - 1]);
      and.push({ $or: [
        { classFrom: { $in: CLASS_VALUES.slice(0, to + 1) }, classTo: { $in: CLASS_VALUES.slice(from) } },
        { classFrom: { $in: classes }, classTo: null },
        { classTo: { $in: classes }, classFrom: null },
        { classFrom: null, classTo: null },
      ] });
    }
    if (p.keywords.length) {
      const words = p.keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      and.push({ name: { $regex: words.join('|'), $options: 'i' } });
    }
    if (!and.length) return null;
    return { status: 'active', isDelete: false, isTest: { $ne: true }, 'seo.noindex': { $ne: true }, $and: and };
  }

  async picks(p: GuidePicks, limit = p.limit): Promise<{ cards: GuideCard[]; total: number }> {
    const filter = await this.productFilter(p);
    if (!filter) return { cards: [], total: 0 };
    const { productModel, productVariantModel, storeModel } = this.r;
    const stores: any[] = await storeModel.find({ status: 'active', isDelete: false }).select('_id name slug baseCurrency').lean();
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const scoped = { ...filter, storeId: { $in: [...storeById.keys()] } };
    const [docs, total]: [any[], number] = await Promise.all([
      productModel.find(scoped).sort({ purchaseCount: -1, averageRating: -1, createdAt: -1 }).limit(limit)
        .select('name slug images storeId averageRating totalRatings').lean(),
      productModel.countDocuments(scoped),
    ]);
    const variants: any[] = docs.length
      ? await productVariantModel.find({ productId: { $in: docs.map((d) => String(d._id)) }, isDelete: false }).select('productId price currency isDefault').lean()
      : [];
    const byProduct = new Map<string, any>();
    for (const v of variants) {
      const cur = byProduct.get(String(v.productId));
      if (!cur || (v.isDefault && !cur.isDefault)) byProduct.set(String(v.productId), v);
    }
    const cards = docs.map((d) => {
      const st = storeById.get(String(d.storeId));
      const v = byProduct.get(String(d._id));
      return {
        name: String(d.name), slug: String(d.slug), image: d.images?.[0] ?? null,
        price: typeof v?.price === 'number' ? v.price : null, currency: v?.currency || st?.baseCurrency || 'PKR',
        store: st?.name ?? '', storeSlug: st?.slug ?? '', rating: d.averageRating ?? 0, ratings: d.totalRatings ?? 0,
      };
    });
    return { cards, total };
  }

  /** Class / subject pages this guide relates to, for "Shop" links. */
  async browseLinks(p: GuidePicks): Promise<{ label: string; path: string }[]> {
    const all = await this.categories();
    const cats = all.filter((c) => p.categorySlugs.includes(c.slug)).slice(0, 4);
    const classes = coveredClasses(p);
    const links: { label: string; path: string }[] = [];
    if (classes.length) {
      for (const cls of classes.slice(0, 10)) {
        const label = classLabel(cls) ?? cls;
        links.push(cats[0] ? { label: `${label} ${cats[0].name}`, path: `/browse/${cls}/${cats[0].slug}` } : { label, path: `/browse/${cls}` });
      }
    }
    for (const c of cats) links.push({ label: c.name, path: `/c/${c.slug}` });
    return links;
  }

  // ── admin ───────────────────────────────────────────────────────────────────

  private view(g: any) {
    return {
      ...g, _id: String(g._id),
      words: wordCount(g), problems: publishProblems(g),
      classRange: [classLabel(g.picks?.classFrom), classLabel(g.picks?.classTo)].filter(Boolean).join(' to ') || null,
    };
  }

  async adminList() {
    const list: any[] = await this.model.find({}).sort({ status: -1, sortOrder: 1, createdAt: 1 }).lean();
    return { success: true, data: { guides: list.map((g) => this.view(g)), aiAvailable: this.ai.available } };
  }

  private async load(id: string) {
    if (!isValidObjectId(id)) throw new BadRequestException('Invalid guide id');
    const g: any = await this.model.findById(id).lean();
    if (!g) throw new NotFoundException('Guide not found');
    return g;
  }

  async adminGet(id: string) {
    const g = await this.load(id);
    const picks = await this.picks(normalisePicks(g.picks));
    return { success: true, data: { guide: this.view(g), picks: picks.cards, pickTotal: picks.total, links: await this.browseLinks(normalisePicks(g.picks)) } };
  }

  async create(adminId: string, body: any) {
    const data = normaliseGuide(body ?? {});
    const title = data.title ?? '';
    if (title.length < 10) throw new BadRequestException('Give the guide a title of at least 10 characters');
    const slug = data.slug || slugify(title);
    if (!slug) throw new BadRequestException('Give the guide a web address');
    if (await this.model.exists({ slug })) throw new ConflictException('Another guide already uses this web address');
    const count = await this.model.countDocuments({});
    const doc = await this.model.create({ ...data, slug, title, kind: guideKindOf(body?.kind), status: 'draft', updatedBy: adminId, sortOrder: count });
    return { success: true, data: this.view(doc.toObject()) };
  }

  async update(id: string, adminId: string, body: any) {
    const g = await this.load(id);
    const data = normaliseGuide(body ?? {});
    if (data.slug !== undefined) {
      if (!data.slug) throw new BadRequestException('The web address cannot be empty');
      if (g.status === 'published' && data.slug !== g.slug) throw new BadRequestException('Unpublish the guide before changing its web address (published links would break)');
      if (data.slug !== g.slug && (await this.model.exists({ slug: data.slug, _id: { $ne: g._id } }))) throw new ConflictException('Another guide already uses this web address');
    }
    if (data.title !== undefined && data.title.length < 10) throw new BadRequestException('Give the guide a title of at least 10 characters');
    const textChanged = ['title', 'intro', 'sections', 'faqs'].some((k) => data[k] !== undefined && JSON.stringify(data[k]) !== JSON.stringify(g[k]));
    const set: Record<string, unknown> = { ...data, updatedBy: adminId };
    if (g.status === 'published' && textChanged) set.contentUpdatedAt = new Date();
    if (g.status === 'published') {
      const problems = publishProblems({ ...g, ...data });
      if (problems.length) throw new BadRequestException(`A published guide must stay complete: ${problems[0]}`);
    }
    const doc: any = await this.model.findByIdAndUpdate(g._id, { $set: set }, { new: true }).lean();
    if (g.status === 'published') this.changed();
    return { success: true, data: this.view(doc) };
  }

  async remove(id: string) {
    const g = await this.load(id);
    if (g.status === 'published') throw new BadRequestException('Unpublish the guide before deleting it');
    await this.model.deleteOne({ _id: g._id });
    return { success: true, data: { deleted: true } };
  }

  async publish(id: string, adminId: string) {
    const g = await this.load(id);
    const problems = publishProblems(g);
    if (problems.length) throw new BadRequestException(`Not ready to publish: ${problems.join('; ')}`);
    const now = new Date();
    const doc: any = await this.model.findByIdAndUpdate(g._id, { $set: { status: 'published', publishedAt: g.publishedAt ?? now, contentUpdatedAt: g.contentUpdatedAt ?? now, updatedBy: adminId } }, { new: true }).lean();
    this.changed();
    return { success: true, data: this.view(doc) };
  }

  async unpublish(id: string, adminId: string) {
    const g = await this.load(id);
    const doc: any = await this.model.findByIdAndUpdate(g._id, { $set: { status: 'draft', updatedBy: adminId } }, { new: true }).lean();
    this.changed();
    return { success: true, data: this.view(doc) };
  }

  /** Adds the starter topics that are not there yet, as empty drafts (brief + product picks filled in). */
  async addStarters(adminId: string) {
    const existing = new Set((await this.model.find({}).select('slug').lean()).map((g: any) => g.slug));
    let order = await this.model.countDocuments({});
    const fresh = GUIDE_STARTERS.filter((s) => !existing.has(s.slug));
    for (const s of fresh) {
      await this.model.create({ ...s, status: 'draft', updatedBy: adminId, sortOrder: order++ });
    }
    return { success: true, data: { added: fresh.length } };
  }

  /** Writes the guide's text with AI from its brief and the live catalogue. Never on a published guide. */
  async aiDraft(id: string, adminId: string) {
    const g = await this.load(id);
    if (g.status === 'published') throw new BadRequestException('Unpublish the guide first: an AI draft replaces its text');
    const p = normalisePicks(g.picks);
    const [{ names }, picks, links] = await Promise.all([this.categoryIds(p.categorySlugs), this.picks(p, 20), this.browseLinks(p)]);
    const money = (c: GuideCard) => (c.price == null ? '' : c.price <= 0 ? 'free' : `${c.currency} ${Math.round(c.price)}`);
    const draft = await this.ai.draft({
      title: g.title, topic: g.topic ?? '', targetKeyword: g.targetKeyword ?? '', keywords: g.keywords ?? [],
      categories: names, classRange: [classLabel(p.classFrom), classLabel(p.classTo)].filter(Boolean).join(' to ') || null,
      products: picks.cards.map((c) => ({ name: c.name, store: c.store, price: money(c) })), productCount: picks.total,
      links: [...links.slice(0, 8), { label: 'All guides', path: '/guides' }],
    });
    const keywords = [...new Set([...(g.keywords ?? []), ...((draft.keywords as string[]) ?? [])])].slice(0, 15);
    const doc: any = await this.model.findByIdAndUpdate(g._id, { $set: { ...draft, keywords, aiDraftedAt: new Date(), updatedBy: adminId } }, { new: true }).lean();
    return { success: true, data: this.view(doc) };
  }

  // ── public ──────────────────────────────────────────────────────────────────

  /** Published guides (default) or blog posts (kind 'post', newest first). Older documents without a kind are guides. */
  async publicList(kind: GuideKind = 'guide') {
    return this.cached(`list:${kind}`, async () => {
      const post = kind === 'post';
      const list: any[] = await this.model.find({ status: 'published', kind: post ? 'post' : { $ne: 'post' } })
        .sort(post ? { publishedAt: -1 } : { sortOrder: 1, publishedAt: -1 })
        .select('slug title intro metaDescription contentUpdatedAt publishedAt picks coverImage authorName excerpt category').lean();
      return list.map((g) => ({
        slug: g.slug, title: g.title, summary: post ? (g.excerpt || g.metaDescription || g.intro) : (g.metaDescription || g.intro),
        updatedAt: g.contentUpdatedAt ?? g.publishedAt, publishedAt: g.publishedAt ?? null,
        classRange: [classLabel(g.picks?.classFrom), classLabel(g.picks?.classTo)].filter(Boolean).join(' to ') || null,
        ...(post ? { coverImage: g.coverImage || null, authorName: g.authorName || null, category: g.category || null } : {}),
      }));
    });
  }

  /** A published guide with its live picks, related guides and shop links (null when not published). */
  async publicGet(slug: string, opts: { includeDrafts?: boolean; kind?: GuideKind } = {}) {
    const s = slugify(slug);
    if (!s) return null;
    const kindFilter: Record<string, any> = opts.kind ? { kind: opts.kind === 'post' ? 'post' : { $ne: 'post' } } : {};
    const build = async () => {
      const g: any = await this.model.findOne({ slug: s, ...kindFilter, ...(opts.includeDrafts ? {} : { status: 'published' }) }).lean();
      if (!g) return null;
      if (g.kind === 'post') {
        // Blog post: no product picks; "more posts" = the newest other posts.
        const others: any[] = await this.model.find({ status: 'published', kind: 'post', slug: { $ne: g.slug } }).sort({ publishedAt: -1 }).limit(3).select('slug title').lean();
        return {
          kind: 'post' as const, slug: g.slug, title: g.title, metaTitle: g.metaTitle || g.title, metaDescription: g.metaDescription || g.excerpt || '', intro: g.intro ?? '',
          sections: g.sections ?? [], faqs: g.faqs ?? [], keywords: g.keywords ?? [], targetKeyword: g.targetKeyword ?? '',
          publishedAt: g.publishedAt, updatedAt: g.contentUpdatedAt ?? g.publishedAt ?? g.updatedAt, status: g.status,
          classRange: null, picks: [] as GuideCard[], pickTotal: 0, links: [] as { label: string; path: string }[],
          related: others.map((o) => ({ slug: o.slug, title: o.title })),
          coverImage: g.coverImage || null, authorName: g.authorName || null, excerpt: g.excerpt || '', category: g.category || null,
          ctaType: ctaTypeOf(g.ctaType),
        };
      }
      const p = normalisePicks(g.picks);
      const [picks, links, others] = await Promise.all([
        this.picks(p), this.browseLinks(p),
        this.model.find({ status: 'published', kind: { $ne: 'post' }, slug: { $ne: g.slug } }).select('slug title picks').lean(),
      ]);
      const related = (others as any[])
        .map((o) => ({ o, score: (o.picks?.categorySlugs ?? []).filter((c: string) => p.categorySlugs.includes(c)).length }))
        .sort((a, b) => b.score - a.score).slice(0, 3).map(({ o }) => ({ slug: o.slug, title: o.title }));
      return {
        kind: 'guide' as const, coverImage: null as string | null, authorName: null as string | null, excerpt: '', category: null as string | null, ctaType: 'none' as 'none' | 'seller',
        slug: g.slug, title: g.title, metaTitle: g.metaTitle || g.title, metaDescription: g.metaDescription, intro: g.intro,
        sections: g.sections ?? [], faqs: g.faqs ?? [], keywords: g.keywords ?? [], targetKeyword: g.targetKeyword ?? '',
        publishedAt: g.publishedAt, updatedAt: g.contentUpdatedAt ?? g.publishedAt ?? g.updatedAt, status: g.status,
        classRange: [classLabel(p.classFrom), classLabel(p.classTo)].filter(Boolean).join(' to ') || null,
        picks: picks.cards, pickTotal: picks.total, links, related,
      };
    };
    return opts.includeDrafts ? build() : this.cached(`g:${opts.kind ?? 'any'}:${s}`, build);
  }

  /** Published guides to show as "Read our guide" on /browse/:cls[/:subject]. */
  async forBrowse(cls: string, subject: string | null) {
    const c = String(cls ?? '').toLowerCase();
    if (classIndex(c) < 0) return [];
    const sub = subject ? slugify(subject) : null;
    return this.cached(`b:${c}:${sub ?? ''}`, async () => {
      const ancestors = sub ? await this.ancestorSlugs(sub) : [];
      const list: any[] = await this.model.find({ status: 'published', kind: { $ne: 'post' } }).select('slug title metaDescription intro picks sortOrder').sort({ sortOrder: 1 }).lean();
      return list.filter((g) => guideMatchesBrowse({ picks: normalisePicks(g.picks) }, c, sub, ancestors)).slice(0, 3)
        .map((g) => ({ slug: g.slug, title: g.title, summary: g.metaDescription || g.intro }));
    });
  }

  /** For the sitemap. */
  async publishedForSitemap(kind: GuideKind = 'guide'): Promise<{ slug: string; updatedAt: Date | null }[]> {
    const list: any[] = await this.model.find({ status: 'published', kind: kind === 'post' ? 'post' : { $ne: 'post' } }).select('slug contentUpdatedAt publishedAt updatedAt').lean();
    return list.map((g) => ({ slug: g.slug, updatedAt: g.contentUpdatedAt ?? g.publishedAt ?? g.updatedAt ?? null }));
  }
}
