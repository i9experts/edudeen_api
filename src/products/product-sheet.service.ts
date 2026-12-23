/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { createHash } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { PremiumEntitlementsService } from '../premium/premium-entitlements.service';
import { assertPremiumGap } from '../premium/premium-gap';
import { ProductsService } from './products.service';
import { ProductBulkService } from './product-bulk.service';
import { ProductStockService } from './product-stock.service';
import { ProductVariantsService } from '../product-variants/product-variants.service';
import { assertDescriptionRule, assertPriceRules, assertStockRule, cleanShippingWeight } from './price-rules.util';
import { assertText } from './product-input.util';
import { assertTitleRule, normalizeTitle } from './product-quality.util';
import {
  buildCreateWorkbook, buildEditWorkbook, createColumns, createTemplateCsv, editCellValues, editExportCsv, flattenCategories, normEditCell,
  parseCreateRows, parseEditRows, readSheet, statusLabel, classValue, EDIT_LANGUAGE_VALUE, EDIT_ENUM_VALUE, EDIT_HTTP_URL, mapBoard, resolveCategory,
  editVariantCells, EDIT_LICENSE_VALUE, EDIT_YESNO, EDIT_MONEY, VARIANT_KEYS, DIGITAL_KEYS,
  type CategoryChoice, type EditChange, type EditProductInfo, type EditVariantInfo, type SheetType,
} from './product-sheet.util';

const EDIT_PAGE = 50;
const EDIT_MAX_PRODUCTS = 500; // same as the create-many limit
const EDIT_CONCURRENCY = 6; // products applied in parallel inside one chunk (each product's own steps stay in order)
const EXPORT_CAP = 2000;
const EDIT_LABELS: Record<string, string> = {
  title: 'Title', description: 'Description', price: 'Price', compare: 'Compare-at price', premium: 'Premium discount %', stock: 'Stock', classFrom: 'Class from', classTo: 'Class to',
  ageMin: 'Age from', ageMax: 'Age to', language: 'Language', tags: 'Tags', series: 'Series', seriesOrder: 'Position in series', author: 'Author', publisher: 'Publisher', status: 'Status',
  category: 'Category', board: 'Exam board', photos: 'Photos', descPictures: 'Description pictures', samplePages: 'Look-inside pages', cardStyle: 'Card style',
  edition: 'Edition', pages: 'Pages', binding: 'Binding', bookType: 'Book type', originalTitle: 'Original book title', originalAuthor: 'Original author', translator: 'Translator', commentator: 'Commentator (Sharh by)', resourceType: 'Resource type', unit: 'Chapter / unit', parcelType: 'Parcel type', dispatchDays: 'Dispatch days', weight: 'Weight',
  downloadLimit: 'Download limit', linkExpiry: 'Link expiry (days)', thanks: 'Thank-you message', stamping: 'Stamp buyer name on PDF', preview: 'Buyer preview', license: 'Licence',
};
const PHOTO_KEYS = ['photo1', 'photo2', 'photo3', 'photo4', 'photo5', 'photo6'];
const EDITABLE = [...Object.keys(EDIT_LABELS).filter((k) => k !== 'photos'), ...PHOTO_KEYS];

const errText = (e: any): string => { const m = e?.response?.message ?? e?.message ?? 'Could not update this product'; return Array.isArray(m) ? m.join(', ') : String(m); };

interface PlannedRow {
  sheetRow: number; id: string; name: string; errors: string[]; changes: EditChange[];
  edit: Record<string, any>; price?: { price: number; compareAt: number | null }; stock?: number; activate?: boolean; weight?: string;
  variantId?: string; storeId?: string;
  /** Variant rows: updates of existing variants first, then new variants. */
  variantOps?: { id?: string; create?: boolean; dto: Record<string, any> }[]; variantChecks?: { price: number; compareAtPrice: number | null }[];
}

/**
 * Excel / CSV for many products. Create: template + parse (the web bulk page turns the rows into its normal rows, so photos,
 * PDF matching, validation and publishing all reuse that code). Edit: export your products, change cells, preview, apply.
 * The apply step goes through the same services the Edit page / bulk tools use, so every existing rule still runs.
 */
