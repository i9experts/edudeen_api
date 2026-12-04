/* eslint-disable prettier/prettier */
import { normalizeTitle } from '../products/product-quality.util';
import { MIN_DESCRIPTION_LENGTH, MAX_WEIGHT_KG } from '../products/price-rules.util';
import { cleanSku } from '../products/sku.util';
import { htmlToText, type NormProduct, type NormVariant } from './shopify-normalize';

/**
 * One Shopify product → the body of Edudeen's normal create call (always a DRAFT, so it is reviewed before going
 * live), plus plain-language notes for the import report. Edudeen's listing rules are met here instead of failing
 * the product: short titles and descriptions are lengthened, missing weights get a placeholder, PKR prices become
 * whole rupees. Every such change is listed so the seller can check it. Pure (unit-tested).
 */

export const MIN_TITLE = 10;
export const MAX_IMAGES_PER_PRODUCT = 10;
export const PLACEHOLDER_WEIGHT_KG = 0.5;
const MAX_OPTION_LENGTH = 40;
const MAX_OPTIONS = 10;

export interface MapContext {
  /** The Edudeen store's currency. */
  currency: string;
  /** Multiply a Shopify amount by this to get the store currency (1 when both are the same). */
  rate: number;
  canPhysical: boolean;
  canDigital: boolean;
}

export type MappedProduct =
  | { ok: true; type: 'physical' | 'digital'; body: Record<string, any>; notes: string[]; variantIds: string[]; barcodes: string[] }
  | { ok: false; reason: string };

/** Round to what the store currency allows (PKR: whole rupees). */
export function roundFor(currency: string, n: number): number {
  return currency === 'PKR' ? Math.round(n) : Math.round(n * 100) / 100;
}

export function mapTitle(p: NormProduct): { title: string; note: string | null } {
  const base = normalizeTitle(p.title).slice(0, 200);
  if (base.length >= MIN_TITLE) return { title: base, note: null };
  const extra = [p.vendor, p.productType].filter((x) => x && !base.toLowerCase().includes(x.toLowerCase()));
  let t = extra.length ? `${base} - ${extra.join(' ')}` : base;
  if (t.length < MIN_TITLE) t = `${base} (imported)`;
  if (t.length < MIN_TITLE) t = `${t} item`;
  return { title: t.slice(0, 200), note: `Title "${base}" was too short for Edudeen (min ${MIN_TITLE} characters), so it became "${t}". Please check it.` };
}

export function mapDescription(p: NormProduct, title: string): { description: string; note: string | null } {
  const text = htmlToText(p.descriptionHtml).slice(0, 20000);
  if (text.length >= MIN_DESCRIPTION_LENGTH) return { description: text, note: null };
  const parts = [text || title];
  if (p.vendor) parts.push(`Brand: ${p.vendor}.`);
  if (p.productType) parts.push(`Type: ${p.productType}.`);
  let d = parts.join(' ').trim();
  if (d.length < MIN_DESCRIPTION_LENGTH) d = `${d} Imported from our Shopify store.`.trim();
  return { description: d, note: text ? 'Description was very short, so the brand and type were added. Please write a fuller description.' : 'No description on Shopify, so a short one was written from the title. Please write a proper description.' };
}

function cleanOptions(v: NormVariant): { name: string; value: string }[] {
  return v.options
    .filter((o) => o.name && o.value && !(o.name === 'Title' && o.value === 'Default Title'))
    .slice(0, MAX_OPTIONS)
    .map((o) => ({ name: o.name.slice(0, MAX_OPTION_LENGTH).trim(), value: o.value.slice(0, MAX_OPTION_LENGTH).trim() }));
}

function mapPrices(v: NormVariant, ctx: MapContext, notes: Set<string>): { price: number; compareAtPrice?: number } | null {
  if (v.price === null) return null;
  const raw = v.price * ctx.rate;
  const price = roundFor(ctx.currency, raw);
  if (price !== raw && ctx.rate === 1 && ctx.currency === 'PKR') notes.add('Prices with paisa were rounded to whole rupees.');
  const out: { price: number; compareAtPrice?: number } = { price: Math.max(0, price) };
  if (v.compareAtPrice !== null) {
    const c = roundFor(ctx.currency, v.compareAtPrice * ctx.rate);
    // Shopify ignores a compare-at that is not above the price; Edudeen refuses it, so it is dropped the same way.
    if (c > out.price) out.compareAtPrice = c;
  }
  return out;
}

