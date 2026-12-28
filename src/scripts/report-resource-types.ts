/**
 * READ-ONLY dry-run: which live products WITHOUT a resourceType would match
 * past_paper / notes / flashcards / printable by title or tags. Writes nothing.
 *
 *   npm run report:resource-types
 */
import mongoose from 'mongoose';

const RULES: { type: string; re: RegExp }[] = [
  { type: 'flashcards', re: /\bflash\s*-?\s*cards?\b/i },
  { type: 'past_paper', re: /\b(past|solved|model|guess|sample)\s*-?\s*papers?\b|\bpastpapers?\b|\bexam\s+papers?\b/i },
  { type: 'notes', re: /\b(short\s+)?notes\b|\bhandouts?\b/i },
  { type: 'printable', re: /\bprintables?\b|\bcolou?ring\s+(pages?|sheets?|book)\b|\btracing\b/i },
];

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  const products = db.collection('products');

  const q = {
    isDelete: { $ne: true }, isTest: { $ne: true }, status: 'active',
    $or: [{ resourceType: { $exists: false } }, { resourceType: null }, { resourceType: '' }],
  };
  const rows = await products.find(q, { projection: { name: 1, tags: 1, productType: 1, storeId: 1 } }).toArray();
  console.log(`Live products with NO resource type: ${rows.length}`);

  const hits: Record<string, string[]> = { past_paper: [], notes: [], flashcards: [], printable: [] };
  const multi: string[] = [];
  for (const p of rows) {
    const text = `${p.name ?? ''} ${(Array.isArray(p.tags) ? p.tags : []).join(' ')}`;
    const m = RULES.filter((r) => r.re.test(text)).map((r) => r.type);
    if (!m.length) continue;
    if (m.length > 1) multi.push(`${p.name} -> ${m.join(' + ')}`);
    // first rule wins (flashcards > past_paper > notes > printable)
    hits[m[0]].push(`${p.name}${p.productType ? ` [${p.productType}]` : ''}`);
  }
  console.log('\nWould be set to:');
  for (const [t, list] of Object.entries(hits)) console.log(`  ${t}: ${list.length}`);
  for (const [t, list] of Object.entries(hits)) {
    if (!list.length) continue;
    console.log(`\n${t} (first 25):`);
    for (const n of list.slice(0, 25)) console.log(`  - ${n}`);
  }
  if (multi.length) {
    console.log(`\nMatched more than one type (${multi.length}, first rule wins):`);
    for (const n of multi.slice(0, 15)) console.log(`  - ${n}`);
  }
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
