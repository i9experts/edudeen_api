/* eslint-disable prettier/prettier */
import type { Schema } from 'mongoose';

/**
 * "A product just went live" - detected in ONE place, the Product schema, so every path is covered (seller create, seller
 * edit, visibility toggle, admin approve, scheduled-publish cron) without touching products.service. Same idea as the
 * Order realtime hooks. The hooks only hand product ids to `ProductLiveBridge.handler` (set by SearchAlertService); they
 * never throw and never change a write. Plan-restore (a product paused by the plan coming back) is NOT a new product and
 * is skipped.
 */
export const ProductLiveBridge: { handler: ((ids: string[]) => void) | null } = { handler: null };

function emit(ids: string[]) {
  try {
    if (ids.length && ProductLiveBridge.handler) ProductLiveBridge.handler(ids.map(String));
  } catch { /* never affects a write */ }
}

const statusOf = (u: any): unknown => (u?.$set ? u.$set.status : u?.status);
// A plan restore or a stock restore brings an EXISTING listing back - never a new product.
const isPlanRestore = (u: any, filter: any) =>
  !!(u?.$unset && 'pausedFromStatus' in u.$unset)
  || !!(u?.$set && 'pausedByStockAt' in u.$set && u.$set.pausedByStockAt === null)
  || (filter && ('pausedFromStatus' in filter || 'pausedByStockAt' in filter));

/** Not-yet-active products an update-to-active would affect (empty for anything else, and for plan-restore). Exported for tests. */
export async function liveIdsForUpdate(q: any): Promise<string[]> {
  try {
    const update = q.getUpdate?.();
    if (statusOf(update) !== 'active' || isPlanRestore(update, q.getFilter?.())) return [];
    const rows = await q.model.find({ ...q.getFilter(), status: { $ne: 'active' } }).select('_id').limit(200).lean();
    return rows.map((r: any) => String(r._id));
  } catch { return []; }
}

export function attachProductLiveHooks(schema: Schema) {
  schema.pre('save', function () {
    try {
      const doc: any = this;
      doc.$locals.goesLive = doc.status === 'active' && doc.isDelete !== true && (doc.isNew || doc.isModified('status'));
    } catch { /* ignore */ }
  });
  schema.post('save', function (doc: any) {
    if (doc?.$locals?.goesLive) emit([String(doc._id)]);
  });

  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate'] as const) {
    // Before the update: which not-yet-active products does it match? (The filter may stop matching after the update.)
    schema.pre(op, async function () {
      const q: any = this;
      q._liveIds = await liveIdsForUpdate(q);
    });
    schema.post(op, function () {
      emit((this as any)._liveIds ?? []);
    });
  }
}
