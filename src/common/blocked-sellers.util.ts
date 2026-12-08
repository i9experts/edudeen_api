/* eslint-disable prettier/prettier */
import { DatabaseService } from '../database/databaseservice';

/** Ids (user/seller account ids) the signed-in viewer has blocked. Empty for guests. */
export async function blockedIdsFor(db: DatabaseService, viewerId?: string | null): Promise<string[]> {
  if (!viewerId) return [];
  const rows: any[] = await db.repositories.blockModel.find({ blockerId: String(viewerId) }).select('targetId').lean();
  return rows.map((r) => String(r.targetId));
}

/** Store ids owned by any blocked seller (UGC guideline: blocked sellers vanish from the blocker's listings). */
export async function blockedStoreIdsFor(db: DatabaseService, viewerId?: string | null): Promise<Set<string>> {
  const blocked = await blockedIdsFor(db, viewerId);
  if (!blocked.length) return new Set();
  const stores: any[] = await db.repositories.storeModel.find({ sellerId: { $in: blocked } }).select('_id').lean();
  return new Set(stores.map((s) => String(s._id)));
}
