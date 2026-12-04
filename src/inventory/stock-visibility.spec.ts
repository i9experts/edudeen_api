/* eslint-disable prettier/prettier */
import { stockActionFor, stockBucketOf, STOCK_LOW_MAX } from './stock-visibility.util';
import { StockVisibilityService } from './stock-visibility.service';
import { productIdsForVariantUpdate } from './stock-visibility.hooks';
import { planVisibilityChange } from '../products/product-lifecycle.service';

describe('stockBucketOf', () => {
  it('0 = out, 1..3 = low, 4+ = in (stock 5 is not low)', () => {
    expect(STOCK_LOW_MAX).toBe(3);
    expect(stockBucketOf('physical', [{ stock: 0 }])).toBe('out');
    expect(stockBucketOf('physical', [{ stock: 1 }])).toBe('low');
    expect(stockBucketOf('physical', [{ stock: 3 }])).toBe('low');
    expect(stockBucketOf('physical', [{ stock: 4 }])).toBe('in');
    expect(stockBucketOf('physical', [{ stock: 5 }])).toBe('in');
  });
  it('sums variants; one variant with stock keeps the product available', () => {
    expect(stockBucketOf('physical', [{ stock: 0 }, { stock: 0 }])).toBe('out');
    expect(stockBucketOf('physical', [{ stock: 0 }, { stock: 12 }])).toBe('in');
  });
  it('digital and unlimited are never out/low', () => {
    expect(stockBucketOf('digital', [{ stock: 0 }])).toBe('unlimited');
    expect(stockBucketOf('physical', [{ stock: 0, unlimitedStock: true }])).toBe('unlimited');
  });
});

describe('stockActionFor', () => {
  const live = { status: 'active', type: 'physical', isDelete: false };
  it('hides only a live physical product with no stock', () => {
    expect(stockActionFor(live, 'out')).toBe('hide');
    expect(stockActionFor({ ...live, type: 'digital' }, 'out')).toBe('none');
    expect(stockActionFor({ ...live, status: 'inactive' }, 'out')).toBe('none');   // seller's own inactive
    expect(stockActionFor({ ...live, status: 'draft' }, 'out')).toBe('none');
    expect(stockActionFor({ ...live, status: 'pending_review' }, 'out')).toBe('none');
    expect(stockActionFor({ ...live, pausedFromStatus: 'active' }, 'out')).toBe('none'); // plan pause owns it
    expect(stockActionFor({ ...live, isDelete: true }, 'out')).toBe('none');
  });
  it('restores only products carrying the stock marker', () => {
    const hidden = { status: 'inactive', type: 'physical', pausedByStockAt: new Date() };
    expect(stockActionFor(hidden, 'in')).toBe('restore');
    expect(stockActionFor(hidden, 'low')).toBe('restore');
    expect(stockActionFor(hidden, 'unlimited')).toBe('restore');
    expect(stockActionFor({ status: 'inactive', type: 'physical' }, 'in')).toBe('none'); // seller's own inactive: untouched
    expect(stockActionFor({ status: 'draft', type: 'physical' }, 'in')).toBe('none');
  });
  it('drops a stale marker when the seller already changed the status', () => {
    expect(stockActionFor({ status: 'active', type: 'physical', pausedByStockAt: new Date() }, 'in')).toBe('clear');
  });
});

// ── service with in-memory models ──
function makeService(products: any[], variants: any[], notify = jest.fn().mockResolvedValue(undefined)) {
  const updates: any[] = [];
  const productModel: any = {
    find: jest.fn((q: any) => ({ select: () => ({ lean: async () => products.filter((p) => (q._id?.$in ?? []).includes(String(p._id))).map((p) => ({ ...p })) }) })),
    updateOne: jest.fn(async (filter: any, update: any) => {
      const p = products.find((x) => String(x._id) === String(filter._id));
      const ok = p && (filter.status === undefined || (typeof filter.status === 'string' ? p.status === filter.status : p.status !== filter.status.$ne))
        && (!('pausedFromStatus' in filter) || (p.pausedFromStatus ?? null) === filter.pausedFromStatus)
        && (!filter.pausedByStockAt || (p.pausedByStockAt ?? null) !== null);
      if (ok) { Object.assign(p, update.$set); updates.push({ id: String(p._id), set: update.$set }); }
      return { modifiedCount: ok ? 1 : 0 };
    }),
  };
  const productVariantModel: any = {
    find: jest.fn((q: any) => ({ select: () => ({ lean: async () => variants.filter((v) => (q.productId?.$in ?? []).includes(String(v.productId))) }) })),
  };
  const svc = new StockVisibilityService({ repositories: { productModel, productVariantModel } } as any, {} as any, { notify } as any);
  return { svc, updates, notify, products };
}
const ID1 = 'a'.repeat(24), ID2 = 'b'.repeat(24), ID3 = 'c'.repeat(24);

