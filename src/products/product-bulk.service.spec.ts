import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ProductBulkService, computeNewPrice, normaliseIds } from './product-bulk.service';

const oid = (n: number) => n.toString(16).padStart(24, '0');
const SELLER = oid(900);
const STORE = oid(800);

function build(opts: { products: any[]; variants: any[]; premium?: any; planBlock?: boolean; sellerInactive?: boolean }) {
  const productBulkWrite = jest.fn().mockResolvedValue({ modifiedCount: opts.products.length });
  const variantBulkWrite = jest.fn().mockResolvedValue({});
  const log = jest.fn().mockResolvedValue(true);
  const lean = (rows: any[]) => ({ lean: async () => rows, select: () => ({ lean: async () => rows }) });
  const db: any = {
    repositories: {
      productModel: { find: jest.fn((q: any) => lean(opts.products.filter((p) => q._id.$in.includes(String(p._id)) && !p.isDelete))), bulkWrite: productBulkWrite },
      productVariantModel: { find: jest.fn(() => lean(opts.variants)), bulkWrite: variantBulkWrite },
      storeModel: { find: jest.fn(() => lean([{ _id: STORE, baseCurrency: 'PKR', premiumDiscount: null }])) },
      sellerModel: { findOne: jest.fn(() => ({ select: () => ({ lean: async () => (opts.sellerInactive ? null : { _id: SELLER }) }) })) },
    },
  };
  const entitlements: any = { assertCanCreateProduct: jest.fn(async () => { if (opts.planBlock) throw new Error('Plan ended'); }) };
  const svc = new ProductBulkService(db, { log } as any, entitlements, opts.premium);
  return { svc, productBulkWrite, variantBulkWrite, log };
}

const product = (n: number, extra: any = {}) => ({ _id: oid(n), sellerId: SELLER, storeId: STORE, name: `P${n}`, status: 'active', approvedAt: new Date(), isDelete: false, ...extra });
const variant = (n: number, price: number, extra: any = {}) => ({ _id: oid(n + 1000), productId: oid(n), price, compareAtPrice: null, ...extra });

describe('pure helpers', () => {
  it('rounds PKR to whole rupees and others to 2 decimals', () => {
    expect(computeNewPrice(999, 'percent', 10, 'PKR')).toBe(1099);
    expect(computeNewPrice(10, 'percent', -15, 'USD')).toBe(8.5);
    expect(computeNewPrice(10, 'set', 12.345, 'USD')).toBe(12.35);
  });
  it('validates ids', () => {
    expect(() => normaliseIds([])).toThrow(BadRequestException);
    expect(() => normaliseIds(['x'])).toThrow(BadRequestException);
    expect(() => normaliseIds(Array.from({ length: 101 }, (_, i) => oid(i + 1)))).toThrow(BadRequestException);
  });
});

describe('bulkSetStatus', () => {
  it('deactivates 3 products and audits once', async () => {
    const products = [product(1), product(2), product(3)];
    const { svc, productBulkWrite, log } = build({ products, variants: [] });
    const r: any = await svc.bulkSetStatus(SELLER, { ids: products.map((p) => String(p._id)), active: false });
    expect(r.data.updated).toHaveLength(3);
    expect(productBulkWrite.mock.calls[0][0]).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].action).toBe('products_bulk_deactivated');
  });
  it('foreign id = 403 and nothing written', async () => {
    const products = [product(1), product(2, { sellerId: oid(777) })];
    const { svc, productBulkWrite, log } = build({ products, variants: [] });
    await expect(svc.bulkSetStatus(SELLER, { ids: [oid(1), oid(2)], active: false })).rejects.toThrow(ForbiddenException);
    expect(productBulkWrite).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  it('skips plan-paused and contact-flagged goes to review; draft cannot deactivate', async () => {
    const products = [product(1, { status: 'inactive', pausedFromStatus: 'active' }), product(2, { status: 'inactive', flags: ['contact_info'] }), product(3, { status: 'draft' })];
    const { svc } = build({ products, variants: [] });
    const r: any = await svc.bulkSetStatus(SELLER, { ids: [oid(1), oid(2), oid(3)], active: true });
    expect(r.data.skipped.map((s: any) => s.id)).toEqual([oid(1), oid(3)]);
    expect(r.data.updated[0].status).toBe('pending_review');
  });
  it('plan ended blocks activation for every item', async () => {
    const { svc, productBulkWrite } = build({ products: [product(1, { status: 'inactive' })], variants: [], planBlock: true });
    const r: any = await svc.bulkSetStatus(SELLER, { ids: [oid(1)], active: true });
    expect(r.data.updated).toHaveLength(0);
    expect(r.data.skipped[0].reason).toBe('Plan ended');
    expect(productBulkWrite).not.toHaveBeenCalled();
  });
});