export function mapProduct(p: NormProduct, ctx: MapContext): MappedProduct {
  if (!p.variants.length) return { ok: false, reason: 'This product has no variants (no price) on Shopify.' };
  const ships = p.variants.some((v) => v.requiresShipping);
  const type: 'physical' | 'digital' = ships ? 'physical' : 'digital';
  if (type === 'physical' && !ctx.canPhysical) return { ok: false, reason: 'This product is shipped, but your Edudeen store is not set up to sell physical products. Turn on physical products in your store settings, then import again.' };
  if (type === 'digital' && !ctx.canDigital) return { ok: false, reason: 'This product is not shipped (digital), but your Edudeen store does not sell digital products. Turn on digital downloads in your store settings, or tick "requires shipping" on Shopify, then import again.' };

  const notes = new Set<string>();
  const { title, note: titleNote } = mapTitle(p);
  if (titleNote) notes.add(titleNote);
  const { description, note: descNote } = mapDescription(p, title);
  if (descNote) notes.add(descNote);
  if (p.status === 'archived') notes.add('This product is archived on Shopify.');
  if (p.variantsTruncated) notes.add('This product has more variants than could be read at once; only the first ones were imported. Add the rest by hand.');
  if (ctx.rate !== 1) notes.add(`Prices were converted to ${ctx.currency} at today's rate. Please check them.`);

  const body: Record<string, any> = { name: title, description, status: 'draft', tags: p.tags };

  if (type === 'digital') {
    const v = p.variants[0];
    const pr = mapPrices(v, ctx, notes);
    if (!pr) return { ok: false, reason: 'This product has no price on Shopify.' };
    body.price = pr.price;
    if (pr.compareAtPrice !== undefined) body.compareAtPrice = pr.compareAtPrice;
    if (p.variants.length > 1) notes.add(`Digital products have one price on Edudeen; the first of ${p.variants.length} Shopify variants was used.`);
    notes.add('Shopify does not share digital files: upload the download file on Edudeen before publishing.');
    return { ok: true, type, body, notes: [...notes], variantIds: [v.externalId], barcodes: [v.barcode] };
  }

  const variants: Record<string, any>[] = [];
  const variantIds: string[] = [];
  const barcodes: string[] = [];
  const seen = new Set<string>();
  let placeholder = 0;
  let capped = 0;
  for (const v of p.variants) {
    const pr = mapPrices(v, ctx, notes);
    if (!pr) { notes.add(`Variant "${v.title || 'default'}" has no price on Shopify and was skipped.`); continue; }
    const options = cleanOptions(v);
    const key = options.map((o) => `${o.name.toLowerCase()}:${o.value.toLowerCase()}`).sort().join('|');
    if (seen.has(key)) { notes.add(`Variant "${v.title}" repeats another variant's options and was skipped.`); continue; }
    seen.add(key);
    let kg = v.weightKg;
    if (kg === null) { kg = PLACEHOLDER_WEIGHT_KG; placeholder++; }
    if (kg > MAX_WEIGHT_KG) { kg = MAX_WEIGHT_KG; capped++; }
    if (kg < 0.001) kg = 0.001;
    // Not tracked on Shopify, or "continue selling when out of stock" → unlimited on Edudeen.
    const unlimited = v.inventoryQuantity === null || v.inventoryPolicy === 'continue';
    const sku = cleanSku(v.sku).slice(0, 60);
    variants.push({
      ...pr,
      options,
      ...(unlimited ? { unlimitedStock: true } : { stock: Math.max(0, Math.floor(v.inventoryQuantity ?? 0)) }),
      shippingWeight: `${kg} kg`,
      ...(sku ? { sku } : {}),
      ...(v.imageUrl ? { shopifyImageUrl: v.imageUrl } : {}),
      isDefault: variants.length === 0,
    });
    variantIds.push(v.externalId);
    barcodes.push(v.barcode);
  }
  if (!variants.length) return { ok: false, reason: 'None of this product\'s variants has a price on Shopify.' };
  // All variants of one product must name the same attributes; Shopify guarantees it, a hand-edited CSV may not.
  const names = new Set(variants.map((v) => (v.options as { name: string }[]).map((o) => o.name.toLowerCase()).sort().join('|')));
  if (names.size > 1) return { ok: false, reason: 'Its variants do not all use the same options (e.g. one has Size and another has Colour). Fix this on Shopify or in the file and import again.' };
  if (placeholder) notes.add(`${placeholder === variants.length ? 'No' : 'Some'} shipping weight on Shopify: ${PLACEHOLDER_WEIGHT_KG} kg was used. Set the real weight so delivery is charged correctly.`);
  if (capped) notes.add(`Weight above Edudeen's ${MAX_WEIGHT_KG} kg limit was set to ${MAX_WEIGHT_KG} kg.`);
  body.variants = variants;
  return { ok: true, type, body, notes: [...notes], variantIds, barcodes };
}
