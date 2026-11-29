import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AiService } from '../ai-studio/core/ai.service';
import { AcademyCourse } from '../academy/schemas/academy.schema';
import { SocialPost } from './social-post.schema';
import {
  LIMITS,
  MAX_SOCIAL_POSTS_PER_OWNER,
  SOCIAL_LANGUAGES,
  type SocialGoal,
  type SocialLanguage,
  type SocialPlatform,
  type SocialSubjectType,
  type SocialTone,
} from './social-posts.constants';
import {
  SOCIAL_POST_SCHEMA,
  buildSocialPrompt,
  cleanSocialOutput,
  normaliseHashtags,
  sampleContent,
  utmUrl,
  type ProductFact,
  type SocialFacts,
  type SocialGenerationOptions,
  type SocialLanguageContent,
} from './social-posts.util';
import { POSTING_TIMES, WEEKLY_MIX, upcomingOccasions } from './occasions.util';
import type {
  GenerateSocialPostDto,
  MarkPostedDto,
  SaveSocialPostDto,
  SocialListQueryDto,
} from './social-posts.dto';

/** Who is asking: Edudeen's marketing team (platform) or one store (seller, store team member or act-as operator). */
export type SocialScope =
  | { kind: 'platform'; adminId: string }
  | { kind: 'store'; storeId: string; sellerId: string };

const OID = /^[a-f0-9]{24}$/i;
const DAY = 86_400_000;
const webBase = () =>
  (process.env.WEB_APP_URL || 'https://edudeen.com').replace(/\/+$/, '');

const classLabel = (v: string | null | undefined) => {
  if (!v) return null;
  const m = /^class-(\d+)$/.exec(v);
  if (m) return `Class ${m[1]}`;
  return (
    (
      {
        nursery: 'Nursery',
        prep: 'Prep',
        kg: 'KG',
        'o-level': 'O Level',
        'a-level': 'A Level',
        university: 'University',
      } as Record<string, string>
    )[v] ?? v
  );
};

@Injectable()
export class SocialPostsService {
  private readonly logger = new Logger(SocialPostsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ai: AiService,
    private readonly activity: ActivityLogService,
    @InjectModel(SocialPost.name) private readonly posts: Model<SocialPost>,
    @InjectModel(AcademyCourse.name)
    private readonly courses: Model<AcademyCourse>,
  ) {}

  private get r() {
    return this.db.repositories;
  }

  /** Store scope: the signed-in seller must own the store (team members and act-as sessions carry the owner's id). */
  async verifyStore(storeId: string, sellerId: string) {
    if (!OID.test(storeId))
      throw new ForbiddenException('Store not found or unauthorized');
    const store: any = await this.r.storeModel
      .findOne({ _id: storeId, sellerId, isDelete: false })
      .select('name slug logo baseCurrency')
      .lean();
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    return store;
  }

  private ownerFilter(scope: SocialScope) {
    return scope.kind === 'platform'
      ? { ownerType: 'platform' as const, storeId: null }
      : { ownerType: 'store' as const, storeId: scope.storeId };
  }
  private actorId(scope: SocialScope) {
    return scope.kind === 'platform' ? scope.adminId : scope.sellerId;
  }

  // ── Facts ─────────────────────────────────────────────────────────────────────

  private async activeCampaigns(now = new Date()): Promise<any[]> {
    return this.r.campaignModel
      .find({
        isDelete: { $ne: true },
        status: 'active',
        startDate: { $lte: now },
        endDate: { $gte: now },
      })
      .select(
        'name slug discountType discountValue currency endDate participatingStoreIds',
      )
      .lean();
  }