describe('bulkSetPrice', () => {
  it('dry run previews old -> new and writes nothing', async () => {
    const { svc, variantBulkWrite } = build({ products: [product(1), product(2)], variants: [variant(1, 1000), variant(2, 500)] });
    const r: any = await svc.bulkSetPrice(SELLER, { ids: [oid(1), oid(2)], mode: 'percent', value: 10, dryRun: true });
    expect(r.data.items.map((i: any) => [i.from, i.to])).toEqual([[1000, 1100], [500, 550]]);
    expect(r.data.canApply).toBe(true);
    expect(variantBulkWrite).not.toHaveBeenCalled();
  });
  it('applies in one bulkWrite and audits', async () => {
    const { svc, variantBulkWrite, log } = build({ products: [product(1), product(2)], variants: [variant(1, 1000), variant(2, 500)] });
    await svc.bulkSetPrice(SELLER, { ids: [oid(1), oid(2)], mode: 'set', value: 700 });
    expect(variantBulkWrite).toHaveBeenCalledTimes(1);
    expect(variantBulkWrite.mock.calls[0][0]).toHaveLength(2);
    expect(log.mock.calls[0][0].action).toBe('products_bulk_price_updated');
  });
  it('foreign id = 403, nothing changed', async () => {
    const { svc, variantBulkWrite } = build({ products: [product(1, { sellerId: oid(777) })], variants: [variant(1, 100)] });
    await expect(svc.bulkSetPrice(SELLER, { ids: [oid(1)], mode: 'set', value: 50 })).rejects.toThrow(ForbiddenException);
    expect(variantBulkWrite).not.toHaveBeenCalled();
  });
  it('one bad item (multi-variant) refuses the whole request and names it', async () => {
    const { svc, variantBulkWrite } = build({ products: [product(1), product(2)], variants: [variant(1, 100), variant(2, 100), variant(2, 200, { _id: oid(5000) })] });
    await expect(svc.bulkSetPrice(SELLER, { ids: [oid(1), oid(2)], mode: 'set', value: 150 })).rejects.toThrow(/"P2"/);
    expect(variantBulkWrite).not.toHaveBeenCalled();
  });
  it('free only when already free; compare-at must stay above price', async () => {
    const { svc } = build({ products: [product(1), product(2)], variants: [variant(1, 100), variant(2, 100, { compareAtPrice: 120 })] });
    const r: any = await svc.bulkSetPrice(SELLER, { ids: [oid(1), oid(2)], mode: 'set', value: 0, dryRun: true });
    expect(r.data.items[0].ok).toBe(false);
    const r2: any = await svc.bulkSetPrice(SELLER, { ids: [oid(2)], mode: 'set', value: 150, dryRun: true });
    expect(r2.data.items[0].reason).toMatch(/Compare-at/);
  });
  it('Premium gap breach refuses the request and names the product', async () => {
    const premium = { getTerms: async () => ({ minGapPercent: 5 }) };
    const { svc, variantBulkWrite } = build({ products: [product(1, { premiumDiscountPercent: 10 })], variants: [variant(1, 1000, { compareAtPrice: 1200 })], premium });
    // 1200 -> 1100 is an 8.3% sale; Premium 10% needs the sale <= 5%.
    await expect(svc.bulkSetPrice(SELLER, { ids: [oid(1)], mode: 'set', value: 1100 })).rejects.toThrow(/"P1".*Premium/);
    expect(variantBulkWrite).not.toHaveBeenCalled();
  });
});

