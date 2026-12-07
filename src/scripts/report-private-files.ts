/**
 * READ-ONLY report: where the platform's PRIVATE files live (sold digital files, KYC documents).
 * Writes nothing and downloads nothing; it only counts rows of the `uploaded_assets` ownership collection.
 *
 *   npm run report:private-files
 *
 * Why: files with an `r2/...` id live on object storage and get really-expiring download links. Older ones live on
 * Cloudinary (`type: private`): their signed links never expire and raw files are capped at 10 MB on the free plan.
 * This tells you how many / how big the Cloudinary ones are BEFORE deciding to migrate them.
 */
import mongoose from 'mongoose';

const MB = 1024 * 1024;
const fmt = (b: number) => (b >= 1024 * MB ? `${(b / (1024 * MB)).toFixed(2)} GB` : `${(b / MB).toFixed(1)} MB`);

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');

  const name = (await db.listCollections().toArray()).map((c) => c.name).find((n) => /uploadedasset/i.test(n));
  if (!name) { console.log('No uploaded-assets collection found. Nothing to report.'); await mongoose.disconnect(); return; }

  const rows = await db.collection(name)
    .find({}, { projection: { publicId: 1, kind: 1, fileSize: 1, fileName: 1, ownerId: 1, resourceType: 1, createdAt: 1 } })
    .toArray();

  type Bucket = { count: number; bytes: number; unknownSize: number };
  const mk = (): Bucket => ({ count: 0, bytes: 0, unknownSize: 0 });
  const groups = new Map<string, Bucket>();
  const cloudinary: any[] = [];
  for (const r of rows) {
    const provider = String(r.publicId ?? '').startsWith('r2/') ? 'object storage (r2/)' : 'Cloudinary (private)';
    const key = `${provider} | ${r.kind}`;
    const g = groups.get(key) ?? mk();
    g.count++;
    if (typeof r.fileSize === 'number') g.bytes += r.fileSize; else g.unknownSize++;
    groups.set(key, g);
    if (provider.startsWith('Cloudinary')) cloudinary.push(r);
  }

  console.log(`Private files recorded: ${rows.length}\n`);
  for (const [k, g] of [...groups].sort()) {
    console.log(`  ${k.padEnd(48)} ${String(g.count).padStart(6)} files  ${fmt(g.bytes).padStart(10)}${g.unknownSize ? `  (${g.unknownSize} without a recorded size)` : ''}`);
  }

  const over10 = cloudinary.filter((r) => typeof r.fileSize === 'number' && r.fileSize > 10 * MB).length;
  console.log(`\nCloudinary private files: ${cloudinary.length} (${over10} over 10 MB)`);
  const largest = [...cloudinary].filter((r) => typeof r.fileSize === 'number').sort((a, b) => b.fileSize - a.fileSize).slice(0, 10);
  if (largest.length) {
    console.log('Largest Cloudinary private files:');
    for (const r of largest) console.log(`  ${fmt(r.fileSize).padStart(9)}  ${r.kind}  ${r.fileName ?? '(no name)'}  owner ${r.ownerId}`);
  }
  const kyc = cloudinary.filter((r) => r.kind === 'kyc_document').length;
  if (kyc) console.log(`\nNote: ${kyc} are KYC documents (seller verification was removed 15 Oct; keep or delete them is a PRIVACY decision for the owner).`);
  console.log('\nNothing was changed.');
  await mongoose.disconnect();
}

run().catch((e) => { console.error(e); process.exit(1); });
