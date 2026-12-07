/**
 * Moves every encrypted value in the database onto the CURRENT encryption key, so an old key can be retired.
 * DRY-RUN by default: reads only and prints counts. Plaintext is handled in memory only and is never printed or saved.
 *
 *   npm run reencrypt:secrets            (dry-run)
 *   npm run reencrypt:secrets:apply      (writes)
 *
 * Key rotation, step by step (see docs/SECURITY_RUNBOOK.md):
 *   1. Set the NEW key (PAYOUT_ENCRYPTION_KEY) and put the old one in ENCRYPTION_KEYS_PREVIOUS. Deploy: nothing breaks,
 *      the app now writes with the new key and can still read both.
 *   2. Run this script (dry-run, then --apply) with the SAME environment as production (`railway run ...`).
 *   3. When a dry-run says "0 still on an old key", remove the old key from ENCRYPTION_KEYS_PREVIOUS.
 *
 * Safe by design: a value is rewritten only if it opens with some key in the list AND the new ciphertext opens again
 * with the new key AND decrypts to the same text; the update is conditional on the stored ciphertext still being the one
 * we read (a concurrent change is skipped, never overwritten); a value no key opens is reported and left untouched;
 * re-running is harmless. A rollback file with the OLD ciphertexts (not plaintext) is written when applying.
 * Covered: payout account numbers, admin authenticator secrets. NOT covered (they use SEO_TOKEN_ENCRYPTION_KEY alone):
 * SEO integration tokens (0 rows in production on 7 Dec) and seller KYC values (0 rows).
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');
const derive = (secret: string) => scryptSync(secret, 'edudeen-seo-integration-salt', 32);

function open(payload: unknown, secret: string): string | null {
  if (typeof payload !== 'string') return null;
  const [iv, tag, data] = payload.split(':');
  if (!iv || !tag || !data) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', derive(secret), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
function seal(plain: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', derive(secret), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) { console.error('MONGO_URI is not set'); process.exit(1); }
  const { encryptionKeyCandidates } = await import(pathToFileURL(resolve('src/common/encryption-keys.ts')).href);
  const keys: string[] = encryptionKeyCandidates();
  if (!keys.length) { console.error('No encryption key is configured.'); process.exit(1); }
  const current = keys[0];
  console.log(`${APPLY ? 'APPLY' : 'DRY-RUN'}: ${keys.length} key(s) known; new data is written with the FIRST one.\n`);

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  const names = (await db.listCollections().toArray()).map((c) => c.name);

  const targets = [
    { label: 'payout account numbers', coll: names.find((n) => /^payoutmethods$/i.test(n)), field: 'accountNumberEnc' },
    { label: 'admin authenticator secrets', coll: names.find((n) => /^admins$/i.test(n)), field: 'totpSecretEnc' },
  ];

  const rollback: { collection: string; id: string; field: string; oldCiphertext: string }[] = [];
  let totalOld = 0, totalMoved = 0, totalStuck = 0;

  for (const t of targets) {
    if (!t.coll) { console.log(`  ${t.label.padEnd(30)} collection not found`); continue; }
    const col = db.collection(t.coll);
    let total = 0, already = 0, old = 0, moved = 0, stuck = 0, raced = 0;
    for await (const d of col.find({ [t.field]: { $type: 'string', $ne: '' } }, { projection: { [t.field]: 1 } })) {
      const value = (d as any)[t.field] as string;
      total++;
      if (open(value, current) !== null) { already++; continue; }
      let plain: string | null = null;
      for (const k of keys.slice(1)) { plain = open(value, k); if (plain !== null) break; }
      if (plain === null) { stuck++; continue; }
      old++;
      if (!APPLY) continue;
      const next = seal(plain, current);
      if (open(next, current) !== plain) { stuck++; continue; } // never write something we cannot read back
      const res = await col.updateOne({ _id: d._id, [t.field]: value }, { $set: { [t.field]: next } });
      if (res.modifiedCount === 1) { moved++; rollback.push({ collection: t.coll, id: String(d._id), field: t.field, oldCiphertext: value }); }
      else raced++;
    }
    totalOld += old; totalMoved += moved; totalStuck += stuck;
    console.log(`  ${t.label.padEnd(30)} ${String(total).padStart(4)} values: ${already} already on the current key, ${old} on an old key${APPLY ? ` (${moved} moved${raced ? `, ${raced} changed meanwhile, skipped` : ''})` : ''}, ${stuck} open with NO known key`);
  }
  await mongoose.disconnect();

  if (APPLY && rollback.length) {
    const file = `reencrypt-rollback-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    writeFileSync(file, JSON.stringify(rollback, null, 2));
    console.log(`\nRollback file (OLD ciphertexts only, no plaintext) written to ${file}. Keep it until the old key is retired, then delete it.`);
  }
  console.log('');
  if (totalStuck) console.log(`${totalStuck} value(s) open with no known key: they were NOT touched. Find the missing key (add it to ENCRYPTION_KEYS_PREVIOUS) or ask those users to re-enter the value.`);
  if (APPLY) console.log(`Moved ${totalMoved}. ${totalOld - totalMoved > 0 ? 'Run the dry-run again to see what is left.' : 'Nothing is left on an old key.'}`);
  else console.log(`${totalOld} value(s) are still on an old key. DRY RUN: nothing was changed. Run \`npm run reencrypt:secrets:apply\` to move them.`);
  if (totalStuck) process.exitCode = 1;
}

run().catch((e) => { console.error(e); process.exit(1); });
