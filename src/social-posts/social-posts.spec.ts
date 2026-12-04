/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await -- mock-heavy */
import { ForbiddenException, HttpException } from '@nestjs/common';
import {
  arabicShare,
  asciiDigits,
  buildSocialPrompt,
  cleanSocialOutput,
  factsBlock,
  normaliseHashtags,
  placeLinks,
  scriptMatches,
  unknownPercents,
  utmUrl,
  type SocialFacts,
  type SocialGenerationOptions,
} from './social-posts.util';
import { occasionsFor, upcomingOccasions } from './occasions.util';
import { SocialPostsService } from './social-posts.service';

const product = {
  id: 'p1',
  name: 'Noorani Qaida',
  url: '/product/noorani-qaida',
  image: 'https://res.cloudinary.com/x/a.jpg',
  imageFit: 'cover' as const,
  storeName: 'Darul Andlus',
  categoryName: 'Quran & Tajweed',
  currency: 'PKR',
  price: 450,
  originalPrice: 600,
  discountPercent: 25,
  inStock: true,
  rating: 4.8,
  ratingCount: 12,
  author: null,
  classRange: 'Nursery–KG',
};
const facts: SocialFacts = {
  subjectType: 'product',
  title: 'Noorani Qaida',
  path: '/product/noorani-qaida',
  products: [product],
  storeName: 'Darul Andlus',
  storeLogo: null,
  sale: {
    name: 'Winter Sale',
    discountLabel: 'up to 20% off',
    discountPercent: 20,
    endsAt: '2026-12-31T23:59:00.000Z',
  },
  description: null,
  customNote: null,
};
const opts: SocialGenerationOptions = {
  goal: 'sale',
  tone: 'friendly',
  platforms: ['facebook', 'instagram'],
  includePrice: true,
  includeCta: true,
};
const links = {
  facebook: 'https://edudeen.com/product/noorani-qaida?utm_source=facebook',
  instagram: 'https://edudeen.com/x?utm_source=instagram',
};

describe('social posts: facts and prompt', () => {
  it('builds UTM links per platform on the site path only', () => {
    const u = new URL(
      utmUrl(
        'https://edudeen.com/',
        '/product/noorani-qaida',
        'instagram',
        'Sale — Noorani Qaida!',
      ),
    );
    expect(u.origin + u.pathname).toBe(
      'https://edudeen.com/product/noorani-qaida',
    );
    expect(u.searchParams.get('utm_source')).toBe('instagram');
    expect(u.searchParams.get('utm_medium')).toBe('social');
    expect(u.searchParams.get('utm_campaign')).toBe('sale-noorani-qaida');
    // Never an off-site link, whatever the path says.
    expect(
      new URL(utmUrl('https://edudeen.com', '//evil.com/x', 'facebook', 'x'))
        .host,
    ).toBe('edudeen.com');
  });

  it('lists only real facts, and hides prices when asked', () => {
    const block = factsBlock(facts, opts, new Date('2026-12-01T00:00:00Z'));
    expect(block).toContain('price Rs 450');
    expect(block).toContain('was Rs 600 (25% off)');
    expect(block).toContain('Sale ends: 2026-12-31');
    expect(block).toContain('rated 4.8/5 by 12 buyers');
    const noPrice = factsBlock(facts, { ...opts, includePrice: false });
    expect(noPrice).not.toMatch(/Rs \d/);
    // A rating from fewer than 3 buyers is not worth claiming.
    expect(
      factsBlock(
        { ...facts, products: [{ ...product, ratingCount: 2 }] },
        opts,
      ),
    ).not.toContain('rated');
  });

  it('tells the model the language rules and to use only the facts', () => {
    const { system, user } = buildSocialPrompt(facts, opts, 'ps');
    expect(system).toContain('Pashto');
    expect(system).toContain('ښ');
    expect(system).toMatch(/use ONLY the facts/);
    expect(user).toContain('<facts>');
    expect(buildSocialPrompt(facts, opts, 'roman_ur').system).toContain(
      'Never use Arabic script',
    );
  });
});

