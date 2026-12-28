/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { bodyToHtml, coveredClasses, ctaTypeOf, guideMatchesBrowse, normaliseGuide, normalisePicks, publishProblems, slugify, wordCount } from './guide.util';
import { GUIDE_STARTERS } from './guide-starters';
import { GuidesService } from './guides.service';

const O = 'https://www.edudeen.com';
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

describe('guide text', () => {
  it('turns markdown-lite into safe HTML: paragraphs, bullets, bold, internal links only', () => {
    const html = bodyToHtml('Start with **qaida**.\nKeep it short.\n\n- One page a day\n- Praise effort\n\nSee [Class 1](/browse/class-1) or [evil](https://evil.com) <script>x</script>', O);
    expect(html).toContain('<p>Start with <strong>qaida</strong>. Keep it short.</p>');
    expect(html).toContain('<ul><li>One page a day</li><li>Praise effort</li></ul>');
    expect(html).toContain(`<a href="${O}/browse/class-1">Class 1</a>`);
    expect(html).not.toContain('evil.com');
    expect(html).toContain('&lt;script&gt;');
    expect(bodyToHtml('[x](//evil.com)', O)).toBe('<p>x</p>');
  });

  it('cleans admin / AI input and keeps only sent fields', () => {
    const g = normaliseGuide({ title: '  Qaida for kids  ', keywords: 'qaida, Qaida ,bachon ka qaida', sections: [{ heading: 'A', body: 'b' }, { heading: '', body: '' }], faqs: [{ q: 'Q?', a: '' }, { q: 'Q2?', a: 'A2' }] });
    expect(g).toEqual({ title: 'Qaida for kids', keywords: ['qaida', 'Qaida', 'bachon ka qaida'], sections: [{ heading: 'A', body: 'b' }], faqs: [{ q: 'Q2?', a: 'A2' }] });
    expect(normaliseGuide({})).toEqual({});
    expect(slugify('Urdu & Qawaid: Class 1–5!')).toBe('urdu-and-qawaid-class-1-5');
  });

  it('call-to-action card: only "seller" turns it on; anything else or a missing value is "none"', () => {
    expect(normaliseGuide({ ctaType: 'seller' })).toEqual({ ctaType: 'seller' });
    expect(normaliseGuide({ ctaType: 'none' })).toEqual({ ctaType: 'none' });
    expect(normaliseGuide({ ctaType: '<script>' })).toEqual({ ctaType: 'none' });
    expect(normaliseGuide({ ctaType: null })).toEqual({ ctaType: 'none' });
    // not sent = not touched (old posts keep working, no card)
    expect(normaliseGuide({ title: 'Hello there world' })).not.toHaveProperty('ctaType');
    expect(ctaTypeOf(undefined)).toBe('none');
  });

  it('only lets a complete guide be published', () => {
    const ready = {
      slug: 'x', title: 'Noorani Qaida for kids', metaTitle: 'Qaida | Edudeen', metaDescription: 'd'.repeat(120), intro: 'i'.repeat(100),
      sections: [{ heading: 'One', body: words(250) }, { heading: 'Two', body: words(250) }],
      faqs: [{ q: 'a?', a: 'b' }, { q: 'c?', a: 'd' }, { q: 'e?', a: 'f' }],
    };
    expect(publishProblems(ready)).toEqual([]);
    expect(publishProblems({ ...ready, faqs: [] })).toEqual(['Add at least 3 questions and answers']);
    expect(publishProblems({ ...ready, sections: [{ heading: 'One', body: words(50) }] }).join(' ')).toMatch(/at least 2 sections.*at least 450 words/);
    expect(wordCount({ intro: 'one two', sections: [{ heading: 'three', body: 'four **five**' }], faqs: [] })).toBe(5);
  });

  it('normalises picks and matches class pages', () => {
    const p = normalisePicks({ categorySlugs: ['Noorani Qaida', 'x'], classFrom: 'class-5', classTo: 'nursery', limit: 99 });
    expect(p).toMatchObject({ categorySlugs: ['noorani-qaida', 'x'], classFrom: 'nursery', classTo: 'class-5', limit: 24 });
    expect(coveredClasses(p)).toEqual(['nursery', 'prep', 'kg', 'class-1', 'class-2', 'class-3', 'class-4', 'class-5']);
    expect(guideMatchesBrowse({ picks: p }, 'class-3', 'noorani-qaida')).toBe(true);
    expect(guideMatchesBrowse({ picks: p }, 'class-7', 'noorani-qaida')).toBe(false);
    expect(guideMatchesBrowse({ picks: p }, 'class-3', 'tajweed-rules', ['quran-and-tajweed'])).toBe(false);
    expect(guideMatchesBrowse({ picks: p }, 'class-3', 'child', ['x'])).toBe(true);
    // No class range: shown on subject pages of every class, not on bare class pages.
    const any = normalisePicks({ categorySlugs: ['hadith'] });
    expect(guideMatchesBrowse({ picks: any }, 'class-9', 'hadith')).toBe(true);
    expect(guideMatchesBrowse({ picks: any }, 'class-9', null)).toBe(false);
  });

  it('starter guides have unique slugs, a brief and product picks', () => {
    expect(GUIDE_STARTERS).toHaveLength(12);
    expect(new Set(GUIDE_STARTERS.map((s) => s.slug)).size).toBe(12);
    for (const s of GUIDE_STARTERS) {
      expect(s.slug).toBe(slugify(s.slug));
      expect(s.topic.length).toBeGreaterThan(80);
      expect(s.picks.categorySlugs.length).toBeGreaterThan(0);
    }
  });
});

