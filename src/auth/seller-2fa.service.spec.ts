import * as bcrypt from 'bcrypt';
import { Seller2faService } from './seller-2fa.service';
import { totpAt } from '../staff/totp.util';
import { openSecret } from '../common/secret-seal';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-2fa-spec';

function makeSeller(extra: Record<string, unknown> = {}) {
  const s: any = {
    _id: 's1',
    email: 'seller@x.co',
    password: bcrypt.hashSync('Passw0rd!x', 4),
    totpEnabled: false,
    totpSecretEnc: null,
    totpPendingEnc: null,
    recoveryHashes: [],
    lastTotpStep: null,
    totpFailures: 0,
    totpLockedUntil: null,
    isDelete: false,
    save: jest.fn().mockResolvedValue(undefined),
    ...extra,
  };
  return s;
}

function build(seller: any) {
  const query = (v: any) => ({ select: () => ({ lean: async () => v, then: (r: any) => Promise.resolve(v).then(r) }) });
  const db: any = {
    repositories: {
      sellerModel: { findById: jest.fn(() => query(seller)) },
      storeModel: { findOne: jest.fn().mockResolvedValue(null) },
    },
  };
  const activity: any = { log: jest.fn() };
  return new Seller2faService(db, activity);
}

/** A fresh code for the current 30 s window, one window later than the last used one (so replay protection is not hit). */
const codeFor = (secret: string, offsetSteps = 0) => totpAt(secret, Date.now() + offsetSteps * 30_000);

describe('Seller2faService', () => {
  it('setup needs the right password, then enable with a real code returns 8 recovery codes once', async () => {
    const s = makeSeller();
    const svc = build(s);
    await expect(svc.setup('s1', 'wrong')).rejects.toThrow('Password is incorrect');
    const res: any = await svc.setup('s1', 'Passw0rd!x');
    const secret = res.data.secret as string;
    expect(res.data.otpauthUrl).toContain('Edudeen%20Seller');
    expect(openSecret(s.totpPendingEnc)).toBe(secret);
    await expect(svc.enable('s1', '000000')).rejects.toThrow(/not right/);
    const on: any = await svc.enable('s1', codeFor(secret));
    expect(on.data.recoveryCodes).toHaveLength(8);
    expect(s.totpEnabled).toBe(true);
    expect(s.totpPendingEnc).toBeNull();
    expect(s.recoveryHashes).toHaveLength(8);
    // recovery codes are stored hashed, never raw
    expect(s.recoveryHashes).not.toContain(on.data.recoveryCodes[0]);
  });

  it('login gate: no 2FA = pass; with 2FA needs a code; a code works once', async () => {
    const plain = makeSeller();
    expect(await build(plain).gateLogin('s1', undefined)).toBe(false);

    const s = makeSeller();
    const svc = build(s);
    const secret = ((await svc.setup('s1', 'Passw0rd!x')) as any).data.secret as string;
    await svc.enable('s1', codeFor(secret, -1)); // uses the previous window
    await expect(svc.gateLogin('s1', undefined)).rejects.toMatchObject({ response: { code: 'TOTP_REQUIRED' } });
    await expect(svc.gateLogin('s1', '111111')).rejects.toMatchObject({ response: { code: 'TOTP_INVALID' } });
    const code = codeFor(secret);
    expect(await svc.gateLogin('s1', code)).toBe(true);
    await expect(svc.gateLogin('s1', code)).rejects.toMatchObject({ response: { code: 'TOTP_REPLAY' } });
  });

  it('5 wrong codes lock for 15 minutes', async () => {
    const s = makeSeller();
    const svc = build(s);
    const secret = ((await svc.setup('s1', 'Passw0rd!x')) as any).data.secret as string;
    await svc.enable('s1', codeFor(secret, -1));
    for (let i = 0; i < 5; i++) await expect(svc.gateLogin('s1', '123456')).rejects.toBeDefined();
    expect(s.totpLockedUntil).toBeInstanceOf(Date);
    await expect(svc.gateLogin('s1', codeFor(secret))).rejects.toMatchObject({ response: { locked: true } });
  });

  it('a recovery code works once', async () => {
    const s = makeSeller();
    const svc = build(s);
    const secret = ((await svc.setup('s1', 'Passw0rd!x')) as any).data.secret as string;
    const { data } = (await svc.enable('s1', codeFor(secret, -1))) as any;
    const rc = data.recoveryCodes[0] as string;
    expect(await svc.gateLogin('s1', rc)).toBe(true);
    await expect(svc.gateLogin('s1', rc)).rejects.toMatchObject({ response: { code: 'TOTP_INVALID' } });
    expect(s.recoveryHashes).toHaveLength(7);
  });

  it('disable needs password + code and clears everything', async () => {
    const s = makeSeller();
    const svc = build(s);
    const secret = ((await svc.setup('s1', 'Passw0rd!x')) as any).data.secret as string;
    await svc.enable('s1', codeFor(secret, -1));
    await expect(svc.disable('s1', 'wrong', codeFor(secret))).rejects.toThrow('Password is incorrect');
    await svc.disable('s1', 'Passw0rd!x', codeFor(secret));
    expect(s.totpEnabled).toBe(false);
    expect(s.totpSecretEnc).toBeNull();
    expect(s.recoveryHashes).toEqual([]);
    expect(await svc.isEnabled('s1')).toBe(false);
  });
});
