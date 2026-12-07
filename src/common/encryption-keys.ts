/**
 * The keys that protect data stored ENCRYPTED in the database (payout account numbers, admin authenticator secrets,
 * seller KYC values). ONE list, so every place agrees:
 *
 *  - the FIRST entry is the key new data is encrypted with;
 *  - EVERY entry is tried when decrypting, so adding or replacing a key never strands existing data;
 *  - `ENCRYPTION_KEYS_PREVIOUS` (comma separated) holds retired keys: they only DECRYPT. That is what makes a key rotation
 *    safe: set the new key + put the old one in ENCRYPTION_KEYS_PREVIOUS, run `npm run reencrypt:secrets:apply`, and when
 *    it reports nothing left on an old key, remove the old key from ENCRYPTION_KEYS_PREVIOUS.
 *
 * Order of preference (unchanged from before): PAYOUT_ENCRYPTION_KEY, SEO_TOKEN_ENCRYPTION_KEY, JWT_SECRET, then retired keys.
 */
export function encryptionKeyCandidates(env: Record<string, string | undefined> = process.env): string[] {
  const previous = String(env.ENCRYPTION_KEYS_PREVIOUS ?? '').split(',').map((s) => s.trim());
  return [env.PAYOUT_ENCRYPTION_KEY, env.SEO_TOKEN_ENCRYPTION_KEY, env.JWT_SECRET, ...previous].filter(
    (k, i, a): k is string => !!k && a.indexOf(k) === i,
  );
}
