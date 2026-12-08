// "Top shelf" listicle feed post (1080x1350): numbered new books standing on a bookshelf.
//
// Spec: { layout: "shelf", eyebrow, title, subtitle, items: [{ image, name, price }] x3–5, cta }
module.exports = function shelf(spec, { esc, img }) {
  const NAVY = '#154374', DEEP = '#0B2747', GOLD = '#D3AF04', PAPER = '#F7F8FA', WOOD = '#8A5A2B', WOOD2 = '#6E4520';
  const items = (spec.items || []).slice(0, 5);
  const n = items.length || 1;
  // Top row holds up to 3 books, bottom row the rest.
  const rows = n <= 3 ? [items] : [items.slice(0, 3), items.slice(3)];
  let idx = 0;
  const book = (it) => {
    idx += 1;
    return `<div class="bk"><div class="num">${idx}</div><div class="cv"><img src="${esc(it.image)}" alt=""></div><p class="nm">${esc(it.name)}</p>${it.price ? `<p class="pr">${esc(it.price)}</p>` : ''}</div>`;
  };
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700;800;900&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1350px;overflow:hidden;font-family:'Barlow',Arial,sans-serif;background:${NAVY};color:${PAPER}}
.page{position:relative;width:1080px;height:1350px;overflow:hidden;background:linear-gradient(180deg, ${NAVY} 0%, ${DEEP} 100%)}
.head{position:absolute;left:70px;right:70px;top:56px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px}
.head img{height:64px;margin-bottom:10px}
.ribbon{background:${GOLD};color:${DEEP};font-size:28px;font-weight:900;letter-spacing:4px;text-transform:uppercase;padding:10px 34px;clip-path:polygon(4% 0,96% 0,100% 50%,96% 100%,4% 100%,0 50%)}
h1{font-size:${(spec.title || '').length > 22 ? 62 : 74}px;white-space:nowrap;line-height:1.02;font-weight:900;letter-spacing:-1px}
.sub{font-size:28px;font-weight:500;color:#C9D6E5}
.rows{position:absolute;left:50px;right:50px;top:${rows.length === 1 ? 470 : 420}px;display:flex;flex-direction:column;gap:30px}
.row{position:relative;display:flex;justify-content:center;gap:34px;padding:0 20px}
.board{position:absolute;left:0;right:0;top:${(rows.length === 1 ? 380 : 240) - 4}px;height:30px;background:linear-gradient(180deg, ${WOOD} 0%, ${WOOD2} 100%);border-radius:6px;box-shadow:0 18px 26px rgba(0,0,0,.45)}
.bk{position:relative;width:${rows.length === 1 ? 290 : 290}px;display:flex;flex-direction:column;align-items:center;gap:8px;z-index:1}
.cv{width:100%;height:${rows.length === 1 ? 380 : 240}px;background:#FDFDFE;border-radius:12px;padding:12px;box-shadow:0 22px 34px rgba(0,0,0,.45)}
.cv img{width:100%;height:100%;object-fit:contain}
.num{position:absolute;left:-14px;top:-18px;width:64px;height:64px;border-radius:50%;background:${GOLD};color:${DEEP};font-size:34px;font-weight:900;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 18px rgba(0,0,0,.4);z-index:2}
.nm{font-size:24px;line-height:1.15;font-weight:700;text-align:center;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:30px;min-height:56px}
.pr{font-size:26px;font-weight:900;color:${GOLD}}
.foot{position:absolute;left:0;right:0;bottom:56px;display:flex;justify-content:center}
.cta{background:${GOLD};color:${DEEP};font-size:32px;font-weight:900;padding:18px 48px;border-radius:999px;box-shadow:0 14px 30px rgba(0,0,0,.35)}
</style></head><body><div class="page">
<div class="head"><img src="${img('logo-full-reverse.png')}" alt="Edudeen">${spec.eyebrow ? `<p class="ribbon">${esc(spec.eyebrow)}</p>` : ''}<h1>${esc(spec.title)}</h1>${spec.subtitle ? `<p class="sub">${esc(spec.subtitle)}</p>` : ''}</div>
<div class="rows">${rows.map((r) => `<div class="row">${r.map(book).join('')}<div class="board"></div></div>`).join('')}</div>
<div class="foot"><p class="cta">${esc(spec.cta || 'Shop the shelf · edudeen.com')}</p></div>
</div></body></html>`;
};
