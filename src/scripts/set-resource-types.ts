/**
 * Set Product.resourceType on LIVE products that have none, ONLY for past_paper and notes
 * (title/tags rule, same as report-resource-types.ts). Printable / flashcards are NOT touched.
 *
 *   npm run set:resource-types                       DRY-RUN (default): reads, writes a plan file, changes nothing
 *   npm run set:resource-types:apply -- --plan=<file> --confirm=SET-<N>
 *                                                    APPLY: writes ONLY the products in that plan file
 *   npm run set:resource-types:rollback -- --backup=<file>
 *                                                    ROLLBACK: removes resourceType again from those products
 *
 * Safety rules (all enforced in code):
 *  - a product that already has a resourceType is NEVER selected and NEVER overwritten
 *    (the update filter itself requires the field to be missing / null / '');
 *  - a product matching more than one type (e.g. title has both "past papers" and "notes") is skipped and listed;
 *  - apply only touches the ids in the reviewed plan file and refuses if --confirm does not equal SET-<count>;
 *  - apply writes a backup file (id + previous value) BEFORE the first write;
 *  - only the single field resourceType is set (no updatedAt change, no other field).
 */
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';

type Target = 'past_paper' | 'notes';
const RULES: { type: Target; re: RegExp }[] = [
  { type: 'past_paper', re: /\b(past|solved|model|guess|sample)\s*-?\s*papers?\b|\bpastpapers?\b|\bexam\s+papers?\b/i },
  { type: 'notes', re: /\b(short\s+)?notes\b|\bhandouts?\b/i },
];
// Types we deliberately do NOT assign here (they would only be detected, never written).
const OTHER_RE: RegExp[] = [/\bflash\s*-?\s*cards?\b/i, /\bprintables?\b|\bcolou?ring\s+(pages?|sheets?|book)\b|\btracing\b/i];

const DIR = path.resolve(process.cwd(), 'backups');
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const has = (name: string) => process.argv.includes(`--${name}`);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

const EMPTY = { $or: [{ resourceType: { $exists: false } }, { resourceType: null }, { resourceType: '' }] };

async function connect() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  return db.collection('products');
}

interface PlanRow { id: string; title: string; current: string | null; proposed: Target }

async function buildPlan(products: Awaited<ReturnType<typeof connect>>): Promise<{ plan: PlanRow[]; skippedMulti: string[]; scanned: number }> {
  const rows = await products.find(
    { isDelete: { $ne: true }, isTest: { $ne: true }, status: 'active', ...EMPTY },
    { projection: { name: 1, tags: 1, resourceType: 1 } },
  ).toArray();
  const plan: PlanRow[] = [];
  const skippedMulti: string[] = [];
  for (const p of rows) {
    const text = `${p.name ?? ''} ${(Array.isArray(p.tags) ? p.tags : []).join(' ')}`;
    const hits = RULES.filter((r) => r.re.test(text)).map((r) => r.type);
    const other = OTHER_RE.some((re) => re.test(text));
    if (!hits.length) continue;
    if (hits.length > 1 || other) { skippedMulti.push(`${p._id} | ${p.name} | matches ${[...hits, ...(other ? ['flashcards/printable'] : [])].join(' + ')}`); continue; }
    plan.push({ id: String(p._id), title: String(p.name ?? ''), current: p.resourceType ?? null, proposed: hits[0] });
  }
  return { plan, skippedMulti, scanned: rows.length };
}

async function dryRun() {
  const products = await connect();
  const { plan, skippedMulti, scanned } = await buildPlan(products);
  const byType = (t: Target) => plan.filter((r) => r.proposed === t).length;
  console.log(`DRY-RUN (nothing is written to the database)`);
  console.log(`Live products with no resource type scanned: ${scanned}`);
  console.log(`Proposed: past_paper ${byType('past_paper')}, notes ${byType('notes')}  =>  total ${plan.length}`);
  console.log(`Already-typed products selected: ${plan.filter((r) => r.current && r.current !== '').length} (must be 0)`);
  if (skippedMulti.length) { console.log(`\nSkipped (ambiguous, left alone): ${skippedMulti.length}`); skippedMulti.forEach((s) => console.log('  - ' + s)); }
  console.log('\nProduct ID | current resourceType | proposed | title');
  for (const t of ['past_paper', 'notes'] as Target[]) {
    for (const r of plan.filter((x) => x.proposed === t)) console.log(`${r.id} | ${r.current ?? '(none)'} | ${r.proposed} | ${r.title}`);
  }
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, `resource-types-plan-${stamp()}.json`);
  fs.writeFileSync(file, JSON.stringify({ createdAt: new Date().toISOString(), counts: { past_paper: byType('past_paper'), notes: byType('notes'), total: plan.length }, plan }, null, 2));
  console.log(`\nPlan file (review it, then pass it to apply): ${file}`);
  console.log(`Apply command: npm run set:resource-types:apply -- --plan="${file}" --confirm=SET-${plan.length}`);
  await mongoose.disconnect();
}