@Injectable()
export class ProductSheetService {
  private catCache: { at: number; list: CategoryChoice[] } | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly products: ProductsService,
    private readonly bulk: ProductBulkService,
    private readonly stock: ProductStockService,
    private readonly variants: ProductVariantsService,
    private readonly activityLog: ActivityLogService,
    @Optional() private readonly premium?: PremiumEntitlementsService,
  ) {}

  private async categories(): Promise<CategoryChoice[]> {
    if (this.catCache && Date.now() - this.catCache.at < 60_000) return this.catCache.list;
    const nodes: any[] = await this.db.repositories.categoryModel.find({ isDelete: false, status: 'active' }).select('name parentId sortOrder').lean();
    const list = flattenCategories(nodes.map((n) => ({ _id: String(n._id), name: String(n.name ?? ''), parentId: n.parentId ? String(n.parentId) : null })));
    this.catCache = { at: Date.now(), list };
    return list;
  }

  private async ownStore(sellerId: string, storeId: string, type?: SheetType) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('storeId is required');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('baseCurrency productTypes status premiumDiscount').lean();
    if (!store) throw new BadRequestException('Store not found');
    if (!['active', 'pending'].includes(store.status)) throw new BadRequestException('Your store is not active');
    if (type) {
      const types: string[] = store.productTypes ?? [];
      const ok = type === 'physical' ? types.includes('physical_products') : types.includes('digital_downloads') || types.includes('educational_resources');
      if (!ok) throw new BadRequestException(`Your store does not support ${type} products`);
    }
    return store;
  }

  // ── Create ───────────────────────────────────────────────────────────────────────────────────
  async createTemplate(sellerId: string, storeId: string, type: SheetType, format: 'xlsx' | 'csv') {
    const store = await this.ownStore(sellerId, storeId, type);
    if (format === 'csv') return { body: '﻿' + createTemplateCsv(type), contentType: 'text/csv; charset=utf-8', filename: `edudeen-${type}-template.csv` };
    const buf = await buildCreateWorkbook(type, await this.categories(), store.baseCurrency);
    return { body: buf, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `edudeen-${type}-template.xlsx` };
  }

  async parseCreate(sellerId: string, storeId: string, type: SheetType, buffer: Buffer) {
    await this.ownStore(sellerId, storeId, type);
    const raw = await readSheet(buffer, createColumns(type));
    const { rows, truncated } = parseCreateRows(raw, type, await this.categories());
    return {
      success: true,
      data: {
        type, total: rows.length, truncated, ok: rows.filter((r) => !r.errors.length).length,
        rows: rows.map((r) => ({ sheetRow: r.sheetRow, title: r.title, errors: r.errors, warnings: r.warnings, row: r.row })),
      },
    };
  }

  // ── Edit ─────────────────────────────────────────────────────────────────────────────────────
  private async loadStoreProducts(storeId: string, sellerId: string, ids?: string[]) {
    const { productModel, productVariantModel } = this.db.repositories;
    const filter: any = { storeId, sellerId, isDelete: false, isTest: { $ne: true }, type: { $in: ['physical', 'digital'] } };
    if (ids) filter._id = { $in: ids };
    const docs: any[] = await (productModel as any).find(filter).sort({ name: 1 }).limit(ids ? ids.length : EXPORT_CAP).lean();
    const pids = docs.map((d) => String(d._id));
    const vars: any[] = pids.length ? await (productVariantModel as any).find({ productId: { $in: pids }, isDelete: false }).select('productId price compareAtPrice stock unlimitedStock shippingWeight options images isDefault createdAt').sort({ createdAt: 1 }).lean() : [];
    const cats = await this.categories();
    const pathOf = (d: any) => { const id = String(d.subCategoryId || d.categoryId || ''); return cats.find((c) => c.id === id)?.path ?? ''; };
    const byProduct = new Map<string, any[]>();
    for (const v of vars) { const k = String(v.productId); (byProduct.get(k) ?? byProduct.set(k, []).get(k)!).push(v); }
    return docs.map((d) => {
      const vs = byProduct.get(String(d._id)) ?? [];
      const single = vs.length === 1 && d.deliveryFormat !== 'course' ? vs[0] : null;
      const phys = d.type === 'physical';
      // Physical: every variant, default first (the product row shows the first one).
      const variants: EditVariantInfo[] | undefined = phys
        ? [...vs].sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault)).map((v) => ({
          id: String(v._id), price: Number(v.price), compareAt: v.compareAtPrice ? Number(v.compareAtPrice) : null, stock: v.stock != null ? Number(v.stock) : null,
          unlimited: !!v.unlimitedStock, weight: v.shippingWeight ?? null, images: v.images ?? [], image: (v.images ?? [])[0] ?? null,
          options: (v.options ?? []).map((o: any) => ({ name: String(o.name ?? ''), value: String(o.value ?? '') })),
        }))
        : undefined;
      const first = variants?.[0];
      const dg = d.digital;
      const info: EditProductInfo = {
        id: String(d._id), type: d.type, deliveryFormat: d.deliveryFormat ?? null, name: d.name ?? '', description: d.description ?? '', status: d.status ?? 'draft',
        price: phys ? (first ? first.price : null) : single ? Number(single.price) : null,
        compareAt: phys ? (first?.compareAt ?? null) : single && single.compareAtPrice ? Number(single.compareAtPrice) : null,
        stock: phys ? (first && !first.unlimited ? Number(first.stock ?? 0) : null) : null,
        priceEditable: phys ? !!first : !!single, stockEditable: phys ? !!first && !first.unlimited : false,
        variants,
        digital: d.type === 'digital' && d.deliveryFormat !== 'course'
          ? { downloadLimit: String(dg?.downloadLimit ?? 'unlimited'), linkExpiryDays: dg?.linkExpiryDays ?? null, buyerMessage: dg?.buyerDeliveryMessage ?? null, pdfStamping: !!dg?.pdfStampingEnabled, preview: !!dg?.preview?.enabled, license: dg?.licenseType ?? 'personal', editLicense: vs.length <= 1 }
          : null,
        classFrom: d.classFrom ?? null, classTo: d.classTo ?? null, ageMin: d.ageMin ?? null, ageMax: d.ageMax ?? null, language: d.language ?? null,
        tags: d.tags ?? [], series: d.series ?? null, seriesOrder: d.seriesOrder ?? null, author: d.author ?? null, publisher: d.publisher ?? null,
        premiumPercent: typeof d.premiumDiscountPercent === 'number' ? d.premiumDiscountPercent : null,
        categoryPath: pathOf(d), curricula: d.curricula ?? [], images: d.images ?? [], descriptionImages: d.descriptionImages ?? [], samplePages: d.samplePages ?? [],
        coverStyle: d.coverStyle ?? null, edition: d.edition ?? null, pages: d.pages ?? null, binding: d.binding ?? null,
        bookType: d.bookType ?? null, originalTitle: d.originalTitle ?? null, originalAuthor: d.originalAuthor ?? null, translator: d.translator ?? null, commentator: d.commentator ?? null,
        resourceType: d.resourceType ?? null, unit: d.unit ?? null,
        parcelType: d.parcelType ?? null, dispatchDays: d.dispatchDaysOverride ?? null,
        weight: phys ? (first?.weight ?? null) : null, weightEditable: phys && !!first,
      };
      return { info, doc: d, variant: single };
    });
  }

  async exportEdit(sellerId: string, storeId: string, format: 'xlsx' | 'csv') {
    const store = await this.ownStore(sellerId, storeId);
    const list = (await this.loadStoreProducts(storeId, sellerId)).map((x) => x.info);
    if (!list.length) throw new BadRequestException('You have no products to export yet.');
    if (format === 'csv') return { body: '﻿' + editExportCsv(list), contentType: 'text/csv; charset=utf-8', filename: 'edudeen-my-products.csv' };
    return { body: await buildEditWorkbook(list, store.baseCurrency, await this.categories()), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: 'edudeen-my-products.xlsx' };
  }

  /** Compare the file with the live products and validate every changed cell. Writes nothing. */
  private planCache = new Map<string, { at: number; value: { planned: PlannedRow[]; truncated: boolean; store: any } }>();

  /** The same file is planned once for the preview and then again for every apply chunk: remember the plan for a few minutes (same file bytes + same store). */
  private async plan(sellerId: string, storeId: string, buffer: Buffer) {
    const key = `${sellerId}:${storeId}:${createHash('sha1').update(buffer).digest('hex')}`;
    const now = Date.now();
    for (const [k, v] of this.planCache) if (now - v.at > 10 * 60_000) this.planCache.delete(k);
    const hit = this.planCache.get(key);
    if (hit) return hit.value;
    const value = await this.planFresh(sellerId, storeId, buffer);
    if (this.planCache.size >= 20) this.planCache.delete(this.planCache.keys().next().value as string);
    this.planCache.set(key, { at: now, value });
    return value;
  }

  private async planFresh(sellerId: string, storeId: string, buffer: Buffer) {
    const store = await this.ownStore(sellerId, storeId);
    const cats = await this.categories();
    const { rows, truncated } = await parseEditRows(buffer);
    const ids = [...new Set(rows.map((r) => r.id).filter((x) => isValidObjectId(x)))];
    if (ids.length > EDIT_MAX_PRODUCTS) throw new BadRequestException(`A file can edit up to ${EDIT_MAX_PRODUCTS} products at a time. This one has ${ids.length}. Split it into two files.`);
    const loaded = await this.loadStoreProducts(storeId, sellerId, ids);
    const byId = new Map(loaded.map((x) => [x.info.id, x]));
    const planned: PlannedRow[] = [];
    // Rows with the same Product ID belong together: the first is the product row, the others are variant rows (physical only).
    const groups: (typeof rows)[] = [];
    const gOf = new Map<string, (typeof rows)>();
    for (const r of rows) {
      if (!r.id || !byId.has(r.id)) { groups.push([r]); continue; }
      const g = gOf.get(r.id);
      if (g) g.push(r); else { const ng = [r]; gOf.set(r.id, ng); groups.push(ng); }
    }

    for (const group of groups) {
      const r = group[0];
      const extraRows = group.slice(1);
      const p: PlannedRow = { sheetRow: r.sheetRow, id: r.id, name: '', errors: [], changes: [], edit: {} };
      const hit = byId.get(r.id);
      if (!hit) { p.errors.push(r.id ? 'This product was not found in your store (or it was deleted).' : 'Product ID is empty. Do not delete the Product ID column.'); planned.push(p); continue; }
      const { info, doc, variant } = hit;
      p.name = info.name; p.storeId = storeId; p.variantId = variant ? String(variant._id) : undefined;
      if (extraRows.length && info.type !== 'physical') { p.errors.push('This product appears more than once in the file. Only physical products can have extra variant rows.'); planned.push(p); continue; }
      const cur = editCellValues(info);
      const multi = info.type === 'physical' && (info.variants?.length ?? 0) > 1;
      const sub: Record<string, string> = {};
      for (const k of EDITABLE) if (k in r.cells) { const s = normEditCell(k, r.cells[k]); if (s !== normEditCell(k, cur[k] ?? '')) sub[k] = s; }
      // Several variants: price / compare-at / stock / weight belong to each variant row (handled below), not the product row.
      if (multi) for (const k of ['price', 'compare', 'stock', 'weight']) delete sub[k];
      const note = (k: string) => p.changes.push({ field: k, label: EDIT_LABELS[k], from: cur[k] ?? '', to: sub[k] });
      const fail = (m: string) => p.errors.push(m);
      const guard = (fn: () => void) => { try { fn(); } catch (e: any) { fail(errText(e)); } };

      if ('title' in sub) guard(() => { assertText(sub.title, 'title', 200); const t = normalizeTitle(sub.title); assertTitleRule(t); p.edit.name = t; note('title'); });
      if ('description' in sub) guard(() => { assertDescriptionRule(sub.description); assertText(sub.description, 'description', 20000); p.edit.description = sub.description; note('description'); });
      if ('tags' in sub) guard(() => { const t = sub.tags ? sub.tags.split('|') : []; if (t.length > 30) throw new BadRequestException('At most 30 tags'); p.edit.tags = t; note('tags'); });
      for (const k of ['classFrom', 'classTo'] as const) if (k in sub) guard(() => { const v = classValue(sub[k]); if (v === 'bad') throw new BadRequestException(`${EDIT_LABELS[k]} "${sub[k]}" is not in the list`); p.edit[k] = v ?? ''; note(k); });
      for (const k of ['ageMin', 'ageMax', 'seriesOrder'] as const) if (k in sub) guard(() => { if (sub[k] && !/^\d+$/.test(sub[k])) throw new BadRequestException(`${EDIT_LABELS[k]} must be a whole number`); p.edit[k] = k === 'seriesOrder' && sub[k] ? Number(sub[k]) : sub[k]; note(k); });
      if ('language' in sub) guard(() => { if (!sub.language) p.edit.language = ''; else { const l = EDIT_LANGUAGE_VALUE(sub.language); if (!l) throw new BadRequestException(`Language "${sub.language}" is not in the list`); p.edit.language = l; } note('language'); });
      for (const k of ['series', 'author', 'publisher'] as const) if (k in sub) { p.edit[k] = sub[k]; note(k); }
      if ('seriesOrder' in sub || 'series' in sub) { if (!(('series' in sub ? sub.series : cur.series) || '')) p.edit.seriesOrder = ''; }

      // ── Fields added so the edit file matches the Add form ──
      if ('category' in sub && sub.category) guard(() => {
        const r = resolveCategory(sub.category, cats);
        if ('error' in r) throw new BadRequestException(r.error);
        p.edit.categoryId = r.rootId; p.edit.subCategoryId = r.subId ?? ''; note('category');
      });
      if ('board' in sub) guard(() => {
        const vals = sub.board ? sub.board.split('|').map((x) => x.trim()).filter(Boolean) : [];
        const ids = vals.map((v) => ({ v, id: mapBoard(v) }));
        const bad = ids.filter((x) => !x.id);
        if (bad.length) throw new BadRequestException(`Exam board not recognised: ${bad.map((b) => b.v).join(', ')}. Pick it from the drop-down.`);
        p.edit.curricula = [...new Set(ids.map((x) => x.id!))]; note('board');
      });
      if (PHOTO_KEYS.some((k) => k in sub)) guard(() => {
        const cells = PHOTO_KEYS.map((k) => (k in sub ? sub[k] : cur[k] ?? '')).map((v) => v.trim()).filter(Boolean);
        const urls = cells.map((u) => EDIT_HTTP_URL(u));
        if (urls.some((u) => !u)) throw new BadRequestException('Every photo link must be a full https:// link');
        const list = [...(urls as string[]), ...(info.images ?? []).slice(6)];
        if (!list.length && info.status !== 'draft') throw new BadRequestException('A product that is not a draft needs at least 1 photo.');
        p.edit.images = list;
        p.changes.push({ field: 'photos', label: EDIT_LABELS.photos, from: PHOTO_KEYS.map((k) => cur[k] ?? '').filter(Boolean).join(' | '), to: cells.join(' | ') });
      });
      for (const k of ['descPictures', 'samplePages'] as const) if (k in sub) guard(() => {
        const l = sub[k] ? sub[k].split('|').map((x) => x.trim()).filter(Boolean) : [];
        if (l.length > 6) throw new BadRequestException(`${EDIT_LABELS[k]}: at most 6 links`);
        if (l.some((u) => !EDIT_HTTP_URL(u))) throw new BadRequestException(`${EDIT_LABELS[k]}: every entry must be a full https:// link`);
        p.edit[k === 'descPictures' ? 'descriptionImages' : 'samplePages'] = l; note(k);
      });
      if ('cardStyle' in sub) guard(() => {
        if (!sub.cardStyle) p.edit.coverStyle = null;
        else { const v = EDIT_ENUM_VALUE('cardStyle', sub.cardStyle); if (!v) throw new BadRequestException('Card style must be Book cover or Plain photo'); p.edit.coverStyle = v; }
        note('cardStyle');
      });
      if ('edition' in sub) { p.edit.edition = sub.edition; note('edition'); }
      if ('unit' in sub) guard(() => { if (sub.unit.length > 80) throw new BadRequestException('Chapter / unit can be at most 80 characters'); p.edit.unit = sub.unit; note('unit'); });
      if ('resourceType' in sub) guard(() => {
        if (info.type !== 'digital') throw new BadRequestException('Resource type only applies to digital products.');
        if (!sub.resourceType) p.edit.resourceType = null;
        else { const v = EDIT_ENUM_VALUE('resourceType', sub.resourceType); if (!v) throw new BadRequestException('Resource type is not in the list. Pick it from the drop-down.'); p.edit.resourceType = v; }
        note('resourceType');
      });
      for (const k of ['originalTitle', 'originalAuthor', 'translator', 'commentator'] as const) if (k in sub) { p.edit[k] = sub[k]; note(k); }
      if ('bookType' in sub) guard(() => {
        if (!sub.bookType) p.edit.bookType = null;
        else { const v = EDIT_ENUM_VALUE('bookType', sub.bookType); if (!v) throw new BadRequestException('Book type must be Original, Translation, Commentary (Sharh) or Summary'); p.edit.bookType = v; }
        note('bookType');
      });
      if ('pages' in sub) guard(() => {
        if (sub.pages && !/^\d+$/.test(sub.pages)) throw new BadRequestException('Pages must be a whole number');
        p.edit.pages = sub.pages ? Number(sub.pages) : null; note('pages');
      });
      if ('binding' in sub) guard(() => {
        if (!sub.binding) p.edit.binding = null;
        else { const v = EDIT_ENUM_VALUE('binding', sub.binding); if (!v) throw new BadRequestException('Binding must be Paperback, Hardcover or Spiral'); p.edit.binding = v; }
        note('binding');
      });
      for (const k of ['parcelType', 'dispatchDays', 'weight'] as const) if (k in sub && info.type !== 'physical') fail(`${EDIT_LABELS[k]} only applies to physical products.`);
      if ('parcelType' in sub && info.type === 'physical') guard(() => {
        if (sub.parcelType) { const v = EDIT_ENUM_VALUE('parcelType', sub.parcelType); if (!v) throw new BadRequestException('Parcel type must be Standard, Document, Fragile or Bulky'); p.edit.parcelType = v; }
        else p.edit.parcelType = 'standard';
        note('parcelType');
      });
      if ('dispatchDays' in sub && info.type === 'physical') guard(() => {
        if (sub.dispatchDays && !/^[1-7]$/.test(sub.dispatchDays)) throw new BadRequestException('Dispatch days must be a whole number from 1 to 7');
        p.edit.dispatchDaysOverride = sub.dispatchDays ? Number(sub.dispatchDays) : null; note('dispatchDays');
      });
      if ('weight' in sub && info.type === 'physical') {
        if (!info.weightEditable) fail('Weight cannot be changed here for this product (it has several options). Change it on the product page.');
        else guard(() => { p.weight = cleanShippingWeight(sub.weight, true); note('weight'); });
      }

      if ('price' in sub || 'compare' in sub) {
        if (!variant) fail('This product has several options or is a course. Change its price on the product page.');
        else guard(() => {
          const priceTxt = 'price' in sub ? sub.price : cur.price; const cmpTxt = 'compare' in sub ? sub.compare : cur.compare;
          if (!/^\d+(\.\d{1,2})?$/.test(priceTxt)) throw new BadRequestException('Price must be a plain number such as 1500 or 1500.50');
          if (cmpTxt && !/^\d+(\.\d{1,2})?$/.test(cmpTxt)) throw new BadRequestException('Compare-at price must be a plain number');
          const price = Number(priceTxt); const compareAt = cmpTxt ? Number(cmpTxt) : null;
          if (price === 0 && Number(variant.price) !== 0) throw new BadRequestException('To give a product away free, use the Edit product page (Free).');
          assertPriceRules({ price, compareAtPrice: compareAt, currency: store.baseCurrency });
          p.price = { price, compareAt };
          if ('price' in sub) note('price'); if ('compare' in sub) note('compare');
        });
      }
      if ('stock' in sub) {
        if (!info.stockEditable) fail('Stock cannot be changed here for this product (several options, unlimited stock or not physical).');
        else guard(() => { if (!/^\d+$/.test(sub.stock)) throw new BadRequestException('Stock must be a whole number'); assertStockRule(Number(sub.stock), false); p.stock = Number(sub.stock); note('stock'); });
      }
      if ('status' in sub) {
        const live = ['active', 'scheduled', 'inactive'].includes(info.status);
        if (!['Active', 'Inactive'].includes(sub.status)) fail('Status must be Active or Inactive.');
        else if (!live) fail(`A product that is "${statusLabel(info.status)}" cannot be switched here. Use the Edit product page.`);
        else { p.activate = sub.status === 'Active'; note('status'); }
      }
      // Premium % of the product (own value). undefined = the cell was not changed.
      let nextPremium: number | null | undefined;
      if ('premium' in sub) guard(() => {
        if (sub.premium === '') nextPremium = null;
        else {
          if (!/^\d+(\.\d{1,2})?$/.test(sub.premium)) throw new BadRequestException('Premium discount % must be a plain number such as 25 or 17.5');
          const n = Number(sub.premium);
          if (n < 1 || n > 70) throw new BadRequestException('Premium discount % must be from 1 to 70');
          nextPremium = n;
        }
        p.edit.premiumDiscountPercent = nextPremium; note('premium');
      });

      // ── Digital download settings ──
      if (DIGITAL_KEYS.some((k) => k in sub)) {
        if (!info.digital) fail('Download settings only apply to digital downloads (not courses or physical products).');
        else guard(() => {
          const d: Record<string, any> = {};
          if ('downloadLimit' in sub) {
            const v = sub.downloadLimit || 'unlimited';
            if (!['unlimited', '1', '3', '5'].includes(v)) throw new BadRequestException('Download limit must be unlimited, 1, 3 or 5');
            d.downloadLimit = v; note('downloadLimit');
          }
          if ('linkExpiry' in sub) {
            if (sub.linkExpiry === '') d.linkExpiryDays = null;
            else { const n = /^\d+$/.test(sub.linkExpiry) ? Number(sub.linkExpiry) : NaN; if (!(n >= 1 && n <= 3650)) throw new BadRequestException('Link expiry must be a whole number of days from 1 to 3650 (empty = never)'); d.linkExpiryDays = n; }
            note('linkExpiry');
          }
          if ('thanks' in sub) { d.buyerDeliveryMessage = sub.thanks === '' ? null : assertText(sub.thanks, 'thank-you message', 2000); note('thanks'); }
          if ('stamping' in sub) { const y = EDIT_YESNO(sub.stamping, false); if (y === 'bad') throw new BadRequestException('Stamp buyer name on PDF must be Yes or No'); d.pdfStampingEnabled = y; note('stamping'); }
          let previewOn = info.digital!.preview;
          if ('preview' in sub) { const y = EDIT_YESNO(sub.preview, false); if (y === 'bad') throw new BadRequestException('Buyer preview must be Yes or No'); previewOn = y; note('preview'); }
          if ('license' in sub) {
            if (!info.digital!.editLicense) throw new BadRequestException('Licence cannot be changed here for a product with several prices (licence tiers). Use the Edit product page.');
            const l = EDIT_LICENSE_VALUE(sub.license || 'Personal use'); if (!l) throw new BadRequestException('Licence must be one of the list values'); d.licenseType = l; note('license');
          }
          // The digital settings are rebuilt on save, so the preview switch must always be carried along as it is now (or as changed).
          d.preview = { enabled: previewOn, sourceFileIndex: doc.digital?.preview?.sourceFileIndex ?? 0 };
          p.edit.digital = d;
        });
      }

      // ── Variants (physical): one row per variant, same Product ID; an empty Variant ID row = a NEW variant ──
      if (info.type === 'physical' && (info.variants?.length ?? 0) > 0 && 'variantId' in r.cells) this.planVariants({ p, group, info, multi, store, fail, guard });
      // Normal sale vs Premium: the sale must stay at least the minimum gap below Premium (new price and/or new Premium %).
      if (!p.errors.length) {
        const prices = p.price ? [{ price: p.price.price, compareAtPrice: p.price.compareAt }]
          : p.variantChecks?.length ? p.variantChecks
            : nextPremium !== undefined
              ? (info.variants?.length ? info.variants.map((v) => ({ price: v.price, compareAtPrice: v.compareAt })) : info.price != null ? [{ price: info.price, compareAtPrice: info.compareAt }] : [])
              : [];
        if (prices.length) {
          try { await assertPremiumGap(this.premium, store, nextPremium !== undefined ? nextPremium : doc.premiumDiscountPercent, prices, doc.premiumOptOut === true && nextPremium === undefined); } catch (e: any) { fail(errText(e)); }
        }
      }
      planned.push(p);
    }
    return { planned, truncated, store };
  }

  /** Variant rows of one product (see plan). Fills p.variantOps / p.changes / errors; writes nothing. */
  private planVariants(o: { p: PlannedRow; group: { sheetRow: number; cells: Record<string, string> }[]; info: EditProductInfo; multi: boolean; store: any; fail: (m: string) => void; guard: (fn: () => void) => void }) {
    const { p, group, info, multi, store, fail, guard } = o;
    const vlist = info.variants ?? [];
    const vmap = new Map(vlist.map((v) => [v.id, v]));
    const vname = (v: { options: { value: string }[] }) => (v.options.length ? v.options.map((x) => x.value).join(' / ') : 'default');
    const LBL: Record<string, string> = { price: 'Price', compare: 'Compare-at price', stock: 'Stock', weight: 'Weight', opt1n: 'Variant name', opt1v: 'Variant value', opt2n: 'Variant 2 name', opt2v: 'Variant 2 value', opt3n: 'Variant 3 name', opt3v: 'Variant 3 value', variantPhoto: 'Variant photo' };
    const lower = (s: string) => s.trim().toLowerCase();
    const buildOptions = (get: (k: string) => string, where: string): { name: string; value: string }[] | null => {
      const out: { name: string; value: string }[] = [];
      for (const n of [1, 2, 3]) {
        const name = (get(`opt${n}n`) ?? '').trim(); const value = (get(`opt${n}v`) ?? '').trim();
        if (!name && !value) continue;
        if (!name || !value) { fail(`${where}: variant ${n} needs both a name and a value`); return null; }
        if (name.length > 40 || value.length > 40) { fail(`${where}: variant names and values can be at most 40 characters`); return null; }
        out.push({ name, value });
      }
      return out;
    };
    const money = (txt: string, label: string) => {
      const t = EDIT_MONEY(txt);
      if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new BadRequestException(`${label} must be a plain number such as 1500 or 1500.50`);
      return Number(t);
    };
    const final: { key: string; options: { name: string; value: string }[] }[] = vlist.map((v) => ({ key: v.id, options: v.options }));
    const ops: NonNullable<PlannedRow['variantOps']> = [];
    const checks: { price: number; compareAtPrice: number | null }[] = [];
    let newCount = 0;

    group.forEach((vr, i) => {
      const c = vr.cells;
      const where = i === 0 ? 'Product row' : `Row ${vr.sheetRow}`;
      const get = (k: string) => (c[k] ?? '').trim();
      const vid = get('variantId');
      const v = vid ? vmap.get(vid) : undefined;
      if (vid && !v) { fail(`${where}: Variant ID not found on this product. Do not change it.`); return; }

      if (!v) {
        // A NEW variant.
        const filled = ['price', 'compare', 'stock', 'weight', 'opt1n', 'opt1v', 'opt2n', 'opt2v', 'opt3n', 'opt3v', 'variantPhoto'].some((k) => get(k) !== '');
        if (!filled) return;
        if (i === 0) { fail('Product row: Variant ID is empty. Do not delete it. To add a variant, use a new row below the product.'); return; }
        guard(() => {
          const options = buildOptions(get, where);
          if (!options) return;
          if (!options.length) throw new BadRequestException(`${where}: a new variant needs a variant name and value`);
          const price = money(get('price'), `${where}: price`);
          const cmpTxt = get('compare'); const compareAt = cmpTxt ? money(cmpTxt, `${where}: compare-at price`) : null;
          if (price === 0) throw new BadRequestException(`${where}: price cannot be 0 here. To give a product away free, use the Edit product page.`);
          assertPriceRules({ price, compareAtPrice: compareAt, currency: store.baseCurrency });
          if (!/^\d+$/.test(get('stock'))) throw new BadRequestException(`${where}: stock is required (whole number)`);
          const stock = Number(get('stock')); assertStockRule(stock, false);
          const weight = cleanShippingWeight(get('weight') || (vlist[0]?.weight ?? ''), true);
          const photo = get('variantPhoto'); const img = photo ? EDIT_HTTP_URL(photo) : null;
          if (photo && !img) throw new BadRequestException(`${where}: variant photo must be a full https:// link`);
          ops.push({ create: true, dto: { price, compareAtPrice: compareAt, stock, shippingWeight: weight, options, images: img ? [img] : [] } });
          checks.push({ price, compareAtPrice: compareAt });
          final.push({ key: `new${newCount++}`, options });
          p.changes.push({ field: 'variant', label: `New variant (${options.map((x) => x.value).join(' / ')})`, from: '', to: `price ${price}, stock ${stock}` });
        });
        return;
      }

      // An existing variant: only the cells that changed.
      const curV = editVariantCells(v);
      const subV: Record<string, string> = {};
      for (const k of VARIANT_KEYS) if (k in c) { const s = normEditCell(k, c[k]); if (s !== normEditCell(k, curV[k] ?? '')) subV[k] = s; }
      if (!multi) for (const k of ['price', 'compare', 'stock', 'weight']) delete subV[k]; // single variant: the product-row path above handles these
      if (!Object.keys(subV).length) return;
      const vn = vname(v);
      const vnote = (k: string) => p.changes.push({ field: `variant:${k}`, label: `${LBL[k]} (${vn})`, from: curV[k] ?? '', to: subV[k] });
      const dto: Record<string, any> = {};
      guard(() => {
        if (['opt1n', 'opt1v', 'opt2n', 'opt2v', 'opt3n', 'opt3v'].some((k) => k in subV)) {
          const options = buildOptions((k) => (k in subV ? subV[k] : curV[k] ?? ''), where);
          if (!options) return;
          if (vlist.length > 1 && options.map((x) => lower(x.name)).sort().join('|') !== v.options.map((x) => lower(x.name)).sort().join('|')) {
            throw new BadRequestException(`${where}: variant names cannot be changed here when a product has several variants (only the values). Use the Edit product page.`);
          }
          dto.options = options; final.find((f) => f.key === v.id)!.options = options;
          for (const k of ['opt1n', 'opt1v', 'opt2n', 'opt2v', 'opt3n', 'opt3v']) if (k in subV) vnote(k);
        }
        if ('price' in subV || 'compare' in subV) {
          const priceTxt = 'price' in subV ? subV.price : curV.price; const cmpTxt = 'compare' in subV ? subV.compare : curV.compare;
          const price = money(priceTxt, `${where}: price`); const compareAt = cmpTxt ? money(cmpTxt, `${where}: compare-at price`) : null;
          if (price === 0 && Number(v.price) !== 0) throw new BadRequestException(`${where}: to give a product away free, use the Edit product page (Free).`);
          assertPriceRules({ price, compareAtPrice: compareAt, currency: store.baseCurrency });
          if ('price' in subV) { dto.price = price; vnote('price'); }
          if ('compare' in subV) { dto.compareAtPrice = compareAt; vnote('compare'); }
          checks.push({ price, compareAtPrice: compareAt });
        }
        if ('stock' in subV) {
          if (v.unlimited) throw new BadRequestException(`${where}: stock cannot be changed here (unlimited stock).`);
          if (!/^\d+$/.test(subV.stock)) throw new BadRequestException(`${where}: stock must be a whole number`);
          assertStockRule(Number(subV.stock), false); dto.stock = Number(subV.stock); vnote('stock');
        }
        if ('weight' in subV) { dto.shippingWeight = cleanShippingWeight(subV.weight, true); vnote('weight'); }
        if ('variantPhoto' in subV) {
          if (!subV.variantPhoto) dto.images = [];
          else { const u = EDIT_HTTP_URL(subV.variantPhoto); if (!u) throw new BadRequestException(`${where}: variant photo must be a full https:// link`); dto.images = [u, ...(v.images ?? []).slice(1)]; }
          vnote('variantPhoto');
        }
        if (Object.keys(dto).length) ops.push({ id: v.id, dto });
      });
    });

    // The finished set of variants must be consistent: same names everywhere, every combination different, at most 60.
    if (final.length > 1 && !p.errors.length) {
      if (final.length > 60) fail('At most 60 variants per product.');
      else if (final.some((f) => !f.options.length)) fail('When a product has several variants, every variant needs a variant name and value (fill them on the first variant too).');
      else {
        const names = new Set(final.map((f) => f.options.map((x) => lower(x.name)).sort().join('|')));
        const combos = final.map((f) => f.options.map((x) => `${lower(x.name)}=${lower(x.value)}`).sort().join('|'));
        if (names.size > 1) fail('Every variant of one product must use the same variant names (for example Size and Colour on every row).');
        else if (new Set(combos).size !== combos.length) fail('Two variants have the same combination of values. Each variant needs a different one.');
      }
    }
    // Updates first, then new variants (so a first variant that just got its name exists before the others are added).
    p.variantOps = [...ops.filter((x) => !x.create), ...ops.filter((x) => x.create)];
    p.variantChecks = checks;
  }

  async editPreview(sellerId: string, storeId: string, buffer: Buffer) {
    const { planned, truncated } = await this.plan(sellerId, storeId, buffer);
    const changed = planned.filter((p) => p.changes.length || p.errors.length);
    return {
      success: true,
      data: {
        total: planned.length, truncated, unchanged: planned.length - changed.length,
        ok: planned.filter((p) => p.changes.length && !p.errors.length).length, failed: planned.filter((p) => p.errors.length).length,
        rows: changed.map((p) => ({ sheetRow: p.sheetRow, id: p.id, name: p.name, errors: p.errors, changes: p.changes })),
      },
    };
  }

  /** Apply one chunk (EDIT_PAGE changed products) so a 1,000 row file never hits a request timeout. The web repeats with `next`. */
  async editCommit(sellerId: string, storeId: string, buffer: Buffer, from: number) {
    const { planned, store } = await this.plan(sellerId, storeId, buffer);
    const todo = planned.filter((p) => p.changes.length && !p.errors.length);
    const start = Math.max(0, Number.isFinite(from) ? from : 0);
    const chunk = todo.slice(start, start + EDIT_PAGE);
    const slots: ({ sheetRow: number; name: string; ok: boolean; message: string } | undefined)[] = new Array(chunk.length);

    const applyOne = async (p: PlannedRow, idx: number) => {
      const results = { push: (r: { sheetRow: number; name: string; ok: boolean; message: string }) => { slots[idx] = r; } };
      try {
        if (Object.keys(p.edit).length) await this.products.editProduct(sellerId, { productId: p.id, ...p.edit });
        if (p.price && p.variantId) {
          await this.db.repositories.productVariantModel.updateOne({ _id: p.variantId, isDelete: false }, { $set: { price: p.price.price, compareAtPrice: p.price.compareAt } });
        }
        // Variants: existing ones are updated first, then new ones are added (same rules as the product page).
        for (const op of p.variantOps ?? []) {
          if (op.create) await this.variants.addVariant(sellerId, p.id, op.dto as any);
          else await this.variants.updateVariant(sellerId, p.id, op.id!, op.dto as any);
        }
        if (p.weight !== undefined && p.variantId) {
          await this.db.repositories.productVariantModel.updateOne({ _id: p.variantId, isDelete: false }, { $set: { shippingWeight: p.weight } });
        }
        if (p.stock !== undefined) {
          const r: any = await this.stock.bulkAdjustStock(sellerId, storeId, { ids: [p.id], mode: 'set', value: p.stock });
          const sk = r?.data?.skipped?.[0];
          if (sk) throw new BadRequestException(sk.reason || 'Stock was not changed');
        }
        if (p.activate !== undefined) {
          const r: any = await this.bulk.bulkSetStatus(sellerId, { ids: [p.id], active: p.activate });
          const sk = r?.data?.skipped?.[0];
          if (sk) throw new BadRequestException(sk.reason || 'Status was not changed');
        }
        results.push({ sheetRow: p.sheetRow, name: p.name, ok: true, message: '' });
      } catch (e: any) {
        results.push({ sheetRow: p.sheetRow, name: p.name, ok: false, message: errText(e) });
      }
    };
    // A few products at a time (they are independent); a cursor shared by the workers keeps each product's own steps in order.
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(EDIT_CONCURRENCY, chunk.length) }, async () => {
      while (cursor < chunk.length) { const i = cursor++; await applyOne(chunk[i], i); }
    }));
    const results = slots.filter((x): x is NonNullable<typeof x> => !!x);
    const next = start + EDIT_PAGE < todo.length ? start + EDIT_PAGE : null;
    await this.activityLog.log({
      storeId, category: 'products', action: 'products_sheet_edited',
      description: `Excel edit: ${results.filter((r) => r.ok).length} product(s) updated, ${results.filter((r) => !r.ok).length} failed`,
      actorId: sellerId, actorRole: 'seller', targetType: 'store',
      metadata: { updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, currency: store.baseCurrency },
    } as any);
    return { success: true, data: { total: todo.length, processed: Math.min(todo.length, start + chunk.length), next, results } };
  }
}
