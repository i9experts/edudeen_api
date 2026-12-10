import { ProductsService } from './products.service';

function makeSvc(created: any[] = []) {
  const svc: any = Object.create(ProductsService.prototype);
  svc.entitlementsService = { assertCanCreateProduct: jest.fn() };
  svc.marketingService = { resolveProductCampaignIds: jest.fn().mockResolvedValue([]) };
  svc.resolveSubCategoryId = jest.fn().mockResolvedValue(null);
  svc.categoryRulesFor = jest.fn().mockResolvedValue({ allowedProductTypes: [], requiresListingReview: false, ruleFrom: null });
  svc.databaseService = {
    repositories: {
      sellerModel: { findOne: jest.fn().mockResolvedValue({ _id: 's1' }) },
      storeModel: {
        findOne: jest.fn().mockResolvedValue({
          _id: 'st1', status: 'active', productTypes: ['physical_products'], categoryId: 'c1', baseCurrency: 'PKR',
        }),
      },
      productModel: {
        findOne: jest.fn().mockResolvedValue(null),
        exists: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async (d: any) => ({ _id: { toString: () => 'p1' }, ...d })),
      },
      productVariantModel: {
        create: jest.fn().mockImplementation(async (d: any) => { created.push(d); return { _id: 'v' + created.length, ...d }; }),
      },
    },
  };
  return svc;
}

const body = (variant: any, extra: any = {}) => ({
  storeId: 'st1', name: 'Wooden Abacus counting frame', description: 'A wooden counting frame for learning numbers',
  variants: [{ price: 1234, compareAtPrice: 1500, stock: 3, shippingWeight: '600 g', options: [], ...variant }], ...extra,
});

// Regression: the seller UI caches `data.defaultVariant` from the create response to open the edit form.
// The physical create response used to omit it, so the form had no variant (price 0 / crash).
describe('ProductsService.addPhysicalProduct response', () => {
  it('returns the real default variant with the price the seller entered', async () => {
    const created: any[] = [];
    const res = await makeSvc(created).addPhysicalProduct('s1', body({}));
    expect(res.data.defaultVariant).toBeTruthy();
    expect(res.data.defaultVariant.price).toBe(1234);
    expect(res.data.defaultVariant.isDefault).toBe(true);
    expect(res.data.variants).toHaveLength(1);
    expect(created[0].shippingWeight).toBe('0.6 kg'); // normalized to kilograms
  });
});

