/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';

/**
 * AR Studio: Edudeen makes augmented-reality pages for publishers' printed books and charges per project.
 * Pure rules (quote maths, instalments, status changes, content validation, scan stats keys) live here so
 * they are tested without a database.
 */

export const AR_STATUSES = [
  'new',            // brief sent by the seller (or opened by Edudeen for them)
  'quoted',         // Edudeen sent a price
  'accepted',       // the seller accepted; first payment due
  'in_production',  // first payment received, Edudeen is building
  'in_review',      // sent to the seller to check on their phone
  'approved',       // the seller approved; balance still due
  'live',           // readers can scan it
  'paused',         // taken offline by Edudeen
  'declined',       // the seller declined the quote
  'cancelled',
] as const;
export type ArStatus = (typeof AR_STATUSES)[number];

export const AR_CURRENCIES = ['PKR', 'USD'] as const;
export type ArCurrency = (typeof AR_CURRENCIES)[number];

export const AR_LANGUAGES = ['en', 'ur', 'both'] as const;

export const MAX_QUOTE_LINES = 20;
export const MAX_PAGES = 300;
export const MAX_ITEMS_PER_PAGE = 20;
export const MAX_QUIZ_QUESTIONS = 10;
export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_BRIEF_ATTACHMENTS = 20;

/** Upload limits per asset kind (bytes). Kept small enough to load on mobile data. */
export const AR_ASSET_LIMITS = {
  image: 10 * 1024 * 1024,
  model: 25 * 1024 * 1024,
  video: 60 * 1024 * 1024,
  audio: 15 * 1024 * 1024,
  targets: 40 * 1024 * 1024,
} as const;
export type ArAssetKind = keyof typeof AR_ASSET_LIMITS;

export const AR_ASSET_EXTENSIONS: Record<ArAssetKind, string[]> = {
  image: ['jpg', 'jpeg', 'png', 'webp'],
  model: ['glb'],
  video: ['mp4', 'webm', 'mov'],
  audio: ['mp3', 'm4a', 'wav', 'ogg'],
  targets: ['mind'],
};

/** PKR is charged in whole rupees, USD to the cent. */
export function roundMoney(amount: number, currency: ArCurrency): number {
  return currency === 'PKR' ? Math.round(amount) : Math.round(amount * 100) / 100;
}

export interface QuoteLine { label: string; qty: number; unitPrice: number }
export interface QuoteInput { currency: ArCurrency; lines: QuoteLine[]; advancePercent: number; note: string; validDays: number }

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Checks and normalises a quote from the admin form. Throws 400 with a readable reason. */
export function normaliseQuote(body: any): QuoteInput & { total: number } {
  const currency = String(body?.currency ?? '').toUpperCase() as ArCurrency;
  if (!AR_CURRENCIES.includes(currency)) throw new BadRequestException('Choose PKR or USD');
  const raw = Array.isArray(body?.lines) ? body.lines : [];
  if (!raw.length) throw new BadRequestException('Add at least one line to the quote');
  if (raw.length > MAX_QUOTE_LINES) throw new BadRequestException(`At most ${MAX_QUOTE_LINES} lines`);
  const lines: QuoteLine[] = raw.map((l: any, i: number) => {
    const label = str(l?.label, 120);
    const qty = num(l?.qty);
    const unitPrice = num(l?.unitPrice);
    if (!label) throw new BadRequestException(`Line ${i + 1}: add a description`);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) throw new BadRequestException(`Line ${i + 1}: quantity must be between 1 and 10,000`);
    // A negative price is a discount line (e.g. "Launch discount"); the quote total still cannot go below zero.
    if (!Number.isFinite(unitPrice) || Math.abs(unitPrice) > 100_000_000) throw new BadRequestException(`Line ${i + 1}: enter a valid price`);
    return { label, qty: Math.round(qty * 100) / 100, unitPrice: roundMoney(unitPrice, currency) };
  });
  const total = roundMoney(lines.reduce((s, l) => s + l.qty * l.unitPrice, 0), currency);
  if (total < 0) throw new BadRequestException('Discounts cannot be more than the rest of the quote');
  const advancePercent = body?.advancePercent === undefined || body?.advancePercent === '' ? 0 : num(body.advancePercent);
  if (!Number.isFinite(advancePercent) || advancePercent < 0 || advancePercent >= 100) {
    throw new BadRequestException('Advance must be 0 (pay in full) or between 1 and 99 percent');
  }
  const validDays = body?.validDays === undefined || body?.validDays === '' ? 14 : num(body.validDays);
  if (!Number.isFinite(validDays) || validDays < 1 || validDays > 180) throw new BadRequestException('Quote validity must be 1 to 180 days');
  return { currency, lines, total, advancePercent: Math.round(advancePercent), note: str(body?.note, 2000), validDays: Math.round(validDays) };
}

