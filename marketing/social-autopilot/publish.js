#!/usr/bin/env node
// Publishes Edudeen posts to the Facebook Page and its linked Instagram account through the Meta Graph API.
//
// Commands:
//   node publish.js check                          -> shows the Page and linked Instagram account the token reaches
//   node publish.js recent [n]                     -> prints the Page's last n posts (default 30), to avoid repeats
//   node publish.js posted-today [YYYY-MM-DD]      -> exits 0 and prints the post if today's autopilot post exists, 1 if not
//   node publish.js post <image.png> <caption.txt> [--facebook-only|--instagram-only]
//
// Authentication: the cloud environment's network proxy adds the saved token for graph.facebook.com,
// so this script sends a placeholder header. The saved token may be a Page token or the admin's user token;
// with a user token, the Edudeen Page's own token is read from me/accounts and used (in memory only, never printed).
// Set FB_PAGE_TOKEN to use a token directly instead.
require('./net');
const fs = require('fs');

const VERSION = process.env.GRAPH_VERSION || 'v23.0';
const BASE = `https://graph.facebook.com/${VERSION}`;
const TOKEN = process.env.FB_PAGE_TOKEN || 'placeholder-injected-by-proxy';
const PAGE_NAME = process.env.FB_PAGE_NAME || 'Edudeen';
const MARK = 'edudeen.com'; // every autopilot caption contains the site link
const TZ = 'Asia/Karachi';
let pageToken = null; // set when the saved token is a user token

async function graph(method, pathAndQuery, body, { asUser = false } = {}) {
  let url = `${BASE}/${pathAndQuery}`;
  if (pageToken && !asUser) url += `${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(pageToken)}`;
  const res = await fetch(url, { method, headers: { Authorization: `Bearer ${TOKEN}` }, body });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok || json.error) {
    let msg = json.error ? `${json.error.type || ''} ${json.error.code || ''}: ${json.error.message}` : text.slice(0, 300);
    if (pageToken) msg = msg.split(pageToken).join('<redacted>');
    throw new Error(`Graph ${method} ${pathAndQuery.split('?')[0]} failed (${res.status}): ${msg}`);
  }
  return json;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const todayPk = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

let ident = null;
async function identity() {
  if (ident) return ident;
  const me = await graph('GET', 'me?fields=id,name', undefined, { asUser: true });
  // A Page token answers with the Page itself; a user token lists its Pages under me/accounts.
  const acc = await graph('GET', 'me/accounts?fields=id,name,access_token&limit=100', undefined, { asUser: true }).catch(() => null);
  const page = acc?.data?.find((p) => p.name.toLowerCase() === PAGE_NAME.toLowerCase()) || acc?.data?.find((p) => p.name.toLowerCase().includes(PAGE_NAME.toLowerCase()));
  let pageId = me.id;
  let pageName = me.name;
  if (page) {
    pageToken = page.access_token;
    pageId = page.id;
    pageName = page.name;
  } else if (acc?.data) {
    throw new Error(`The saved token is a user token, but it has no access to a Page named "${PAGE_NAME}".`);
  }
  const pg = await graph('GET', `${pageId}?fields=instagram_business_account{id,username}`);
  ident = { pageId, pageName, tokenType: page ? 'user (Page token derived)' : 'page', igId: pg.instagram_business_account?.id || null, igUser: pg.instagram_business_account?.username || null };
  return ident;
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
  if (!id.igId) {
    if (mode === '--instagram-only') throw new Error('No Instagram Business account is linked to this Page.');
    out.instagramSkipped = 'No Instagram Business account is linked to the Page yet; posted to Facebook only.';
    return out;
  }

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
