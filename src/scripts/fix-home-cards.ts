/**
 * Fixes the link / button text of two home cards whose "Shop all (N)" count did not match their tiles.
 * DRY-RUN by default (prints what would change). Writes only with --apply.
 *
 *   npm run fix:home-cards          (dry-run)
 *   npm run fix:home-cards:apply
 *
 * - "Shop by class": link was the sub-category Textbooks (56) while tiles are class filters
 *   -> link /?browse=1 (class filter view) + button text "Browse all classes" (no count).
 * - "Islamic learning": link was Islamic Accessories (1 product) while tiles are Qur'an/Islamiyat/Arabic/Duas
 *   -> link /?category=islamic-studies (count comes from that category).
 * Matches by exact title; a card that is missing or already fixed is skipped. Tiles are never touched.
 */
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';

const FIXES: { title: string; set: Record<string, string> }[] = [
  { title: 'Shop by class', set: { link: '/?browse=1', ctaLabel: 'Browse all classes' } },
  { title: 'Islamic learning', set: { link: '/?category=islamic-studies', ctaLabel: '' } },
];

async function run() {
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const col = mongoose.connection.db!.collection('home_cards');
  // Backup the FULL documents of the cards we will touch BEFORE any write.
  const before = await col.find({ title: { $in: FIXES.map((f) => f.title) } }).toArray();
  let backupPath = '';
  if (apply) {
    const dir = path.join(process.cwd(), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    backupPath = path.join(dir, `home-cards-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(backupPath, JSON.stringify(before, null, 2), 'utf8');
    console.log(`BACKUP written: ${backupPath} (${before.length} cards)`);
  }
  const beforeById = new Map(before.map((d: any) => [String(d._id), d]));
  for (const fix of FIXES) {
    const docs = await col.find({ title: fix.title }).toArray();
    if (docs.length !== 1) { console.log(`SKIP "${fix.title}": found ${docs.length} cards (need exactly 1)`); continue; }
    const d: any = docs[0];
    const changes = Object.entries(fix.set).filter(([k, v]) => (d[k] ?? '') !== v);
    if (!changes.length) { console.log(`OK   "${fix.title}": already correct`); continue; }
    console.log(`${apply ? 'FIX ' : 'WOULD'} "${fix.title}": ` + changes.map(([k, v]) => `${k}: "${d[k] ?? ''}" -> "${v}"`).join(' | '));
    if (apply) await col.updateOne({ _id: d._id }, { $set: fix.set });
  }
  if (!apply) console.log('\nDry-run only. Re-run with :apply to write.');
  else {
    // Re-read from the live DB: link/ctaLabel must match, and EVERYTHING else (tiles etc.) must be unchanged.
    let ok = true;
    for (const fix of FIXES) {
      const d: any = await col.findOne({ title: fix.title });
      const b: any = d ? beforeById.get(String(d._id)) : null;
      if (!d || !b) { console.log(`VERIFY FAIL "${fix.title}": card not found`); ok = false; continue; }
      const setOk = Object.entries(fix.set).every(([k, v]) => (d[k] ?? '') === v);
      const strip = (x: any) => { const { link, ctaLabel, updatedAt, ...rest } = x; return JSON.stringify(rest); };
      const restSame = strip(d) === strip(b);
      console.log(`VERIFY "${fix.title}": link="${d.link}" ctaLabel="${d.ctaLabel ?? ''}" tiles=${d.tiles?.length} | fields updated: ${setOk ? 'YES' : 'NO'} | everything else unchanged: ${restSame ? 'YES' : 'NO'}`);
      if (!setOk || !restSame) ok = false;
    }
    console.log(ok ? 'VERIFY: all good' : 'VERIFY: PROBLEM - restore from ' + backupPath);
    if (!ok) process.exitCode = 1;
  }
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
