// "This or That" feed post (1080x1350): two products side by side with an A/B question to drive comments.
//
// Spec: { layout: "versus", question, eyebrow, prompt, items: [{ image, name, price }, { image, name, price }] }
module.exports = function versus(spec, { esc, img }) {
  const NAVY = '#154374', DEEP = '#0B2747', GOLD = '#D3AF04', PAPER = '#F7F8FA', INK = '#10263F';
  const [a, b] = spec.items || [];
  const card = (it, letter, cls) => `<div class="side ${cls}">
    <div class="letter">${letter}</div>
    <div class="pc"><img src="${esc(it.image)}" alt=""></div>
    <p class="nm">${esc(it.name)}</p>
    ${it.price ? `<p class="pr">${esc(it.price)}</p>` : ''}
  </div>`;
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700;800;900&display=swap">
<style>
*{box-sizing:border-box;margin:0}
body{width:1080px;height:1350px;overflow:hidden;font-family:'Barlow',Arial,sans-serif}
.page{position:relative;width:1080px;height:1350px;overflow:hidden;background:${PAPER}}
.half{position:absolute;top:0;bottom:0;width:540px}
.l{left:0;background:${NAVY}}
.r{right:0;background:${GOLD}}
.head{position:absolute;left:0;right:0;top:0;height:300px;background:${PAPER};clip-path:polygon(0 0,100% 0,100% 82%,0 100%);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:0 70px 40px;text-align:center}
.head img{height:64px}
.eyebrow{font-size:26px;font-weight:800;letter-spacing:4px;color:#B8960A;text-transform:uppercase}
.q{font-size:${(spec.question || '').length > 34 ? 52 : 62}px;line-height:1.05;font-weight:900;color:${NAVY};letter-spacing:-.5px}
.side{position:absolute;top:320px;width:540px;height:830px;display:flex;flex-direction:column;align-items:center;padding:40px 48px 0;gap:18px;text-align:center}
.side.a{left:0;color:${PAPER}}
.side.b{right:0;color:${INK}}
.letter{width:96px;height:96px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:56px;font-weight:900}
.a .letter{background:${GOLD};color:${DEEP}}
.b .letter{background:${NAVY};color:${PAPER}}
.pc{width:380px;height:460px;background:#FDFDFE;border-radius:20px;padding:18px;box-shadow:0 30px 60px rgba(0,0,0,.35)}
.a .pc{transform:rotate(-3deg)}
.b .pc{transform:rotate(3deg)}
.pc img{width:100%;height:100%;object-fit:contain}
.nm{font-size:32px;line-height:1.15;font-weight:800;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:8px}
.pr{font-size:34px;font-weight:900}
.a .pr{color:${GOLD}}
.b .pr{color:${NAVY}}
.vs{position:absolute;left:50%;top:640px;width:150px;height:150px;margin-left:-75px;border-radius:50%;background:${PAPER};border:10px solid ${DEEP};display:flex;align-items:center;justify-content:center;font-size:58px;font-weight:900;color:${DEEP};box-shadow:0 20px 40px rgba(0,0,0,.35)}
.foot{position:absolute;left:0;right:0;bottom:0;height:170px;background:${DEEP};display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px}
.prompt{font-size:44px;font-weight:900;color:${PAPER}}
.prompt .g{color:${GOLD}}
.url{font-size:24px;font-weight:700;letter-spacing:3px;color:#9FB3CB}
</style></head><body><div class="page">
<div class="half l"></div><div class="half r"></div>
<div class="head"><img src="${img('logo-full.png')}" alt="Edudeen">${spec.eyebrow ? `<p class="eyebrow">${esc(spec.eyebrow)}</p>` : ''}<h1 class="q">${esc(spec.question)}</h1></div>
${a ? card(a, 'A', 'a') : ''}${b ? card(b, 'B', 'b') : ''}
<div class="vs">VS</div>
<div class="foot"><p class="prompt">${esc(spec.prompt || 'Comment')} <span class="g">A</span> or <span class="g">B</span> 👇</p><p class="url">BOTH ON WWW.EDUDEEN.COM</p></div>
</div></body></html>`;
};
