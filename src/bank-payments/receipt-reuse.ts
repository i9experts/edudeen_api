/* eslint-disable prettier/prettier */
import type { Model } from 'mongoose';

export interface ReuseSource {
  model: Model<any>;
  /** Field holding the normalised transaction reference in this collection. */
  refField: string;
  /** The payment being checked (its own earlier upload is not a reuse). */
  excludeId?: string | null;
}

/**
 * Was this receipt (same image, or same transaction reference) already used for another payment to Edudeen —
 * a checkout bank transfer, a Premium payment or a plan / AI credit payment? Any hit means the team decides.
 */
export async function receiptUsedElsewhere(sources: ReuseSource[], hash: string | null, refKey: string | null): Promise<boolean> {
  if (!hash && !refKey) return false;
  for (const s of sources) {
    const or: Record<string, unknown>[] = [];
    if (hash) or.push({ proofHash: hash });
    if (refKey) or.push({ [s.refField]: refKey });
    const filter: Record<string, unknown> = { $or: or };
    if (s.excludeId) filter._id = { $ne: s.excludeId };
    if (await s.model.exists(filter)) return true;
  }
  return false;
}
