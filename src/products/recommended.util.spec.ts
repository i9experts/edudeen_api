import { buildProfile, coveredClasses, pickRecommended, profileIsEmpty, reasonFor, recencyWeight, scoreCandidate, searchWords } from './recommended.util';

const sig = (over: any = {}) => ({ _id: 's', categoryId: 'catMath', subCategoryId: null, classFrom: 'class-5', classTo: 'class-5', weight: 1, ...over });
const cand = (id: string, over: any = {}) => ({ _id: id, name: 'Book', storeId: 'st1', categoryId: 'catMath', classFrom: 'class-5', classTo: 'class-5', purchaseCount: 0, averageRating: 0, ...over });

describe('recommended.util', () => {
  it('expands class ranges and falls back to the coarse level', () => {
    expect(coveredClasses({ classFrom: 'class-3', classTo: 'class-5' })).toEqual(['class-3', 'class-4', 'class-5']);
    expect(coveredClasses({ educationLevel: 'preschool' })).toEqual(['nursery', 'prep', 'kg']);
    expect(coveredClasses({ classFrom: 'class-9', classTo: 'class-3' })).toEqual([]);
  });

  it('recency weight falls with position', () => {
    expect(recencyWeight(0)).toBe(1);
    expect(recencyWeight(10)).toBeLessThan(recencyWeight(2));
  });

  it('extracts search words (no stop words, numbers or duplicates)', () => {
    expect(searchWords(['Class 5 maths notes', 'maths worksheet'])).toEqual(['maths', 'worksheet']);
  });

  it('an empty profile yields nothing, a class hint alone is enough', () => {
    expect(profileIsEmpty(buildProfile([]))).toBe(true);
    expect(profileIsEmpty(buildProfile([], { classHint: 'class-5' }))).toBe(false);
    expect(buildProfile([], { classHint: 'nonsense' }).classHint).toBeNull();
  });

  it('ranks overlap first and never recommends by popularity alone', () => {
    const profile = buildProfile([sig()]);
    const same = cand('a');
    const other = cand('b', { categoryId: 'catArt', classFrom: 'class-10', classTo: 'class-10', purchaseCount: 5000, averageRating: 5 });
    expect(scoreCandidate(profile, same)).toBeGreaterThan(scoreCandidate(profile, other));
    expect(pickRecommended(profile, [other, same], [], 10)).toEqual(['a']);
  });

  it('excludes seen products, de-duplicates and caps products per store', () => {
    const profile = buildProfile([sig()]);
    const list = [cand('a'), cand('b'), cand('c'), cand('d'), cand('e', { storeId: 'st2' }), cand('a')];
    expect(pickRecommended(profile, list, ['b'], 10, 2)).toEqual(['a', 'c', 'e']);
  });

  it('search terms and the class hint add relevance', () => {
    const profile = buildProfile([], { searchQueries: ['urdu grammar'], classHint: 'class-5' });
    const hit = cand('h', { name: 'Urdu Grammar Workbook', categoryId: 'x' });
    const miss = cand('m', { name: 'Science', categoryId: 'x', classFrom: 'class-8', classTo: 'class-8' });
    expect(pickRecommended(profile, [miss, hit], [], 5)).toEqual(['h']);
  });

  it('reason: class hint only for buyers with no product signals', () => {
    expect(reasonFor(buildProfile([], { classHint: 'class-5' }), false)).toEqual({ kind: 'class', label: 'For Class 5' });
    expect(reasonFor(buildProfile([sig()], { classHint: 'class-5' }), true).kind).toBe('viewed');
    expect(reasonFor(buildProfile([sig()]), false).kind).toBe('activity');
  });
});
