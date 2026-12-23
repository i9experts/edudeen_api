import { countFilterOptions, parseLanguages, parseUnitFilter, unitClause } from './product-file-types.util';

describe('filter counts and new filters', () => {
  it('counts resource type, language and file groups once per product', () => {
    const c = countFilterOptions([
      { resourceType: 'worksheet', language: 'ur', digital: { files: [{ name: 'a.pdf' }, { name: 'b.PDF' }, { name: 'c.docx' }] } },
      { resourceType: 'worksheet', language: 'en', digital: { files: [{ name: 'x.pdf' }] } },
      { resourceType: null, language: null, digital: null },
      { resourceType: 'bogus', language: 'xx' },
    ]);
    expect(c.resourceType).toEqual({ worksheet: 2 });
    expect(c.language).toEqual({ ur: 1, en: 1 });
    expect(c.fileType).toEqual({ pdf: 2, word: 1 });
    expect(c.sampled).toBe(4);
  });
  it('parses language list, ignoring unknown', () => {
    expect(parseLanguages('ur, en,zz,ur')).toEqual(['ur', 'en']);
    expect(parseLanguages(undefined)).toEqual([]);
  });
  it('unit filter is trimmed, capped and regex-escaped', () => {
    expect(parseUnitFilter('   ')).toBeUndefined();
    expect(parseUnitFilter('x'.repeat(100))!.length).toBe(60);
    const clause: any = unitClause('Unit 3 (a+b)');
    expect(clause.unit.$regex).toBe('Unit 3 \\(a\\+b\\)');
    expect(clause.unit.$options).toBe('i');
    expect(unitClause(undefined)).toBeNull();
  });
});
