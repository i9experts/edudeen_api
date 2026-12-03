/* eslint-disable prettier/prettier */
/**
 * Growth Intelligence: pure rules (no database) for tracking, attribution, funnels, cohorts, targets and alerts,
 * so the numbers leadership decides on are tested on their own.
 */

export const EVENT_TYPES = ['page_view', 'product_view', 'search', 'add_to_cart', 'checkout_start', 'purchase', 'signup'] as const;
export type GrowthEventType = (typeof EVENT_TYPES)[number];

/** The buyer funnel, in order. A session reaches a step when it sent that event (or a later one). */
export const FUNNEL_STEPS = ['visit', 'product_view', 'add_to_cart', 'checkout_start', 'purchase'] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

/** Where a visit came from, in words a marketing meeting uses. */
export const CHANNELS = [
  'google_ads', 'google_search', 'facebook', 'instagram', 'whatsapp', 'youtube', 'tiktok', 'email', 'sms',
  'other_search', 'other_social', 'referral', 'campaign', 'direct',
] as const;
export type Channel = (typeof CHANNELS)[number];

export const CHANNEL_LABEL: Record<Channel, string> = {
  google_ads: 'Google Ads', google_search: 'Google search', facebook: 'Facebook', instagram: 'Instagram', whatsapp: 'WhatsApp',
  youtube: 'YouTube', tiktok: 'TikTok', email: 'Email', sms: 'SMS', other_search: 'Other search engines', other_social: 'Other social',
  referral: 'Other websites', campaign: 'Other campaigns', direct: 'Direct / unknown',
};

/** Channels a team can enter ad spend for. */
export const SPEND_CHANNELS: Channel[] = ['google_ads', 'facebook', 'instagram', 'whatsapp', 'youtube', 'tiktok', 'email', 'sms', 'other_social', 'campaign'];

const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().toLowerCase().slice(0, max) : '');

/** Host of a referrer URL, or '' (never the path: it can carry private tokens). */
export function referrerHost(ref: unknown): string {
  if (typeof ref !== 'string' || !ref) return '';
  try { return new URL(ref).hostname.toLowerCase().replace(/^www\./, '').slice(0, 100); } catch { return ''; }
}

/**
 * Channel from UTM tags first (a campaign link says what it is), then the referrer. Our own pages and an empty
 * referrer are direct. Paid Google is recognised by gclid or utm_medium cpc/ppc/paid.
 */
export function classifyChannel(input: { source?: unknown; medium?: unknown; campaign?: unknown; referrer?: unknown; gclid?: unknown; fbclid?: unknown }): Channel {
  const s = clip(input.source, 60), m = clip(input.medium, 60);
  const host = referrerHost(input.referrer);
  const paid = /^(cpc|ppc|paid|paidsearch|paid_search|display|cpm|ads?)$/.test(m);
  const has = (re: RegExp) => re.test(s) || re.test(host);
  if (input.gclid || (paid && has(/google/))) return 'google_ads';
  if (has(/whatsapp|wa\.me/)) return 'whatsapp';
  if (input.fbclid || has(/facebook|fb\.com|^fb$|messenger/)) return 'facebook';
  if (has(/instagram|^ig$/)) return 'instagram';
  if (has(/youtube|youtu\.be/)) return 'youtube';
  if (has(/tiktok/)) return 'tiktok';
  if (m === 'email' || has(/mail|newsletter|brevo|sendinblue/)) return 'email';
  if (m === 'sms' || s === 'sms') return 'sms';
  if (has(/google/)) return 'google_search';
  if (has(/bing|yahoo|duckduckgo|yandex|baidu|ecosia/)) return 'other_search';
  if (has(/twitter|^t\.co$|x\.com|linkedin|pinterest|snapchat|reddit|telegram|threads/)) return 'other_social';
  if (s || m || clip(input.campaign, 60)) return 'campaign';
  if (host && !/(^|\.)edudeen\.com$/.test(host)) return 'referral';
  return 'direct';
}

export type Device = 'mobile' | 'tablet' | 'desktop' | 'other';
export function deviceOf(ua: unknown): Device {
  const s = typeof ua === 'string' ? ua : '';
  if (/iPad|Tablet|(Android(?!.*Mobile))/i.test(s)) return 'tablet';
  if (/Mobi|iPhone|Android/i.test(s)) return 'mobile';
  if (/Windows|Macintosh|Linux|CrOS/i.test(s)) return 'desktop';
  return 'other';
}

