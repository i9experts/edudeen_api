/* eslint-disable prettier/prettier */
import { attachProducts, categoryRowOrder, clampPerRow, type OverviewRow } from './collections-overview.util';
import { CuratedCollectionsService } from './curated-collections.service';

describe('collections overview helpers', () => {
  it('clamps the per-row size to 4..16 with a default of 10', () => {
    expect(clampPerRow(undefined)).toBe(10);
    expect(clampPerRow('abc')).toBe(10);
    expect(clampPerRow('0')).toBe(10);
    expect(clampPerRow('2')).toBe(4);
    expect(clampPerRow('12')).toBe(12);
    expect(clampPerRow(500)).toBe(16);
  });

  it('orders main categories by product count, skipping empty ones and capping the list', () => {
    const roots = [
      { _id: 'a', name: 'Books', sortOrder: 2 },
      { _id: 'b', name: 'Toys', sortOrder: 1 },
      { _id: 'c', name: 'Empty', sortOrder: 0 },
      { _id: 'd', name: 'Art', sortOrder: 1 },
    ];
    const counts = new Map([['a', 30], ['b', 5], ['d', 5]]);
    expect(categoryRowOrder(roots, counts).map((r) => r.name)).toEqual(['Books', 'Art', 'Toys']);
    expect(categoryRowOrder(roots, counts, 2).map((r) => r.count)).toEqual([30, 5]);
  });

  it('attaches products in row order and drops rows that end up empty', () => {
    const rows: OverviewRow[] = [
      { type: 'pick', key: 'pick:x', title: 'X', subtitle: '', slug: 'x', total: 3, productIds: ['2', '1', 'gone'] },
      { type: 'category', key: 'category:y', title: 'Y', subtitle: '', slug: 'y', total: 1, productIds: ['gone'] },
    ];
    const out = attachProducts(rows, [{ _id: '1' }, { _id: '2' }]);
    expect(out).toHaveLength(1);
    expect(out[0].products.map((p) => p._id)).toEqual(['2', '1']);
    expect(out[0]).not.toHaveProperty('productIds');
  });
});

describe('CuratedCollectionsService.overview', () => {
  const chain = (result: unknown) => {
    const q: any = { sort: () => q, limit: () => q, select: () => q, lean: () => Promise.resolve(result) };
    return q;
  };

  function setup(cached: string | null = null) {
    const pick = { _id: 'p1', title: 'Duas & Adhkar', slug: 'duas-adhkar', subtitle: 'Pocket duas', productIds: ['64b000000000000000000001'], rule: { tags: ['dua'] } };
    const productModel: any = {
      find: jest.fn((f: any) => {
        if (f._id?.$in) return chain([{ _id: '64b000000000000000000001' }]);
        if (f.tags) return chain([{ _id: 'r1' }]);
        return chain([{ _id: 'c1' }, { _id: 'c2' }]);
      }),
      countDocuments: jest.fn(() => Promise.resolve(7)),
      aggregate: jest.fn(() => Promise.resolve([{ _id: 'cat1', count: 2 }])),
    };
    const repositories = {
      productModel,
      storeModel: { find: jest.fn(() => chain([{ _id: 's1' }])) },
      categoryModel: { find: jest.fn(() => chain([{ _id: 'cat1', name: 'Books', slug: 'books', sortOrder: 0 }, { _id: 'cat2', name: 'Empty', slug: 'empty' }])) },
    };
    const model: any = { find: jest.fn(() => chain([pick])) };
    const productsService: any = {
      getShapedProductsByIds: jest.fn((ids: string[]) => Promise.resolve(ids.filter((id) => id !== 'c2').map((id) => ({ _id: id, name: id })))),
    };
    // Only the row-list key starts filled; the guest copy of the whole response is written and read like real Redis.
    const store = new Map<string, string>();
    const redis: any = {
      store,
      get: jest.fn((k: string) => Promise.resolve(k.startsWith('curated:overview:v1:') ? cached : store.get(k) ?? null)),
      set: jest.fn((k: string, v: string) => { store.set(k, v); return Promise.resolve(); }),
      del: jest.fn(),
      incrBy: jest.fn(() => Promise.resolve()),
    };
    const svc = new CuratedCollectionsService(model, { repositories } as any, productsService, redis);
    return { svc, productModel, productsService, redis, model };
  }

  it('builds pick rows first, then categories with products, and caches the ids for 5 minutes', async () => {
    const { svc, redis, productsService } = setup();
    const res = await svc.overview('viewer-1', '6');
    expect(res.data.map((r: any) => r.key)).toEqual(['pick:duas-adhkar', 'category:books']);
    const [pickRow, catRow] = res.data as any[];
    expect(pickRow.products.map((p: any) => p._id)).toEqual(['64b000000000000000000001', 'r1']);
    expect(pickRow.total).toBe(8);
    expect(catRow.total).toBe(2);
    expect(catRow.products.map((p: any) => p._id)).toEqual(['c1']);
    expect(productsService.getShapedProductsByIds).toHaveBeenCalledTimes(1);
    expect(productsService.getShapedProductsByIds.mock.calls[0][1]).toBe('viewer-1');
    expect(redis.set).toHaveBeenCalledWith('curated:overview:v1:6', expect.any(String), 300);
  });

  it('serves the row list from the cache but still shapes products for the viewer', async () => {
    const rows = [{ type: 'category', key: 'category:books', title: 'Books', subtitle: '', slug: 'books', total: 1, productIds: ['c1'] }];
    const { svc, productModel, productsService } = setup(JSON.stringify(rows));
    const res = await svc.overview(null);
    expect(res.data).toHaveLength(1);
    expect(productModel.find).not.toHaveBeenCalled();
    expect(productsService.getShapedProductsByIds).toHaveBeenCalledWith(['c1'], null);
  });

  it('shares one guest copy for a minute, but always shapes a signed-in viewer\'s own prices', async () => {
    const rows = [{ type: 'pick', key: 'p', title: 'P', subtitle: '', slug: 'p', total: 1, productIds: ['c1'] }];
    const { svc, productsService, redis } = setup(JSON.stringify(rows));
    await svc.overview(null);
    await svc.overview(null);
    expect(productsService.getShapedProductsByIds).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith(expect.stringMatching(/^curated:overview-page:/), expect.any(String), 60);
    await svc.overview('user-1');
    await svc.overview('user-1');
    expect(productsService.getShapedProductsByIds).toHaveBeenCalledTimes(3);
    expect(productsService.getShapedProductsByIds).toHaveBeenLastCalledWith(['c1'], 'user-1');
  });

  it('works without redis', async () => {
    const { svc: withRedis } = setup();
    const svc = new CuratedCollectionsService((withRedis as any).model, (withRedis as any).databaseService, (withRedis as any).productsService);
    const res = await svc.overview(null);
    expect(res.data.length).toBe(2);
  });
});
