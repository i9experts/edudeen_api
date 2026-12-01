/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { PremiumEntitlementsService } from '../premium/premium-entitlements.service';
import { assertPremiumGap } from '../premium/premium-gap';
import { ProductsService } from './products.service';
import { ProductBulkService } from './product-bulk.service';
import { ProductStockService } from './product-stock.service';
import { assertDescriptionRule, assertPriceRules, assertStockRule } from './price-rules.util';
import { assertText } from './product-input.util';
import { assertTitleRule, normalizeTitle } from './product-quality.util';
import {
  buildCreateWorkbook, buildEditWorkbook, createColumns, createTemplateCsv, editCellValues, editExportCsv, flattenCategories, normEditCell,
  parseCreateRows, parseEditRows, readSheet, statusLabel, classValue, EDIT_LANGUAGE_VALUE,
  type CategoryChoice, type EditChange, type EditProductInfo, type SheetType,
} from './product-sheet.util';

const EDIT_PAGE = 50;
const EXPORT_CAP = 2000;
const EDIT_LABELS: Record<string, string> = {
  title: 'Title', description: 'Description', price: 'Price', compare: 'Compare-at price', stock: 'Stock', classFrom: 'Class from', classTo: 'Class to',
  ageMin: 'Age from', ageMax: 'Age to', language: 'Language', tags: 'Tags', series: 'Series', seriesOrder: 'Position in series', author: 'Author', publisher: 'Publisher', status: 'Status',
};
const EDITABLE = Object.keys(EDIT_LABELS);

const errText = (e: any): string => { const m = e?.response?.message ?? e?.message ?? 'Could not update this product'; return Array.isArray(m) ? m.join(', ') : String(m); };

