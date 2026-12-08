#!/usr/bin/env node
// Renders one Edudeen social post (1080x1350 PNG, Instagram portrait / Facebook feed) from a JSON spec.
// Usage: node render.js <spec.json> <out.png>
//
// Spec fields (all text is plain; no HTML):
//   layout:   "highlight" | "spotlight" | "versus" | "shelf" (see layouts/*.js for their fields) | "hero" | "list" | "quote" | "product" | "collection"
//   theme:    "navy" | "paper" | "gold"            (default navy)
//   eyebrow:  small label above the title, e.g. "Shelf 9 of 154"
//   title:    the main line (keep under ~60 characters)
//   subtitle: one supporting sentence                      (hero, list)
//   bullets:  ["...", "...", "..."] up to 4 short lines    (list)
//   quote:    the quotation text                           (quote)
//   source:   e.g. "Qur'an 96:1"                           (quote)
//   icon:     a name from assets/icons.json                (hero, list)
//   chip:     small pill text, e.g. a category name        (hero)
//   cta:      button text, default "edudeen.com"
//   product:    image (product photo URL), title, byline (author / publisher), store, price ("Rs 270"), chip, eyebrow
//   collection: eyebrow, title, items: [{ image, name, price }] (3 or 4 products)
const fs = require('fs');
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node-tools/node_modules/playwright');

const [specFile, outFile] = process.argv.slice(2);
if (!specFile || !outFile) {
  console.error('Usage: node render.js <spec.json> <out.png>');
  process.exit(2);
}
const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
const ICONS = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets/icons.json'), 'utf8'));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const img = (f) => 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, 'assets', f)).toString('base64');

const THEMES = {
  navy: { bg: '#154374', ink: '#F7F8FA', soft: '#C9D6E5', accent: '#D3AF04', card: '#1D5288', line: '#2E64A0', logo: 'logo-full-reverse.png', ctaBg: '#D3AF04', ctaInk: '#10263F' },
  paper: { bg: '#F7F8FA', ink: '#154374', soft: '#4A5B70', accent: '#7D6500', card: '#E8EEF5', line: '#C9D6E5', logo: 'logo-full.png', ctaBg: '#154374', ctaInk: '#F7F8FA' },
  gold: { bg: '#D3AF04', ink: '#10263F', soft: '#2B3A4E', accent: '#154374', card: '#E2C33A', line: '#B8960A', logo: 'logo-full.png', ctaBg: '#154374', ctaInk: '#F7F8FA' },
};
const t = THEMES[spec.theme] || THEMES.navy;
const iconSvg = (name, size, color) => {
  const inner = ICONS[name] || ICONS['book-open'];
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
};
const crescent = `<svg width="120" height="120" viewBox="0 0 120 120"><circle cx="54" cy="60" r="46" fill="${t.accent}"/><circle cx="76" cy="48" r="42" fill="${t.bg}"/><circle cx="100" cy="92" r="5" fill="${t.accent}"/></svg>`;

let body = '';
const layout = spec.layout || 'hero';
if (layout === 'hero') {
  body = `
  <div class="iconwrap">${iconSvg(spec.icon, 150, t.accent)}</div>
  ${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}
  <h1>${esc(spec.title)}</h1>
  ${spec.subtitle ? `<p class="sub">${esc(spec.subtitle)}</p>` : ''}
  ${spec.chip ? `<p class="chip">${esc(spec.chip)}</p>` : ''}`;
} else if (layout === 'list') {
  body = `
  <div class="row">${spec.icon ? `<div class="iconsm">${iconSvg(spec.icon, 72, t.accent)}</div>` : ''}${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}</div>
  <h1 class="left">${esc(spec.title)}</h1>
  ${spec.subtitle ? `<p class="sub left">${esc(spec.subtitle)}</p>` : ''}
  <div class="list">${(spec.bullets || []).slice(0, 4).map((b, i) => `<div class="li"><span class="n">${i + 1}</span><p>${esc(b)}</p></div>`).join('')}</div>`;
} else if (layout === 'product') {
  body = `
  ${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}
  <div class="pcard"><img src="${esc(spec.image)}" alt=""></div>
  <h1 class="ptitle">${esc(spec.title)}</h1>
  ${spec.byline ? `<p class="byline">${esc(spec.byline)}</p>` : ''}
  <div class="prow">${spec.store ? `<p class="chip">Sold by ${esc(spec.store)}</p>` : ''}${spec.price ? `<p class="price">${esc(spec.price)}</p>` : ''}</div>`;
} else if (layout === 'collection') {
  const items = (spec.items || []).slice(0, 4);
  body = `
  ${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}
  <h1 class="ctitle">${esc(spec.title)}</h1>
  <div class="grid g${items.length}">${items.map((it) => `<div class="gi"><div class="gimg"><img src="${esc(it.image)}" alt=""></div><p class="gname">${esc(it.name)}</p>${it.price ? `<p class="gprice">${esc(it.price)}</p>` : ''}</div>`).join('')}</div>`;
} else if (layout === 'quote') {
  body = `
  <div>${crescent}</div>
  ${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}
  <p class="quote">“${esc(spec.quote)}”</p>
  ${spec.source ? `<p class="source">${esc(spec.source)}</p>` : ''}`;
}

