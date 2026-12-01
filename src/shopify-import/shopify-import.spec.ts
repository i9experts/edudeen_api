/* eslint-disable prettier/prettier */
import { gidNumber, htmlToText, money, normalizeShopDomain, productFromGraphql, customerFromGraphql, orderFromGraphql, weightKg, type NormProduct } from './shopify-normalize';
import { customersFromCsv, detectShopifyCsv, ordersFromCsv, productsFromCsv } from './shopify-csv';
import { mapProduct, PLACEHOLDER_WEIGHT_KG, type MapContext } from './shopify-map';
import { ShopifyClient, ShopifyError, exchangeClientCredentials } from './shopify-client';
import { ShopifyImportService } from './shopify-import.service';

const PKR: MapContext = { currency: 'PKR', rate: 1, canPhysical: true, canDigital: true };
const product = (over: Partial<NormProduct> = {}): NormProduct => ({
  externalId: '1', handle: 'oxford-english-grammar', title: 'Oxford English Grammar Book', descriptionHtml: '<p>A complete grammar course for Class 6 to 8 students.</p>',
  vendor: 'Oxford', productType: 'Books', tags: ['grammar'], status: 'active', images: [], variantsTruncated: false, updatedAt: null,
  variants: [{ externalId: '11', title: 'Default Title', sku: 'OX-1', barcode: '978', price: 1250, compareAtPrice: 1500, inventoryQuantity: 7, inventoryPolicy: 'deny', requiresShipping: true, weightKg: 0.4, options: [{ name: 'Title', value: 'Default Title' }], imageUrl: '' }],
  ...over,
});

describe('normalizeShopDomain (only *.myshopify.com is ever contacted)', () => {
  it.each([
    ['mystore', 'mystore.myshopify.com'],
    ['MyStore.myshopify.com', 'mystore.myshopify.com'],
    ['https://mystore.myshopify.com/admin/products', 'mystore.myshopify.com'],
    ['https://admin.shopify.com/store/my-store/products', 'my-store.myshopify.com'],
  ])('%s → %s', (input, out) => expect(normalizeShopDomain(input)).toBe(out));
  it.each(['', 'evil.com', 'mystore.myshopify.com.evil.com', 'http://169.254.169.254', 'a b', 'mystore.com'])('rejects %p', (v) => expect(normalizeShopDomain(v)).toBeNull());
});

describe('small helpers', () => {
  it('reads money, weights and ids', () => {
    expect(money('1,250.50')).toBe(1250.5);
    expect(money('')).toBeNull();
    expect(weightKg(500, 'GRAMS')).toBe(0.5);
    expect(weightKg(1, 'POUNDS')).toBe(0.454);
    expect(weightKg(0, 'KILOGRAMS')).toBeNull();
    expect(gidNumber('gid://shopify/Product/9001')).toBe('9001');
  });
  it('turns HTML descriptions into readable text', () => {
    expect(htmlToText('<p>Strong &amp; light</p><ul><li>100 pages</li><li>A4</li></ul><script>x()</script>')).toBe('Strong & light\n\n• 100 pages\n• A4');
  });
});