describe('GuidesService', () => {
  function make(guide: any) {
    const model: any = {
      findById: jest.fn(() => ({ lean: () => Promise.resolve(guide) })),
      findByIdAndUpdate: jest.fn((_id: any, u: any) => ({ lean: () => Promise.resolve({ ...guide, ...u.$set }) })),
      exists: jest.fn().mockResolvedValue(null),
    };
    const svc = new GuidesService(model, { repositories: {} } as any, { available: true, draft: jest.fn() } as any, { get: () => null } as any);
    return { svc, model };
  }
  const id = '64b000000000000000000001';
  const complete = {
    _id: id, slug: 'qaida', title: 'Noorani Qaida for kids', metaTitle: 'Qaida | Edudeen', metaDescription: 'd'.repeat(120), intro: 'i'.repeat(100),
    sections: [{ heading: 'One', body: words(250) }, { heading: 'Two', body: words(250) }], faqs: [{ q: 'a?', a: 'b' }, { q: 'c?', a: 'd' }, { q: 'e?', a: 'f' }],
    picks: { categorySlugs: [], classFrom: null, classTo: null, keywords: [], limit: 12 }, status: 'draft', publishedAt: null,
  };

  it('refuses to publish an incomplete draft and publishes a complete one', async () => {
    await expect(make({ ...complete, faqs: [] }).svc.publish(id, 'a1')).rejects.toBeInstanceOf(BadRequestException);
    const { svc, model } = make(complete);
    await svc.publish(id, 'a1');
    expect(model.findByIdAndUpdate.mock.calls[0][1].$set).toMatchObject({ status: 'published', publishedAt: expect.any(Date), contentUpdatedAt: expect.any(Date) });
  });

  it('keeps a published guide complete and its address fixed; editing text bumps "updated on"', async () => {
    const pub = { ...complete, status: 'published', publishedAt: new Date('2026-12-01') };
    await expect(make(pub).svc.update(id, 'a1', { slug: 'other' })).rejects.toThrow(/Unpublish/);
    await expect(make(pub).svc.update(id, 'a1', { faqs: [] })).rejects.toThrow(/must stay complete/);
    const { svc, model } = make(pub);
    await svc.update(id, 'a1', { intro: 'j'.repeat(100) });
    expect(model.findByIdAndUpdate.mock.calls[0][1].$set.contentUpdatedAt).toBeInstanceOf(Date);
  });

  it('never lets an AI draft overwrite a published guide', async () => {
    await expect(make({ ...complete, status: 'published' }).svc.aiDraft(id, 'a1')).rejects.toThrow(/Unpublish/);
  });
});