// ── rate card ────────────────────────────────────────────────────────────────

/** How a rate-card item is counted on a quote: once per project, once per AR page in the brief, or per piece. */
export const RATE_UNITS = ['project', 'page', 'item'] as const;
export type RateUnit = (typeof RATE_UNITS)[number];
export interface RateCardItem { id: string; label: string; unit: RateUnit; pricePKR: number | null; priceUSD: number | null; auto: boolean }
export interface RateCard { items: RateCardItem[]; advancePercent: number; validDays: number; note: string }
export const MAX_RATE_ITEMS = 30;

/** What a new rate card starts with: the usual pieces of an AR job, prices left for Edudeen to fill in. */
export const DEFAULT_RATE_CARD: RateCard = {
  items: [
    { id: 'setup', label: 'Setup and design', unit: 'project', pricePKR: null, priceUSD: null, auto: true },
    { id: 'page', label: 'AR page', unit: 'page', pricePKR: null, priceUSD: null, auto: true },
    { id: 'model3d', label: '3D model', unit: 'item', pricePKR: null, priceUSD: null, auto: false },
    { id: 'video', label: 'Video', unit: 'item', pricePKR: null, priceUSD: null, auto: false },
    { id: 'audio', label: 'Audio with labels', unit: 'item', pricePKR: null, priceUSD: null, auto: false },
    { id: 'quiz', label: 'Quiz', unit: 'item', pricePKR: null, priceUSD: null, auto: false },
    { id: 'rush', label: 'Rush delivery', unit: 'project', pricePKR: null, priceUSD: null, auto: false },
  ],
  advancePercent: 50,
  validDays: 14,
  note: '',
};

const optPrice = (v: unknown, currency: ArCurrency, label: string): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = num(v);
  if (!Number.isFinite(n) || n < 0 || n > 100_000_000) throw new BadRequestException(`${label}: enter a valid ${currency} price or leave it blank`);
  return roundMoney(n, currency);
};

/** Checks and normalises the rate card from the admin form. Throws 400 with a readable reason. */
export function normaliseRateCard(body: any): RateCard {
  const raw = Array.isArray(body?.items) ? body.items : [];
  if (raw.length > MAX_RATE_ITEMS) throw new BadRequestException(`At most ${MAX_RATE_ITEMS} items`);
  const seen = new Set<string>();
  const items: RateCardItem[] = raw.map((it: any, i: number) => {
    const label = str(it?.label, 120);
    if (!label) throw new BadRequestException(`Item ${i + 1}: add a name`);
    const unit = String(it?.unit ?? '') as RateUnit;
    if (!RATE_UNITS.includes(unit)) throw new BadRequestException(`${label}: choose per project, per page or per item`);
    let id = str(it?.id, 40).replace(/[^a-zA-Z0-9_-]/g, '') || `item${i + 1}`;
    while (seen.has(id)) id = `${id}x`;
    seen.add(id);
    return { id, label, unit, pricePKR: optPrice(it?.pricePKR, 'PKR', label), priceUSD: optPrice(it?.priceUSD, 'USD', label), auto: it?.auto === true };
  });
  const advancePercent = body?.advancePercent === undefined || body?.advancePercent === '' ? 0 : num(body.advancePercent);
  if (!Number.isFinite(advancePercent) || advancePercent < 0 || advancePercent >= 100) throw new BadRequestException('Default advance must be 0 to 99 percent');
  const validDays = body?.validDays === undefined || body?.validDays === '' ? 14 : num(body.validDays);
  if (!Number.isFinite(validDays) || validDays < 1 || validDays > 180) throw new BadRequestException('Default validity must be 1 to 180 days');
  return { items, advancePercent: Math.round(advancePercent), validDays: Math.round(validDays), note: str(body?.note, 2000) };
}

export type InstalmentKey = 'full' | 'advance' | 'balance';
export interface Instalment { key: InstalmentKey; amount: number }

/** What the seller pays and when: in full, or an advance (work starts) and the balance. A free quote has none. */
export function instalmentsFor(total: number, advancePercent: number, currency: ArCurrency): Instalment[] {
  if (total <= 0) return [];
  if (!advancePercent) return [{ key: 'full', amount: roundMoney(total, currency) }];
  const advance = roundMoney((total * advancePercent) / 100, currency);
  return [
    { key: 'advance', amount: advance },
    { key: 'balance', amount: roundMoney(total - advance, currency) },
  ];
}

/** The smallest unit Stripe expects (paisa / cents). */
export function stripeUnitAmount(amount: number): number {
  return Math.round(amount * 100);
}

