/* eslint-disable prettier/prettier */
import { MAX_PICKED, PICKS, matchesPick, nameRegexSource, pickDocument, planPick, rankCandidates } from './seed-picks.plan';

const pick = (slug: string) => PICKS.find((p) => p.slug === slug)!;

describe('seed-picks plan', () => {
  it('defines four draft-ready picks with unique slugs in order 1-4', () => {
    expect(PICKS.map((p) => p.order)).toEqual([1, 2, 3, 4]);
    expect(new Set(PICKS.map((p) => p.slug)).size).toBe(4);
  });

  it('matches whole words, any case, with spaces and hyphens interchangeable', () => {
    const duas = pick('duas-adhkar');
    expect(matchesPick('Namaz e Janaza (Urdu)', duas)).toBe(true);
    expect(matchesPick('namaz-janaza pocket book', duas)).toBe(true);
    expect(matchesPick('HISN UL MUSLIM', duas)).toBe(true);
    expect(matchesPick('Morning Dua cards', duas)).toBe(true);
    expect(matchesPick('Dual language reader', duas)).toBe(false);
    expect(matchesPick(undefined, duas)).toBe(false);
    const sunnah = pick('sunnah-essentials');
    expect(matchesPick('Pure Itr 6ml', sunnah)).toBe(true);
    expect(matchesPick('Literature workbook', sunnah)).toBe(false);
    expect(matchesPick('Kids prayer mat', sunnah)).toBe(true);
  });

  it('escapes regex characters in phrases', () => {
    expect(() => new RegExp(nameRegexSource(['a+b (c)', 'x.y']), 'i')).not.toThrow();
    expect(new RegExp(nameRegexSource(['x.y']), 'i').test('xzy')).toBe(false);
  });

  it('ranks by sales, then rating, then newest, capped at 60', () => {
    const rows = [
      { _id: 'a', purchaseCount: 1, averageRating: 5, createdAt: '2026-01-01' },
      { _id: 'b', purchaseCount: 3, averageRating: 1, createdAt: '2025-01-01' },
      { _id: 'c', purchaseCount: 1, averageRating: 5, createdAt: '2026-06-01' },
      { _id: 'd', purchaseCount: 1, averageRating: 2 },
    ];
    expect(rankCandidates(rows).map((r) => r._id)).toEqual(['b', 'c', 'a', 'd']);
    const many = Array.from({ length: 80 }, (_, i) => ({ _id: String(i), purchaseCount: i }));
    expect(rankCandidates(many)).toHaveLength(MAX_PICKED);
  });

  it('plans a create with ranked ids and a 15-name preview, or a skip when the slug exists', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ _id: `id${i}`, name: `Craft kit ${i}`, purchaseCount: i }));
    const crafts = pick('creative-play-crafts');
    const plan = planPick(crafts, [...rows, { _id: 'x', name: 'Algebra book' }], new Set());
    expect(plan.action).toBe('create');
    expect(plan.matched).toBe(20);
    expect(plan.productIds[0]).toBe('id19');
    expect(plan.preview).toHaveLength(15);
    expect(planPick(crafts, rows, new Set(['creative-play-crafts'])).action).toBe('skip');
  });

  it('builds a draft document shown on the home page, keeping the rule tags', () => {
    const now = new Date('2026-11-30T00:00:00Z');
    const doc = pickDocument(pick('duas-adhkar'), ['a', 'b'], now);
    expect(doc).toMatchObject({ status: 'draft', showOnHome: true, order: 1, productIds: ['a', 'b'], rule: { tags: ['dua', 'duas', 'azkar', 'adhkar'] } });
    expect(doc.createdAt).toBe(now);
  });
});

describe('Qur’an & Tafseer pick', () => {
  it('does not pull in Hisn ul Muslim (a dua book) but still catches Sahih Muslim', () => {
    const quran = PICKS.find((p) => /Tafseer/.test(p.title))!;
    expect(matchesPick('Hisn ul Muslim', quran)).toBe(false);
    expect(matchesPick('Sahih Muslim (Urdu)', quran)).toBe(true);
  });
});