describe('bulkPublish (drafts through the product page\'s own publish)', () => {
  function withEdit(products: any[], outcome: (id: string) => string | Error) {
    const { svc, log } = build({ products, variants: [] });
    const editProduct = jest.fn(async (_s: string, body: any, opts: any) => {
      const r = outcome(body.productId);
      if (r instanceof Error) throw r;
      expect(body).toEqual({ productId: body.productId, status: 'active' });
      expect(opts).toEqual({ quiet: true });
      return { data: { product: { _id: body.productId, status: r } } };
    });
    (svc as any).products = { editProduct };
    return { svc, log, editProduct };
  }

  it('live, sent for review and "needs changes" are reported per product, in the order chosen; one audit entry', async () => {
    const products = [product(1, { status: 'draft' }), product(2, { status: 'draft' }), product(3, { status: 'draft' })];
    const { svc, log, editProduct } = withEdit(products, (id) =>
      id === oid(1) ? 'active' : id === oid(2) ? 'pending_review' : new BadRequestException('Add at least 1 photo before publishing. You can save it as a draft without one.'));
    const r: any = await svc.bulkPublish(SELLER, { ids: [oid(1), oid(2), oid(3)] });
    expect(r.data.live.map((x: any) => x.id)).toEqual([oid(1)]);
    expect(r.data.review.map((x: any) => x.id)).toEqual([oid(2)]);
    expect(r.data.failed).toEqual([{ id: oid(3), name: 'P3', reason: 'Add at least 1 photo before publishing. You can save it as a draft without one.' }]);
    expect(editProduct).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].action).toBe('products_bulk_published');
  });

  it('a product that is not a draft is skipped untouched', async () => {
    const products = [product(1, { status: 'draft' }), product(2, { status: 'active' })];
    const { svc, editProduct } = withEdit(products, () => 'active');
    const r: any = await svc.bulkPublish(SELLER, { ids: [oid(1), oid(2)] });
    expect(r.data.skipped).toEqual([{ id: oid(2), name: 'P2', reason: 'Not a draft any more.' }]);
    expect(editProduct).toHaveBeenCalledTimes(1);
  });

  it('another seller\'s product = 403 and nothing published; more than 25 per request refused', async () => {
    const products = [product(1, { status: 'draft' }), product(2, { status: 'draft', sellerId: oid(777) })];
    const { svc, editProduct } = withEdit(products, () => 'active');
    await expect(svc.bulkPublish(SELLER, { ids: [oid(1), oid(2)] })).rejects.toThrow(ForbiddenException);
    expect(editProduct).not.toHaveBeenCalled();
    await expect(svc.bulkPublish(SELLER, { ids: Array.from({ length: 26 }, (_, i) => oid(i + 1)) })).rejects.toThrow(/At most 25/);
  });
});

describe('bulkUnpublish (back to drafts)', () => {
  it('live, scheduled, in-review and inactive go back to drafts; approval kept; one audit entry', async () => {
    const products = [product(1), product(2, { status: 'scheduled', scheduledAt: new Date() }), product(3, { status: 'pending_review' }), product(4, { status: 'inactive' })];
    const { svc, productBulkWrite, log } = build({ products, variants: [] });
    const r: any = await svc.bulkUnpublish(SELLER, { ids: products.map((p) => String(p._id)) });
    expect(r.data.unpublished.map((u: any) => u.from)).toEqual(['active', 'scheduled', 'pending_review', 'inactive']);
    const ops = productBulkWrite.mock.calls[0][0];
    expect(ops).toHaveLength(4);
    expect(ops[0].updateOne.update.$set).toEqual({ status: 'draft', scheduledAt: null });
    expect(ops[1].updateOne.filter.status).toBe('scheduled');
    expect(JSON.stringify(ops)).not.toContain('approvedAt');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].action).toBe('products_bulk_unpublished');
  });
  it('skips drafts, plan-paused and Edudeen-removed products with the reason', async () => {
    const products = [product(1, { status: 'draft' }), product(2, { status: 'inactive', pausedFromStatus: 'active' }), product(3, { status: 'inactive', removedByAdmin: true }), product(4)];
    const { svc, productBulkWrite } = build({ products, variants: [] });
    const r: any = await svc.bulkUnpublish(SELLER, { ids: products.map((p) => String(p._id)) });
    expect(r.data.unpublished.map((u: any) => u.id)).toEqual([oid(4)]);
    expect(r.data.skipped.map((s: any) => s.id)).toEqual([oid(1), oid(2), oid(3)]);
    expect(productBulkWrite.mock.calls[0][0]).toHaveLength(1);
  });
  it('foreign id = 403 and nothing written', async () => {
    const products = [product(1), product(2, { sellerId: oid(777) })];
    const { svc, productBulkWrite, log } = build({ products, variants: [] });
    await expect(svc.bulkUnpublish(SELLER, { ids: [oid(1), oid(2)] })).rejects.toThrow(ForbiddenException);
    expect(productBulkWrite).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  it('nothing to change writes nothing', async () => {
    const products = [product(1, { status: 'draft' })];
    const { svc, productBulkWrite } = build({ products, variants: [] });
    const r: any = await svc.bulkUnpublish(SELLER, { ids: [oid(1)] });
    expect(r.data.unpublished).toHaveLength(0);
    expect(productBulkWrite).not.toHaveBeenCalled();
  });
});