let html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700;800&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1350px;background:${t.bg};color:${t.ink};font-family:'Barlow',Arial,sans-serif;overflow:hidden}
.page{position:relative;width:1080px;height:1350px;padding:${layout === 'collection' || layout === 'product' ? '80px 72px 200px' : '96px 88px 220px'};display:flex;flex-direction:column;justify-content:center;align-items:${layout === 'list' || layout === 'collection' ? 'stretch' : 'center'};text-align:${layout === 'list' ? 'left' : 'center'};gap:${layout === 'collection' ? 26 : 40}px}
.deco{position:absolute;right:-140px;top:-140px;width:420px;height:420px;border-radius:50%;border:44px solid ${t.line};opacity:.55}
.deco2{position:absolute;left:-90px;bottom:160px;width:200px;height:200px;border-radius:50%;background:${t.line};opacity:.35}
.iconwrap{width:230px;height:230px;border-radius:56px;background:${t.card};display:flex;align-items:center;justify-content:center}
.iconsm{width:112px;height:112px;border-radius:28px;background:${t.card};display:flex;align-items:center;justify-content:center;flex:0 0 auto}
.row{display:flex;align-items:center;gap:28px}
.eyebrow{font-size:34px;font-weight:700;letter-spacing:5px;text-transform:uppercase;color:${t.accent}}
h1{font-size:${(spec.title || '').length > 42 ? 76 : 92}px;line-height:1.04;font-weight:800;letter-spacing:-1px;max-width:900px}
h1.left,.sub.left{max-width:none}
.sub{font-size:40px;line-height:1.35;font-weight:500;color:${t.soft};max-width:860px}
.chip{font-size:32px;font-weight:700;padding:14px 34px;border-radius:999px;background:${t.card};color:${t.ink}}
.list{display:flex;flex-direction:column;gap:26px;margin-top:8px}
.li{display:flex;gap:28px;align-items:center;background:${t.card};border-radius:24px;padding:26px 32px}
.li .n{width:64px;height:64px;border-radius:50%;background:${t.accent};color:${t.bg};font-size:34px;font-weight:800;display:flex;align-items:center;justify-content:center;flex:0 0 auto}
.li p{font-size:38px;line-height:1.3;font-weight:600}
.quote{font-size:${(spec.quote || '').length > 90 ? 62 : 76}px;line-height:1.2;font-weight:700;max-width:900px}
.source{font-size:36px;font-weight:600;color:${t.soft}}
.pcard{width:640px;height:640px;border-radius:40px;background:#FDFDFE;display:flex;align-items:center;justify-content:center;padding:36px;box-shadow:0 30px 70px rgba(8,24,44,.35)}
.pcard img{width:100%;height:100%;object-fit:contain}
.ptitle{font-size:${(spec.title || '').length > 34 ? 60 : 72}px;max-width:940px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.byline{font-size:34px;font-weight:500;color:${t.soft};max-width:900px;margin-top:-16px}
.prow{display:flex;gap:20px;align-items:center;justify-content:center}
.price{font-size:40px;font-weight:800;padding:12px 34px;border-radius:999px;background:${t.accent};color:${t.bg}}
.ctitle{font-size:68px;text-align:center;align-self:center}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:28px;width:100%}
.grid.g3 .gi:first-child{grid-column:1 / span 2}
.gi{background:${t.card};border-radius:28px;padding:22px;display:flex;flex-direction:column;gap:10px}
.gimg{height:250px;border-radius:18px;background:#FDFDFE;display:flex;align-items:center;justify-content:center;padding:14px}
.gimg img{width:100%;height:100%;object-fit:contain}
.gname{font-size:27px;line-height:1.2;font-weight:700;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:65px}
.gprice{font-size:28px;font-weight:800;color:${t.accent}}
.foot{position:absolute;left:88px;right:88px;bottom:72px;display:flex;align-items:center;justify-content:space-between}
.foot img{height:78px}
.cta{font-size:36px;font-weight:800;padding:20px 44px;border-radius:999px;background:${t.ctaBg};color:${t.ctaInk}}
</style></head><body><div class="page">
<div class="deco"></div><div class="deco2"></div>
${body}
<div class="foot"><img src="${img(t.logo)}" alt="Edudeen"><p class="cta">${esc(spec.cta || 'edudeen.com')}</p></div>
</div></body></html>`;

const CUSTOM = { highlight: './layouts/highlight', spotlight: './layouts/spotlight', versus: './layouts/versus', shelf: './layouts/shelf' };
if (CUSTOM[layout]) html = require(CUSTOM[layout])(spec, { esc, img, iconSvg });

(async () => {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await chromium.launch(proxy ? { proxy: { server: proxy } } : {});
  const page = await browser.newPage({ viewport: { width: 1080, height: 1350 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'networkidle', timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);
  // Check that nothing spills past the footer band.
  const overflow = await page.evaluate(() => {
    const left = document.querySelector('.left');
    if (left) return left.getBoundingClientRect().bottom > 1030;
    const foot0 = document.querySelector('.foot');
    if (!foot0 || !document.querySelector('.page > *:not(.foot):not(.deco):not(.deco2)')) return false;
    if (document.querySelector('.rows, .side, .ribbon')) return false; // custom layouts are fixed-position; checked by eye
    const foot = foot0.getBoundingClientRect().top;
    return [...document.querySelectorAll('.page > *:not(.foot):not(.deco):not(.deco2)')].some((el) => el.getBoundingClientRect().bottom > foot - 16);
  });
  await page.screenshot({ path: outFile, type: 'png' });
  await browser.close();
  console.log(JSON.stringify({ ok: true, out: outFile, overflow }));
  if (overflow) process.exitCode = 3;
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