/** After a payment lands: what the project status becomes. */
export function statusAfterPayment(status: ArStatus, payments: { key: string; status: string }[]): ArStatus {
  const allPaid = payments.length > 0 && payments.every((p) => p.status === 'paid');
  const firstPaid = payments.length > 0 && payments[0].status === 'paid';
  if (status === 'accepted' && firstPaid) return 'in_production';
  if (status === 'approved' && allPaid) return 'live';
  return status;
}

/** After the seller approves the review: live straight away when everything is paid, otherwise waiting for the balance. */
export function statusAfterApproval(payments: { status: string }[]): ArStatus {
  return payments.every((p) => p.status === 'paid') ? 'live' : 'approved';
}

/** Which instalment the seller may pay now: the first unpaid one, and the balance only after the advance. */
export function payableInstalment(payments: { key: string; status: string }[], key: string): { ok: boolean; reason?: string } {
  const idx = payments.findIndex((p) => p.key === key);
  if (idx < 0) return { ok: false, reason: 'There is no such payment on this quote.' };
  const p = payments[idx];
  if (p.status === 'paid') return { ok: false, reason: 'This payment is already done.' };
  if (p.status === 'submitted') return { ok: false, reason: 'Your bank transfer is being checked by Edudeen.' };
  if (idx > 0 && payments[idx - 1].status !== 'paid') return { ok: false, reason: 'Pay the advance first.' };
  return { ok: true };
}

/** Short public code for the QR link (edudeen.com/ar/<code>): 8 chars, no look-alikes (0/o, 1/l/i). */
export function newArCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function newPreviewToken(): string {
  return randomBytes(18).toString('base64url');
}

export function isArCode(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z2-9]{8}$/.test(v);
}

// ── AR content (what appears on each page) ──────────────────────────────────

/** Asset URLs must be https on our own media host (or a test host in development). */
export function isAllowedAssetUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 1000) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && (u.hostname === 'res.cloudinary.com' || u.hostname.endsWith('.edudeen.com') || u.hostname === 'edudeen.com');
  } catch {
    return false;
  }
}

const clamp = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = num(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const bool = (v: unknown, dflt = false) => (typeof v === 'boolean' ? v : dflt);
const id = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(v) ? v : randomBytes(6).toString('base64url'));
const color = (v: unknown, dflt: string) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : dflt);

export type ArItemType = 'model' | 'video' | 'audio' | 'label' | 'quiz';

/** One thing on a page. Positions are page fractions: u from the left, v from the top (0..1). */
export function normaliseItem(raw: any, where: string): any {
  const type = raw?.type as ArItemType;
  const base = { id: id(raw?.id), type, name: str(raw?.name, 80) };
  switch (type) {
    case 'model':
      if (!isAllowedAssetUrl(raw?.url)) throw new BadRequestException(`${where}: upload the 3D model file`);
      return {
        ...base, url: raw.url,
        u: clamp(raw?.u, 0, 1, 0.5), v: clamp(raw?.v, 0, 1, 0.5), z: clamp(raw?.z, 0, 2, 0.05),
        scale: clamp(raw?.scale, 0.01, 5, 0.3),
        rotX: clamp(raw?.rotX, -360, 360, 0), rotY: clamp(raw?.rotY, -360, 360, 0), rotZ: clamp(raw?.rotZ, -360, 360, 0),
        animate: bool(raw?.animate, true), spin: bool(raw?.spin, false),
      };
    case 'video':
      if (!isAllowedAssetUrl(raw?.url)) throw new BadRequestException(`${where}: upload the video`);
      return {
        ...base, url: raw.url,
        u: clamp(raw?.u, 0, 1, 0.5), v: clamp(raw?.v, 0, 1, 0.5), w: clamp(raw?.w, 0.05, 2, 0.8),
        aspect: clamp(raw?.aspect, 0.1, 5, 0.5625), loop: bool(raw?.loop, true),
      };
    case 'audio':
      if (!isAllowedAssetUrl(raw?.url)) throw new BadRequestException(`${where}: upload the audio`);
      return { ...base, url: raw.url, title: str(raw?.title, 80) || 'Listen', titleUr: str(raw?.titleUr, 80), autoplay: bool(raw?.autoplay, false) };
    case 'label': {
      const text = str(raw?.text, 120);
      const textUr = str(raw?.textUr, 120);
      if (!text && !textUr) throw new BadRequestException(`${where}: a label needs text`);
      const hasTarget = raw?.tu !== undefined && raw?.tu !== null && raw?.tv !== undefined && raw?.tv !== null;
      return {
        ...base, text, textUr,
        u: clamp(raw?.u, 0, 1, 0.5), v: clamp(raw?.v, 0, 1, 0.5),
        tu: hasTarget ? clamp(raw.tu, 0, 1, 0.5) : null, tv: hasTarget ? clamp(raw.tv, 0, 1, 0.5) : null,
        size: clamp(raw?.size, 0.02, 0.2, 0.05), color: color(raw?.color, '#1E3A8A'), bg: color(raw?.bg, '#FFFFFF'),
      };
    }
    case 'quiz': {
      const qs = Array.isArray(raw?.questions) ? raw.questions : [];
      if (!qs.length) throw new BadRequestException(`${where}: add at least one quiz question`);
      if (qs.length > MAX_QUIZ_QUESTIONS) throw new BadRequestException(`${where}: at most ${MAX_QUIZ_QUESTIONS} questions`);
      const questions = qs.map((q: any, i: number) => {
        const text = str(q?.q, 200);
        const options = (Array.isArray(q?.options) ? q.options : []).map((o: unknown) => str(o, 80)).filter(Boolean);
        if (!text) throw new BadRequestException(`${where}: question ${i + 1} needs text`);
        if (options.length < 2 || options.length > 4) throw new BadRequestException(`${where}: question ${i + 1} needs 2 to 4 answers`);
        const answer = num(q?.answer);
        if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) throw new BadRequestException(`${where}: question ${i + 1}: choose the right answer`);
        return { q: text, options, answer };
      });
      return { ...base, title: str(raw?.title, 80) || 'Quick quiz', questions };
    }
    default:
      throw new BadRequestException(`${where}: unknown item type`);
  }
}

