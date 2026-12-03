#!/usr/bin/env node
// Publishes Edudeen posts to the Facebook Page and its linked Instagram account through the Meta Graph API.
//
// Commands:
//   node publish.js check                          -> shows the Page and linked Instagram account the token reaches
//   node publish.js recent [n]                     -> prints the Page's last n posts (default 30), to avoid repeats
//   node publish.js posted-today [YYYY-MM-DD]      -> exits 0 and prints the post if today's autopilot post exists, 1 if not
//   node publish.js post <image.png> <caption.txt> [--facebook-only|--instagram-only]
//
// Authentication: the cloud environment's network proxy adds the Page access token for graph.facebook.com,
// so this script sends a placeholder. Set FB_PAGE_TOKEN to use a token directly instead.
require('./net');
const fs = require('fs');

const VERSION = process.env.GRAPH_VERSION || 'v23.0';
const BASE = `https://graph.facebook.com/${VERSION}`;
const TOKEN = process.env.FB_PAGE_TOKEN || 'placeholder-injected-by-proxy';
const MARK = 'edudeen.com'; // every autopilot caption contains the site link
const TZ = 'Asia/Karachi';

async function graph(method, pathAndQuery, body) {
  const res = await fetch(`${BASE}/${pathAndQuery}`, { method, headers: { Authorization: `Bearer ${TOKEN}` }, body });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok || json.error) {
    const msg = json.error ? `${json.error.type || ''} ${json.error.code || ''}: ${json.error.message}` : text.slice(0, 300);
    throw new Error(`Graph ${method} ${pathAndQuery.split('?')[0]} failed (${res.status}): ${msg}`);
  }
  return json;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const todayPk = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

async function identity() {
  const me = await graph('GET', 'me?fields=id,name,instagram_business_account{id,username}');
  return { pageId: me.id, pageName: me.name, igId: me.instagram_business_account?.id || null, igUser: me.instagram_business_account?.username || null };
}

async function recent(n = 30) {
  const { pageId } = await identity();
  const r = await graph('GET', `${pageId}/published_posts?fields=id,created_time,message,permalink_url&limit=${n}`);
  return r.data || [];
}

async function postedOn(day) {
  const posts = await recent(25);
  return posts.find((p) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(p.created_time)) === day && (p.message || '').includes(MARK)) || null;
}

async function post(imagePath, captionPath, mode) {
  const caption = fs.readFileSync(captionPath, 'utf8').trim();
  if (!caption.includes(MARK)) throw new Error(`Caption must include "${MARK}" (used to detect duplicates).`);
  if (caption.length > 2200) throw new Error('Caption is over Instagram’s 2,200-character limit.');
  const id = await identity();
  const out = { page: id.pageName, instagram: id.igUser };

  // 1. Facebook: upload the photo with its caption to the Page feed.
  const form = new FormData();
  form.append('message', caption);
  form.append('source', new Blob([fs.readFileSync(imagePath)], { type: 'image/png' }), 'post.png');
  form.append('published', mode === '--instagram-only' ? 'false' : 'true');
  const photo = await graph('POST', `${id.pageId}/photos`, form);
  out.facebookPhotoId = photo.id;
  out.facebookPostId = photo.post_id || null;
  if (mode === '--facebook-only') return out;
  if (!id.igId) throw new Error('No Instagram Business account is linked to this Page; posted to Facebook only.');

  // 2. Instagram needs a public image URL: reuse the Facebook copy of the photo.
  const img = await graph('GET', `${photo.id}?fields=images`);
  const best = (img.images || []).sort((a, b) => b.width - a.width)[0];
  if (!best) throw new Error('Could not read the uploaded photo URL for Instagram.');
  const container = await graph('POST', `${id.igId}/media?${new URLSearchParams({ image_url: best.source, caption })}`);
  for (let i = 0; i < 20; i++) {
    const st = await graph('GET', `${container.id}?fields=status_code`);
    if (st.status_code === 'FINISHED') break;
    if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') throw new Error(`Instagram could not process the image (${st.status_code}).`);
    await sleep(3000);
  }
  const pub = await graph('POST', `${id.igId}/media_publish?${new URLSearchParams({ creation_id: container.id })}`);
  out.instagramMediaId = pub.id;
  const perm = await graph('GET', `${pub.id}?fields=permalink`).catch(() => ({}));
  out.instagramPermalink = perm.permalink || null;
  return out;
}

(async () => {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === 'check') console.log(JSON.stringify(await identity(), null, 2));
  else if (cmd === 'recent') console.log(JSON.stringify((await recent(Number(a) || 30)).map((p) => ({ created: p.created_time, message: (p.message || '').slice(0, 160), url: p.permalink_url })), null, 2));
  else if (cmd === 'posted-today') {
    const p = await postedOn(a || todayPk());
    console.log(JSON.stringify(p));
    process.exitCode = p ? 0 : 1;
  } else if (cmd === 'post') console.log(JSON.stringify(await post(a, b, c), null, 2));
  else {
    console.error('Commands: check | recent [n] | posted-today [YYYY-MM-DD] | post <image> <caption> [--facebook-only|--instagram-only]');
    process.exitCode = 2;
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