describe('social posts: output checks', () => {
  it('detects the script', () => {
    expect(arabicShare('نیا قاعدہ آ گیا ہے')).toBe(1);
    expect(scriptMatches('ur', 'نیا Noorani Qaida آ گیا ہے، ابھی خریدیں')).toBe(
      true,
    );
    expect(scriptMatches('ur', 'Naya qaida aa gaya hai')).toBe(false);
    expect(scriptMatches('roman_ur', 'Naya qaida aa gaya hai #ایجوڈین')).toBe(
      true,
    );
    expect(scriptMatches('roman_ur', 'نیا قاعدہ')).toBe(false);
  });

  it('flags percentages that are not real discounts, including Urdu digits', () => {
    expect(asciiDigits('۲۵٪')).toBe('25٪');
    expect(unknownPercents('Save 25% now', [25, 20])).toEqual([]);
    expect(unknownPercents('Save 50% now', [25])).toEqual([50]);
    expect(unknownPercents('۵۰ فیصد رعایت', [25])).toEqual([50]);
  });

  it('normalises hashtags', () => {
    expect(
      normaliseHashtags(
        ['#Books', 'books', 'Eid Gifts', '##قرآن', '', 'a'.repeat(50), 42],
        15,
      ),
    ).toEqual(['#Books', '#EidGifts', '#قرآن', '#42']);
    expect(normaliseHashtags(['a', 'b', 'c'], 2)).toHaveLength(2);
  });

  it('puts the real link in the Facebook caption and removes links from Instagram', () => {
    const r = placeLinks(
      'Great book\n\n{{LINK}}',
      'Great book https://spam.com\nLink in bio',
      links,
    );
    expect(r.fb).toBe(`Great book\n\n${links.facebook}`);
    expect(r.ig).toBe('Great book \nLink in bio');
    expect(r.ig).not.toContain('http');
    expect(placeLinks('No token here http://x.com', 'x', links).fb).toBe(
      `No token here\n\n${links.facebook}`,
    );
  });

  it('accepts a good Urdu answer and keeps line breaks', () => {
    const r = cleanSocialOutput(
      {
        headline: 'نورانی قاعدہ',
        subline: 'بچوں کے لیے بہترین',
        captionFacebook: 'نورانی قاعدہ اب ۲۵٪ رعایت پر۔\nابھی خریدیں\n{{LINK}}',
        captionInstagram: 'نورانی قاعدہ\n\nلنک بائیو میں',
        hashtags: ['قرآن', 'Edudeen'],
        cta: 'ابھی خریدیں',
        altText: 'نورانی قاعدہ کی تصویر',
      },
      'ur',
      facts,
      links,
    );
    expect(r.problems).toEqual([]);
    expect(r.content.captionFacebook).toContain('\n');
    expect(r.content.captionFacebook.endsWith(links.facebook)).toBe(true);
    expect(r.content.factWarnings).toEqual([]);
    expect(r.content.nativeReviewRecommended).toBe(false);
  });

  it('reports wrong script and missing fields, warns about invented discounts, marks review languages', () => {
    const wrong = cleanSocialOutput(
      {
        headline: 'New Qaida',
        subline: 'Best',
        captionFacebook: 'x {{LINK}}',
        captionInstagram: 'x',
        hashtags: [],
        cta: 'Buy',
        altText: '',
      },
      'sd',
      facts,
      links,
    );
    expect(wrong.problems.join()).toContain('Sindhi script');
    expect(wrong.content.nativeReviewRecommended).toBe(true);
    expect(cleanSocialOutput({}, 'en', facts, links).problems).toEqual(
      expect.arrayContaining(['missing headline', 'missing caption']),
    );
    const invented = cleanSocialOutput(
      {
        headline: 'Huge 70% sale',
        subline: 'x',
        captionFacebook: 'x',
        captionInstagram: 'x',
        hashtags: [],
        cta: 'Shop',
        altText: 'x',
      },
      'en',
      facts,
      links,
    );
    expect(invented.problems).toEqual([]);
    expect(invented.content.factWarnings[0]).toContain('70%');
    expect(
      cleanSocialOutput(
        {
          headline: '<b>Hi</b>',
          subline: '',
          captionFacebook: 'a',
          captionInstagram: 'b',
          hashtags: [],
          cta: '',
          altText: '',
        },
        'en',
        facts,
        links,
      ).content.headline,
    ).toBe('Hi');
  });
});

