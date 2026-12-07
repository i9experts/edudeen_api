/**
 * READ-ONLY secrets health check. Prints NAMES, lengths and verdicts only, never a secret value, and writes nothing.
 *
 *   npm run check:secrets
 *
 * 1. Are the important secrets set, long enough (>= 32 chars), not placeholders, and DIFFERENT from each other?
 * 2. Can the encrypted data in the database (payout account numbers, admin authenticator secrets, SEO tokens) still be
 *    opened WITHOUT JWT_SECRET? JWT_SECRET is the last-resort encryption key when no dedicated key was set, so rotating
 *    it while some rows depend on it would make them unreadable. Rotate JWT_SECRET only when this says "0 depend".
 */
import { createDecipheriv, scryptSync } from 'node:crypto';
import mongoose from 'mongoose';

const MIN_LEN = 32;
const PLACEHOLDER = /^(secret|changeme|change-me|password|test|dev|example|your[-_ ]?secret|jwt[-_ ]?secret)$/i;

const SECRETS: { name: string; required: boolean; note: string }[] = [
  { name: 'JWT_SECRET', required: true, note: 'signs every login token; rotating it signs everyone out' },
  { name: 'PAYOUT_ENCRYPTION_KEY', required: true, note: 'encrypts payout account numbers; NEVER change without re-encrypting' },
  { name: 'SEO_TOKEN_ENCRYPTION_KEY', required: true, note: 'encrypts SEO / admin authenticator secrets; NEVER change without re-encrypting' },
  { name: 'VISIT_HASH_SECRET', required: false, note: 'visit tracking hash (falls back to another key if unset)' },
  { name: 'ALERT_UNSUBSCRIBE_SECRET', required: false, note: 'e-mail unsubscribe links (falls back to another key if unset)' },
  { name: 'STRIPE_SECRET_KEY', required: false, note: 'Stripe API' },
  { name: 'STRIPE_WEBHOOK_SECRET', required: false, note: 'Stripe webhook signature' },
];

const derive = (secret: string) => scryptSync(secret, 'edudeen-seo-integration-salt', 32);
function opens(payload: unknown, secret: string | undefined): boolean {
  if (typeof payload !== 'string' || !secret) return false;
  const [iv, tag, data] = payload.split(':');
  if (!iv || !tag || !data) return false;
  try {
    const d = createDecipheriv('aes-256-gcm', derive(secret), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]);
    return true;
  } catch {
    return false;
  }
}

async function run() {
  let fails = 0;
  let warns = 0;
  console.log('1) Secrets in the environment\n');
  const values = new Map<string, string>();
  for (const s of SECRETS) {
    const v = process.env[s.name];
    if (!v) {
      const verdict = s.required ? 'FAIL  not set' : 'info  not set';
      if (s.required) fails++;
      console.log(`  ${s.name.padEnd(28)} ${verdict}   (${s.note})`);
      continue;
    }
    values.set(s.name, v);
    const issues: string[] = [];
    if (v.length < MIN_LEN && !s.name.startsWith('STRIPE')) issues.push(`only ${v.length} chars (use ${MIN_LEN}+)`);
    if (PLACEHOLDER.test(v.trim())) issues.push('looks like a placeholder');
    if (issues.length) { warns++; console.log(`  ${s.name.padEnd(28)} WARN  ${issues.join(', ')}`); }
    else console.log(`  ${s.name.padEnd(28)} ok    ${v.length} chars`);
  }
  const strong = ['JWT_SECRET', 'PAYOUT_ENCRYPTION_KEY', 'SEO_TOKEN_ENCRYPTION_KEY'].filter((n) => values.has(n));
  for (let i = 0; i < strong.length; i++) for (let j = i + 1; j < strong.length; j++) {
    if (values.get(strong[i]) === values.get(strong[j])) { fails++; console.log(`  FAIL  ${strong[i]} and ${strong[j]} are the SAME value (one leak would expose both; use separate random keys)`); }
  }

  const uri = process.env.MONGO_URI;
  if (!uri) { console.log('\n2) skipped: MONGO_URI is not set'); return finish(fails, warns); }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');
  const names = (await db.listCollections().toArray()).map((c) => c.name);
  const find = (re: RegExp) => names.find((n) => re.test(n));

  console.log('\n2) Encrypted data: which key opens it?\n');
  const withoutJwt = ['PAYOUT_ENCRYPTION_KEY', 'SEO_TOKEN_ENCRYPTION_KEY'].map((n) => values.get(n));
  const jwt = values.get('JWT_SECRET');
  let dependOnJwt = 0;
  let unreadable = 0;

  const targets: { label: string; coll?: string; fields: string[] }[] = [
    { label: 'payout account numbers', coll: find(/^payoutmethods$/i), fields: ['accountNumberEnc'] },
    { label: 'admin authenticator secrets', coll: find(/^admins$/i), fields: ['totpSecretEnc'] },
    { label: 'SEO integration tokens', coll: find(/^seointegrations$/i), fields: ['accessTokenEncrypted', 'refreshTokenEncrypted'] },
  ];
  for (const t of targets) {
    if (!t.coll) { console.log(`  ${t.label.padEnd(30)} collection not found`); continue; }
    let total = 0, dedicated = 0, jwtOnly = 0, none = 0;
    const proj: Record<string, 1> = {};
    for (const f of t.fields) proj[f] = 1;
    for await (const d of db.collection(t.coll).find({}, { projection: proj })) {
      for (const f of t.fields) {
        const v = (d as any)[f];
        if (!v) continue;
        total++;
        if (withoutJwt.some((k) => opens(v, k))) dedicated++;
        else if (opens(v, jwt)) jwtOnly++;
        else none++;
      }
    }
    dependOnJwt += jwtOnly;
    unreadable += none;
    console.log(`  ${t.label.padEnd(30)} ${String(total).padStart(4)} values: ${dedicated} open with a dedicated key, ${jwtOnly} ONLY with JWT_SECRET, ${none} open with no current key`);
  }
  await mongoose.disconnect();

  console.log('');
  if (dependOnJwt) { warns++; console.log(`  WARN  ${dependOnJwt} encrypted value(s) depend on JWT_SECRET: rotating it would make them unreadable. Re-encrypt them with the dedicated key first.`); }
  else console.log('  ok    nothing depends on JWT_SECRET: it can be rotated without losing encrypted data (everyone just signs in again).');
  if (unreadable) { fails++; console.log(`  FAIL  ${unreadable} encrypted value(s) open with NO current key (an old key was lost or changed). Sellers must re-enter those.`); }
  finish(fails, warns);
}

function finish(fails: number, warns: number) {
  console.log(`\n${fails} failure(s), ${warns} warning(s). Nothing was changed.`);
  if (fails) process.exitCode = 1;
}

run().catch((e) => { console.error(e); process.exit(1); });
