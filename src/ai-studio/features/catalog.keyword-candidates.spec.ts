import { AiCatalogService } from './catalog.service';

/** Chainable mongoose-like query that resolves to `rows`. */
const q = (rows: any[]) => { const o: any = {}; for (const m of ['select', 'sort', 'limit', 'maxTimeMS']) o[m] = () => o; o.lean = async () => rows; return o; };

function make(textRows: (search: string) => any[], regexRows: any[] = []) {
  const finds: any[] = [];
  const productModel = {
    find: (filter: any) => { finds.push(filter); return filter.$text ? q(textRows(filter.$text.$search)) : q(regexRows); },
  };
  const db: any = { repositories: {
    storeModel: { find: () => ({ lean: async () => [{ _id: 's1' }] }) },
    categoryModel: { find: () => ({ limit: () => ({ lean: async () => [] }) }) },
    productModel,
  } };
  return { svc: new AiCatalogService(db), finds };
}
const P = (id: string, extra: any = {}) => ({ _id: id, name: id, storeId: 's1', description: '', ...extra });

describe('AiCatalogService.keywordCandidates (text index)', () => {
  it('asks for products containing ALL title words first, then any word without generic ones', async () => {
    const { svc, finds } = make((s) => (s.startsWith('"') ? [P('both')] : [P('both'), P('other')]));
    const out = await svc.keywordCandidates(['social', 'studies', 'class', 'geography'], 5, ['social', 'studies', 'geography']);
    expect(finds[0].$text.$search).toBe('"social" "studies" "geography"');
    expect(finds[1].$text.$search).toBe('social studies geography'); // "class" is generic, left out
    expect(out.map((p) => p.id)).toEqual(['both', 'other']); // AND matches first, no duplicates
  });

  it('never filters by popularity or by a list of all stores in the query', async () => {
    const { svc, finds } = make(() => Array.from({ length: 30 }, (_, i) => P('p' + i)));
    await svc.keywordCandidates(['maths'], 50, []);
    expect(finds).toHaveLength(1);
    expect(JSON.stringify(finds[0])).not.toMatch(/storeId|purchaseCount/);
  });

  it('falls back to regex lookups when the text index finds too little (partial words)', async () => {
    const { svc, finds } = make(() => [], [P('r1')]);
    const out = await svc.keywordCandidates(['mathematic'], 10, []);
    expect(finds.some((f) => f.$or)).toBe(true);
    expect(out.map((p) => p.id)).toContain('r1');
  });

  it('drops rows of stores that are not active', async () => {
    const { svc } = make(() => [P('ok'), P('gone', { storeId: 'dead' })]);
    const out = await svc.keywordCandidates(['maths'], 10, []);
    expect(out.map((p) => p.id)).toEqual(['ok']);
  });

  it('survives a text-index failure (index still building) through the fallback', async () => {
    const finds: any[] = [];
    const db: any = { repositories: {
      storeModel: { find: () => ({ lean: async () => [{ _id: 's1' }] }) },
      categoryModel: { find: () => ({ limit: () => ({ lean: async () => [] }) }) },
      productModel: { find: (f: any) => { finds.push(f); if (f.$text) { const o: any = {}; for (const m of ['sort', 'limit', 'maxTimeMS']) o[m] = () => o; o.lean = async () => { throw new Error('text index required'); }; return o; } return q([P('r1')]); } },
    } };
    const out = await new AiCatalogService(db).keywordCandidates(['maths'], 10, []);
    expect(out.map((p) => p.id)).toContain('r1'); // (the mock ignores $nin, a real database does not repeat rows)
  });
});
