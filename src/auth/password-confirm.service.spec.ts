import * as bcrypt from 'bcrypt';
import { PasswordConfirmService } from './password-confirm.service';

function build(seller: any, redisConnected = true) {
  const store = new Map<string, string>();
  const redis: any = {
    isConnected: redisConnected,
    get: async (k: string) => store.get(k) ?? null,
    del: async (k: string) => { store.delete(k); },
    incrWithTtl: async (k: string) => { const n = (Number(store.get(k)) || 0) + 1; store.set(k, String(n)); return n; },
  };
  const db: any = { repositories: { sellerModel: { findById: () => ({ select: () => ({ lean: async () => seller }) }) } } };
  return new PasswordConfirmService(db, redis);
}

describe('PasswordConfirmService', () => {
  const seller = { password: bcrypt.hashSync('Passw0rd!x', 4) };

  it('accepts the right password', async () => {
    await expect(build(seller).assertSellerPassword('s1', 'Passw0rd!x')).resolves.toBeUndefined();
  });

  it('refuses a missing / wrong password with 403 and a code', async () => {
    const svc = build(seller);
    await expect(svc.assertSellerPassword('s1', undefined)).rejects.toMatchObject({ status: 403, response: { code: 'PASSWORD_REQUIRED' } });
    await expect(svc.assertSellerPassword('s1', 'nope')).rejects.toMatchObject({ status: 403, response: { code: 'PASSWORD_INVALID' } });
  });

  it('5 wrong passwords lock it (429) even for the right one', async () => {
    const svc = build(seller);
    for (let i = 0; i < 5; i++) await expect(svc.assertSellerPassword('s1', 'bad')).rejects.toBeDefined();
    await expect(svc.assertSellerPassword('s1', 'Passw0rd!x')).rejects.toMatchObject({ status: 429 });
  });

  it('a social-only seller (no password) is not asked', async () => {
    await expect(build({ password: null }).assertSellerPassword('s1', undefined)).resolves.toBeUndefined();
  });
});
