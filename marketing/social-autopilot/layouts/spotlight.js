// "Spotlight" feed post (1080x1350): a dark, high-contrast scroll-stopper.
// A big question hook on top, the product glowing in a spotlight with gold sparkles, a name ribbon,
// a gold price tag and a "Tap to order" call to action.
//
// Spec: { layout: "spotlight", hook, hookAccent (words of the hook to colour gold), kicker, title, price, seller, image, cta }
module.exports = function spotlight(spec, { esc, img }) {
  const NAVY = '#154374', DEEP = '#0B2747', GOLD = '#D3AF04', PAPER = '#F7F8FA', SKY = '#C9D6E5';
  const hook = esc(spec.hook || spec.title || '');
  const accent = spec.hookAccent ? esc(spec.hookAccent) : '';
  const hookHtml = accent && hook.includes(accent) ? hook.replace(accent, `<span class="g">${accent}</span>`) : hook;
  const hSize = (spec.hook || '').length > 44 ? 64 : 76;
  const sparkle = (x, y, s, o) => `<svg class="sp" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;opacity:${o}" viewBox="0 0 40 40"><path d="M20 0 L24 16 L40 20 L24 24 L20 40 L16 24 L0 20 L16 16 Z" fill="${GOLD}"/></svg>`;
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700;800;900&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1350px;overflow:hidden;font-family:'Barlow',Arial,sans-serif;background:${DEEP};color:${PAPER}}
.page{position:relative;width:1080px;height:1350px;overflow:hidden;background:radial-gradient(ellipse 70% 55% at 50% 58%, #2A6BB0 0%, ${NAVY} 38%, ${DEEP} 78%)}
.rays{position:absolute;left:50%;top:190px;width:1400px;height:1400px;margin-left:-700px;background:repeating-conic-gradient(from 0deg at 50% 50%, rgba(255,255,255,.05) 0deg 6deg, rgba(255,255,255,0) 6deg 18deg);-webkit-mask:radial-gradient(circle, #000 0%, transparent 55%);mask:radial-gradient(circle, #000 0%, transparent 55%)}
.top{position:absolute;left:70px;right:70px;top:64px;display:flex;justify-content:space-between;align-items:center}
.top img{height:70px}
.kicker{font-size:26px;font-weight:800;letter-spacing:3px;text-transform:uppercase;color:${DEEP};background:${GOLD};padding:10px 22px;border-radius:999px}
.hook{position:absolute;left:70px;right:70px;top:180px;text-align:center;font-size:${hSize}px;line-height:1.05;font-weight:900;letter-spacing:-1px}
.hook .g{color:${GOLD}}
.halo{position:absolute;left:50%;top:470px;width:640px;height:640px;margin-left:-320px;border-radius:50%;background:radial-gradient(circle, rgba(211,175,4,.38) 0%, rgba(211,175,4,0) 65%)}
.prod{position:absolute;left:50%;top:430px;width:470px;height:560px;margin-left:-235px;background:#FDFDFE;border-radius:22px;padding:22px;transform:rotate(-4deg);box-shadow:0 50px 90px rgba(0,0,0,.55),0 0 0 10px rgba(255,255,255,.08)}
.prod img{width:100%;height:100%;object-fit:contain}
.sp{position:absolute}
.tag{position:absolute;right:110px;top:820px;transform:rotate(8deg);background:${GOLD};color:${DEEP};padding:18px 30px 16px;border-radius:18px;box-shadow:0 20px 40px rgba(0,0,0,.4);text-align:center}
.tag .v{font-size:56px;font-weight:900;line-height:1}
.tag .c{font-size:20px;font-weight:800;letter-spacing:3px}
.ribbon{position:absolute;left:70px;right:70px;top:1035px;text-align:center}
.ribbon .t{font-size:${(spec.title || '').length > 34 ? 42 : 50}px;font-weight:800;line-height:1.1}
.ribbon .s{font-size:26px;font-weight:600;color:${SKY};margin-top:10px;letter-spacing:.5px}
.cta{position:absolute;left:50%;bottom:72px;transform:translateX(-50%);display:flex;align-items:center;gap:14px;background:${PAPER};color:${NAVY};font-size:32px;font-weight:900;letter-spacing:1px;padding:20px 46px;border-radius:999px;box-shadow:0 16px 34px rgba(0,0,0,.35);white-space:nowrap}
.cta .dot{width:16px;height:16px;border-radius:50%;background:${GOLD}}
</style></head><body><div class="page">
<div class="rays"></div>
<div class="top"><img src="${img('logo-full-reverse.png')}" alt="Edudeen">${spec.kicker ? `<p class="kicker">${esc(spec.kicker)}</p>` : ''}</div>
<h1 class="hook">${hookHtml}</h1>
<div class="halo"></div>
${sparkle(170, 520, 54, 0.9)}${sparkle(230, 640, 26, 0.7)}${sparkle(850, 470, 40, 0.85)}${sparkle(905, 600, 22, 0.6)}${sparkle(150, 860, 30, 0.6)}
<div class="prod"><img src="${esc(spec.image)}" alt=""></div>
${spec.price ? `<div class="tag"><p class="v">${esc(String(spec.price).replace(/^Rs\.?\s*/i, 'Rs '))}</p><p class="c">ORDER NOW</p></div>` : ''}
<div class="ribbon"><p class="t">${esc(spec.title)}</p>${spec.seller ? `<p class="s">by ${esc(spec.seller)} · Cash on delivery</p>` : ''}</div>
<div class="cta"><span class="dot"></span>${esc(spec.cta || 'Tap to order on edudeen.com')}</div>
</div></body></html>`;
};
