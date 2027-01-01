import { BadRequestException } from '@nestjs/common';
import { normalizeE164 } from '../phone-verification/phone-otp.util';

// Pure rules for guest Cash-on-Delivery checkout and the WhatsApp order link (no Nest/Mongo), unit-tested.

export const MAX_GUEST_LINES = 10;
export const MAX_GUEST_LINE_QUANTITY = 20;
export const MAX_GUEST_ORDERS_PER_DAY = 3;

export interface GuestOrderLine {
  productId: string;
  variantId: string;
  quantity: number;
}

export interface GuestOrderInput {
  lines: GuestOrderLine[];
  contact: { name: string; phoneE164: string; email: string | null };
  address: {
    addressLine1: string;
    addressLine2: string | null;
    city: string;
    state: string;
    zipCode: string;
  };
  /** Optional: most deliveries are priced per seller (no zones); a zone id from getShippingZones when the site uses zones. */
  shippingZoneId: string | null;
}

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;

/** Trimmed single-line text, or null when missing/blank. Control characters and angle brackets are removed. */
function text(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s ? s.slice(0, max) : null;
}

/**
 * Validates a guest COD order request. Throws a 400 with a buyer-readable message for the first problem found.
 * `website` is a honeypot field that real buyers never see: a filled one is rejected like any invalid request.
 */
export function parseGuestOrder(body: any): GuestOrderInput {
  if (!body || typeof body !== 'object')
    throw new BadRequestException('Invalid order request');
  if (typeof body.website === 'string' && body.website.trim())
    throw new BadRequestException('Invalid order request');

  const rawLines = Array.isArray(body.items) ? body.items : [];
  if (rawLines.length === 0)
    throw new BadRequestException('Add at least one item to order');
  if (rawLines.length > MAX_GUEST_LINES) {
    throw new BadRequestException(
      `A guest order can have at most ${MAX_GUEST_LINES} different items`,
    );
  }
  const merged = new Map<string, GuestOrderLine>();
  for (const l of rawLines) {
    const productId = typeof l?.productId === 'string' ? l.productId : '';
    const variantId = typeof l?.variantId === 'string' ? l.variantId : '';
    const quantity = Number(l?.quantity ?? 1);
    if (!OBJECT_ID.test(productId) || !OBJECT_ID.test(variantId))
      throw new BadRequestException('Invalid item in order');
    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_GUEST_LINE_QUANTITY
    ) {
      throw new BadRequestException(
        `Quantity must be between 1 and ${MAX_GUEST_LINE_QUANTITY}`,
      );
    }
    const key = `${productId}:${variantId}`;
    const prev = merged.get(key);
    const total = (prev?.quantity ?? 0) + quantity;
    if (total > MAX_GUEST_LINE_QUANTITY)
      throw new BadRequestException(
        `Quantity must be between 1 and ${MAX_GUEST_LINE_QUANTITY}`,
      );
    merged.set(key, { productId, variantId, quantity: total });
  }

  const c = body.contact ?? {};
  const name = text(c.name, 80);
  if (!name || name.length < 2)
    throw new BadRequestException('Please enter your name');
  const phoneE164 = normalizeE164(c.phone);
  if (!phoneE164)
    throw new BadRequestException(
      'Please enter a valid mobile number, e.g. 0300 1234567',
    );
  const emailRaw = text(c.email, 254);
  if (emailRaw && !EMAIL.test(emailRaw))
    throw new BadRequestException(
      'Please enter a valid email address, or leave it empty',
    );

  const a = body.address ?? {};
  const addressLine1 = text(a.addressLine1, 200);
  if (!addressLine1 || addressLine1.length < 5)
    throw new BadRequestException('Please enter your full delivery address');
  const city = text(a.city, 80);
  if (!city) throw new BadRequestException('Please enter your city');
  const state = text(a.state, 80) ?? city;
  const zipCode = text(a.zipCode, 12) ?? '00000';

  const zoneRaw =
    typeof body.shippingZoneId === 'string' ? body.shippingZoneId.trim() : '';
  if (zoneRaw && !OBJECT_ID.test(zoneRaw))
    throw new BadRequestException('Please choose your delivery area');
  const shippingZoneId = zoneRaw || null;

  return {
    lines: [...merged.values()],
    contact: {
      name,
      phoneE164,
      email: emailRaw ? emailRaw.toLowerCase() : null,
    },
    address: {
      addressLine1,
      addressLine2: text(a.addressLine2, 200),
      city,
      state,
      zipCode,
    },
    shippingZoneId,
  };
}

/** Placeholder email for a guest account (the email field is required and unique). Never receives mail. */
export function guestPlaceholderEmail(phoneE164: string): string {
  return `guest-${phoneE164.replace(/\D/g, '')}@guest.edudeen.invalid`;
}

/** "+923001234567" -> "+92 300 ***4567": enough for the buyer to recognise, not enough to harvest. */
export function maskPhone(phoneE164: string): string {
  const d = phoneE164.replace(/\D/g, '');
  if (d.startsWith('92') && d.length === 12)
    return `+92 ${d.slice(2, 5)} ***${d.slice(-4)}`;
  return `+${d.slice(0, Math.max(0, d.length - 4)).replace(/\d/g, '*')}${d.slice(-4)}`;
}

/** Digits of a WhatsApp number for a wa.me link, or null. Accepts Pakistani local forms and any +/00 number. */
export function whatsappDigits(raw: unknown): string | null {
  const e164 = normalizeE164(typeof raw === 'string' ? raw : '');
  if (e164) return e164.slice(1);
  // Business numbers can be landlines, which normalizeE164 (mobiles only for +92) rejects: accept a plain
  // international number of 10-15 digits written with + or 00.
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^(\+|00)[\d\s().-]+$/.test(s)) return null;
  const d = s.replace(/\D/g, '').replace(/^00/, '');
  return /^[1-9]\d{9,14}$/.test(d) ? d : null;
}

export interface WhatsAppOrderItem {
  name: string;
  quantity: number;
  price: number | null;
  currency: string | null;
  url: string;
  variantLabel?: string | null;
}

function money(amount: number | null, currency: string | null): string {
  if (amount === null || !Number.isFinite(amount)) return '';
  if (!currency || currency === 'PKR')
    return `Rs ${Math.round(amount).toLocaleString('en-US')}`;
  return `${currency} ${amount.toFixed(2)}`;
}

/** The prefilled WhatsApp message and its wa.me link for ordering one product. */
export function buildWhatsAppOrder(
  number: string,
  item: WhatsAppOrderItem,
): { url: string; message: string } {
  const price = money(item.price, item.currency);
  const each = price ? ` (${price} each)` : '';
  const variant = item.variantLabel ? ` - ${item.variantLabel}` : '';
  const message = [
    'Assalamu alaikum! I would like to order from Edudeen:',
    '',
    `${item.quantity} x ${item.name}${variant}${each}`,
    item.url,
    '',
    'Name:',
    'Delivery address and city:',
    'Payment: Cash on delivery',
  ].join('\n');
  return {
    url: `https://wa.me/${number}?text=${encodeURIComponent(message)}`,
    message,
  };
}
