import { normalizeReading, rankByReading, scoreProduct, searchTermsFromReading } from './image-search.util';

const reading = normalizeReading({
  isLearningProduct: true, kind: 'book', titleText: 'Noorani Qaida', authorText: '', subject: 'quran', classLevel: '',
  keywords: ['noorani qaida', 'quran', 'tajweed', 'قاعدہ', 'x'],
});

describe('image-search util', () => {
  it('normalizes junk safely', () => {
    const r = normalizeReading({ keywords: 'bad', kind: 'weird', titleText: '<b>Hi</b>' });
    expect(r.keywords).toEqual([]);
    expect(r.kind).toBe('other');
    expect(r.titleText).not.toContain('<');
  });

  it('puts the printed-title match first and drops unrelated products', () => {
    const items = [
      { id: 'a', name: 'Maths Worksheets Class 3', tags: ['maths'], description: 'practice' },
      { id: 'b', name: 'Quran Tajweed Rules', tags: ['quran'], description: 'learn tajweed' },
      { id: 'c', name: 'Noorani Qaida for Kids', tags: ['quran'], description: 'first steps' },
    ];
    const ranked = rankByReading(items, reading);
    expect(ranked.map((r) => r.id)).toEqual(['c', 'b']);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
  });

  it('keeps the incoming order for equal scores and caps the list', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ id: String(i), name: 'Quran notes', tags: [], description: '' }));
    const ranked = rankByReading(items, reading, 10);
    expect(ranked).toHaveLength(10);
    expect(ranked[0].id).toBe('0');
  });

  it('builds search terms from title, subject and keywords', () => {
    const t = searchTermsFromReading(reading);
    expect(t).toContain('noorani');
    expect(t).toContain('tajweed');
    expect(t.length).toBeLessThanOrEqual(14);
  });

  it('scores nothing for an unrelated product', () => {
    expect(scoreProduct({ name: 'Football', tags: [], description: '' }, reading)).toBe(0);
  });

  it('matches whole class numbers: "class 5" is not "class 59" or "class 50"', () => {
    const r = normalizeReading({ isLearningProduct: true, kind: 'book', titleText: '', classLevel: 'class 5', keywords: ['class 5'] });
    const hit = scoreProduct({ name: 'Maths Workbook Class 5', tags: [], description: '' }, r);
    expect(hit).toBeGreaterThan(0);
    expect(scoreProduct({ name: 'Maths Workbook Class 5 Part 2', tags: [], description: '' }, r)).toBeGreaterThan(0);
    expect(scoreProduct({ name: 'Popular Class 59 Guide', tags: [], description: '' }, r)).toBe(0);
    expect(scoreProduct({ name: 'Practice Class 50', tags: ['class 500'], description: 'class 5000' }, r)).toBe(0);
  });

  it('still matches the start of a longer word (maths -> mathematics)', () => {
    const r = normalizeReading({ isLearningProduct: true, kind: 'book', titleText: '', subject: 'math', keywords: ['math'] });
    expect(scoreProduct({ name: 'Mathematics Practice Book', tags: [], description: '' }, r)).toBeGreaterThan(0);
  });

  it('does not match a word hidden in the middle of another word', () => {
    const r = normalizeReading({ isLearningProduct: true, kind: 'book', titleText: '', keywords: ['art'] });
    expect(scoreProduct({ name: 'Smart Notebook', tags: [], description: '' }, r)).toBe(0);
  });
});