describe('GraphQL nodes', () => {
  it('maps a product with media, variants and stock tracking', () => {
    const p = productFromGraphql({
      id: 'gid://shopify/Product/5', handle: 'pen', title: 'Pen', descriptionHtml: '', vendor: 'Dollar', productType: 'Stationery', tags: ['blue', 'blue', 'pen'], status: 'ACTIVE',
      media: { nodes: [{ image: { url: 'https://cdn.shopify.com/a.jpg', altText: 'A' } }, {}] },
      variants: { pageInfo: { hasNextPage: true }, nodes: [{ id: 'gid://shopify/ProductVariant/6', price: '50.00', compareAtPrice: null, inventoryQuantity: 3, inventoryPolicy: 'DENY', selectedOptions: [{ name: 'Colour', value: 'Blue' }], inventoryItem: { tracked: false, requiresShipping: true, measurement: { weight: { value: 20, unit: 'GRAMS' } } } }] },
    });
    expect(p).toMatchObject({ externalId: '5', status: 'active', tags: ['blue', 'pen'], images: [{ url: 'https://cdn.shopify.com/a.jpg', alt: 'A' }], variantsTruncated: true });
    expect(p.variants[0]).toMatchObject({ externalId: '6', price: 50, inventoryQuantity: null, weightKg: 0.02, options: [{ name: 'Colour', value: 'Blue' }] });
  });
  it('maps customers (marketing consent) and orders (money in shop currency, line items)', () => {
    const c = customerFromGraphql({ id: 'gid://shopify/Customer/9', firstName: 'Ali', lastName: 'Raza', numberOfOrders: '4', defaultEmailAddress: { emailAddress: 'Ali@X.pk', marketingState: 'SUBSCRIBED' }, defaultPhoneNumber: null, amountSpent: { amount: '9000.0', currencyCode: 'PKR' }, addresses: [{ city: 'Lahore', country: 'Pakistan' }] });
    expect(c).toMatchObject({ externalId: '9', email: 'ali@x.pk', acceptsEmailMarketing: true, acceptsSmsMarketing: false, ordersCount: 4, totalSpent: 9000, addresses: [{ city: 'Lahore' }] });
    const o = orderFromGraphql({ id: 'gid://shopify/Order/77', name: '#1001', displayFinancialStatus: 'PAID', currencyCode: 'PKR', customer: { id: 'gid://shopify/Customer/9' }, totalPriceSet: { shopMoney: { amount: '2700.00' } }, lineItems: { nodes: [{ title: 'Pen', quantity: 2, originalUnitPriceSet: { shopMoney: { amount: '50' } }, variant: { id: 'gid://shopify/ProductVariant/6' } }] } });
    expect(o).toMatchObject({ externalId: '77', name: '#1001', financialStatus: 'paid', total: 2700, customerExternalId: '9' });
    expect(o.lineItems[0]).toMatchObject({ quantity: 2, unitPrice: 50, total: 100, variantExternalId: '6' });
  });
});

const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n'));