interface PlannedRow {
  sheetRow: number; id: string; name: string; errors: string[]; changes: EditChange[];
  edit: Record<string, any>; price?: { price: number; compareAt: number | null }; stock?: number; activate?: boolean;
  variantId?: string; storeId?: string;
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
    const vars: any[] = pids.length ? await (productVariantModel as any).find({ productId: { $in: pids }, isDelete: false }).select('productId price compareAtPrice stock unlimitedStock').lean() : [];
    const byProduct = new Map<string, any[]>();
    for (const v of vars) { const k = String(v.productId); (byProduct.get(k) ?? byProduct.set(k, []).get(k)!).push(v); }
    return docs.map((d) => {
      const vs = byProduct.get(String(d._id)) ?? [];
      const single = vs.length === 1 && d.deliveryFormat !== 'course' ? vs[0] : null;
      const info: EditProductInfo = {
        id: String(d._id), type: d.type, deliveryFormat: d.deliveryFormat ?? null, name: d.name ?? '', description: d.description ?? '', status: d.status ?? 'draft',
        price: single ? Number(single.price) : null, compareAt: single && single.compareAtPrice ? Number(single.compareAtPrice) : null,
        stock: single && d.type === 'physical' && !single.unlimitedStock ? Number(single.stock ?? 0) : null,
        priceEditable: !!single, stockEditable: !!single && d.type === 'physical' && !single.unlimitedStock,
        classFrom: d.classFrom ?? null, classTo: d.classTo ?? null, ageMin: d.ageMin ?? null, ageMax: d.ageMax ?? null, language: d.language ?? null,
        tags: d.tags ?? [], series: d.series ?? null, seriesOrder: d.seriesOrder ?? null, author: d.author ?? null, publisher: d.publisher ?? null,
      };
      return { info, doc: d, variant: single };
    });
  }

  async exportEdit(sellerId: string, storeId: string, format: 'xlsx' | 'csv') {
    const store = await this.ownStore(sellerId, storeId);
    const list = (await this.loadStoreProducts(storeId, sellerId)).map((x) => x.info);
    if (!list.length) throw new BadRequestException('You have no products to export yet.');
    if (format === 'csv') return { body: '﻿' + editExportCsv(list), contentType: 'text/csv; charset=utf-8', filename: 'edudeen-my-products.csv' };
    return { body: await buildEditWorkbook(list, store.baseCurrency), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: 'edudeen-my-products.xlsx' };
  }

  /** Compare the file with the live products and validate every changed cell. Writes nothing. */
  private async plan(sellerId: string, storeId: string, buffer: Buffer) {
    const store = await this.ownStore(sellerId, storeId);
    const { rows, truncated } = await parseEditRows(buffer);
    const ids = [...new Set(rows.map((r) => r.id).filter((x) => isValidObjectId(x)))];
    const loaded = await this.loadStoreProducts(storeId, sellerId, ids);
    const byId = new Map(loaded.map((x) => [x.info.id, x]));
    const seen = new Set<string>();
    const planned: PlannedRow[] = [];

    for (const r of rows) {
      const p: PlannedRow = { sheetRow: r.sheetRow, id: r.id, name: '', errors: [], changes: [], edit: {} };
      const hit = byId.get(r.id);
      if (!hit) { p.errors.push(r.id ? 'This product was not found in your store (or it was deleted).' : 'Product ID is empty. Do not delete the Product ID column.'); planned.push(p); continue; }
      if (seen.has(r.id)) { p.errors.push('This product appears twice in the file.'); planned.push(p); continue; }
      seen.add(r.id);
      const { info, doc, variant } = hit;
      p.name = info.name; p.storeId = storeId; p.variantId = variant ? String(variant._id) : undefined;
      const cur = editCellValues(info);
      const sub: Record<string, string> = {};
      for (const k of EDITABLE) if (k in r.cells) { const s = normEditCell(k, r.cells[k]); if (s !== normEditCell(k, cur[k] ?? '')) sub[k] = s; }
      const note = (k: string) => p.changes.push({ field: k, label: EDIT_LABELS[k], from: cur[k] ?? '', to: sub[k] });
      const fail = (m: string) => p.errors.push(m);
      const guard = (fn: () => void) => { try { fn(); } catch (e: any) { fail(errText(e)); } };

      if ('title' in sub) guard(() => { assertText(sub.title, 'title', 200); const t = normalizeTitle(sub.title); assertTitleRule(t); p.edit.name = t; note('title'); });
      if ('description' in sub) guard(() => { assertDescriptionRule(sub.description); assertText(sub.description, 'description', 20000); p.edit.description = sub.description; note('description'); });
      if ('tags' in sub) guard(() => { const t = sub.tags ? sub.tags.split('|') : []; if (t.length > 30) throw new BadRequestException('At most 30 tags'); p.edit.tags = t; note('tags'); });
      for (const k of ['classFrom', 'classTo'] as const) if (k in sub) guard(() => { const v = classValue(sub[k]); if (v === 'bad') throw new BadRequestException(`${EDIT_LABELS[k]} "${sub[k]}" is not in the list`); p.edit[k] = v ?? ''; note(k); });
      for (const k of ['ageMin', 'ageMax', 'seriesOrder'] as const) if (k in sub) guard(() => { if (sub[k] && !/^\d+$/.test(sub[k])) throw new BadRequestException(`${EDIT_LABELS[k]} must be a whole number`); p.edit[k] = sub[k]; note(k); });
      if ('language' in sub) guard(() => { if (!sub.language) p.edit.language = ''; else { const l = EDIT_LANGUAGE_VALUE(sub.language); if (!l) throw new BadRequestException(`Language "${sub.language}" is not in the list`); p.edit.language = l; } note('language'); });
      for (const k of ['series', 'author', 'publisher'] as const) if (k in sub) { p.edit[k] = sub[k]; note(k); }
      if ('seriesOrder' in sub || 'series' in sub) { if (!(('series' in sub ? sub.series : cur.series) || '')) p.edit.seriesOrder = ''; }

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
      if (p.price && !p.errors.length) {
        try { await assertPremiumGap(this.premium, store, doc.premiumDiscountPercent, [{ price: p.price.price, compareAtPrice: p.price.compareAt }], doc.premiumOptOut === true); }
        catch (e: any) { fail(errText(e)); }
      }
      planned.push(p);
    }
    return { planned, truncated, store };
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
    const results: { sheetRow: number; name: string; ok: boolean; message: string }[] = [];

    for (const p of chunk) {
      try {
        if (Object.keys(p.edit).length) await this.products.editProduct(sellerId, { productId: p.id, ...p.edit });
        if (p.price && p.variantId) {
          await this.db.repositories.productVariantModel.updateOne({ _id: p.variantId, isDelete: false }, { $set: { price: p.price.price, compareAtPrice: p.price.compareAt } });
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
    }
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