describe('StockVisibilityService.syncProducts', () => {
  it('hides an empty live product, notifies the seller once, and leaves other products alone', async () => {
    const { svc, products, notify } = makeService(
      [
        { _id: ID1, status: 'active', type: 'physical', name: 'Atlas', storeId: 's1', sellerId: 'u1' },
        { _id: ID2, status: 'inactive', type: 'physical', name: 'Manual off', storeId: 's1', sellerId: 'u1' },   // seller's own inactive
        { _id: ID3, status: 'draft', type: 'physical', name: 'Draft', storeId: 's1', sellerId: 'u1' },
      ],
      [{ productId: ID1, stock: 0 }, { productId: ID2, stock: 0 }, { productId: ID3, stock: 0 }],
    );
    const r = await svc.syncProducts([ID1, ID2, ID3]);
    expect(r).toEqual({ hidden: 1, restored: 0, cleared: 0 });
    expect(products[0].status).toBe('inactive');
    expect(products[0].pausedByStockAt).toBeInstanceOf(Date);
    expect(products[1].pausedByStockAt).toBeUndefined();
    expect(products[2].status).toBe('draft');
    expect(notify).toHaveBeenCalledTimes(1);
    const arg = notify.mock.calls[0][0];
    expect(arg.recipientId).toBe('u1');
    expect(arg.email.subject).toContain('Atlas');
    // running again does nothing (already hidden) and does not notify again
    const again = await svc.syncProducts([ID1]);
    expect(again.hidden).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('restores only the product it hid when stock returns; a manually inactive product stays inactive', async () => {
    const { svc, products } = makeService(
      [
        { _id: ID1, status: 'inactive', type: 'physical', pausedByStockAt: new Date(), statusBeforeStock: 'active', name: 'Hidden' },
        { _id: ID2, status: 'inactive', type: 'physical', name: 'Manual off' },
      ],
      [{ productId: ID1, stock: 7 }, { productId: ID2, stock: 7 }],
    );
    const r = await svc.syncProducts([ID1, ID2]);
    expect(r.restored).toBe(1);
    expect(products[0].status).toBe('active');
    expect(products[0].pausedByStockAt).toBeNull();
    expect(products[1].status).toBe('inactive');
  });

  it('1-3 units left keeps the product live; digital and unlimited are never hidden', async () => {
    const { svc, products } = makeService(
      [
        { _id: ID1, status: 'active', type: 'physical', name: 'Low' },
        { _id: ID2, status: 'active', type: 'digital', name: 'PDF' },
        { _id: ID3, status: 'active', type: 'physical', name: 'Unlimited' },
      ],
      [{ productId: ID1, stock: 2 }, { productId: ID2, stock: 0 }, { productId: ID3, stock: 0, unlimitedStock: true }],
    );
    const r = await svc.syncProducts([ID1, ID2, ID3]);
    expect(r).toEqual({ hidden: 0, restored: 0, cleared: 0 });
    expect(products.every((p) => p.status === 'active')).toBe(true);
  });

  it('a product with several variants is hidden only when ALL are empty', async () => {
    const { svc, products } = makeService(
      [{ _id: ID1, status: 'active', type: 'physical', name: 'Two sizes' }],
      [{ productId: ID1, stock: 0 }, { productId: ID1, stock: 5 }],
    );
    expect((await svc.syncProducts([ID1])).hidden).toBe(0);
    expect(products[0].status).toBe('active');
  });

  it('ignores bad ids and products without any variant row', async () => {
    const { svc } = makeService([{ _id: ID1, status: 'active', type: 'physical', name: 'x' }], []);
    expect(await svc.syncProducts(['nope'])).toEqual({ hidden: 0, restored: 0, cleared: 0 });
    expect(await svc.syncProducts([ID1])).toEqual({ hidden: 0, restored: 0, cleared: 0 });
  });
});

describe('variant hook helper', () => {
  const q = (update: any, rows: any[]) => ({
    getUpdate: () => update, getFilter: () => ({ _id: 'v1' }),
    model: { find: () => ({ select: () => ({ limit: () => ({ lean: async () => rows }) }) }) },
  });
  it('reports product ids only when the update touches stock', async () => {
    expect(await productIdsForVariantUpdate(q({ $inc: { stock: -1 } }, [{ productId: 'p1' }]))).toEqual(['p1']);
    expect(await productIdsForVariantUpdate(q({ $set: { price: 5 } }, [{ productId: 'p1' }]))).toEqual([]);
  });
});

describe('planVisibilityChange for stock-hidden products', () => {
  it('blocks a manual Activate on a stock-hidden product, but not on a seller-made inactive one', () => {
    const hidden = { status: 'inactive', approvedAt: new Date(), pausedByStockAt: new Date() };
    const r: any = planVisibilityChange(hidden, true);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/out of stock/i);
    expect(planVisibilityChange({ status: 'inactive', approvedAt: new Date() }, true).ok).toBe(true);
  });
});