describe('Shopify CSV exports', () => {
  const head = ['Handle', 'Title', 'Body (HTML)', 'Vendor', 'Type', 'Tags', 'Published', 'Option1 Name', 'Option1 Value', 'Variant SKU', 'Variant Grams', 'Variant Inventory Tracker', 'Variant Inventory Qty', 'Variant Inventory Policy', 'Variant Price', 'Variant Compare At Price', 'Variant Requires Shipping', 'Variant Barcode', 'Image Src', 'Image Alt Text', 'Variant Image', 'Status'];
  const products = csv([
    head,
    ['notebook', 'A4 Ruled Notebook', '<p>200 pages</p>', 'Paper Co', 'Notebooks', 'school, a4', 'true', 'Size', 'Small', 'NB-S', '300', 'shopify', '12', 'deny', '250.00', '300.00', 'true', '111', 'https://cdn.shopify.com/n1.jpg', 'front', '', 'active'],
    ['notebook', '', '', '', '', '', '', '', 'Large', 'NB-L', '500', 'shopify', '0', 'continue', '400.00', '', 'true', '', 'https://cdn.shopify.com/n2.jpg', '', '', ''],
    ['ebook', 'Maths Worksheets Pack', 'Printable', '', '', '', 'false', 'Title', 'Default Title', '', '0', '', '', 'deny', '199', '', 'false', '', '', '', '', ''],
  ]);

  it('detects which export a file is', () => {
    expect(detectShopifyCsv(products)).toBe('products');
    expect(detectShopifyCsv(csv([['First Name', 'Last Name', 'Email'], ['a', 'b', 'c']]))).toBe('customers');
    expect(detectShopifyCsv(csv([['Name', 'Email', 'Financial Status', 'Lineitem name'], ['#1', '', '', '']]))).toBe('orders');
    expect(() => detectShopifyCsv(csv([['foo'], ['bar']]))).toThrow(/not a Shopify/);
  });

  it('groups product rows by handle: variants carry the first row\'s option names; images collected', () => {
    const ps = productsFromCsv(products);
    expect(ps).toHaveLength(2);
    const nb = ps[0];
    expect(nb).toMatchObject({ externalId: 'handle:notebook', title: 'A4 Ruled Notebook', tags: ['school', 'a4'], status: 'active' });
    expect(nb.images.map((i) => i.url)).toEqual(['https://cdn.shopify.com/n1.jpg', 'https://cdn.shopify.com/n2.jpg']);
    expect(nb.variants).toHaveLength(2);
    expect(nb.variants[1]).toMatchObject({ options: [{ name: 'Size', value: 'Large' }], price: 400, weightKg: 0.5, inventoryQuantity: 0, inventoryPolicy: 'continue' });
    expect(ps[1]).toMatchObject({ status: 'draft' });
    expect(ps[1].variants[0]).toMatchObject({ options: [], requiresShipping: false, inventoryQuantity: null });
  });

  it('reads customers (old and new column names) and multi-row orders', () => {
    const cs = customersFromCsv(csv([
      ['Customer ID', 'First Name', 'Last Name', 'Email', 'Accepts Email Marketing', 'Default Address City', 'Default Address Country Code', 'Phone', 'Total Spent', 'Total Orders', 'Tags'],
      ['42', 'Sara', 'Khan', 'SARA@EXAMPLE.PK', 'yes', 'Karachi', 'PK', '+923001234567', '5,400.00', '3', 'vip'],
    ]));
    expect(cs[0]).toMatchObject({ externalId: '42', email: 'sara@example.pk', acceptsEmailMarketing: true, totalSpent: 5400, ordersCount: 3, addresses: [{ city: 'Karachi', country: 'PK' }] });
    const os = ordersFromCsv(csv([
      ['Name', 'Email', 'Financial Status', 'Currency', 'Subtotal', 'Shipping', 'Total', 'Created at', 'Lineitem quantity', 'Lineitem name', 'Lineitem price', 'Lineitem sku', 'Id', 'Cancelled at'],
      ['#1001', 'sara@example.pk', 'paid', 'PKR', '900', '200', '1100', '2025-03-05 14:22:10 +0500', '2', 'A4 Ruled Notebook - Small', '250', 'NB-S', '5551', ''],
      ['#1001', '', '', '', '', '', '', '', '1', 'Pen', '400', '', '', ''],
    ]));
    expect(os).toHaveLength(1);
    expect(os[0]).toMatchObject({ externalId: '5551', name: '#1001', total: 1100, currency: 'PKR', createdAt: '2025-03-05T09:22:10.000Z' });
    expect(os[0].lineItems).toHaveLength(2);
  });
});