  /** Products as facts. Store scope only sees its own active products. */
  async productFacts(
    ids: string[],
    scope: SocialScope,
  ): Promise<ProductFact[]> {
    const clean = [...new Set(ids.filter((i) => OID.test(i)))].slice(
      0,
      LIMITS.maxProducts,
    );
    if (!clean.length) return [];
    // Only live products: the post links to the product page.
    const filter: Record<string, unknown> = {
      _id: { $in: clean },
      isDelete: { $ne: true },
      status: 'active',
    };
    if (scope.kind === 'store') filter.storeId = scope.storeId;
    const products: any[] = await this.r.productModel
      .find(filter)
      .select(
        'name slug storeId categoryId images imageFit video type averageRating totalRatings author classFrom classTo campaignIds status',
      )
      .lean();
    if (scope.kind === 'store' && products.length !== clean.length)
      throw new ForbiddenException(
        'You can only post about your own published products.',
      );
    const [variants, stores, cats, campaigns] = await Promise.all([
      this.r.productVariantModel
        .find({
          productId: { $in: products.map((p) => String(p._id)) },
          isDelete: { $ne: true },
        })
        .select(
          'productId price compareAtPrice currency stock unlimitedStock isDefault status',
        )
        .lean() as Promise<any[]>,
      this.r.storeModel
        .find({ _id: { $in: [...new Set(products.map((p) => p.storeId))] } })
        .select('name baseCurrency')
        .lean() as Promise<any[]>,
      this.r.categoryModel
        .find({
          _id: {
            $in: [
              ...new Set(products.map((p) => p.categoryId).filter(Boolean)),
            ],
          },
        })
        .select('name')
        .lean() as Promise<any[]>,
      this.activeCampaigns(),
    ]);
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const catById = new Map(cats.map((c) => [String(c._id), c.name]));
    const byId = new Map(products.map((p) => [String(p._id), p]));
    return clean
      .filter((id) => byId.has(id))
      .map((id) => {
        const p = byId.get(id);
        const vs = variants.filter(
          (v) => String(v.productId) === id && v.status !== 'inactive',
        );
        const v =
          vs.find((x) => x.isDefault) ??
          [...vs].sort((a, b) => (a.price ?? 0) - (b.price ?? 0))[0] ??
          null;
        const store = storeById.get(String(p.storeId));
        const currency = v?.currency ?? store?.baseCurrency ?? 'PKR';
        let price: number | null = v?.price ?? null;
        let originalPrice: number | null = null;
        let discountPercent: number | null = null;
        const camp = campaigns.find((c) =>
          (p.campaignIds ?? []).map(String).includes(String(c._id)),
        );
        if (price != null && camp?.discountValue) {
          if (camp.discountType === 'percentage') {
            originalPrice = price;
            discountPercent = Math.round(camp.discountValue);
            price =
              Math.round(price * (1 - camp.discountValue / 100) * 100) / 100;
          } else if (
            camp.discountType === 'fixed' &&
            (camp.currency ?? currency) === currency &&
            camp.discountValue < price
          ) {
            originalPrice = price;
            price = Math.round((price - camp.discountValue) * 100) / 100;
            discountPercent = Math.round(
              (camp.discountValue / originalPrice) * 100,
            );
          }
        } else if (
          price != null &&
          v?.compareAtPrice &&
          v.compareAtPrice > price
        ) {
          originalPrice = v.compareAtPrice;
          discountPercent = Math.round((1 - price / v.compareAtPrice) * 100);
        }
        const inStock =
          p.type === 'digital' ||
          vs.some((x) => x.unlimitedStock || (x.stock ?? 0) > 0);
        const from = classLabel(p.classFrom);
        const to = classLabel(p.classTo);
        return {
          id,
          name: p.name,
          url: `/product/${p.slug}`,
          image: p.images?.[0] ?? p.video?.posterUrl ?? null,
          imageFit: p.imageFit === 'contain' ? 'contain' : 'cover',
          storeName: store?.name ?? null,
          categoryName: catById.get(String(p.categoryId)) ?? null,
          currency,
          price,
          originalPrice,
          discountPercent:
            discountPercent && discountPercent > 0 ? discountPercent : null,
          inStock,
          rating: p.averageRating
            ? Math.round(p.averageRating * 10) / 10
            : null,
          ratingCount: p.totalRatings ?? 0,
          author: p.author ?? null,
          classRange: from
            ? to && to !== from
              ? `${from}–${to}`
              : from
            : null,
        } as ProductFact;
      });
  }

