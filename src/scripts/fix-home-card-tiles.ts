/**
 * Makes the "Shop by class" tiles open a whole class BAND instead of one class.
 * DRY-RUN by default. Writes only with --apply.
 *
 *   npm run fix:home-card-tiles          (dry-run)
 *   npm run fix:home-card-tiles:apply
 *
 * Class 1-3 -> /?class=class-1,class-2,class-3, Class 4-6 -> class-4,5,6, Class 7-10 -> class-7,8,9,10,
 * O-Levels stays /?class=o-level (one class). Needs the API + web that understand a comma list in `class`.
 * Matches the card by exact title and each tile by its old OR new label (so it can be re-run);
 * changes ONLY `tiles.N.label` and `tiles.N.link` - the tile picture (imageUrl) is NOT touched.
 * Backs up the full card first and re-reads the live DB afterwards to verify.
 */
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';

const CARD = 'Shop by class';
// position in the card -> accepted current labels, and what it must become
const TILES: { olds: string[]; label: string; link: string }[] = [
  // Several classes in ONE `class` param: each class becomes its own filter chip on the shop page.
  { olds: ['Class 1–2', 'Class 1–3'], label: 'Class 1–3', link: '/?class=class-1,class-2,class-3' },
  { olds: ['Class 3–5', 'Class 4–6'], label: 'Class 4–6', link: '/?class=class-4,class-5,class-6' },
  { olds: ['Class 6–8', 'Class 7–10'], label: 'Class 7–10', link: '/?class=class-7,class-8,class-9,class-10' },
  { olds: ['O-Levels'], label: 'O-Levels', link: '/?class=o-level' },
];

async function run() {
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const col = mongoose.connection.db!.collection('home_cards');
  const docs = await col.find({ title: CARD }).toArray();
  if (docs.length !== 1) { console.log(`STOP: found ${docs.length} cards titled "${CARD}" (need exactly 1)`); await mongoose.disconnect(); return; }
  const before: any = docs[0];
  const set: Record<string, string> = {};
  const want = new Map<number, { label: string; link: string }>();
  (before.tiles ?? []).forEach((t: any, i: number) => {
    const spec = TILES.find((s) => s.olds.includes(t.label));
    if (!spec) { console.log(`SKIP tile "${t.label}": not in the list`); return; }
    want.set(i, spec);
    if (t.label === spec.label && t.link === spec.link) { console.log(`OK   tile "${t.label}": already ${spec.link}`); return; }
    console.log(`${apply ? 'FIX ' : 'WOULD'} tile "${t.label}" -> "${spec.label}" | ${t.link} -> ${spec.link}`);
    set[`tiles.${i}.label`] = spec.label;
    set[`tiles.${i}.link`] = spec.link;
  });
  if (!apply) { console.log('\nDry-run only. Tile pictures are NOT changed. Re-run with :apply to write.'); await mongoose.disconnect(); return; }
  if (!Object.keys(set).length) { console.log('Nothing to change.'); await mongoose.disconnect(); return; }

  const dir = path.join(process.cwd(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const backupPath = path.join(dir, `home-card-tiles-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(before, null, 2), 'utf8');
  console.log(`BACKUP written: ${backupPath}`);

  await col.updateOne({ _id: before._id }, { $set: set });

  const after: any = await col.findOne({ _id: before._id });
  const tilesOk = (before.tiles ?? []).every((t: any, i: number) => {
    const w = want.get(i);
    return w ? after.tiles[i].label === w.label && after.tiles[i].link === w.link : after.tiles[i].label === t.label && after.tiles[i].link === t.link;
  });
  const strip = (x: any) => {
    const { updatedAt, tiles, ...rest } = x;
    return JSON.stringify({ rest, tiles: (tiles ?? []).map(({ label, link, ...o }: any) => o) });
  };
  const restSame = strip(after) === strip(before);
  after.tiles.forEach((t: any) => console.log(`VERIFY tile "${t.label}" -> ${t.link}`));
  console.log(`VERIFY: labels+links correct: ${tilesOk ? 'YES' : 'NO'} | everything else (incl. pictures) unchanged: ${restSame ? 'YES' : 'NO'}`);
  if (!tilesOk || !restSame) { console.log('PROBLEM - restore from ' + backupPath); process.exitCode = 1; } else console.log('VERIFY: all good');
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