describe('mapProduct (Edudeen rules met instead of failing the product)', () => {
  it('a normal product: draft, variant with stock, weight, SKU; Default Title option dropped', () => {
    const m = mapProduct(product(), PKR);
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    expect(m.type).toBe('physical');
    expect(m.body).toMatchObject({ name: 'Oxford English Grammar Book', status: 'draft' });
    expect(m.body.variants[0]).toMatchObject({ price: 1250, compareAtPrice: 1500, stock: 7, shippingWeight: '0.4 kg', sku: 'OX-1', options: [], isDefault: true });
    expect(m.notes).toEqual([]);
  });
  it('lengthens a short title and description, and says so', () => {
    const m = mapProduct(product({ title: 'Pen', descriptionHtml: '', vendor: 'Dollar', productType: 'Stationery' }), PKR);
    if (!m.ok) throw new Error('expected ok');
    expect(m.body.name).toBe('Pen - Dollar Stationery');
    expect(m.body.description.length).toBeGreaterThanOrEqual(20);
    expect(m.notes.join(' ')).toMatch(/too short/);
    expect(m.notes.join(' ')).toMatch(/No description/);
  });
  it('PKR: rounds to whole rupees; drops a compare-at that is not above the price; converts other currencies', () => {
    const m = mapProduct(product({ variants: [{ ...product().variants[0], price: 99.5, compareAtPrice: 99.5 }] }), PKR);
    if (!m.ok) throw new Error('expected ok');
    expect(m.body.variants[0].price).toBe(100);
    expect(m.body.variants[0].compareAtPrice).toBeUndefined();
    const usd = mapProduct(product(), { ...PKR, rate: 0.0036, currency: 'USD' });
    if (!usd.ok) throw new Error('expected ok');
    expect(usd.body.variants[0].price).toBe(4.5);
    expect(usd.notes.join(' ')).toMatch(/converted/);
  });
  it('placeholder weight, unlimited stock when untracked / continue selling', () => {
    const v = product().variants[0];
    const m = mapProduct(product({ variants: [{ ...v, weightKg: null, inventoryQuantity: null, options: [{ name: 'Size', value: 'A' }] }, { ...v, externalId: '12', options: [{ name: 'Size', value: 'B' }], inventoryPolicy: 'continue' }] }), PKR);
    if (!m.ok) throw new Error('expected ok');
    expect(m.body.variants[0]).toMatchObject({ unlimitedStock: true, shippingWeight: `${PLACEHOLDER_WEIGHT_KG} kg` });
    expect(m.body.variants[1]).toMatchObject({ unlimitedStock: true });
    expect(m.notes.join(' ')).toMatch(/shipping weight/);
  });
  it('not shipped → digital (one price, file reminder); refused when the store cannot sell it', () => {
    const v = { ...product().variants[0], requiresShipping: false };
    const d = mapProduct(product({ variants: [v] }), PKR);
    if (!d.ok) throw new Error('expected ok');
    expect(d.type).toBe('digital');
    expect(d.body).toMatchObject({ price: 1250, compareAtPrice: 1500 });
    expect(d.notes.join(' ')).toMatch(/upload the download file/);
    const no = mapProduct(product({ variants: [v] }), { ...PKR, canDigital: false });
    expect(no.ok).toBe(false);
  });
  it('fails clearly when variants use different option names', () => {
    const v = product().variants[0];
    const m = mapProduct(product({ variants: [{ ...v, options: [{ name: 'Size', value: 'S' }] }, { ...v, externalId: '2', options: [{ name: 'Colour', value: 'Red' }] }] }), PKR);
    expect(m.ok).toBe(false);
  });
});

const res = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  status, ok: status >= 200 && status < 300, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  json: async () => body, text: async () => JSON.stringify(body), statusText: '',
}) as unknown as Response;

