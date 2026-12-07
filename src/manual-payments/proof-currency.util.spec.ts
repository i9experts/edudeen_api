import { proofOrderCurrency } from './proof-currency.util';

describe('proofOrderCurrency', () => {
  it('uses the stored currency, else infers PKR when nothing was converted', () => {
    expect(
      proofOrderCurrency({
        orderCurrency: 'pkr',
        amountUSD: 1215,
        amountPKR: 1215,
        fxRateUsed: 1,
      }),
    ).toBe('PKR');
    expect(
      proofOrderCurrency({ amountUSD: 1215, amountPKR: 1215, fxRateUsed: 1 }),
    ).toBe('PKR');
    expect(
      proofOrderCurrency({ amountUSD: 10, amountPKR: 2805, fxRateUsed: 280.5 }),
    ).toBe('USD');
  });
});
