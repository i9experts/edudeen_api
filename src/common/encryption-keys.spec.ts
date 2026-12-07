import { encryptionKeyCandidates } from './encryption-keys';
import { decryptSeoCredential, encryptSeoCredential } from './seo-token-encryption.util';

describe('encryptionKeyCandidates', () => {
  it('keeps the old order: payout key, SEO key, JWT secret', () => {
    expect(encryptionKeyCandidates({ PAYOUT_ENCRYPTION_KEY: 'p', SEO_TOKEN_ENCRYPTION_KEY: 's', JWT_SECRET: 'j' })).toEqual(['p', 's', 'j']);
    expect(encryptionKeyCandidates({ SEO_TOKEN_ENCRYPTION_KEY: 's', JWT_SECRET: 'j' })).toEqual(['s', 'j']); // no dedicated payout key: first = SEO key
  });

  it('puts retired keys last (decrypt only), ignores blanks and duplicates', () => {
    const k = encryptionKeyCandidates({ PAYOUT_ENCRYPTION_KEY: 'new', JWT_SECRET: 'j', ENCRYPTION_KEYS_PREVIOUS: ' old1 , ,old2,new,j ' });
    expect(k).toEqual(['new', 'j', 'old1', 'old2']);
    expect(k[0]).toBe('new'); // new data is encrypted with the first entry
  });

  it('nothing configured = empty list (callers refuse to encrypt)', () => {
    expect(encryptionKeyCandidates({})).toEqual([]);
  });

  it('rotation: data encrypted with the old key is still readable once the old key is listed as previous', () => {
    const oldCipher = encryptSeoCredential('1234567890', 'OLD-KEY');
    const keys = encryptionKeyCandidates({ PAYOUT_ENCRYPTION_KEY: 'NEW-KEY', ENCRYPTION_KEYS_PREVIOUS: 'OLD-KEY' });
    const open = (c: string) => { for (const k of keys) { try { return decryptSeoCredential(c, k); } catch { /* next */ } } return null; };
    expect(open(oldCipher)).toBe('1234567890');
    const fresh = encryptSeoCredential('abc', keys[0]);
    expect(open(fresh)).toBe('abc');
    // without listing the old key as previous, the old data would be lost
    const lost = encryptionKeyCandidates({ PAYOUT_ENCRYPTION_KEY: 'NEW-KEY' });
    expect(lost.some((k) => { try { return decryptSeoCredential(oldCipher, k) === '1234567890'; } catch { return false; } })).toBe(false);
  });
});
