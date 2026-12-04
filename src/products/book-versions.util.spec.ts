import { assertBookVersionComplete, bookVersionProblem, buildWorkKey, normalizeBookAuthor, normalizeBookTitle, withWorkKey, isSameEdition } from './book-versions.util';
import { cleanLearningMeta } from './product-input.util';

describe('book versions linking', () => {
  it('matches the same book despite spelling noise', () => {
    expect(buildWorkKey('The Biography of Abu Bakr', 'Dr. Ali Muhammad Al-Sallabi')).toBe(buildWorkKey('biography of abu bakr!', 'Sallabi, Ali Muhammad'));
  });
  it('different authors or titles never link', () => {
    expect(buildWorkKey('Tafseer', 'Ibn Kathir')).not.toBe(buildWorkKey('Tafseer', 'Al-Tabari'));
    expect(buildWorkKey('Tafseer Ibn Kathir', 'Ibn Kathir')).not.toBe(buildWorkKey('Tafseer Al-Jalalayn', 'Ibn Kathir'));
  });
  it('needs both title and author', () => {
    expect(buildWorkKey('Seerat', '')).toBeNull();
    expect(buildWorkKey('', 'Sallabi')).toBeNull();
    expect(buildWorkKey(null, null)).toBeNull();
    expect(normalizeBookTitle('The')).toBe('');
    expect(normalizeBookAuthor('Dr.')).toBe('');
  });
  it('needs an explicit book type too', () => {
    expect(withWorkKey({ originalTitle: 'Seerat Abu Bakr', originalAuthor: 'Sallabi' }).workKey).toBeNull();
    expect(withWorkKey({ bookType: 'translation', originalTitle: 'Seerat Abu Bakr', originalAuthor: 'Sallabi' }).workKey).toBeTruthy();
  });
  it('edit merges with the stored product', () => {
    const cur = { bookType: 'original', originalTitle: 'Seerat Abu Bakr', originalAuthor: 'Sallabi' };
    expect(withWorkKey({ translator: 'X' }, cur).workKey).toBeUndefined();
    expect(withWorkKey({ originalAuthor: '' }, cur).workKey).toBeNull();
    expect(withWorkKey({ bookType: null }, cur).workKey).toBeNull();
  });
  it('same ISBN is the same edition, not another version', () => {
    expect(isSameEdition({ _id: 1, isbn: '9780306406157' }, { _id: 2, isbn: '9780306406157' })).toBe(true);
    expect(isSameEdition({ _id: 1, isbn: '9780306406157' }, { _id: 2, isbn: null })).toBe(false);
  });
  it('cleanLearningMeta validates and builds the key', () => {
    const o = cleanLearningMeta({ bookType: 'commentary', originalTitle: ' Seerat  Abu Bakr ', originalAuthor: 'Sallabi', commentator: 'Ali' });
    expect(o.workKey).toBeTruthy();
    expect(() => cleanLearningMeta({ bookType: 'nope' })).toThrow();
    expect(() => cleanLearningMeta({ translator: 'x'.repeat(121) })).toThrow();
    expect('workKey' in cleanLearningMeta({ author: 'A' })).toBe(false);
  });
});

describe('choosing a book type makes the names required', () => {
  it('no type = nothing required', () => {
    expect(bookVersionProblem({})).toBeNull();
    expect(() => assertBookVersionComplete({ author: 'x' })).not.toThrow();
    expect(() => assertBookVersionComplete({ translator: 'only a translator' })).not.toThrow();
  });
  it('a type needs original title + author', () => {
    expect(() => assertBookVersionComplete({ bookType: 'original' })).toThrow(/Original book title/);
    expect(() => assertBookVersionComplete({ bookType: 'original', originalTitle: 'Seerat' })).toThrow(/Original author/);
    expect(() => assertBookVersionComplete({ bookType: 'original', originalTitle: 'Seerat', originalAuthor: 'Sallabi' })).not.toThrow();
    expect(() => assertBookVersionComplete({ bookType: 'summary', originalTitle: 'Seerat', originalAuthor: 'Sallabi' })).not.toThrow();
  });
  it('translation needs a translator, commentary needs a commentator', () => {
    const base = { originalTitle: 'Seerat', originalAuthor: 'Sallabi' };
    expect(() => assertBookVersionComplete({ bookType: 'translation', ...base })).toThrow(/Translator/);
    expect(() => assertBookVersionComplete({ bookType: 'translation', ...base, translator: 'T' })).not.toThrow();
    expect(() => assertBookVersionComplete({ bookType: 'commentary', ...base })).toThrow(/Commentator/);
    expect(() => assertBookVersionComplete({ bookType: 'commentary', ...base, commentator: 'C' })).not.toThrow();
  });
  it('edit merges with the stored product; unrelated edits never block an old listing', () => {
    const cur = { bookType: 'translation', originalTitle: 'Seerat', originalAuthor: 'Sallabi', translator: 'T' };
    expect(() => assertBookVersionComplete({ translator: '' }, cur)).toThrow(/Translator/);
    expect(() => assertBookVersionComplete({ originalAuthor: null }, cur)).toThrow(/Original author/);
    expect(() => assertBookVersionComplete({ description: 'x' }, { bookType: 'translation' })).not.toThrow();
    expect(() => assertBookVersionComplete({ bookType: null }, cur)).not.toThrow();
  });
});