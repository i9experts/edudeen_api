#!/usr/bin/env node
// Picks today's products to feature, from the live Edudeen catalogue (api.edudeen.com).
// Mostly the latest listings, plus top products by real sales (then wishlists and views), rotating across collections.
//
// Usage: node picks.js [--exclude recent.json] [--mode single|collection|top] [--count 2-6] [--seed N]
//   --exclude  output of `node publish.js recent 30` (product links already posted are skipped)
// Prints JSON: { mode, collection, headline_hint, products: [{ name, nameUr, author, publisher, store, url, image, price, currency, category, subcategory, listed, sold }] }
require('./net');
const fs = require('fs');

const API = process.env.EDUDEEN_API || 'https://api.edudeen.com/api';
const SITE = 'https://www.edudeen.com';
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? a.concat([[v.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]]) : a), []));

// Small seeded random so a run can be repeated with --seed.
let seed = Number(args.seed) || Date.now() % 100000;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const COUNT = Math.min(6, Math.max(2, Number(args.count) || 4)); // products for collection/top posts

async function get(path) {
  const res = await fetch(`${API}/${path}`);
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
}

// Collections that make good book/learning posts; "Others" (prayer mats, ihram, caps) is used only as a fallback.
const BOOKISH = ['Quran & Tajweed', 'Islamic Studies', 'Arabic Language', 'Islamic Lifestyle & Family', 'Languages', 'Textbooks & Books', 'Early Learning', 'Teacher Resources', 'Exam Prep & Past Papers', 'Homeschool & Parenting', 'Mathematics', 'Science', 'Educational Toys & Games', 'Handwriting, Art & Creativity'];

(async () => {
  const tree = await get('categories/category-tree');
  const roots = Array.isArray(tree) ? tree : tree.data?.categories || tree.data || [];
  const names = {};
  const walk = (xs, top) => xs.forEach((c) => { names[c._id] = { name: c.name, top: top || c.name }; walk(c.children || c.subCategories || [], top || c.name); });
  walk(Array.isArray(roots) ? roots : [], null);

  const pages = await Promise.all([1, 2].map((p) => get(`products/products-by-category?sortBy=newest&limit=100&page=${p}`)));
  let products = pages.flatMap((r) => r.data?.products || []);
  const best = await get('products/bestsellers?limit=24').catch(() => ({ data: { products: [] } }));
  const bestIds = new Set((best.data?.products || []).map((p) => String(p._id)));
  products = products.concat((best.data?.products || []).filter((p) => !products.some((q) => String(q._id) === String(p._id))));

  const posted = new Set();
  if (args.exclude && fs.existsSync(args.exclude)) {
    const txt = fs.readFileSync(args.exclude, 'utf8');
    for (const m of txt.matchAll(/edudeen\.com\/product\/([a-z0-9-]+)/gi)) posted.add(m[1].toLowerCase());
  }

  const items = products
    .filter((p) => p.status === 'active' && p.isListedOnEdudeen !== false && Array.isArray(p.images) && p.images.length && p.slug && !posted.has(p.slug.toLowerCase()))
    .map((p) => {
      const v = (p.variants || []).find((x) => x.isDefault) || (p.variants || [])[0] || {};
      const cat = names[p.categoryId] || {};
      const sold = (p.purchaseCount || 0) + (bestIds.has(String(p._id)) ? 1 : 0);
      return {
        id: String(p._id),
        name: p.name,
        nameUr: p.nameUr || null,
        author: p.author || null,
        publisher: p.publisher || null,
        store: p.storeName || p.sellerName || null,
        url: `${SITE}/product/${p.slug}`,
        image: p.images[0],
        price: typeof v.price === 'number' ? v.price : null,
        currency: v.currency || null,
        category: cat.top || null,
        subcategory: (names[p.subCategoryId] || {}).name || null,
        listed: (p.approvedAt || p.createdAt || '').slice(0, 10),
        sold,
        score: sold * 10 + (p.wishlistCount || 0) * 3 + (p.viewCount || 0) * 0.1 + (p.averageRating || 0),
      };
    });
  if (!items.length) throw new Error('No eligible products found.');

  const bookish = items.filter((i) => BOOKISH.includes(i.category));
  const pool = bookish.length >= 4 ? bookish : items;
  const top = pool.filter((i) => i.score > 0).sort((a, b) => b.score - a.score);

  let mode = args.mode;
  if (!mode) {
    const r = rnd();
    mode = r < 0.75 ? 'single' : r < 0.95 ? 'collection' : 'top';
  }
  if (mode === 'top' && top.length < 3) mode = 'collection';

  // Group by collection, newest first, and choose a collection that has enough products.
  const byCat = {};
  for (const i of pool) (byCat[i.category || 'Edudeen'] ||= []).push(i);
  const cats = Object.keys(byCat).filter((c) => byCat[c].length >= (mode === 'single' ? 1 : 3));
  const collection = pick(cats.length ? cats : Object.keys(byCat));

  let chosen;
  let hint;
  if (mode === 'single') {
    const fresh = byCat[collection].slice(0, 12);
    chosen = [pick(fresh)];
    hint = `New on Edudeen: ${chosen[0].name}`;
  } else if (mode === 'top') {
    chosen = top.slice(0, COUNT);
    hint = 'Top picks on Edudeen this week';
  } else {
    const list = byCat[collection];
    // Prefer one product per store for variety, newest first.
    const seen = new Set();
    chosen = [];
    for (const i of list) { if (chosen.length < COUNT && !seen.has(i.store)) { chosen.push(i); seen.add(i.store); } }
    for (const i of list) { if (chosen.length < COUNT && !chosen.includes(i)) chosen.push(i); }
    hint = `New in ${collection}`;
  }
  console.log(JSON.stringify({ mode, collection, headline_hint: hint, seed, products: chosen.map(({ score, id, ...rest }) => rest) }, null, 2));
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