/** City/country names from the edge: letters, spaces, dots, dashes. */
export function cleanPlace(v: unknown, max = 60): string {
  if (typeof v !== 'string') return '';
  return v.normalize('NFC').replace(/[^\p{L}\p{M}\s.'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** A search term as people group it: lower case, single spaces, no punctuation at the ends. */
export function normaliseTerm(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.normalize('NFC').toLowerCase().replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').slice(0, 80);
}

export const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v);
/** Visitor / session ids made by the browser: random, 8 to 40 safe characters. */
export const isClientId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(v);

// ── dates (Pakistan time, like every Edudeen report) ─────────────────────
const PKT = 5 * 3600 * 1000;
export const pktDay = (d: Date = new Date()) => new Date(d.getTime() + PKT).toISOString().slice(0, 10);
export const pktMonth = (d: Date = new Date()) => pktDay(d).slice(0, 7);
/** Start of a PKT day / month as a UTC instant. */
export const dayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - PKT);
export const monthStart = (month: string) => dayStart(`${month}-01`);
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return t.toISOString().slice(0, 7);
}
export function monthsBetween(a: string, b: string): number {
  const [ya, ma] = a.split('-').map(Number), [yb, mb] = b.split('-').map(Number);
  return (yb - ya) * 12 + (mb - ma);
}
export const isMonth = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
export const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/** A reporting window from query params, defaulting to the last `dflt` days, at most `maxDays` long. */
export function windowFrom(q: { from?: unknown; to?: unknown }, dflt = 30, maxDays = 366): { from: string; to: string; start: Date; end: Date } {
  const today = pktDay();
  let to = isDay(q.to) ? (q.to as string) : today;
  if (to > today) to = today;
  let from = isDay(q.from) ? (q.from as string) : pktDay(new Date(dayStart(to).getTime() - (dflt - 1) * 86400000 + PKT));
  if (from > to) from = to;
  const span = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (span > maxDays - 1) from = new Date(Date.parse(to) - (maxDays - 1) * 86400000).toISOString().slice(0, 10);
  return { from, to, start: dayStart(from), end: new Date(dayStart(to).getTime() + 86400000 - 1) };
}

// ── funnel ────────────────────────────────────────────────────────────────

/** Step counts → conversion from the previous step and from the start. */
export function funnelRows(counts: Record<FunnelStep, number>) {
  const first = counts.visit || 0;
  return FUNNEL_STEPS.map((step, i) => {
    const n = counts[step] || 0;
    const prev = i === 0 ? n : counts[FUNNEL_STEPS[i - 1]] || 0;
    return {
      step, count: n,
      fromPrevious: i === 0 ? 1 : prev > 0 ? n / prev : 0,
      fromStart: first > 0 ? n / first : 0,
      dropOff: i === 0 ? 0 : Math.max(0, prev - n),
    };
  });
}

// ── cohorts ───────────────────────────────────────────────────────────────

/**
 * Retention matrix. `activity` = for each member, the months they were active (e.g. bought). The cohort is the
 * first active month. Row = cohort; cell k = share of the cohort active k months later (k = 0 is always 100%).
 * Cells in the future (beyond `now`) are null, not 0.
 */
export function retentionMatrix(activity: Map<string, Set<string>>, now: string, maxOffset = 11) {
  const cohorts = new Map<string, string[]>();
  for (const [id, months] of activity) {
    if (!months.size) continue;
    const first = [...months].sort()[0];
    if (!cohorts.has(first)) cohorts.set(first, []);
    cohorts.get(first)!.push(id);
  }
  return [...cohorts.keys()].sort().map((cohort) => {
    const members = cohorts.get(cohort)!;
    const cells: (number | null)[] = [];
    for (let k = 0; k <= maxOffset; k++) {
      const m = addMonths(cohort, k);
      if (m > now) { cells.push(null); continue; }
      const active = members.filter((id) => activity.get(id)!.has(m)).length;
      cells.push(members.length ? active / members.length : 0);
    }
    return { cohort, size: members.length, cells };
  });
}

// ── targets and alerts ────────────────────────────────────────────────────

export type Rag = 'green' | 'amber' | 'red' | 'none';
/**
 * On track for the month? Compares the month-to-date value with the target pro-rated to today (`elapsed` = share
 * of the month gone). For a lower-is-better metric (cost per buyer, refund rate) the comparison flips.
 * ≥ 100% of pace = green, ≥ 85% = amber, else red.
 */
export function ragStatus(value: number | null, target: number | null, elapsed: number, lowerIsBetter = false, cumulative = true): Rag {
  if (value === null || target === null || !(target > 0)) return 'none';
  const pace = cumulative ? target * Math.max(0.0001, Math.min(1, elapsed)) : target;
  const ratio = lowerIsBetter ? (value > 0 ? pace / value : 1) : value / pace;
  if (ratio >= 1) return 'green';
  if (ratio >= 0.85) return 'amber';
  return 'red';
}

/**
 * Is this hour unusual? `history` = the same weekday-hour in recent weeks. Flags a drop (or a rise for "bad"
 * metrics) when the value is beyond `pct` of the usual level AND the usual level is big enough to mean something.
 */
export function anomaly(value: number, history: number[], opts: { direction: 'drop' | 'rise'; pct: number; minBaseline: number }) {
  const usable = history.filter((v) => Number.isFinite(v));
  if (usable.length < 2) return null;
  const sorted = [...usable].sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  if (median < opts.minBaseline) return null;
  const change = median > 0 ? (value - median) / median : 0;
  if (opts.direction === 'drop' && change <= -opts.pct) return { expected: median, change };
  if (opts.direction === 'rise' && change >= opts.pct) return { expected: median, change };
  return null;
}

export const pct = (v: number) => `${Math.round(v * 100)}%`;
export const round2 = (v: number) => Math.round(v * 100) / 100;
