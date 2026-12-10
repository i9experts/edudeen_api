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
});