describe('ProductsService.addPhysicalProduct category settings', () => {
  it('refuses a physical product in a category that only takes courses, before writing anything', async () => {
    const svc = makeSvc();
    svc.categoryRulesFor = jest.fn().mockResolvedValue({ allowedProductTypes: ['course'], requiresListingReview: false, ruleFrom: 'Courses & Tutoring' });
    await expect(svc.addPhysicalProduct('s1', body({}))).rejects.toThrow(/Courses & Tutoring" does not take physical products/);
    expect(svc.databaseService.repositories.productModel.create).not.toHaveBeenCalled();
  });
  it('holds a first publish for review when the category requires it', async () => {
    const created: any[] = [];
    const svc = makeSvc(created);
    svc.categoryRulesFor = jest.fn().mockResolvedValue({ allowedProductTypes: [], requiresListingReview: true, ruleFrom: null });
    svc.paidPlanSkipsReview = jest.fn().mockResolvedValue(true);
    await svc.addPhysicalProduct('s1', body({}, { status: 'active', coverStyle: 'flat', images: ['https://img.example/a.jpg'] }));
    expect(svc.databaseService.repositories.productModel.create.mock.calls[0][0].status).toBe('pending_review');
  });
});

describe('ProductsService.addPhysicalProduct validation', () => {
  const reject = async (variant: any, extra: any, re: RegExp) => {
    const svc = makeSvc();
    await expect(svc.addPhysicalProduct('s1', body(variant, extra))).rejects.toThrow(re);
    expect(svc.databaseService.repositories.productModel.create).not.toHaveBeenCalled();
  };
  it('rejects a missing or blank shipping weight', async () => {
    await reject({ shippingWeight: undefined }, {}, /Shipping weight is required/);
    await reject({ shippingWeight: '  ' }, {}, /Shipping weight is required/);
  });
  it('rejects a weight that is not a number, zero, or over 50 kg', async () => {
    await reject({ shippingWeight: 'abc' }, {}, /must be a number/);
    await reject({ shippingWeight: '0 kg' }, {}, /Minimum weight is 1 g/);
    await reject({ shippingWeight: '0.4 g' }, {}, /Minimum weight is 1 g/);
    await reject({ shippingWeight: '-5 kg' }, {}, /can't be negative/);
    await reject({ shippingWeight: '51 kg' }, {}, /more than 50 kg/);
    await reject({ shippingWeight: '60000 g' }, {}, /more than 50 kg/);
    await makeSvc().addPhysicalProduct('s1', body({ shippingWeight: '1 g' }));
    const created: any[] = []; await makeSvc(created).addPhysicalProduct('s1', body({ shippingWeight: '500g' })); expect(created[0].shippingWeight).toBe('0.5 kg');
  });
  it('rejects bad stock: negative, decimal, huge', async () => {
    await reject({ stock: -1 }, {}, /Stock can't be negative/);
    await reject({ stock: 2.5 }, {}, /whole number/);
    await reject({ stock: 100001 }, {}, /more than 100,000/);
  });
  it('accepts unlimited stock without a quantity, and stock 0', async () => {
    const created: any[] = [];
    await makeSvc(created).addPhysicalProduct('s1', body({ stock: undefined, unlimitedStock: true }));
    await makeSvc(created).addPhysicalProduct('s1', body({ stock: 0 }));
    expect(created).toHaveLength(2);
  });
  it('rejects a short description, compare-at <= price, PKR decimals', async () => {
    await reject({}, { description: 'Too short' }, /at least 20 characters/);
    await reject({ compareAtPrice: 1234 }, {}, /Compare-at must be higher than price/);
    await reject({ price: 450.75, compareAtPrice: null }, {}, /whole rupees/);
  });
});

describe('contact info in the listing text', () => {
  it('is saved but held for review (never rejected) with the matched text', async () => {
    const svc = makeSvc();
    const res = await svc.addPhysicalProduct('s1', body({}, { status: 'active', coverStyle: 'book', images: ['https://img.test/a.jpg', 'https://img.test/b.jpg'], description: 'A wooden counting frame. Order on WhatsApp 0300-1234567' }));
    const saved = svc.databaseService.repositories.productModel.create.mock.calls[0][0];
    expect(saved.status).toBe('pending_review');
    expect(saved.flags).toEqual(['contact_info']);
    expect(saved.contactMatches.join(' ')).toContain('0300-1234567');
    expect(res.message).toMatch(/contact details/);
    expect(res.data.contactFlag).toBeTruthy();
  });
  it('a clean listing is untouched, a short title is saved with a warning and an empty one is refused', async () => {
    const svc = makeSvc();
    await svc.addPhysicalProduct('s1', body({}, { status: 'active', coverStyle: 'book', images: ['https://img.test/a.jpg', 'https://img.test/b.jpg'] }));
    expect(svc.databaseService.repositories.productModel.create.mock.calls[0][0].flags).toEqual([]);
    // Publishing without any photo is refused; a draft without one is fine.
    await expect(makeSvc().addPhysicalProduct('s1', body({}, { status: 'active', coverStyle: 'book' }))).rejects.toThrow(/at least 1 photo/);
    await makeSvc().addPhysicalProduct('s1', body({}, { status: 'draft' }));
    // Short titles are allowed since 50760d4: saved, with a quality warning (15-character advice).
    const short: any = await makeSvc().addPhysicalProduct('s1', body({}, { name: 'Abacus' }));
    expect(short.data.warnings.join(' ')).toMatch(/Short title/);
    await expect(makeSvc().addPhysicalProduct('s1', body({}, { name: '   ' }))).rejects.toThrow(/title/i);
  });
  it('capitalises the title and builds the slug from the full title', async () => {
    const svc = makeSvc();
    await svc.addPhysicalProduct('s1', body({}, { name: 'wooden abacus counting frame for class 1' }));
    const saved = svc.databaseService.repositories.productModel.create.mock.calls[0][0];
    expect(saved.name).toBe('Wooden abacus counting frame for class 1');
    expect(saved.slug).toBe('wooden-abacus-counting-frame-for-class-1');
  });
});