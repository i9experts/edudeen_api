import { encryptSeoCredential, decryptSeoCredential } from './seo-token-encryption.util';
import { encryptionKeyCandidates } from './encryption-keys';

/** Encrypts a small secret (authenticator seed, ...) with the CURRENT key; opens it with any listed key, so keys can rotate. */
export const seal = (plain: string) => encryptSeoCredential(plain, encryptionKeyCandidates()[0]);
export const openSecret = (enc: string): string => {
  for (const k of encryptionKeyCandidates()) {
    try {
      return decryptSeoCredential(enc, k);
    } catch {
      /* try the next key */
    }
  }
  throw new Error('undecryptable');
};
