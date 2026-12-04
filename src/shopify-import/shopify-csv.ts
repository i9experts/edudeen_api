/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { parseCsv } from '../products/product-import.util';
import { money, splitTags, type NormAddress, type NormCustomer, type NormOrder, type NormProduct, type NormVariant } from './shopify-normalize';

/**
 * Shopify's own CSV exports (Products / Customers / Orders → Export) read into the same plain shape as the API.
 * Products have no ids in the export, so they are keyed by their handle ("handle:<handle>"); the API import later
 * re-keys them by handle, so a CSV import followed by a store connection never creates duplicates.
 */

export type ShopifyCsvKind = 'products' | 'customers' | 'orders';
export const SHOPIFY_CSV_MAX_BYTES = 25 * 1024 * 1024;

interface Table { header: string[]; rows: Record<string, string>[] }

function table(buffer: Buffer): Table {
  if (!buffer?.length) throw new BadRequestException('The file is empty');
  if (buffer.length > SHOPIFY_CSV_MAX_BYTES) throw new BadRequestException('The file is larger than 25 MB. Export fewer items at a time.');
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const grid = parseCsv(text).filter((r) => r.some((c) => c.trim() !== ''));
  if (grid.length < 2) throw new BadRequestException('The file has no rows');
  const header = grid[0].map((h) => h.trim());
  return { header, rows: grid.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()]))) };
}

/** First non-empty value among several header spellings (Shopify renamed some columns over the years). */
const pick = (row: Record<string, string>, ...keys: string[]): string => {
  for (const k of keys) if (row[k]) return row[k];
  return '';
};
const yes = (v: string) => /^(true|yes|subscribed|1)$/i.test(v.trim());

/** Which export is this? Lets the seller drop any of the three files in any order. */
export function detectShopifyCsv(buffer: Buffer): ShopifyCsvKind {
  const head = buffer.toString('utf8', 0, Math.min(buffer.length, 4096)).replace(/^\uFEFF/, '').split(/\r?\n/)[0] ?? '';
  if (/\bHandle\b/.test(head) && /Variant Price|Title/.test(head)) return 'products';
  if (/Lineitem name|Financial Status/.test(head)) return 'orders';
  if (/First Name/.test(head) && /Email/.test(head)) return 'customers';
  throw new BadRequestException('This is not a Shopify Products, Customers or Orders export. In Shopify use Export and choose "CSV for Excel, Numbers, or other spreadsheet programs".');
}

export function productsFromCsv(buffer: Buffer): NormProduct[] {
  const { header, rows } = table(buffer);
  if (!header.includes('Handle')) throw new BadRequestException('Products export: the "Handle" column is missing');
  const out = new Map<string, NormProduct>();
  for (const r of rows) {
    const handle = r['Handle'];
    if (!handle) continue;
    let p = out.get(handle);
    if (!p) {
      p = {
        externalId: `handle:${handle}`, handle, title: '', descriptionHtml: '', vendor: '', productType: '', tags: [],
        status: 'active', images: [], variants: [], variantsTruncated: false, updatedAt: null,
      };
      out.set(handle, p);
    }
    // The first row of a handle carries the product; later rows add variants and images.
    if (r['Title'] && !p.title) {
      p.title = r['Title'];
      p.descriptionHtml = pick(r, 'Body (HTML)', 'Body HTML');
      p.vendor = r['Vendor'] ?? '';
      p.productType = pick(r, 'Type', 'Product Type');
      p.tags = splitTags(r['Tags']);
      const st = (r['Status'] ?? '').toLowerCase();
      if (st) p.status = st;
      else if (/^false$/i.test(r['Published'] ?? '')) p.status = 'draft';
    }
    const img = r['Image Src'];
    if (img && !p.images.some((i) => i.url === img)) p.images.push({ url: img, alt: r['Image Alt Text'] ?? '' });

    const isVariant = r['Variant Price'] !== undefined && r['Variant Price'] !== '' || !!r['Variant SKU'] || !!r['Option1 Value'];
    if (!isVariant) continue;
    const options: { name: string; value: string }[] = [];
    for (const i of [1, 2, 3]) {
      const value = r[`Option${i} Value`];
      // A product's option names sit on its first variant row only.
      const name = r[`Option${i} Name`] || (p.variants[0]?.options[i - 1]?.name ?? '');
      if (value && !(name === 'Title' && value === 'Default Title')) options.push({ name: name || `Option ${i}`, value });
    }
    const grams = money(r['Variant Grams']);
    const qty = r['Variant Inventory Qty'];
    const tracked = (r['Variant Inventory Tracker'] ?? '').toLowerCase() === 'shopify';
    const v: NormVariant = {
      externalId: `handle:${handle}:${options.map((o) => o.value).join('/') || r['Variant SKU'] || p.variants.length + 1}`,
      title: options.map((o) => o.value).join(' / '),
      sku: r['Variant SKU'] ?? '', barcode: r['Variant Barcode'] ?? '',
      price: money(r['Variant Price']), compareAtPrice: money(r['Variant Compare At Price']),
      inventoryQuantity: tracked && qty !== undefined && qty !== '' && Number.isFinite(Number(qty)) ? Number(qty) : (tracked ? 0 : null),
      inventoryPolicy: (r['Variant Inventory Policy'] ?? '').toLowerCase() === 'continue' ? 'continue' : 'deny',
      requiresShipping: !/^false$/i.test(r['Variant Requires Shipping'] ?? ''),
      weightKg: grams !== null && grams > 0 ? Math.round(grams) / 1000 : null,
      options, imageUrl: r['Variant Image'] ?? '',
    };
    p.variants.push(v);
  }
  return [...out.values()].filter((p) => p.title);
}

