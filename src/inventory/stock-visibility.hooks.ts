/* eslint-disable prettier/prettier */
import type { Schema } from 'mongoose';

/**
 * "A variant's stock changed" - detected in ONE place (the ProductVariant schema), so order deduction, returns/cancel
 * restocking, inline/bulk edits and the Edit form are all covered without touching any of that code. The hooks only hand
 * PRODUCT ids to `StockVisibilityBridge.handler` (set by StockVisibilityService); they never throw and never change a write.
 * `bulkWrite` does not run these hooks - the service's every-minute reconcile covers it.
 */
export const StockVisibilityBridge: { handler: ((productIds: string[]) => void) | null } = { handler: null };

function emit(ids: string[]) {
  try {
    if (ids.length && StockVisibilityBridge.handler) StockVisibilityBridge.handler([...new Set(ids.map(String))]);
  } catch { /* never affects a write */ }
}

const STOCK_KEYS = ['stock', 'unlimitedStock', 'isDelete'];
const touchesStock = (u: any): boolean => {
  if (!u || typeof u !== 'object') return false;
  const flat = [u, u.$set, u.$inc, u.$unset].filter(Boolean);
  return flat.some((o) => STOCK_KEYS.some((k) => k in o));
};

/** Product ids of the variants an update will touch (looked up BEFORE the update; the filter may stop matching afterwards). */
export async function productIdsForVariantUpdate(q: any): Promise<string[]> {
  try {
    if (!touchesStock(q.getUpdate?.())) return [];
    const rows = await q.model.find(q.getFilter()).select('productId').limit(500).lean();
    return rows.map((r: any) => String(r.productId));
  } catch { return []; }
}

export function attachStockVisibilityHooks(schema: Schema) {
  schema.post('save', function (doc: any) {
    if (doc?.productId) emit([String(doc.productId)]);
  });
  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate'] as const) {
    schema.pre(op, async function () {
      const q: any = this;
      q._stockProductIds = await productIdsForVariantUpdate(q);
    });
    schema.post(op, function () {
      emit((this as any)._stockProductIds ?? []);
    });
  }
}
