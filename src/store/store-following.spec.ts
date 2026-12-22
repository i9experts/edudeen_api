import { buildFollowingPage, toFollowingItem, StoreFollowingService } from './store-following.service';

const store = (id: string, name: string) => ({ _id: id, name, slug: name.toLowerCase(), logo: null, tagline: 'Hi' });

describe('buildFollowingPage', () => {
  const follows = [
    { storeId: 'a', createdAt: '2026-12-03' },
    { storeId: 'b', createdAt: '2026-12-02' },
    { storeId: 'c', createdAt: '2026-12-01' },
  ];

  it('drops follows whose store is not active and keeps order', () => {
    const map = new Map<string, any>([['a', store('a', 'A')], ['c', store('c', 'C')]]);
    const r = buildFollowingPage(follows, map, 1, 10);
    expect(r.total).toBe(2);
    expect(r.visible.map((v) => v.store.name)).toEqual(['A', 'C']);
  });

  it('paginates over the visible stores only', () => {
    const map = new Map<string, any>([['a', store('a', 'A')], ['b', store('b', 'B')], ['c', store('c', 'C')]]);
    const p2 = buildFollowingPage(follows, map, 2, 2);
    expect(p2.total).toBe(3);
    expect(p2.visible.map((v) => v.store.name)).toEqual(['C']);
  });
});

describe('toFollowingItem', () => {
  it('maps store + product info, latest optional', () => {
    const item = toFollowingItem({ storeId: 'a', createdAt: '2026-12-03T00:00:00Z' }, store('a', 'A'), {
      count: 4,
      latest: { name: 'Book', slug: 'book', images: ['x.png'], createdAt: '2026-12-02T00:00:00Z' },
    });
    expect(item.productCount).toBe(4);
    expect(item.latestProduct?.image).toBe('x.png');
    expect(toFollowingItem({ storeId: 'a' }, store('a', 'A'), undefined).latestProduct).toBeNull();
  });
});

describe('StoreFollowingService.listFollowing', () => {
  it('hides inactive stores and batches product info', async () => {
    const id = '507f1f77bcf86cd799439011';
    const lean = (v: any) => ({ sort: () => ({ limit: () => ({ lean: async () => v }) }) });
    const repos: any = {
      storeFollowerModel: { find: () => lean([{ storeId: id, createdAt: new Date() }, { storeId: '507f1f77bcf86cd799439012', createdAt: new Date() }]) },
      // only the first store is active
      storeModel: { find: () => ({ select: () => ({ lean: async () => [{ _id: id, name: 'Live', slug: 'live' }] }) }) },
      productModel: { aggregate: jest.fn().mockResolvedValue([{ _id: id, count: 2, latest: { name: 'N', slug: 'n', images: [], createdAt: new Date() } }]) },
    };
    const svc = new StoreFollowingService({ repositories: repos } as any);
    const r: any = await svc.listFollowing('u1', {});
    expect(r.data.items).toHaveLength(1);
    expect(r.data.items[0].productCount).toBe(2);
    expect(r.data.pagination.total).toBe(1);
    expect(repos.productModel.aggregate).toHaveBeenCalledTimes(1);
  });
});