async function apply() {
  const planFile = arg('plan');
  if (!planFile || !fs.existsSync(planFile)) { console.error('Give --plan=<plan file from the dry-run>'); process.exit(1); }
  const doc = JSON.parse(fs.readFileSync(planFile, 'utf8')) as { counts: { total: number }; plan: PlanRow[] };
  const plan = doc.plan;
  if (!Array.isArray(plan) || plan.length === 0) { console.error('Plan file has no products'); process.exit(1); }
  if (arg('confirm') !== `SET-${plan.length}`) { console.error(`Refusing: pass --confirm=SET-${plan.length} to confirm exactly ${plan.length} products.`); process.exit(1); }
  if (plan.some((r) => (r.proposed !== 'past_paper' && r.proposed !== 'notes') || r.current)) { console.error('Plan contains a type other than past_paper/notes or an already-typed product. Refusing.'); process.exit(1); }
  const products = await connect();

  const ids = plan.map((r) => new mongoose.Types.ObjectId(r.id));
  const now = await products.find({ _id: { $in: ids } }, { projection: { resourceType: 1, status: 1 } }).toArray();
  const prev = new Map(now.map((p: any) => [String(p._id), p.resourceType ?? null]));
  // Backup BEFORE the first write: previous value of every product in the plan.
  fs.mkdirSync(DIR, { recursive: true });
  const backupFile = path.join(DIR, `resource-types-backup-${stamp()}.json`);
  fs.writeFileSync(backupFile, JSON.stringify({ createdAt: new Date().toISOString(), field: 'resourceType', items: plan.map((r) => ({ id: r.id, title: r.title, previous: prev.get(r.id) ?? null, set: r.proposed })) }, null, 2));
  console.log(`Backup written first: ${backupFile}`);

  let updated = 0, skipped = 0;
  for (const r of plan) {
    // The filter requires the field to be EMPTY, so an existing value can never be overwritten.
    const res = await products.updateOne({ _id: new mongoose.Types.ObjectId(r.id), ...EMPTY }, { $set: { resourceType: r.proposed } });
    if (res.modifiedCount === 1) updated++; else { skipped++; console.log(`  skipped (changed since the dry-run): ${r.id} ${r.title}`); }
  }
  const check = await products.countDocuments({ _id: { $in: ids }, resourceType: { $in: ['past_paper', 'notes'] } });
  console.log(`\nUpdated ${updated}, skipped ${skipped}. Verified in DB: ${check} of ${plan.length} now typed.`);
  console.log(`Rollback: npm run set:resource-types:rollback -- --backup="${backupFile}"`);
  await mongoose.disconnect();
}

async function rollback() {
  const backupFile = arg('backup');
  if (!backupFile || !fs.existsSync(backupFile)) { console.error('Give --backup=<backup file written by apply>'); process.exit(1); }
  const doc = JSON.parse(fs.readFileSync(backupFile, 'utf8')) as { items: { id: string; previous: string | null; set: Target }[] };
  const products = await connect();
  let restored = 0, left = 0;
  for (const it of doc.items) {
    // Only undo OUR change: the product must still hold exactly the value we set.
    const filter = { _id: new mongoose.Types.ObjectId(it.id), resourceType: it.set };
    const res = it.previous ? await products.updateOne(filter, { $set: { resourceType: it.previous } }) : await products.updateOne(filter, { $unset: { resourceType: '' } });
    if (res.modifiedCount === 1) restored++; else { left++; console.log(`  left as is (value changed after apply): ${it.id}`); }
  }
  console.log(`Rolled back ${restored}, left ${left}.`);
  await mongoose.disconnect();
}

(async () => {
  if (has('rollback')) return rollback();
  if (has('apply')) return apply();
  return dryRun();
})().catch((e) => { console.error(e); process.exit(1); });