describe('social posts: occasions', () => {
  it('builds yearly dates, including ranges over new year', () => {
    const all = occasionsFor([2026]);
    expect(all.find((o) => o.key === 'independence_day')).toMatchObject({
      start: '2026-08-14',
      end: '2026-08-14',
    });
    expect(all.find((o) => o.key === 'winter_vacation')).toMatchObject({
      start: '2026-12-20',
      end: '2027-01-10',
    });
    expect(all.find((o) => o.key === 'ramadan')?.estimated).toBe(true);
  });

  it('lists what is running or coming up, soonest first', () => {
    const up = upcomingOccasions(new Date('2026-08-01T10:00:00Z'), 30);
    const keys = up.map((o) => o.key);
    expect(keys).toContain('back_to_school_august');
    expect(keys).toContain('independence_day');
    expect(up[0].active).toBe(true); // back to school runs from 1 August
    const iday = up.find((o) => o.key === 'independence_day')!;
    expect(iday.daysUntil).toBe(13);
    expect(
      upcomingOccasions(new Date('2026-12-28T00:00:00Z'), 10).map((o) => o.key),
    ).toContain('winter_vacation');
  });
});

// ── Service (mocked models) ──────────────────────────────────────────────────────

const lean = (v: any) => ({
  lean: async () => v,
  select() {
    return this;
  },
  sort() {
    return this;
  },
  limit() {
    return this;
  },
  skip() {
    return this;
  },
});
function makeService(
  over: {
    products?: any[];
    aiAvailable?: boolean;
    generate?: jest.Mock;
    withCredits?: jest.Mock;
  } = {},
) {
  const store = {
    _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    name: 'Darul Andlus',
    slug: 'darul-andlus',
    logo: null,
    baseCurrency: 'PKR',
  };
  const products = over.products ?? [
    {
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      name: 'Noorani Qaida',
      slug: 'noorani-qaida',
      storeId: store._id,
      categoryId: null,
      images: ['https://x/a.jpg'],
      imageFit: 'cover',
      type: 'physical',
      averageRating: 0,
      totalRatings: 0,
      campaignIds: [],
      status: 'active',
    },
  ];
  const repositories: any = {
    storeModel: {
      findOne: jest.fn(({ sellerId }: any) =>
        lean(sellerId === 'seller1' ? store : null),
      ),
      find: jest.fn(() => lean([store])),
    },
    productModel: {
      find: jest.fn((f: any) =>
        lean(products.filter((p) => !f.storeId || p.storeId === f.storeId)),
      ),
    },
    productVariantModel: {
      find: jest.fn(() =>
        lean([
          {
            productId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
            price: 450,
            compareAtPrice: null,
            currency: 'PKR',
            stock: 3,
            isDefault: true,
            status: 'active',
          },
        ]),
      ),
    },
    categoryModel: { find: jest.fn(() => lean([])) },
    campaignModel: { find: jest.fn(() => lean([])) },
  };
  const ai: any = {
    isAvailable: () => over.aiAvailable ?? true,
    generate:
      over.generate ??
      jest.fn(async () => ({
        json: {
          headline: 'New Qaida',
          subline: 'For kids',
          captionFacebook: 'Get it {{LINK}}',
          captionInstagram: 'Get it',
          hashtags: ['Books'],
          cta: 'Shop',
          altText: 'Qaida',
        },
      })),
    withCredits:
      over.withCredits ??
      jest.fn(
        async (_f: string, _s: string, _u: string, fn: () => Promise<any>) =>
          fn(),
      ),
  };
  const activity: any = { log: jest.fn(async () => true) };
  const svc = new SocialPostsService(
    { repositories } as any,
    ai,
    activity,
    {} as any,
    {} as any,
  );
  return { svc, ai, repositories, store };
}
const dto: any = {
  subject: { type: 'product', ids: ['bbbbbbbbbbbbbbbbbbbbbbbb'] },
  goal: 'new_arrival',
  tone: 'friendly',
  platforms: ['facebook', 'instagram'],
  languages: ['en', 'ur'],
};

