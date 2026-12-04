/* eslint-disable prettier/prettier */
import { escapeHtml } from '../notifications/templates/notification-email.template';

const APP_NAME = process.env.APP_NAME || 'Edudeen';
const BRAND = '#174771';
const ROYAL = '#2F6AA8';
const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/$/, '');

export interface AlertItem {
  name: string;
  slug: string;
  /** Already formatted, e.g. "Rs 1,200" or "Free". */
  priceText: string;
  /** Struck-through list price, when the item is on sale. */
  wasText?: string;
  imageUrl?: string | null;
  /** One short line (store name, class, "Online course"...). */
  meta?: string;
}

/** Product / store links in alert mail carry utm tags so the admin can see which alert brought the visit. */
export function alertLink(path: string, campaign: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${WEB()}${path}${sep}utm_source=email&utm_medium=alert&utm_campaign=${encodeURIComponent(campaign)}`;
}

/** Cloudinary photos come back small and in a modern format; anything else is used as is (https only). */
export function emailImage(url?: string | null): string | null {
  if (!url || !/^https:\/\//i.test(url)) return null;
  if (/^https:\/\/res\.cloudinary\.com\/.+\/image\/upload\//i.test(url)) return url.replace('/image/upload/', '/image/upload/f_jpg,q_auto,w_240,h_240,c_pad,b_white/');
  return url;
}

function itemCard(it: AlertItem, campaign: string): string {
  const href = escapeHtml(alertLink(`/product/${encodeURIComponent(it.slug)}`, campaign));
  const img = emailImage(it.imageUrl);
  return `
  <tr><td style="padding:10px 0;border-top:1px solid #eef1f5;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td width="96" valign="top" style="padding-right:14px;">
        <a href="${href}" style="text-decoration:none;">${img
          ? `<img src="${escapeHtml(img)}" width="96" height="96" alt="${escapeHtml(it.name)}" style="display:block;width:96px;height:96px;object-fit:contain;border:1px solid #eef1f5;border-radius:8px;background:#fff;">`
          : `<div style="width:96px;height:96px;border-radius:8px;background:#eaf2f8;"></div>`}</a>
      </td>
      <td valign="top">
        <a href="${href}" style="color:#1a2433;font-weight:600;font-size:15px;line-height:1.35;text-decoration:none;">${escapeHtml(it.name)}</a>
        ${it.meta ? `<div style="color:#6b7686;font-size:12.5px;margin-top:3px;">${escapeHtml(it.meta)}</div>` : ''}
        <div style="margin-top:6px;font-size:15px;font-weight:700;color:${BRAND};">${escapeHtml(it.priceText)}${it.wasText ? ` <span style="color:#8a94a3;font-weight:400;font-size:13px;text-decoration:line-through;">${escapeHtml(it.wasText)}</span>` : ''}</div>
        <a href="${href}" style="display:inline-block;margin-top:8px;padding:8px 16px;background:${ROYAL};color:#fff;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none;">View product</a>
      </td>
    </tr></table>
  </td></tr>`;
}

/**
 * One shared layout for every alert mail (search alert, weekly digest, seller summary). `unsubscribeUrl` is
 * required: every alert e-mail must carry a working opt-out link (and the matching List-Unsubscribe header).
 */
export function alertEmailHtml(o: {
  preheader: string;
  title: string;
  intro: string;
  items?: AlertItem[];
  /** Headed groups of products (weekly digest). Rendered after `items`. */
  sections?: { heading: string; items: AlertItem[] }[];
  /** Extra HTML block (already escaped by the caller) shown after the items, e.g. seller stats. */
  extraHtml?: string;
  cta?: { label: string; path: string };
  campaign: string;
  unsubscribeUrl: string;
  reason: string;
}): string {
  const sections = (o.sections ?? []).filter((s) => s.items.length > 0).map((s) =>
    `<h2 style="margin:22px 0 4px;font-size:16px;color:${BRAND};">${escapeHtml(s.heading)}</h2><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${s.items.map((i) => itemCard(i, o.campaign)).join('')}</table>`).join('');
  const items = (o.items ?? []).map((i) => itemCard(i, o.campaign)).join('');
  const cta = o.cta
    ? `<p style="margin:22px 0 4px;"><a href="${escapeHtml(alertLink(o.cta.path, o.campaign))}" style="display:inline-block;padding:11px 22px;background:${BRAND};color:#fff;border-radius:8px;font-weight:600;font-size:14px;text-decoration:none;">${escapeHtml(o.cta.label)}</a></p>`
    : '';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(o.title)}</title></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;color:#1a2433;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(o.preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:20px 10px;"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;">
    <tr><td style="background:${BRAND};padding:18px 24px;color:#fff;font-size:20px;font-weight:700;letter-spacing:.3px;">${escapeHtml(APP_NAME)}</td></tr>
    <tr><td style="padding:24px;">
      <h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:#1a2433;">${escapeHtml(o.title)}</h1>
      <p style="margin:0 0 14px;font-size:14.5px;line-height:1.55;color:#4a5566;">${escapeHtml(o.intro)}</p>
      ${items ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table>` : ''}
      ${sections}
      ${o.extraHtml ?? ''}
      ${cta}
    </td></tr>
    <tr><td style="padding:16px 24px 22px;border-top:1px solid #eef1f5;color:#8a94a3;font-size:12px;line-height:1.55;">
      ${escapeHtml(o.reason)}<br>
      <a href="${escapeHtml(o.unsubscribeUrl)}" style="color:#8a94a3;">Unsubscribe from these e-mails</a> at any time.<br>
      © ${new Date().getFullYear()} ${escapeHtml(APP_NAME)}
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}