  /** Everything the post may say, loaded from the database (never from the client). */
  async buildFacts(
    scope: SocialScope,
    subject: { type: SocialSubjectType; ids: string[] },
    customNote?: string | null,
  ): Promise<SocialFacts> {
    const store =
      scope.kind === 'store'
        ? await this.verifyStore(scope.storeId, scope.sellerId)
        : null;
    const base: SocialFacts = {
      subjectType: subject.type,
      title: '',
      path: '/',
      products: [],
      storeName: store?.name ?? null,
      storeLogo: store?.logo ?? null,
      sale: null,
      description: null,
      customNote: customNote?.trim().slice(0, 300) || null,
    };
    const ids = (subject.ids ?? []).filter((i) => OID.test(i));
    switch (subject.type) {
      case 'product': {
        if (!ids.length)
          throw new BadRequestException('Pick at least one product.');
        base.products = await this.productFacts(ids, scope);
        if (!base.products.length)
          throw new NotFoundException('Product not found.');
        base.title =
          base.products.length === 1
            ? base.products[0].name
            : `${base.products.length} products`;
        base.path =
          base.products.length === 1
            ? base.products[0].url
            : store
              ? `/shop/${store.slug}`
              : '/';
        if (!store && base.products[0].storeName)
          base.storeName =
            base.products.length === 1 ? base.products[0].storeName : null;
        return base;
      }
      case 'sale': {
        const c: any = ids[0]
          ? await this.r.campaignModel
              .findOne({ _id: ids[0], isDelete: { $ne: true } })
              .lean()
          : null;
        if (!c) throw new NotFoundException('Sale not found.');
        if (
          store &&
          !(c.participatingStoreIds ?? [])
            .map(String)
            .includes(String(store._id))
        )
          throw new ForbiddenException('Your store is not part of this sale.');
        const label = c.discountValue
          ? c.discountType === 'percentage'
            ? `up to ${Math.round(c.discountValue)}% off`
            : `${c.currency ?? ''} ${c.discountValue} off`.trim()
          : null;
        base.sale = {
          name: c.name,
          discountLabel: label,
          discountPercent:
            c.discountType === 'percentage' && c.discountValue
              ? Math.round(c.discountValue)
              : null,
          endsAt: c.endDate ? new Date(c.endDate).toISOString() : null,
        };
        base.title = c.name;
        base.description = c.description ?? null;
        base.path = store
          ? `/shop/${store.slug}?campaign=${c._id}`
          : `/?campaign=${c._id}`;
        // Up to 4 products of this sale (this store's only, for a seller) for the images.
        const pf: Record<string, unknown> = {
          campaignIds: String(c._id),
          status: 'active',
          isDelete: { $ne: true },
        };
        if (store) pf.storeId = String(store._id);
        const prods: any[] = await this.r.productModel
          .find(pf)
          .sort({ purchaseCount: -1 })
          .limit(LIMITS.maxProducts)
          .select('_id')
          .lean();
        base.products = await this.productFacts(
          prods.map((p) => String(p._id)),
          scope,
        );
        return base;
      }
      case 'store': {
        const s: any =
          store ??
          (ids[0]
            ? await this.r.storeModel
                .findOne({ _id: ids[0], isDelete: { $ne: true } })
                .select('name slug logo description tagline')
                .lean()
            : null);
        if (!s) throw new NotFoundException('Store not found.');
        base.title = s.name;
        base.storeName = s.name;
        base.storeLogo = s.logo ?? null;
        base.description =
          (s.tagline || s.description || '').slice(0, 300) || null;
        base.path = `/shop/${s.slug}`;
        const prods: any[] = await this.r.productModel
          .find({
            storeId: String(s._id),
            status: 'active',
            isDelete: { $ne: true },
          })
          .sort({ purchaseCount: -1 })
          .limit(LIMITS.maxProducts)
          .select('_id')
          .lean();
        base.products = await this.productFacts(
          prods.map((p) => String(p._id)),
          scope.kind === 'store' ? scope : { kind: 'platform', adminId: '' },
        );
        return base;
      }
      case 'category': {
        const cat: any = ids[0]
          ? await this.r.categoryModel
              .findOne({ _id: ids[0], isDelete: { $ne: true } })
              .select('name slug description')
              .lean()
          : null;
        if (!cat) throw new NotFoundException('Category not found.');
        base.title = cat.name;
        base.description = cat.description?.slice(0, 300) ?? null;
        base.path = store
          ? `/shop/${store.slug}/category/${cat.slug}`
          : `/c/${cat.slug}`;
        const pf: Record<string, unknown> = {
          $or: [
            { categoryId: String(cat._id) },
            { subCategoryId: String(cat._id) },
          ],
          status: 'active',
          isDelete: { $ne: true },
        };
        if (store) pf.storeId = String(store._id);
        const prods: any[] = await this.r.productModel
          .find(pf)
          .sort({ purchaseCount: -1 })
          .limit(LIMITS.maxProducts)
          .select('_id')
          .lean();
        base.products = await this.productFacts(
          prods.map((p) => String(p._id)),
          scope,
        );
        return base;
      }
      case 'academy': {
        if (scope.kind !== 'platform')
          throw new ForbiddenException(
            'Edudeen Academy posts are for the Edudeen team.',
          );
        const course: any = ids[0]
          ? await this.courses
              .findOne({ _id: ids[0], status: 'published' })
              .select('title summary')
              .lean()
          : null;
        base.title = course?.title ?? 'Edudeen Academy';
        base.description =
          course?.summary ??
          'Free training courses that help sellers grow their store on Edudeen.';
        base.path = '/register';
        return base;
      }
      case 'brand':
      default: {
        base.title = store ? store.name : 'Edudeen';
        base.description = store
          ? null
          : 'Edudeen is an educational marketplace: books, learning toys, Islamic learning and courses from trusted sellers.';
        base.path = store ? `/shop/${store.slug}` : '/';
        return base;
      }
    }
  }

  // ── Generation ───────────────────────────────────────────────────────────────