describe('social posts: service', () => {
  it("refuses a store that is not the seller's", async () => {
    const { svc } = makeService();
    await expect(
      svc.generate(
        {
          kind: 'store',
          storeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
          sellerId: 'someone-else',
        },
        dto,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("refuses another store's product for a seller", async () => {
    const { svc } = makeService({
      products: [
        {
          _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
          name: 'X',
          slug: 'x',
          storeId: 'cccccccccccccccccccccccc',
          images: [],
          status: 'active',
        },
      ],
    });
    await expect(
      svc.generate(
        {
          kind: 'store',
          storeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
          sellerId: 'seller1',
        },
        { ...dto, languages: ['en'] },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('charges sellers once per language through withCredits and fails a language that stays in the wrong script', async () => {
    const generate = jest.fn(async () => ({
      json: {
        headline: 'New Qaida',
        subline: 'x',
        captionFacebook: 'x {{LINK}}',
        captionInstagram: 'x',
        hashtags: [],
        cta: 'Shop',
        altText: 'x',
      },
    }));
    const { svc, ai } = makeService({ generate });
    const res: any = await svc.generate(
      {
        kind: 'store',
        storeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        sellerId: 'seller1',
      },
      dto,
    );
    expect(ai.withCredits).toHaveBeenCalledTimes(2);
    expect(ai.withCredits.mock.calls[0][0]).toBe('social_post');
    expect(res.data.content.map((c: any) => c.lang)).toEqual(['en']);
    expect(res.data.failed[0].lang).toBe('ur'); // English text twice for Urdu -> rejected (and refunded by withCredits)
    expect(generate).toHaveBeenCalledTimes(3); // en once, ur twice (one retry)
    expect(res.data.content[0].links.facebook).toContain('utm_source=facebook');
    expect(res.data.facts.products[0].price).toBe(450);
  });

  it('does not charge the Edudeen team and stops when credits run out', async () => {
    const { svc, ai } = makeService();
    await svc.generate(
      { kind: 'platform', adminId: 'admin1' },
      { ...dto, languages: ['en'] },
    );
    expect(ai.withCredits).not.toHaveBeenCalled();
    const noCredits = jest.fn(async () => {
      throw new HttpException({ message: 'Not enough AI credits' }, 402);
    });
    const s2 = makeService({ withCredits: noCredits });
    await expect(
      s2.svc.generate(
        {
          kind: 'store',
          storeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
          sellerId: 'seller1',
        },
        dto,
      ),
    ).rejects.toBeInstanceOf(HttpException);
    expect(noCredits).toHaveBeenCalledTimes(1);
  });

  it('returns labelled sample text without AI outside production, never charging', async () => {
    const { svc, ai } = makeService({ aiAvailable: false });
    const res: any = await svc.generate(
      {
        kind: 'store',
        storeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        sellerId: 'seller1',
      },
      dto,
    );
    expect(res.data.isSample).toBe(true);
    expect(res.data.content).toHaveLength(2);
    expect(ai.withCredits).not.toHaveBeenCalled();
  });

  it('ranks a sale that ends soon above everything else and adds occasions and posting guidance', async () => {
    const { svc, repositories } = makeService();
    const now = new Date('2026-08-01T10:00:00Z');
    repositories.campaignModel.find = jest.fn(() =>
      lean([
        {
          _id: 'dddddddddddddddddddddddd',
          name: 'Winter Sale',
          startDate: new Date('2026-07-20'),
          endDate: new Date('2026-08-02T23:00:00Z'),
          discountType: 'percentage',
          discountValue: 20,
        },
      ]),
    );
    repositories.orderModel = {
      aggregate: jest.fn(async () => [
        { _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', qty: 9 },
      ]),
    };
    const res: any = await svc.suggestions(
      {
        kind: 'store',
        storeId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        sellerId: 'seller1',
      },
      now,
    );
    const ideas = res.data.ideas;
    expect(ideas[0]).toMatchObject({
      kind: 'sale',
      goal: 'sale',
      tone: 'urgent',
      template: 'sale',
    });
    expect(
      ideas.some(
        (i: any) => i.kind === 'bestseller' && i.reason.includes('9 sold'),
      ),
    ).toBe(true);
    expect(
      ideas.some(
        (i: any) => i.kind === 'occasion' && i.title.includes('Independence'),
      ),
    ).toBe(true);
    // Seller ideas never point at the platform brand.
    expect(
      ideas
        .filter((i: any) => i.kind === 'occasion')
        .every((i: any) => i.subject.type === 'store'),
    ).toBe(true);
    expect(res.data.postingTimes.note).toMatch(/General guidance/);
    expect(res.data.weeklyMix).toHaveLength(7);
    // The aggregation is scoped to the store.
    const pipeline = repositories.orderModel.aggregate.mock.calls[0][0];
    expect(JSON.stringify(pipeline)).toContain('aaaaaaaaaaaaaaaaaaaaaaaa');
  });
});
