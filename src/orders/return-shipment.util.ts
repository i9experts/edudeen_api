import { BadRequestException } from '@nestjs/common';

/**
 * Plain-text cleaning for the two small buyer/seller records added in Delivery Phase 2:
 *  - the buyer's tracking details when they send an approved return back
 *  - the seller's "delivery failed" report on a parcel they deliver themselves
 * Both only RECORD information: neither changes a status that moves money.
 */

/** Max failed-attempt reports on one package (stops spam; more cases go to Edudeen support). */
export const MAX_DELIVERY_ATTEMPTS = 5;

// HTML tags are removed so they can never reach an e-mail or a page as markup.
const str = (v: unknown) => (typeof v === 'string' ? v.replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim() : '');

export interface CleanReturnShipment {
  carrier: string;
  trackingNumber: string;
  note: string | null;
}

/** Buyer's return parcel: a carrier name and a tracking number are both required. */
export function cleanReturnShipment(raw: unknown): CleanReturnShipment {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('Carrier and tracking number are required');
  const t = raw as Record<string, unknown>;
  const carrier = str(t.carrier);
  if (!carrier) throw new BadRequestException('Choose the carrier you used');
  if (carrier.length > 60) throw new BadRequestException('Carrier name is too long (max 60 characters)');
  const trackingNumber = str(t.trackingNumber);
  if (!trackingNumber) throw new BadRequestException('Enter the tracking number of your parcel');
  if (trackingNumber.length > 60) throw new BadRequestException('Tracking number is too long (max 60 characters)');
  const note = str(t.note);
  if (note.length > 300) throw new BadRequestException('Note is too long (max 300 characters)');
  return { carrier, trackingNumber, note: note || null };
}

export interface CleanDeliveryFailed {
  reason: string;
  note: string | null;
}

/** Seller's report that their own delivery attempt failed: a short reason (3-200) and an optional note (<= 300). */
export function cleanDeliveryFailed(raw: unknown): CleanDeliveryFailed {
  const t = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const reason = str(t.reason);
  if (reason.length < 3) throw new BadRequestException('Tell the buyer briefly why the delivery failed');
  if (reason.length > 200) throw new BadRequestException('Reason is too long (max 200 characters)');
  const note = str(t.note);
  if (note.length > 300) throw new BadRequestException('Note is too long (max 300 characters)');
  return { reason, note: note || null };
}
