/* eslint-disable prettier/prettier */
/**
 * Shopify data in one plain shape, whichever way it arrived (Admin GraphQL API or Shopify's own CSV exports),
 * so the import that follows has one code path. Pure functions only (unit-tested in shopify-import.spec.ts).
 */

export interface NormImage { url: string; alt: string }
export interface NormVariant {
  externalId: string;
  title: string;
  sku: string;
  barcode: string;
  price: number | null;
  compareAtPrice: number | null;
  /** null = Shopify does not track stock for this variant. */
  inventoryQuantity: number | null;
  /** 'continue' = keep selling when out of stock. */
  inventoryPolicy: 'deny' | 'continue';
  requiresShipping: boolean;
  weightKg: number | null;
  options: { name: string; value: string }[];
  imageUrl: string;
}
export interface NormProduct {
  externalId: string;
  handle: string;
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  /** Shopify's own status: active / draft / archived. */
  status: string;
  images: NormImage[];
  variants: NormVariant[];
  /** More variants exist on Shopify than were read (very large products). */
  variantsTruncated: boolean;
  updatedAt: string | null;
}
export interface NormAddress {
  name: string; company: string; address1: string; address2: string; city: string; province: string;
  country: string; zip: string; phone: string;
}
export interface NormCustomer {
  externalId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  acceptsEmailMarketing: boolean;
  acceptsSmsMarketing: boolean;
  ordersCount: number;
  totalSpent: number;
  currency: string;
  tags: string[];
  note: string;
  addresses: NormAddress[];
  createdAt: string | null;
  updatedAt: string | null;
}
export interface NormLineItem {
  title: string;
  variantTitle: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  total: number;
  productExternalId: string;
  variantExternalId: string;
}
export interface NormOrder {
  externalId: string;
  name: string;
  createdAt: string | null;
  updatedAt: string | null;
  cancelledAt: string | null;
  financialStatus: string;
  fulfillmentStatus: string;
  currency: string;
  subtotal: number;
  shipping: number;
  tax: number;
  discounts: number;
  total: number;
  refunded: number;
  customerExternalId: string;
  customerName: string;
  email: string;
  phone: string;
  note: string;
  tags: string[];
  shippingAddress: NormAddress | null;
  lineItems: NormLineItem[];
}

// ── Small helpers ──────────────────────────────────────────────────────────

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

