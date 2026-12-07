/**
 * Moves SOLD digital files from Cloudinary (private) to object storage (R2/B2), so their download links really expire
 * and the 10 MB raw-file cap no longer applies. DRY-RUN by default: reads only, changes nothing.
 *
 *   npm run migrate:private-files          (dry-run: lists every file, its references and whether Cloudinary answers)
 *   npm run migrate:private-files:apply    (copies, verifies, rewrites references)
 *
 * Safe by design:
 *  - ADDITIVE: the Cloudinary original is NEVER deleted, so old ids keep working and a rollback is just restoring the
 *    old ids from the mapping file written next to where you run it (private-files-migration-<time>.json);
 *  - each file is copied to a DETERMINISTIC key (re-running overwrites the same object, never duplicates), then
 *    downloaded back and compared byte-for-byte (sha256) BEFORE any reference is touched;
 *  - references rewritten: products digital.files[].url + digital.sampleFile.url, courses sections[].lessons[].file.url,
 *    and the uploaded_assets row itself; an asset nothing references is reported and skipped (abandoned upload);
 *  - KYC documents are NOT touched (a privacy decision for the owner, not a storage one).
 * Needs CLOUDINARY_* and R2_* in .env (the same keys the API uses). Run during a quiet period.
 */
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import cloudinaryPkg from 'cloudinary';

const APPLY = process.argv.includes('--apply');
const cloudinary: any = (cloudinaryPkg as any).v2 ?? cloudinaryPkg;
const MB = 1024 * 1024;

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  const need = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length) { console.error('Missing in .env: ' + missing.join(', ')); process.exit(1); }

  // Same presign helper the API uses (a .ts file; loaded dynamically so this script stays plain Node).
  const { presignR2Url } = await import(pathToFileURL(resolve('src/upload/r2.util.ts')).href);
  const r2 = {
    accountId: process.env.R2_ACCOUNT_ID!, accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
    bucket: process.env.R2_BUCKET!, endpoint: process.env.R2_ENDPOINT || undefined, region: process.env.R2_REGION || undefined,
  };
  cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET, secure: true });

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  const names = (await db.listCollections().toArray()).map((c) => c.name);
  const assetsName = names.find((n) => /uploadedasset/i.test(n));
  if (!assetsName) { console.log('No uploaded-assets collection found.'); await mongoose.disconnect(); return; }
  const assets = db.collection(assetsName);
  const products = db.collection('products');
  const courses = names.find((n) => /^courses$/i.test(n)) ? db.collection('courses') : null;

  const rows = await assets.find({ kind: 'digital_product', publicId: { $not: /^r2\// } }).toArray();
  console.log(`${APPLY ? 'APPLY' : 'DRY-RUN'}: ${rows.length} Cloudinary digital-product files to consider\n`);

  const cloudUrl = (id: string, resourceType: string) =>
    cloudinary.url(id, { sign_url: true, secure: true, type: 'private', resource_type: resourceType || 'raw' });

  let ok = 0, skippedUnreferenced = 0, failed = 0, reachable = 0;
  const mapping: any[] = [];

  for (const a of rows) {
    const old = String(a.publicId);
    const productRefs = await products.countDocuments({ $or: [{ 'digital.files.url': old }, { 'digital.sampleFile.url': old }] });
    const courseRefs = courses ? await courses.countDocuments({ 'sections.lessons.file.url': old }) : 0;
    const label = `${a.fileName ?? old}  (${((a.fileSize ?? 0) / MB).toFixed(1)} MB)  products:${productRefs} courses:${courseRefs}`;

    if (productRefs + courseRefs === 0) { skippedUnreferenced++; console.log(`  SKIP (nothing uses it) ${label}`); continue; }

    // Is the original still downloadable? (HEAD only in dry-run, full GET when applying.)
    const src = cloudUrl(old, a.resourceType);
    if (!APPLY) {
      try {
        const h = await fetch(src, { method: 'HEAD' });
        if (h.ok) { reachable++; console.log(`  ok   ${label}`); } else { failed++; console.log(`  FAIL (Cloudinary answered ${h.status}) ${label}`); }
      } catch (e: any) { failed++; console.log(`  FAIL (${e?.message}) ${label}`); }
      continue;
    }

    try {
      const dl = await fetch(src);
      if (!dl.ok) throw new Error(`Cloudinary answered ${dl.status}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      const sha = createHash('sha256').update(buf).digest('hex');
      const safeName = String(a.fileName || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
      const key = `private/digital-products/migrated-${createHash('sha256').update(old).digest('hex').slice(0, 16)}-${safeName}`;

      const put = await fetch(presignR2Url(r2, 'PUT', key, 900), { method: 'PUT', body: buf as any });
      if (!put.ok) throw new Error(`storage PUT answered ${put.status}`);
      const back = await fetch(presignR2Url(r2, 'GET', key, 300));
      if (!back.ok) throw new Error(`storage GET answered ${back.status}`);
      const backBuf = Buffer.from(await back.arrayBuffer());
      if (backBuf.length !== buf.length || createHash('sha256').update(backBuf).digest('hex') !== sha) throw new Error('copy does not match the original');

      const next = 'r2/' + key;
      await products.updateMany({ 'digital.files.url': old }, { $set: { 'digital.files.$[f].url': next } }, { arrayFilters: [{ 'f.url': old }] });
      await products.updateMany({ 'digital.sampleFile.url': old }, { $set: { 'digital.sampleFile.url': next } });
      if (courses) {
        await courses.updateMany(
          { 'sections.lessons.file.url': old },
          { $set: { 'sections.$[].lessons.$[l].file.url': next } },
          { arrayFilters: [{ 'l.file.url': old }] },
        );
      }
      await assets.updateOne({ _id: a._id }, { $set: { publicId: next } });
      mapping.push({ old, next, size: buf.length, sha256: sha, productRefs, courseRefs });
      ok++;
      console.log(`  moved ${label}`);
    } catch (e: any) {
      failed++;
      console.log(`  FAIL ${label}: ${e?.message}`);
    }
  }

  if (APPLY && mapping.length) {
    const file = `private-files-migration-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    writeFileSync(file, JSON.stringify(mapping, null, 2));
    console.log(`\nMapping (old id -> new id, for rollback) written to ${file}`);
  }
  console.log(`\n${APPLY ? `Moved: ${ok}` : `Reachable on Cloudinary: ${reachable}`}; failed: ${failed}; skipped (not used by any product/course): ${skippedUnreferenced}`);
  console.log(APPLY ? 'Cloudinary originals were NOT deleted.' : 'DRY RUN: nothing was changed. Run `npm run migrate:private-files:apply` to write.');
  await mongoose.disconnect();
  void randomUUID;
  if (failed) process.exitCode = 1;
}

run().catch((e) => { console.error(e); process.exit(1); });