describe('ShopifyClient', () => {
  it('waits and retries when Shopify throttles, then returns data', async () => {
    const fetchFn = jest.fn()
      .mockResolvedValueOnce(res(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 101, throttleStatus: { currentlyAvailable: 100, restoreRate: 1000 } } } }))
      .mockResolvedValueOnce(res(200, { data: { shop: { name: 'S' } } }));
    const c = new ShopifyClient('s.myshopify.com', 't', null, fetchFn as any);
    await expect(c.graphql('q')).resolves.toEqual({ shop: { name: 'S' } });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(String(fetchFn.mock.calls[0][0])).toMatch(/^https:\/\/s\.myshopify\.com\/admin\/api\/[\d-]+\/graphql\.json$/);
  });
  it('renews an expired token once', async () => {
    const fetchFn = jest.fn().mockResolvedValueOnce(res(401, {})).mockResolvedValueOnce(res(200, { data: { ok: 1 } }));
    const refresh = jest.fn(async () => 'new');
    await expect(new ShopifyClient('s.myshopify.com', 'old', refresh, fetchFn as any).graphql('q')).resolves.toEqual({ ok: 1 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[1][1].headers['X-Shopify-Access-Token']).toBe('new');
  });
  it('explains missing protected customer data access', async () => {
    const fetchFn = jest.fn().mockResolvedValue(res(200, { errors: [{ message: 'This app is not approved to access the Customer object.' }] }));
    await expect(new ShopifyClient('s.myshopify.com', 't', null, fetchFn as any).graphql('q')).rejects.toThrow(/Protected customer data/);
  });
  it('client credentials: token + expiry; a store from another organization gets a plain explanation', async () => {
    const ok = jest.fn().mockResolvedValue(res(200, { access_token: 'tok', scope: 'read_products,read_orders', expires_in: 86399 }));
    const t = await exchangeClientCredentials('s.myshopify.com', 'id', 'secret', ok as any);
    expect(t).toMatchObject({ accessToken: 'tok', scopes: ['read_products', 'read_orders'] });
    expect(t.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 86_000_000);
    expect(String(ok.mock.calls[0][1].body)).toBe('grant_type=client_credentials&client_id=id&client_secret=secret');
    const bad = jest.fn().mockResolvedValue(res(400, { error: 'shop_not_permitted' }));
    await expect(exchangeClientCredentials('s.myshopify.com', 'id', 'x', bad as any)).rejects.toThrow(ShopifyError);
    await expect(exchangeClientCredentials('s.myshopify.com', 'id', 'x', bad as any)).rejects.toThrow(/same organization/);
  });
});

// ── A whole CSV import run against in-memory collections ────────────────────

function matches(doc: any, filter: any): boolean {
  return Object.entries(filter ?? {}).every(([k, cond]: [string, any]) => {
    if (k === '$or') return (cond as any[]).some((f) => matches(doc, f));
    const v = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond) return cond.$in.map(String).includes(String(v));
      if ('$ne' in cond) return v !== cond.$ne;
      if ('$gt' in cond) return v > cond.$gt;
      return false;
    }
    return String(v) === String(cond);
  });
}
function fakeModel(rows: any[] = []) {
  let n = 0;
  const chain = (val: any) => { const c: any = { select: () => c, sort: () => c, skip: () => c, limit: () => c, lean: async () => val }; return c; };
  return {
    rows,
    findOne: jest.fn((f: any) => chain(rows.find((r) => matches(r, f)) ?? null)),
    findById: jest.fn((id: any) => chain(rows.find((r) => String(r._id) === String(id)) ?? null)),
    find: jest.fn((f: any) => chain(rows.filter((r) => matches(r, f)))),
    countDocuments: jest.fn(async (f: any) => rows.filter((r) => matches(r, f)).length),
    create: jest.fn(async (doc: any) => { const d = { _id: `id${++n}`, createdAt: new Date(), updatedAt: new Date(), ...doc }; rows.push(d); return { ...d, toObject: () => d }; }),
    updateOne: jest.fn(async (f: any, u: any, o: any = {}) => {
      let r = rows.find((x) => matches(x, f));
      if (!r && o.upsert) { r = { _id: `id${++n}`, ...Object.fromEntries(Object.entries(f).filter(([k]) => !k.startsWith('$'))) }; rows.push(r); }
      if (!r) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(u.$set ?? {})) {
        if (k.includes('.')) { const [a, b] = k.split('.'); r[a] = { ...(r[a] ?? {}), [b]: v }; } else r[k] = v;
      }
      for (const [k, v] of Object.entries(u.$max ?? {})) if (r[k] === undefined || r[k] === null || (v as any) > r[k]) r[k] = v;
      r.updatedAt = new Date();
      return { modifiedCount: 1 };
    }),
    bulkWrite: jest.fn(async (ops: any[]) => {
      let modifiedCount = 0;
      for (const op of ops) {
        if (op.insertOne) rows.push({ _id: `id${++n}`, createdAt: new Date(), updatedAt: new Date(), ...op.insertOne.document });
        else if (op.updateOne) {
          const r = rows.find((x) => matches(x, op.updateOne.filter));
          if (!r) continue;
          const before = JSON.stringify(r);
          Object.assign(r, op.updateOne.update.$set ?? {});
          for (const [k, v] of Object.entries(op.updateOne.update.$max ?? {})) if (r[k] === undefined || r[k] === null || (v as any) > r[k]) r[k] = v;
          if (JSON.stringify(r) !== before) { modifiedCount++; r.updatedAt = new Date(); }
        }
      }
      return { modifiedCount };
    }),
  };
}