/** "1,250.00" / "1250" / 1250 → 1250; empty or unparsable → null. */
export function money(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.replace(/[,\s]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const WEIGHT_TO_KG: Record<string, number> = { KILOGRAMS: 1, GRAMS: 0.001, POUNDS: 0.45359237, OUNCES: 0.028349523125, kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125 };
/** Shopify weight (value + unit) → kg, rounded to the gram; 0 / missing → null. */
export function weightKg(value: unknown, unit: unknown): number | null {
  const n = money(value);
  const f = WEIGHT_TO_KG[str(unit)] ?? WEIGHT_TO_KG[str(unit).toUpperCase()];
  if (n === null || !(n > 0) || !f) return null;
  return Math.round(n * f * 1000) / 1000;
}

/** "gid://shopify/Product/123" → "123" (CSV exports already carry the plain number). */
export function gidNumber(v: unknown): string {
  const s = str(v);
  const m = /\/(\d+)$/.exec(s);
  return m ? m[1] : s;
}

/** Comma-separated Shopify tags → clean list (max 30, the Edudeen limit). */
export function splitTags(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(str) : str(v).split(',').map((t) => t.trim());
  return [...new Set(list.filter(Boolean))].slice(0, 30);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
/** Shopify's HTML description → readable plain text (paragraphs and bullet points kept). */
export function htmlToText(html: unknown): string {
  let s = str(html);
  if (!s) return '';
  s = s.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/li>/gi, '')
    .replace(/<\/(p|div|h[1-6]|ul|ol|tr|table|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
  return s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * What the seller typed → the store's permanent "<name>.myshopify.com" host, or null. Accepts the bare name,
 * the myshopify host, an admin URL (admin.shopify.com/store/<name>) or a full https URL. Only *.myshopify.com
 * hosts are ever contacted, so nothing the seller types can point the server anywhere else.
 */
export function normalizeShopDomain(input: unknown): string | null {
  let s = str(input).toLowerCase();
  if (!s) return null;
  const admin = /admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/.exec(s);
  if (admin) return `${admin[1]}.myshopify.com`;
  s = s.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) return `${s}.myshopify.com`;
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s) ? s : null;
}

// ── GraphQL nodes → plain shape ────────────────────────────────────────────

const shopMoney = (set: any): number => money(set?.shopMoney?.amount) ?? 0;
const address = (a: any): NormAddress => ({
  name: str(a?.name) || [str(a?.firstName), str(a?.lastName)].filter(Boolean).join(' '),
  company: str(a?.company), address1: str(a?.address1), address2: str(a?.address2), city: str(a?.city),
  province: str(a?.province), country: str(a?.country), zip: str(a?.zip), phone: str(a?.phone),
});

export function productFromGraphql(n: any): NormProduct {
  const images: NormImage[] = [];
  for (const m of n?.media?.nodes ?? []) {
    const url = str(m?.image?.url);
    if (url && !images.some((i) => i.url === url)) images.push({ url, alt: str(m?.image?.altText) });
  }
  return {
    externalId: gidNumber(n?.id), handle: str(n?.handle), title: str(n?.title), descriptionHtml: str(n?.descriptionHtml),
    vendor: str(n?.vendor), productType: str(n?.productType), tags: splitTags(n?.tags), status: str(n?.status).toLowerCase(),
    images,
    variants: (n?.variants?.nodes ?? []).map((v: any): NormVariant => ({
      externalId: gidNumber(v?.id), title: str(v?.title), sku: str(v?.sku), barcode: str(v?.barcode),
      price: money(v?.price), compareAtPrice: money(v?.compareAtPrice),
      inventoryQuantity: v?.inventoryItem?.tracked === false ? null : (Number.isFinite(Number(v?.inventoryQuantity)) ? Number(v.inventoryQuantity) : null),
      inventoryPolicy: str(v?.inventoryPolicy).toLowerCase() === 'continue' ? 'continue' : 'deny',
      requiresShipping: v?.inventoryItem?.requiresShipping !== false,
      weightKg: weightKg(v?.inventoryItem?.measurement?.weight?.value, v?.inventoryItem?.measurement?.weight?.unit),
      options: (v?.selectedOptions ?? []).map((o: any) => ({ name: str(o?.name), value: str(o?.value) })),
      imageUrl: str(v?.image?.url),
    })),
    variantsTruncated: !!n?.variants?.pageInfo?.hasNextPage,
    updatedAt: n?.updatedAt ?? null,
  };
}

export function customerFromGraphql(n: any): NormCustomer {
  return {
    externalId: gidNumber(n?.id), firstName: str(n?.firstName), lastName: str(n?.lastName),
    email: str(n?.defaultEmailAddress?.emailAddress).toLowerCase(),
    phone: str(n?.defaultPhoneNumber?.phoneNumber),
    acceptsEmailMarketing: str(n?.defaultEmailAddress?.marketingState) === 'SUBSCRIBED',
    acceptsSmsMarketing: str(n?.defaultPhoneNumber?.marketingState) === 'SUBSCRIBED',
    ordersCount: Number(n?.numberOfOrders) || 0,
    totalSpent: money(n?.amountSpent?.amount) ?? 0,
    currency: str(n?.amountSpent?.currencyCode),
    tags: splitTags(n?.tags), note: str(n?.note),
    addresses: (n?.addresses ?? []).map(address),
    createdAt: n?.createdAt ?? null, updatedAt: n?.updatedAt ?? null,
  };
}

export function orderFromGraphql(n: any): NormOrder {
  return {
    externalId: gidNumber(n?.id), name: str(n?.name),
    createdAt: n?.createdAt ?? null, updatedAt: n?.updatedAt ?? null, cancelledAt: n?.cancelledAt ?? null,
    financialStatus: str(n?.displayFinancialStatus).toLowerCase(), fulfillmentStatus: str(n?.displayFulfillmentStatus).toLowerCase(),
    currency: str(n?.currencyCode),
    subtotal: shopMoney(n?.subtotalPriceSet), shipping: shopMoney(n?.totalShippingPriceSet), tax: shopMoney(n?.totalTaxSet),
    discounts: shopMoney(n?.totalDiscountsSet), total: shopMoney(n?.totalPriceSet), refunded: shopMoney(n?.totalRefundedSet),
    customerExternalId: n?.customer?.id ? gidNumber(n.customer.id) : '',
    customerName: str(n?.customer?.displayName) || str(n?.shippingAddress?.name),
    email: str(n?.email).toLowerCase(), phone: str(n?.phone), note: str(n?.note), tags: splitTags(n?.tags),
    shippingAddress: n?.shippingAddress ? address(n.shippingAddress) : null,
    lineItems: (n?.lineItems?.nodes ?? []).map((l: any): NormLineItem => {
      const quantity = Number(l?.quantity) || 0;
      const unitPrice = shopMoney(l?.originalUnitPriceSet);
      return {
        title: str(l?.title), variantTitle: str(l?.variantTitle), sku: str(l?.sku), quantity, unitPrice,
        total: l?.discountedTotalSet ? shopMoney(l.discountedTotalSet) : unitPrice * quantity,
        productExternalId: l?.product?.id ? gidNumber(l.product.id) : '',
        variantExternalId: l?.variant?.id ? gidNumber(l.variant.id) : '',
      };
    }),
  };
}