const csvAddress = (r: Record<string, string>, prefix: 'Default Address' | 'Shipping'): NormAddress | null => {
  const a: NormAddress = prefix === 'Shipping'
    ? {
        name: r['Shipping Name'] ?? '', company: r['Shipping Company'] ?? '', address1: pick(r, 'Shipping Address1', 'Shipping Street'),
        address2: r['Shipping Address2'] ?? '', city: r['Shipping City'] ?? '', province: pick(r, 'Shipping Province Name', 'Shipping Province'),
        country: r['Shipping Country'] ?? '', zip: r['Shipping Zip'] ?? '', phone: r['Shipping Phone'] ?? '',
      }
    : {
        name: [r['First Name'], r['Last Name']].filter(Boolean).join(' '), company: pick(r, 'Default Address Company', 'Company'),
        address1: pick(r, 'Default Address Address1', 'Address1'), address2: pick(r, 'Default Address Address2', 'Address2'),
        city: pick(r, 'Default Address City', 'City'), province: pick(r, 'Default Address Province Code', 'Province Code', 'Province'),
        country: pick(r, 'Default Address Country Code', 'Country Code', 'Country'), zip: pick(r, 'Default Address Zip', 'Zip'),
        phone: pick(r, 'Default Address Phone'),
      };
  return a.address1 || a.city || a.country ? a : null;
};

export function customersFromCsv(buffer: Buffer): NormCustomer[] {
  const { header, rows } = table(buffer);
  if (!header.includes('Email') && !header.includes('Phone')) throw new BadRequestException('Customers export: the "Email" column is missing');
  return rows.map((r, i): NormCustomer => {
    const email = (r['Email'] ?? '').toLowerCase();
    const addr = csvAddress(r, 'Default Address');
    return {
      externalId: r['Customer ID'] || (email ? `email:${email}` : `row:${i + 2}`),
      firstName: r['First Name'] ?? '', lastName: r['Last Name'] ?? '', email,
      phone: pick(r, 'Phone', 'Default Address Phone'),
      acceptsEmailMarketing: yes(pick(r, 'Accepts Email Marketing', 'Accepts Marketing')),
      acceptsSmsMarketing: yes(r['Accepts SMS Marketing'] ?? ''),
      ordersCount: Number(r['Total Orders']) || 0, totalSpent: money(r['Total Spent']) ?? 0, currency: '',
      tags: splitTags(r['Tags']), note: r['Note'] ?? '', addresses: addr ? [addr] : [],
      createdAt: null, updatedAt: null,
    };
  }).filter((c) => c.email || c.phone || c.firstName || c.lastName);
}

export function ordersFromCsv(buffer: Buffer): NormOrder[] {
  const { header, rows } = table(buffer);
  if (!header.includes('Name') || !header.includes('Lineitem name')) throw new BadRequestException('Orders export: the "Name" or "Lineitem name" column is missing');
  const out = new Map<string, NormOrder>();
  for (const r of rows) {
    const name = r['Name'];
    if (!name) continue;
    let o = out.get(name);
    if (!o) {
      // The first row of an order carries its totals, customer and addresses; every row adds one line item.
      o = {
        externalId: r['Id'] || `name:${name}`, name,
        createdAt: toIso(r['Created at']), updatedAt: null, cancelledAt: toIso(r['Cancelled at']),
        financialStatus: (r['Financial Status'] ?? '').toLowerCase(), fulfillmentStatus: (r['Fulfillment Status'] ?? '').toLowerCase(),
        currency: r['Currency'] ?? '',
        subtotal: money(r['Subtotal']) ?? 0, shipping: money(r['Shipping']) ?? 0, tax: money(r['Taxes']) ?? 0,
        discounts: money(r['Discount Amount']) ?? 0, total: money(r['Total']) ?? 0, refunded: money(r['Refunded Amount']) ?? 0,
        customerExternalId: '', customerName: pick(r, 'Billing Name', 'Shipping Name'),
        email: (r['Email'] ?? '').toLowerCase(), phone: pick(r, 'Phone', 'Billing Phone', 'Shipping Phone'),
        note: r['Notes'] ?? '', tags: splitTags(r['Tags']), shippingAddress: csvAddress(r, 'Shipping'), lineItems: [],
      };
      out.set(name, o);
    }
    const title = r['Lineitem name'];
    if (!title) continue;
    const quantity = Number(r['Lineitem quantity']) || 0;
    const unitPrice = money(r['Lineitem price']) ?? 0;
    o.lineItems.push({
      title, variantTitle: '', sku: r['Lineitem sku'] ?? '', quantity, unitPrice,
      total: Math.round((unitPrice * quantity - (money(r['Lineitem discount']) ?? 0)) * 100) / 100,
      productExternalId: '', variantExternalId: '',
    });
  }
  return [...out.values()];
}

/** "2024-03-05 14:22:10 +0500" → ISO; unparsable → null. */
function toIso(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/, '$1T$2$3:$4');
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