export function normalisePages(raw: unknown): any[] {
  if (!Array.isArray(raw)) throw new BadRequestException('pages must be a list');
  if (raw.length > MAX_PAGES) throw new BadRequestException(`At most ${MAX_PAGES} pages per project`);
  const seen = new Set<string>();
  return raw.map((p: any, i: number) => {
    const where = `Page ${i + 1}`;
    if (!isAllowedAssetUrl(p?.imageUrl)) throw new BadRequestException(`${where}: upload the page image`);
    const pid = id(p?.id);
    if (seen.has(pid)) throw new BadRequestException(`${where}: duplicate page id`);
    seen.add(pid);
    const items = Array.isArray(p?.items) ? p.items : [];
    if (items.length > MAX_ITEMS_PER_PAGE) throw new BadRequestException(`${where}: at most ${MAX_ITEMS_PER_PAGE} items`);
    return {
      id: pid,
      name: str(p?.name, 80) || `Page ${i + 1}`,
      imageUrl: p.imageUrl,
      width: Math.round(clamp(p?.width, 1, 20000, 1000)),
      height: Math.round(clamp(p?.height, 1, 20000, 1400)),
      items: items.map((it: any, j: number) => normaliseItem(it, `${where}, item ${j + 1}`)),
    };
  });
}

/** Fingerprint of the page images in order: the compiled targets file must match it, or it is out of date. */
export function pagesSignature(pages: { id: string; imageUrl: string }[]): string {
  return pages.map((p) => `${p.id}|${p.imageUrl}`).join('\n');
}

// ── Scans ───────────────────────────────────────────────────────────────────

export type ArDevice = 'android' | 'iphone' | 'ipad' | 'desktop' | 'other';

export function deviceFromUserAgent(ua: unknown): ArDevice {
  const s = typeof ua === 'string' ? ua : '';
  if (/iPad/i.test(s) || (/Macintosh/i.test(s) && /Mobile/i.test(s))) return 'ipad';
  if (/iPhone|iPod/i.test(s)) return 'iphone';
  if (/Android/i.test(s)) return 'android';
  if (/Windows|Macintosh|Linux|CrOS/i.test(s)) return 'desktop';
  return 'other';
}

/** Day in Pakistan time (YYYY-MM-DD), same day boundary as the rest of Edudeen's reports. */
export function pktDay(at: Date = new Date()): string {
  return new Date(at.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** City/country sent by the viewer (from the edge's geo headers): letters, spaces, dots and dashes only. */
export function cleanPlace(v: unknown, max = 60): string {
  if (typeof v !== 'string') return '';
  return v.normalize('NFC').replace(/[^\p{L}\p{M}\s.'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Labels for the timeline and notifications. */
export const AR_STATUS_LABEL: Record<ArStatus, string> = {
  new: 'Request received',
  quoted: 'Quote sent',
  accepted: 'Quote accepted, payment due',
  in_production: 'In production',
  in_review: 'Ready for your review',
  approved: 'Approved, balance due',
  live: 'Live',
  paused: 'Paused',
  declined: 'Quote declined',
  cancelled: 'Cancelled',
};
