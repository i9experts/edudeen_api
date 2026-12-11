import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { makeWalletKit } from './wallet-test-kit';

describe('WalletService', () => {
  it('starts at 0 in both currencies', async () => {
    const k = makeWalletKit();
    expect(await k.service.getBalances('u1')).toEqual([{ currency: 'PKR', balance: 0 }, { currency: 'USD', balance: 0 }]);
  });

  it('credit adds, is idempotent per refKey and keeps cents exact (no float drift)', async () => {
    const k = makeWalletKit();
    const a = await k.service.credit('u1', 'USD', 0.1, 'r1', 'admin_credit');
    await k.service.credit('u1', 'USD', 0.2, 'r2', 'admin_credit');
    const replay = await k.service.credit('u1', 'USD', 0.1, 'r1', 'admin_credit');
    expect(a.applied).toBe(true);
    expect(replay).toMatchObject({ applied: false, already: true });
    expect(await k.service.balanceOf('u1', 'USD')).toBe(0.3);
    expect(k.txns).toHaveLength(2);
  });

  it('debit never goes below zero and writes no ledger row when refused', async () => {
    const k = makeWalletKit();
    await k.service.credit('u1', 'PKR', 500, 'c', 'admin_credit');
    const res = await k.service.debit('u1', 'PKR', 501, 'd1', 'order_payment');
    expect(res).toMatchObject({ applied: false, insufficient: true, balance: 500 });
    expect(await k.service.balanceOf('u1', 'PKR')).toBe(500);
    expect(k.txns).toHaveLength(1);
  });

  it('debit is idempotent per refKey (a replay takes nothing more)', async () => {
    const k = makeWalletKit();
    await k.service.credit('u1', 'PKR', 1000, 'c', 'admin_credit');
    await k.service.debit('u1', 'PKR', 400, 'd1', 'order_payment');
    const again = await k.service.debit('u1', 'PKR', 400, 'd1', 'order_payment');
    expect(again).toMatchObject({ applied: false, already: true });
    expect(await k.service.balanceOf('u1', 'PKR')).toBe(600);
  });

  it('parallel debits cannot overspend: 10 x 300 against 1000 succeeds exactly 3 times', async () => {
    const k = makeWalletKit();
    await k.service.credit('u1', 'PKR', 1000, 'c', 'admin_credit');
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => k.service.debit('u1', 'PKR', 300, `p${i}`, 'order_payment')));
    expect(results.filter((r) => r.applied)).toHaveLength(3);
    expect(await k.service.balanceOf('u1', 'PKR')).toBe(100);
    expect(k.wallets[0].balanceMinor).toBeGreaterThanOrEqual(0);
  });

  it('parallel duplicates of the SAME refKey book once', async () => {
    const k = makeWalletKit();
    const rs = await Promise.all(Array.from({ length: 5 }, () => k.service.credit('u1', 'USD', 5, 'same', 'admin_credit')));
    expect(rs.filter((r) => r.applied)).toHaveLength(1);
    expect(await k.service.balanceOf('u1', 'USD')).toBe(5);
  });

  it('rejects unsupported currencies and zero amounts', async () => {
    const k = makeWalletKit();
    await expect(k.service.credit('u1', 'EUR', 5, 'x', 'admin_credit')).rejects.toBeInstanceOf(BadRequestException);
    await expect(k.service.credit('u1', 'PKR', 0, 'x', 'admin_credit')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('history is newest first and paged', async () => {
    const k = makeWalletKit();
    for (let i = 0; i < 3; i++) await k.service.credit('u1', 'PKR', 10 + i, `h${i}`, 'admin_credit');
    const h = await k.service.history('u1', 1, 2);
    expect(h.transactions.map((t) => t.amount)).toEqual([12, 11]);
    expect(h).toMatchObject({ total: 3, hasMore: true });
  });

  describe('adminCredit', () => {
    const actor = { id: 'adm1', role: 'admin' };
    const base = { userId: 'u1', currency: 'PKR', amount: 500, note: 'Goodwill after late delivery' };

    it('grants and audits', async () => {
      const k = makeWalletKit();
      const r = await k.service.adminCredit(actor, base, 'k1');
      expect(r.data).toMatchObject({ applied: true, balance: 500 });
      expect(k.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'wallet_credit_granted', actorId: 'adm1' }));
    });

    it('a retry with the same request key credits once', async () => {
      const k = makeWalletKit();
      await k.service.adminCredit(actor, base, 'k1');
      const again = await k.service.adminCredit(actor, base, 'k1');
      expect(again.data.applied).toBe(false);
      expect(await k.service.balanceOf('u1', 'PKR')).toBe(500);
    });

    it('validates caps, whole rupees, note length and the buyer', async () => {
      const k = makeWalletKit();
      await expect(k.service.adminCredit(actor, { ...base, amount: 100001 }, 'a')).rejects.toThrow(/limited/);
      await expect(k.service.adminCredit(actor, { ...base, currency: 'USD', amount: 501 }, 'b')).rejects.toThrow(/limited/);
      await expect(k.service.adminCredit(actor, { ...base, amount: 10.5 }, 'c')).rejects.toThrow(/whole number/);
      await expect(k.service.adminCredit(actor, { ...base, note: 'short' }, 'd')).rejects.toThrow(/at least 10/);
      k.db.repositories.userModel.findOne.mockReturnValueOnce({ select: () => ({ lean: async () => null }) });
      await expect(k.service.adminCredit(actor, base, 'e')).rejects.toBeInstanceOf(NotFoundException);
      expect(await k.service.balanceOf('u1', 'PKR')).toBe(0);
    });

    it('if the audit entry cannot be written the credit is taken back (503)', async () => {
      const k = makeWalletKit({ log: jest.fn(async () => false) });
      await expect(k.service.adminCredit(actor, base, 'k9')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(await k.service.balanceOf('u1', 'PKR')).toBe(0);
    });
  });
});