describe('bulkDelete (soft delete, like the single Delete)', () => {
  function withDelete(products: any[], sellerInactive = false) {
    const b = build({ products, variants: [], sellerInactive });
    const db: any = (b.svc as any).databaseService;
    const productUpdate = jest.fn().mockResolvedValue({});
    const variantUpdate = jest.fn().mockResolvedValue({});
    db.repositories.productModel.find = jest.fn((q: any) => ({ select: () => ({ lean: async () => products.filter((p) => q._id.$in.includes(String(p._id))) }) }));
    db.repositories.productModel.updateMany = productUpdate;
    db.repositories.productVariantModel.updateMany = variantUpdate;
    return { ...b, productUpdate, variantUpdate };
  }
  it('deletes products and their variants in one go; one audit entry with names and previous status', async () => {
    const products = [product(1), product(2, { status: 'draft' })];
    const { svc, productUpdate, variantUpdate, log } = withDelete(products);
    const r: any = await svc.bulkDelete(SELLER, { ids: [oid(1), oid(2)] });
    expect(r.data.deleted.map((d: any) => d.from)).toEqual(['active', 'draft']);
    expect(productUpdate.mock.calls[0][0]).toEqual({ _id: { $in: [oid(1), oid(2)] }, sellerId: SELLER, isDelete: false });
    expect(productUpdate.mock.calls[0][1]).toEqual({ $set: { isDelete: true, status: 'inactive' } });
    expect(variantUpdate.mock.calls[0][1]).toEqual({ $set: { isDelete: true, isDefault: false } });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].action).toBe('products_bulk_deleted');
  });
  it('already-deleted products are skipped, not an error', async () => {
    const products = [product(1, { isDelete: true }), product(2)];
    const { svc, productUpdate } = withDelete(products);
    const r: any = await svc.bulkDelete(SELLER, { ids: [oid(1), oid(2)] });
    expect(r.data.skipped.map((x: any) => x.id)).toEqual([oid(1)]);
    expect(productUpdate.mock.calls[0][0]._id.$in).toEqual([oid(2)]);
  });
  it('a foreign or unknown id = 403 and nothing deleted', async () => {
    const products = [product(1), product(2, { sellerId: oid(777) })];
    const { svc, productUpdate, log } = withDelete(products);
    await expect(svc.bulkDelete(SELLER, { ids: [oid(1), oid(2)] })).rejects.toThrow(ForbiddenException);
    await expect(svc.bulkDelete(SELLER, { ids: [oid(1), oid(3)] })).rejects.toThrow(ForbiddenException);
    expect(productUpdate).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
  it('an inactive seller account cannot delete', async () => {
    const { svc, productUpdate } = withDelete([product(1)], true);
    await expect(svc.bulkDelete(SELLER, { ids: [oid(1)] })).rejects.toThrow(ForbiddenException);
    expect(productUpdate).not.toHaveBeenCalled();
  });
});