  async generate(scope: SocialScope, dto: GenerateSocialPostDto) {
    const languages = [...new Set(dto.languages)] as SocialLanguage[];
    const platforms = [...new Set(dto.platforms)] as SocialPlatform[];
    const facts = await this.buildFacts(
      scope,
      { type: dto.subject.type as SocialSubjectType, ids: dto.subject.ids },
      dto.customNote,
    );
    const opts: SocialGenerationOptions = {
      goal: dto.goal as SocialGoal,
      tone: dto.tone as SocialTone,
      platforms,
      includePrice: dto.includePrice !== false,
      includeCta: dto.includeCta !== false,
      occasion: dto.occasion?.trim() || null,
    };
    const campaign = `${dto.goal}-${facts.title}`;
    const links: Partial<Record<SocialPlatform, string>> = {};
    for (const p of platforms)
      links[p] = utmUrl(webBase(), facts.path, p, campaign);

    const sample =
      !this.ai.isAvailable() && process.env.NODE_ENV !== 'production';
    const content: SocialLanguageContent[] = [];
    const failed: { lang: SocialLanguage; reason: string }[] = [];
    for (const lang of languages) {
      if (sample) {
        content.push(sampleContent(lang, facts, links));
        continue;
      }
      try {
        content.push(await this.generateOne(scope, facts, opts, lang, links));
      } catch (e: any) {
        // Out of credits, rate-limited, switched off or AI down: stop (and report) instead of trying every language.
        const stop =
          e instanceof HttpException &&
          [402, 403, 429, 503].includes(e.getStatus());
        if (stop && !content.length) throw e;
        const msg =
          e instanceof HttpException
            ? ((e.getResponse() as any)?.message ?? e.message)
            : (e?.message ?? 'Generation failed');
        failed.push({ lang, reason: String(msg).slice(0, 200) });
        if (stop) break;
      }
    }
    if (!content.length) {
      throw new HttpException(
        {
          success: false,
          errorCode: 'AI_GENERATION_REJECTED',
          message: `Could not write the post: ${failed.map((f) => `${SOCIAL_LANGUAGES[f.lang].label}: ${f.reason}`).join('; ')}`,
          data: { failed },
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    void this.activity
      .log({
        storeId: scope.kind === 'store' ? scope.storeId : 'platform',
        category: 'marketing',
        action: 'social_post_generated',
        description: `Social post written for "${facts.title}" in ${content.map((c) => SOCIAL_LANGUAGES[c.lang].label).join(', ')}`,
        actorId: this.actorId(scope),
        actorRole: scope.kind === 'platform' ? 'admin' : 'seller',
        targetType: 'social_post',
        metadata: {
          subject: dto.subject,
          languages: content.map((c) => c.lang),
          sample,
        },
      })
      .catch(() => undefined);
    return {
      success: true,
      data: {
        facts,
        links,
        content,
        failed,
        creditsPerLanguage:
          scope.kind === 'store' && !sample ? this.creditCost() : 0,
        ...(sample
          ? {
              isSample: true,
              sampleNotice:
                'Sample text - AI is not configured on this server. No credits were charged.',
            }
          : {}),
      },
    };
  }

  private creditCost(): number {
    const n = Number(process.env.AI_CREDIT_COST_SOCIAL_POST);
    return Number.isFinite(n) && n >= 0 ? n : 5;
  }

  /** One language: one AI call, one retry if the text is in the wrong script or incomplete. Sellers pay once per language. */
  private async generateOne(
    scope: SocialScope,
    facts: SocialFacts,
    opts: SocialGenerationOptions,
    lang: SocialLanguage,
    links: Partial<Record<SocialPlatform, string>>,
  ): Promise<SocialLanguageContent> {
    const run = async () => {
      const { system, user } = buildSocialPrompt(facts, opts, lang);
      let last: ReturnType<typeof cleanSocialOutput> | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await this.ai.generate({
          feature: 'social_post',
          tier: 'standard',
          schema: SOCIAL_POST_SCHEMA,
          maxTokens: 2000,
          storeId: scope.kind === 'store' ? scope.storeId : null,
          sellerId: scope.kind === 'store' ? scope.sellerId : null,
          adminId: scope.kind === 'platform' ? scope.adminId : null,
          system:
            attempt === 0
              ? system
              : `${system}\nYour previous answer had problems: ${last?.problems.join('; ')}. Fix them.`,
          messages: [{ role: 'user', content: user }],
        });
        last = cleanSocialOutput(r.json, lang, facts, links);
        if (!last.problems.length) return last.content;
      }
      throw new HttpException(
        {
          success: false,
          errorCode: 'AI_GENERATION_REJECTED',
          message: `The ${SOCIAL_LANGUAGES[lang].label} text was not usable (${last?.problems.join('; ')}).`,
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    };
    return scope.kind === 'store'
      ? this.ai.withCredits('social_post', scope.storeId, scope.sellerId, run)
      : run();
  }

  // ── Picker and suggestions ─────────────────────────────────────────────────────

  async subjects(scope: SocialScope, type: string, q?: string) {
    const store =
      scope.kind === 'store'
        ? await this.verifyStore(scope.storeId, scope.sellerId)
        : null;
    const rx = q?.trim()
      ? new RegExp(
          q
            .trim()
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .slice(0, 60),
          'i',
        )
      : null;
    if (type === 'product') {
      const f: Record<string, unknown> = {
        isDelete: { $ne: true },
        status: 'active',
      };
      if (store) f.storeId = String(store._id);
      if (rx) f.name = rx;
      const rows: any[] = await this.r.productModel
        .find(f)
        .sort({ purchaseCount: -1, createdAt: -1 })
        .limit(20)
        .select('name images imageFit storeId')
        .lean();
      return {
        success: true,
        data: rows.map((p) => ({
          id: String(p._id),
          label: p.name,
          image: p.images?.[0] ?? null,
          imageFit: p.imageFit ?? 'cover',
        })),
      };
    }
    if (type === 'sale') {
      const f: Record<string, unknown> = {
        isDelete: { $ne: true },
        status: { $in: ['active', 'draft'] },
        endDate: { $gte: new Date() },
      };
      if (store) f.participatingStoreIds = String(store._id);
      if (rx) f.name = rx;
      const rows: any[] = await this.r.campaignModel
        .find(f)
        .sort({ startDate: 1 })
        .limit(20)
        .select('name discountType discountValue startDate endDate status')
        .lean();
      return {
        success: true,
        data: rows.map((c) => ({
          id: String(c._id),
          label: c.name,
          detail: `${c.discountValue ? (c.discountType === 'percentage' ? `${c.discountValue}% off · ` : '') : ''}ends ${new Date(c.endDate).toISOString().slice(0, 10)}${c.status === 'draft' ? ' · upcoming' : ''}`,
        })),
      };
    }
    if (type === 'category') {
      const f: Record<string, unknown> = {
        isDelete: { $ne: true },
        status: 'active',
      };
      if (rx) f.name = rx;
      const rows: any[] = await this.r.categoryModel
        .find(f)
        .sort({ parentId: 1, name: 1 })
        .limit(30)
        .select('name parentId')
        .lean();
      return {
        success: true,
        data: rows.map((c) => ({ id: String(c._id), label: c.name })),
      };
    }
    if (type === 'store' && scope.kind === 'platform') {
      const f: Record<string, unknown> = {
        isDelete: { $ne: true },
        status: 'active',
      };
      if (rx) f.name = rx;
      const rows: any[] = await this.r.storeModel
        .find(f)
        .sort({ createdAt: -1 })
        .limit(20)
        .select('name logo')
        .lean();
      return {
        success: true,
        data: rows.map((s) => ({
          id: String(s._id),
          label: s.name,
          image: s.logo ?? null,
        })),
      };
    }
    if (type === 'academy' && scope.kind === 'platform') {
      const f: Record<string, unknown> = { status: 'published' };
      if (rx) f.title = rx;
      const rows: any[] = await this.courses
        .find(f)
        .sort({ order: 1 })
        .limit(20)
        .select('title coverImage')
        .lean();
      return {
        success: true,
        data: rows.map((c) => ({
          id: String(c._id),
          label: c.title,
          image: c.coverImage ?? null,
        })),
      };
    }
    return { success: true, data: [] };
  }

  /** "What should I post?" Ranked from real data; no AI call. */
  async suggestions(scope: SocialScope, now = new Date()) {
    const store =
      scope.kind === 'store'
        ? await this.verifyStore(scope.storeId, scope.sellerId)
        : null;
    const storeId = store ? String(store._id) : null;
    const ideas: any[] = [];
    const add = (i: any) =>
      ideas.push({
        id: `${i.kind}:${i.subject.type}:${i.subject.ids.join(',')}`,
        ...i,
      });

    // Sales: running ones (ending soon first) and the next one to start.
    const salesFilter: Record<string, unknown> = {
      isDelete: { $ne: true },
      status: 'active',
      endDate: { $gte: now },
    };
    if (storeId) salesFilter.participatingStoreIds = storeId;
    const sales: any[] = await this.r.campaignModel
      .find(salesFilter)
      .sort({ endDate: 1 })
      .limit(3)
      .select('name endDate startDate discountType discountValue')
      .lean();
    for (const s of sales) {
      const days = Math.ceil(
        (new Date(s.endDate).getTime() - now.getTime()) / DAY,
      );
      const live = new Date(s.startDate) <= now;
      add({
        kind: 'sale',
        score: live ? (days <= 3 ? 100 : 85) : 70,
        title: live ? `Promote "${s.name}"` : `Announce "${s.name}"`,
        reason: live
          ? days <= 3
            ? `Ends in ${days} day${days === 1 ? '' : 's'}: last chance posts work well.`
            : `Running now, ends ${new Date(s.endDate).toISOString().slice(0, 10)}.`
          : `Starts ${new Date(s.startDate).toISOString().slice(0, 10)}.`,
        subject: { type: 'sale', ids: [String(s._id)] },
        goal: 'sale',
        tone: live && days <= 3 ? 'urgent' : 'friendly',
        template: 'sale',
      });
    }

    // Bestsellers (last 30 days).
    const since = new Date(now.getTime() - 30 * DAY);
    const match: Record<string, unknown> = {
      createdAt: { $gte: since },
      isDelete: { $ne: true },
    };
    const pipeline: any[] = [{ $match: match }, { $unwind: '$sellerOrders' }];
    if (storeId) pipeline.push({ $match: { 'sellerOrders.storeId': storeId } });
    pipeline.push(
      {
        $match: { 'sellerOrders.status': { $nin: ['cancelled', 'refunded'] } },
      },
      { $unwind: '$sellerOrders.items' },
      {
        $group: {
          _id: '$sellerOrders.items.productId',
          qty: { $sum: '$sellerOrders.items.quantity' },
        },
      },
      { $sort: { qty: -1 } },
      { $limit: 5 },
    );
    const best: any[] = await this.r.orderModel
      .aggregate(pipeline)
      .catch(() => []);
    const bestIds = best.map((b) => String(b._id)).filter((id) => OID.test(id));
    const prodFilter = (extra: Record<string, unknown>) => ({
      isDelete: { $ne: true },
      status: 'active',
      ...(storeId ? { storeId } : {}),
      ...extra,
    });
    const bestProducts: any[] = bestIds.length
      ? await this.r.productModel
          .find(prodFilter({ _id: { $in: bestIds } }))
          .select('name images imageFit')
          .lean()
      : [];
    for (const b of best) {
      const p = bestProducts.find((x) => String(x._id) === String(b._id));
      if (!p || !p.images?.length) continue;
      add({
        kind: 'bestseller',
        score: 80,
        title: `Bestseller: ${p.name}`,
        reason: `${b.qty} sold in the last 30 days. Social proof sells.`,
        subject: { type: 'product', ids: [String(p._id)] },
        goal: 'bestseller',
        tone: 'friendly',
        template: 'premium',
        preview: { image: p.images[0], imageFit: p.imageFit ?? 'cover' },
      });
      if (ideas.filter((i) => i.kind === 'bestseller').length >= 2) break;
    }

    // Highly rated with photos.
    const rated: any[] = await this.r.productModel
      .find(
        prodFilter({
          averageRating: { $gte: 4.5 },
          totalRatings: { $gte: 3 },
          'images.0': { $exists: true },
        }),
      )
      .sort({ totalRatings: -1 })
      .limit(2)
      .select('name images imageFit averageRating totalRatings')
      .lean();
    for (const p of rated)
      add({
        kind: 'top_rated',
        score: 72,
        title: `Loved by buyers: ${p.name}`,
        reason: `Rated ${Number(p.averageRating).toFixed(1)}/5 by ${p.totalRatings} buyers.`,
        subject: { type: 'product', ids: [String(p._id)] },
        goal: 'testimonial',
        tone: 'friendly',
        template: 'quote',
        preview: { image: p.images[0], imageFit: p.imageFit ?? 'cover' },
      });

    // New arrivals (last 14 days) with photos: a collage if there are several.
    const fresh: any[] = await this.r.productModel
      .find(
        prodFilter({
          createdAt: { $gte: new Date(now.getTime() - 14 * DAY) },
          'images.0': { $exists: true },
        }),
      )
      .sort({ createdAt: -1 })
      .limit(4)
      .select('name images imageFit')
      .lean();
    if (fresh.length)
      add({
        kind: 'new_arrival',
        score: 68,
        title:
          fresh.length > 1
            ? `${fresh.length} new arrivals`
            : `New: ${fresh[0].name}`,
        reason: 'Added in the last 2 weeks. Followers like seeing what is new.',
        subject: { type: 'product', ids: fresh.map((p) => String(p._id)) },
        goal: 'new_arrival',
        tone: 'friendly',
        template: fresh.length > 1 ? 'collage' : 'tinted',
        preview: {
          image: fresh[0].images[0],
          imageFit: fresh[0].imageFit ?? 'cover',
        },
      });

    // Slow movers with stock and good photos: give them a push.
    const slow: any[] = await this.r.productModel
      .find(
        prodFilter({
          createdAt: { $lte: new Date(now.getTime() - 30 * DAY) },
          'images.1': { $exists: true },
          $or: [
            { lastPurchasedAt: null },
            { lastPurchasedAt: { $lte: new Date(now.getTime() - 60 * DAY) } },
          ],
        }),
      )
      .sort({ viewCount: -1 })
      .limit(1)
      .select('name images imageFit viewCount')
      .lean();
    for (const p of slow)
      add({
        kind: 'slow_mover',
        score: 55,
        title: `Give "${p.name}" a push`,
        reason:
          'No sales in 60 days, but it has good photos. A post can wake it up.',
        subject: { type: 'product', ids: [String(p._id)] },
        goal: 'new_arrival',
        tone: 'friendly',
        template: 'minimal',
        preview: { image: p.images[0], imageFit: p.imageFit ?? 'cover' },
      });

    // Occasions in the next 30 days.
    const occasions = upcomingOccasions(now, 30);
    for (const o of occasions.slice(0, 4)) {
      add({
        kind: 'occasion',
        score: o.active ? 90 : Math.max(50, 88 - o.daysUntil),
        title: o.name,
        reason: `${o.active ? 'Happening now' : `In ${o.daysUntil} day${o.daysUntil === 1 ? '' : 's'}`}${o.estimated ? ' (estimated date, depends on moon sighting)' : ''}. ${o.idea}`,
        subject: {
          type: storeId ? 'store' : 'brand',
          ids: storeId ? [storeId] : [],
        },
        goal: o.goal,
        tone: o.tone,
        template: o.template,
        occasion: o.name,
      });
    }

    ideas.sort((a, b) => b.score - a.score);
    return {
      success: true,
      data: {
        ideas: ideas.slice(0, 10),
        occasions,
        postingTimes: POSTING_TIMES,
        weeklyMix: WEEKLY_MIX,
      },
    };
  }

  // ── Library ────────────────────────────────────────────────────────────────────

  async list(scope: SocialScope, q: SocialListQueryDto) {
    if (scope.kind === 'store')
      await this.verifyStore(scope.storeId, scope.sellerId);
    const filter: Record<string, unknown> = { ...this.ownerFilter(scope) };
    if (q.status) filter.status = q.status;
    if (q.q?.trim())
      filter.title = new RegExp(
        q.q
          .trim()
          .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          .slice(0, 60),
        'i',
      );
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total] = await Promise.all([
      this.posts
        .find(filter)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * 20)
        .limit(20)
        .select('-history -facts')
        .lean(),
      this.posts.countDocuments(filter),
    ]);
    return { success: true, data: { items, total, page, limit: 20 } };
  }

  private async own(scope: SocialScope, id: string) {
    if (!OID.test(id)) throw new NotFoundException('Post not found');
    if (scope.kind === 'store')
      await this.verifyStore(scope.storeId, scope.sellerId);
    const doc = await this.posts.findOne({
      _id: id,
      ...this.ownerFilter(scope),
    });
    if (!doc) throw new NotFoundException('Post not found');
    return doc;
  }

  async get(scope: SocialScope, id: string) {
    return { success: true, data: (await this.own(scope, id)).toObject() };
  }

  /** User edits: text is kept as plain bounded text; hashtags normalised. Facts are re-loaded on the server. */
  private cleanContent(
    list: SaveSocialPostDto['content'],
    previous: Record<string, any>[] = [],
  ) {
    return (list ?? []).map((c) => {
      const prev = previous.find((p) => p.lang === c.lang) ?? {};
      const lang = c.lang as SocialLanguage;
      const text = (v: unknown, max: number) =>
        typeof v === 'string'
          ? v
              .replace(/<[^>]*>/g, '')
              // eslint-disable-next-line no-control-regex -- strip control characters from user edits
              .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
              .slice(0, max)
          : '';
      return {
        lang,
        headline: text(c.headline, LIMITS.headline),
        subline: text(c.subline, LIMITS.subline),
        captionFacebook: text(c.captionFacebook, LIMITS.captionFacebook + 300),
        captionInstagram: text(c.captionInstagram, LIMITS.captionInstagram),
        hashtags: normaliseHashtags(c.hashtags ?? [], 30),
        cta: text(c.cta, LIMITS.cta),
        altText: text(c.altText, LIMITS.altText),
        nativeReviewRecommended: SOCIAL_LANGUAGES[lang].nativeReview,
        factWarnings: Array.isArray(prev.factWarnings) ? prev.factWarnings : [],
        links: prev.links ?? {},
      };
    });
  }

  async create(
    scope: SocialScope,
    dto: SaveSocialPostDto & { links?: Record<string, string> },
  ) {
    if (scope.kind === 'store')
      await this.verifyStore(scope.storeId, scope.sellerId);
    if (!dto.subject)
      throw new BadRequestException('Choose what the post is about.');
    if (
      (await this.posts.countDocuments(this.ownerFilter(scope))) >=
      MAX_SOCIAL_POSTS_PER_OWNER
    )
      throw new BadRequestException(
        'Too many saved posts. Delete some old ones first.',
      );
    const facts = await this.buildFacts(scope, {
      type: dto.subject.type as SocialSubjectType,
      ids: dto.subject.ids,
    });
    const links: Record<string, string> = {};
    for (const p of dto.platforms ?? ['facebook', 'instagram'])
      links[p] = utmUrl(
        webBase(),
        facts.path,
        p as SocialPlatform,
        `${dto.goal ?? 'post'}-${facts.title}`,
      );
    const content = this.cleanContent(dto.content).map((c) => ({
      ...c,
      links,
    }));
    const by = this.actorId(scope);
    const doc = await this.posts.create({
      ...this.ownerFilter(scope),
      title: (dto.title?.trim() || facts.title).slice(0, 120),
      subject: {
        type: dto.subject.type as SocialSubjectType,
        ids: dto.subject.ids,
        label: facts.title,
      },
      goal: dto.goal ?? null,
      tone: dto.tone ?? null,
      platforms: dto.platforms ?? [],
      languages: content.map((c) => c.lang),
      content,
      facts,
      design: dto.design ?? null,
      status: dto.status === 'ready' ? 'ready' : 'draft',
      createdBy: by,
      updatedBy: by,
      history: [{ action: 'created', by, at: new Date() }],
    });
    void this.activity
      .log({
        storeId: scope.kind === 'store' ? scope.storeId : 'platform',
        category: 'marketing',
        action: 'social_post_saved',
        description: `Social post saved: "${doc.title}"`,
        actorId: by,
        actorRole: scope.kind === 'platform' ? 'admin' : 'seller',
        targetId: String(doc._id),
        targetType: 'social_post',
      })
      .catch(() => undefined);
    return { success: true, data: doc.toObject() };
  }

  async update(scope: SocialScope, id: string, dto: SaveSocialPostDto) {
    const doc: any = await this.own(scope, id);
    const by = this.actorId(scope);
    if (dto.title !== undefined)
      doc.title = dto.title.trim().slice(0, 120) || doc.title;
    if (dto.goal !== undefined) doc.goal = dto.goal;
    if (dto.tone !== undefined) doc.tone = dto.tone;
    if (dto.platforms !== undefined) doc.platforms = dto.platforms;
    if (dto.subject !== undefined) {
      const facts = await this.buildFacts(scope, {
        type: dto.subject.type as SocialSubjectType,
        ids: dto.subject.ids,
      });
      doc.subject = {
        type: dto.subject.type,
        ids: dto.subject.ids,
        label: facts.title,
      };
      doc.facts = facts;
    }
    if (dto.content !== undefined) {
      const prev = (doc.content ?? []) as Record<string, any>[];
      doc.content = this.cleanContent(dto.content, prev);
      doc.languages = doc.content.map((c: any) => c.lang);
    }
    if (dto.design !== undefined) doc.design = dto.design;
    if (dto.status !== undefined && doc.status !== 'posted')
      doc.status = dto.status;
    doc.updatedBy = by;
    doc.history.push({ action: 'edited', by, at: new Date() });
    if (doc.history.length > 100) doc.history = doc.history.slice(-100);
    doc.markModified('content');
    doc.markModified('design');
    doc.markModified('subject');
    doc.markModified('facts');
    await doc.save();
    return { success: true, data: doc.toObject() };
  }

  /** Re-load the facts (prices, sale end date) for a saved post before re-rendering its images. */
  async refreshFacts(scope: SocialScope, id: string) {
    const doc: any = await this.own(scope, id);
    doc.facts = await this.buildFacts(scope, {
      type: doc.subject.type,
      ids: doc.subject.ids ?? [],
    });
    doc.markModified('facts');
    await doc.save();
    return { success: true, data: doc.toObject() };
  }

  async duplicate(scope: SocialScope, id: string) {
    const src: any = (await this.own(scope, id)).toObject();
    const by = this.actorId(scope);
    const doc = await this.posts.create({
      ...this.ownerFilter(scope),
      title: `${src.title} (copy)`.slice(0, 120),
      subject: src.subject,
      goal: src.goal,
      tone: src.tone,
      platforms: src.platforms,
      languages: src.languages,
      content: src.content,
      facts: src.facts,
      design: src.design,
      status: 'draft',
      createdBy: by,
      updatedBy: by,
      history: [{ action: `duplicated from ${id}`, by, at: new Date() }],
    });
    return { success: true, data: doc.toObject() };
  }

  async remove(scope: SocialScope, id: string) {
    const doc = await this.own(scope, id);
    await this.posts.deleteOne({ _id: doc._id });
    return { success: true, data: { deleted: true } };
  }

  async markPosted(scope: SocialScope, id: string, dto: MarkPostedDto) {
    const doc: any = await this.own(scope, id);
    const by = this.actorId(scope);
    const postedAt =
      dto.postedAt && !Number.isNaN(Date.parse(dto.postedAt))
        ? new Date(dto.postedAt)
        : new Date();
    doc.postings.push({
      platform: dto.platform,
      url: dto.url ?? null,
      postedAt,
      by,
      method: 'manual',
      remoteId: null,
    });
    doc.status = 'posted';
    doc.updatedBy = by;
    doc.history.push({
      action: `posted on ${dto.platform}`,
      by,
      at: new Date(),
    });
    await doc.save();
    void this.activity
      .log({
        storeId: scope.kind === 'store' ? scope.storeId : 'platform',
        category: 'marketing',
        action: 'social_post_posted',
        description: `Social post "${doc.title}" marked as posted on ${dto.platform}`,
        actorId: by,
        actorRole: scope.kind === 'platform' ? 'admin' : 'seller',
        targetId: String(doc._id),
        targetType: 'social_post',
      })
      .catch(() => undefined);
    return { success: true, data: doc.toObject() };
  }
}

export const __test = { classLabel };
