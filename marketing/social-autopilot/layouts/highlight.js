// "Product highlight" feed post (1080x1350), styled after the Edudeen brand mockup:
// light paper background with a faint Islamic star pattern, logo on top, gold eyebrow, navy headline,
// gold check-list, navy "Shop now" pill, product on a navy wave with a gold price badge, and a feature band.
//
// Spec: { layout: "highlight", eyebrow, title, description, bullets: [..up to 4], price, image, seller, cta,
//         features: [{ icon, title, text }] x3 (optional; defaults below) }
module.exports = function highlight(spec, { esc, img, iconSvg }) {
  const NAVY = '#154374', NAVY2 = '#1D5288', GOLD = '#D3AF04', INK = '#10263F', MUTED = '#4A5B70', PAPER = '#F7F8FA';
  const title = spec.title || '';
  const tSize = title.length > 46 ? 54 : title.length > 32 ? 62 : 72;
  const bullets = (spec.bullets || []).slice(0, 4);
  const features = spec.features || [
    { icon: 'banknote', title: 'Cash on Delivery', text: 'Pay at your door' },
    { icon: 'store', title: 'Trusted Sellers', text: 'Publishers you know' },
    { icon: 'truck', title: 'Delivered to You', text: 'Across Pakistan' },
  ];
  const check = `<svg width="34" height="34" viewBox="0 0 34 34"><circle cx="17" cy="17" r="17" fill="${GOLD}"/><path d="M10 17.5l4.6 4.6L24.5 12" fill="none" stroke="${PAPER}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const cart = iconSvg('shopping-cart', 34, PAPER);
  // 8-point star tile for the background pattern.
  const star = `<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'><g fill='none' stroke='${NAVY}' stroke-width='1.4'><rect x='35' y='35' width='50' height='50'/><rect x='35' y='35' width='50' height='50' transform='rotate(45 60 60)'/><circle cx='60' cy='60' r='9'/><path d='M0 60h20M100 60h20M60 0v20M60 100v20'/></g></svg>`;
  const pattern = `url("data:image/svg+xml,${encodeURIComponent(star)}")`;

  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700;800;900&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1350px;overflow:hidden;font-family:'Barlow',Arial,sans-serif;background:${PAPER};color:${INK}}
.page{position:relative;width:1080px;height:1350px;overflow:hidden}
.pat{position:absolute;inset:0;background-image:${pattern};background-size:120px 120px;opacity:.06}
.glow{position:absolute;right:-160px;top:120px;width:760px;height:760px;border-radius:50%;background:radial-gradient(circle,#E3EAF3 0%,rgba(227,234,243,0) 70%)}
.logo{position:absolute;left:0;right:0;top:56px;display:flex;justify-content:center}
.logo img{height:104px}
.left{position:absolute;left:76px;top:250px;width:450px;display:flex;flex-direction:column;gap:22px}
.eyebrow{font-size:28px;font-weight:800;letter-spacing:3px;text-transform:uppercase;color:#B8960A}
h1{font-size:${tSize}px;line-height:1.04;font-weight:800;color:${NAVY};letter-spacing:-.5px}
.rule{width:86px;height:7px;border-radius:4px;background:${GOLD}}
.desc{font-size:29px;line-height:1.38;color:${MUTED};font-weight:500}
.bl{display:flex;flex-direction:column;gap:14px;margin-top:4px}
.b{display:flex;gap:16px;align-items:center;font-size:28px;font-weight:600;color:${INK}}
.b svg{flex:0 0 auto}
.btn{margin-top:14px;align-self:flex-start;display:flex;align-items:center;gap:14px;background:${NAVY};color:${PAPER};font-size:30px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;padding:20px 40px;border-radius:16px;box-shadow:0 14px 30px rgba(21,67,116,.28)}
.wave{position:absolute;left:0;top:0;width:1080px;height:1350px}
.prod{position:absolute;right:86px;top:250px;width:430px;height:560px;border-radius:26px;background:#FDFDFE;padding:26px;box-shadow:0 40px 80px rgba(16,38,63,.30),0 8px 20px rgba(16,38,63,.12);transform:rotate(3deg)}
.prod img{width:100%;height:100%;object-fit:contain}
.price{position:absolute;right:420px;top:740px;width:190px;height:190px;border-radius:50%;background:${GOLD};display:flex;flex-direction:column;align-items:center;justify-content:center;box-shadow:0 18px 36px rgba(16,38,63,.28);border:6px solid ${PAPER}}
.price .v{font-size:${String(spec.price || '').length > 8 ? 38 : 46}px;font-weight:900;color:${INK};line-height:1}
.price .c{font-size:22px;font-weight:700;color:${INK};letter-spacing:2px;margin-top:6px}
.seller{position:absolute;right:70px;top:872px;width:360px;text-align:center;font-size:27px;font-weight:700;color:${PAPER};letter-spacing:.5px}
.band{position:absolute;left:0;right:0;bottom:0;height:300px}
.band svg.bg{position:absolute;inset:0}
.feats{position:absolute;left:60px;right:60px;bottom:92px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:20px}
.f{display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center}
.f .t{font-size:28px;font-weight:800;color:${PAPER}}
.f .s{font-size:23px;font-weight:500;color:#C9D6E5}
.url{position:absolute;left:0;right:0;bottom:30px;text-align:center;font-size:26px;font-weight:700;letter-spacing:2px;color:${GOLD}}
</style></head><body><div class="page">
<div class="pat"></div><div class="glow"></div>
<div class="logo"><img src="${img('logo-full.png')}" alt="Edudeen"></div>
<svg class="wave" viewBox="0 0 1080 1350"><path d="M1080 540 C880 520 730 610 660 760 C600 890 540 1000 330 1058 C200 1092 90 1100 0 1104 L0 1350 L1080 1350 Z" fill="${NAVY}"/><path d="M1080 512 C900 492 770 560 700 660" fill="none" stroke="${GOLD}" stroke-width="9" stroke-linecap="round"/></svg>
<div class="left">
  ${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}
  <h1>${esc(title)}</h1>
  <div class="rule"></div>
  ${spec.description ? `<p class="desc">${esc(spec.description)}</p>` : ''}
  ${bullets.length ? `<div class="bl">${bullets.map((b) => `<div class="b">${check}<span>${esc(b)}</span></div>`).join('')}</div>` : ''}
  <div class="btn">${esc(spec.cta || 'Shop now')} ${cart}</div>
</div>
<div class="prod"><img src="${esc(spec.image)}" alt=""></div>
${spec.price ? `<div class="price"><span class="v">${esc(String(spec.price).replace(/^Rs\.?\s*/i, ''))}</span><span class="c">PKR</span></div>` : ''}
${spec.seller ? `<p class="seller">Sold by ${esc(spec.seller)}</p>` : ''}
<div class="band">
  <div class="feats">${features.slice(0, 3).map((f) => `<div class="f">${iconSvg(f.icon, 56, GOLD)}<p class="t">${esc(f.title)}</p><p class="s">${esc(f.text)}</p></div>`).join('')}</div>
  <p class="url">WWW.EDUDEEN.COM</p>
</div>
</div></body></html>`;
};