describe('ShopifyImportService: a CSV import end to end', () => {
  const STORE = '64b000000000000000000001';
  async function setup() {
    const store = { _id: STORE, sellerId: 'seller1', name: 'Paper Co', baseCurrency: 'PKR', productTypes: ['physical_products', 'digital_downloads'], status: 'active', isDelete: false };
    const productRows: any[] = [];
    const variantRows: any[] = [];
    const products = {
      addPhysicalProduct: jest.fn(async (_s: string, body: any) => {
        const p = { _id: `p${productRows.length + 1}`, storeId: body.storeId, name: body.name, updatedAt: new Date(), isDelete: false };
        productRows.push(p);
        const variants = body.variants.map((v: any, i: number) => { const d = { _id: `${p._id}v${i}`, productId: p._id, sku: v.sku ?? '', updatedAt: new Date() }; variantRows.push(d); return d; });
        return { data: { product: p, variants, warnings: [] } };
      }),
      addDigitalProduct: jest.fn(async (_s: string, body: any) => {
        const p = { _id: `p${productRows.length + 1}`, storeId: body.storeId, name: body.name, updatedAt: new Date(), isDelete: false };
        productRows.push(p);
        const dv = { _id: `${p._id}v0`, productId: p._id, sku: '', updatedAt: new Date() };
        variantRows.push(dv);
        return { data: { product: p, defaultVariant: dv, warnings: [] } };
      }),
    };
    const models = { conn: fakeModel(), job: fakeModel(), link: fakeModel(), contact: fakeModel(), order: fakeModel() };
    const repos: any = {
      storeModel: fakeModel([store]), productModel: fakeModel(productRows), productVariantModel: fakeModel(variantRows), userModel: fakeModel([{ _id: 'u1', email: 'sara@example.pk' }]),
    };
    const svc = new ShopifyImportService(models.conn as any, models.job as any, models.link as any, models.contact as any, models.order as any,
      { repositories: repos } as any, products as any, { convert: jest.fn() } as any, { log: jest.fn(async () => undefined) } as any, undefined);
    // No real image storage in tests: "copy" the image to a predictable URL.
    (svc as any).rehost = jest.fn(async (url: string) => url.replace('cdn.shopify.com', 'res.cloudinary.com/edudeen'));
    return { svc, models, products, productRows, variantRows };
  }
  const waitDone = async (models: any) => {
    for (let i = 0; i < 200; i++) {
      const j = models.job.rows[0];
      if (j && ['done', 'failed', 'cancelled'].includes(j.status)) return j;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('job did not finish');
  };
  const head = ['Handle', 'Title', 'Body (HTML)', 'Vendor', 'Type', 'Option1 Name', 'Option1 Value', 'Variant SKU', 'Variant Grams', 'Variant Inventory Tracker', 'Variant Inventory Qty', 'Variant Price', 'Variant Requires Shipping', 'Image Src', 'Status'];
  const files = () => [
    { buffer: csv([head, ['notebook', 'A4 Ruled Notebook', '<p>200 ruled pages, stitched binding.</p>', 'Paper Co', 'Notebooks', 'Size', 'Small', 'NB-S', '300', 'shopify', '12', '250', 'true', 'https://cdn.shopify.com/n1.jpg', 'active'], ['notebook', '', '', '', '', '', 'Large', 'NB-L', '500', 'shopify', '4', '400', 'true', '', '']]) },
    { buffer: csv([['Customer ID', 'First Name', 'Last Name', 'Email', 'Accepts Email Marketing', 'Total Spent', 'Total Orders'], ['42', 'Sara', 'Khan', 'sara@example.pk', 'yes', '1100', '1']]) },
    { buffer: csv([['Name', 'Email', 'Financial Status', 'Currency', 'Total', 'Created at', 'Lineitem quantity', 'Lineitem name', 'Lineitem price', 'Lineitem sku', 'Id'], ['#1001', 'sara@example.pk', 'paid', 'PKR', '1100', '2025-03-05 14:22:10 +0500', '2', 'A4 Ruled Notebook - Small', '250', 'NB-S', '5551']]) },
  ];

  it('creates draft products with copied photos, contacts (no accounts) and read-only orders linked to both', async () => {
    const { svc, models, products, variantRows } = await setup();
    await svc.startCsvImport('seller1', STORE, files(), 'PKR');
    const job = await waitDone(models);
    expect(job.status).toBe('done');
    expect(job.counts).toMatchObject({ products: { created: 1 }, customers: { created: 1 }, orders: { created: 1 } });

    const body = products.addPhysicalProduct.mock.calls[0][1];
    expect(body).toMatchObject({ status: 'draft', storeId: STORE, images: ['https://res.cloudinary.com/edudeen/n1.jpg'] });
    expect(body.variants.map((v: any) => [v.sku, v.stock, v.shippingWeight])).toEqual([['NB-S', 12, '0.3 kg'], ['NB-L', 4, '0.5 kg']]);
    expect(models.link.rows.filter((l: any) => l.entity === 'variant')).toHaveLength(2);

    const contact = models.contact.rows[0];
    expect(contact).toMatchObject({ name: 'Sara Khan', email: 'sara@example.pk', acceptsEmailMarketing: true });
    const order = models.order.rows[0];
    expect(order).toMatchObject({ orderNumber: '#1001', contactId: String(contact._id), total: 1100 });
    expect(order.lineItems[0].productId).toBe(variantRows[0].productId); // matched by SKU
    expect(contact.lastOrderAt).toEqual(new Date('2025-03-05T09:22:10.000Z'));

    const list = await svc.listContacts('seller1', STORE, {});
    expect(list.data.contacts[0]).toMatchObject({ name: 'Sara Khan', onEdudeen: true });
  });

  it('a second import of the same files changes nothing and creates no duplicates', async () => {
    const { svc, models, products } = await setup();
    await svc.startCsvImport('seller1', STORE, files(), 'PKR');
    await waitDone(models);
    models.job.rows.length = 0;
    await svc.startCsvImport('seller1', STORE, files(), 'PKR');
    const job = await waitDone(models);
    expect(job.counts.products).toMatchObject({ unchanged: 1, created: 0 });
    expect(products.addPhysicalProduct).toHaveBeenCalledTimes(1);
    expect(models.contact.rows).toHaveLength(1);
    expect(models.order.rows).toHaveLength(1);
  });

  it('a product deleted on Edudeen is not brought back', async () => {
    const { svc, models, productRows, products } = await setup();
    await svc.startCsvImport('seller1', STORE, [files()[0]], 'PKR');
    await waitDone(models);
    productRows[0].isDelete = true;
    models.link.rows.find((l: any) => l.entity === 'product').hash = 'changed on shopify';
    models.job.rows.length = 0;
    await svc.startCsvImport('seller1', STORE, [files()[0]], 'PKR');
    const job = await waitDone(models);
    expect(job.counts.products).toMatchObject({ skipped: 1 });
    expect(products.addPhysicalProduct).toHaveBeenCalledTimes(1);
  });

  it('refuses a second import while one is running, and another seller\'s store', async () => {
    const { svc, models } = await setup();
    models.job.rows.push({ _id: 'j0', storeId: STORE, status: 'running', heartbeatAt: new Date() });
    await expect(svc.startCsvImport('seller1', STORE, files(), 'PKR')).rejects.toThrow(/already running/);
    await expect(svc.status('someone-else', STORE)).rejects.toThrow(/Store not found/);
  });
});
