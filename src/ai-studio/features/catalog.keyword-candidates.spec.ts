import { AiCatalogService } from './catalog.service';

describe('AiCatalogService.keywordCandidates', () => {
  const chain = (rows: any[], spy: (f: any) => void) => ({
    find: (f: any) => { spy(f); return { select: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) }) }; },
  });

  it('looks at name/tag matches first and only then fills with description-only matches', async () => {
    const filters: any[] = [];
    const nameHit = { _id: 'a1', name: 'Social Studies & Geography Class 1', tags: [], description: 'x' };
    const descHit = { _id: 'b2', name: 'Unrelated', tags: [], description: 'mentions social studies' };
    let call = 0;
    const productModel = { find: (f: any) => { filters.push(f); const rows = call++ === 0 ? [nameHit] : [descHit]; return { select: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) }) }; } };
    const db: any = { repositories: {
      storeModel: { find: () => ({ lean: async () => [{ _id: 's1' }] }) },
      categoryModel: { find: () => ({ limit: () => ({ lean: async () => [] }) }) },
      productModel,
    } };
    const out = await new AiCatalogService(db).keywordCandidates(['social', 'studies'], 5);
    expect(out.map((p) => p.id)).toEqual(['a1', 'b2']);
    // tier 1 never searches descriptions; tier 2 only does, and skips what tier 1 already found
    expect(JSON.stringify(filters[0].$or)).not.toMatch(/description/);
    expect(filters[1].$or.every((c: any) => 'description' in c)).toBe(true);
    expect(filters[1]._id.$nin).toEqual(['a1']);
  });

  it('skips the description pass when the name pass already filled the list', async () => {
    let calls = 0;
    const rows = [{ _id: 'a', name: 'n' }, { _id: 'b', name: 'n' }];
    const productModel = { find: () => { calls++; return { select: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) }) }; } };
    const db: any = { repositories: { storeModel: { find: () => ({ lean: async () => [{ _id: 's' }] }) }, categoryModel: { find: () => ({ limit: () => ({ lean: async () => [] }) }) }, productModel } };
    await new AiCatalogService(db).keywordCandidates(['social'], 2);
    expect(calls).toBe(1);
  });
});
