import { orderIdForShippingSource, reclassLines } from './bank-transfer-repair';
import { clearingAccountFor } from './posting.rules';

const sum = (ls: { debit: number; credit: number }[], k: 'debit' | 'credit') =>
  ls.reduce((s, l) => s + l[k], 0);

describe('bank transfer repair', () => {
  it('moves a 1120 debit (buyer payment) to Bank — main, balanced, keeping party and currency', () => {
    const party = { type: 'customer', id: 'u1', name: 'Ali' };
    const out = reclassLines([
      {
        accountCode: '1120',
        debit: 1500,
        credit: 0,
        currency: 'PKR',
        amountOriginal: 1500,
        fxRate: 1,
        party,
      },
      { accountCode: '2000', debit: 0, credit: 1500 },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      accountCode: '1010',
      debit: 1500,
      credit: 0,
      party,
      currency: 'PKR',
    });
    expect(out[1]).toMatchObject({
      accountCode: '1120',
      debit: 0,
      credit: 1500,
      party,
    });
    expect(sum(out, 'debit')).toBe(sum(out, 'credit'));
  });

  it('moves a 1120 credit (refund) the other way', () => {
    const out = reclassLines([
      { accountCode: '2000', debit: 400, credit: 0 },
      { accountCode: '1120', debit: 0, credit: 400 },
    ]);
    expect(out[0]).toMatchObject({ accountCode: '1120', debit: 400 });
    expect(out[1]).toMatchObject({ accountCode: '1010', credit: 400 });
  });

  it('does nothing for journals without a 1120 line', () => {
    expect(
      reclassLines([
        { accountCode: '1100', debit: 10, credit: 0 },
        { accountCode: '2000', debit: 0, credit: 10 },
      ]),
    ).toEqual([]);
  });

  it('reads the order id from shipping source ids', () => {
    expect(
      orderIdForShippingSource(
        '64b7f0c2a1b2c3d4e5f60718:64b7f0c2a1b2c3d4e5f60719',
      ),
    ).toBe('64b7f0c2a1b2c3d4e5f60718');
    expect(orderIdForShippingSource('not-an-id')).toBeNull();
  });

  it('new postings already use Bank — main for manual bank transfers', () => {
    expect(clearingAccountFor('manual_bank_transfer')).toBe('1010');
  });
});
