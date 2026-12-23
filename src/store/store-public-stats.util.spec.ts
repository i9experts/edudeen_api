import { shapePublicStoreStats } from './store-public-stats.util';

describe('shapePublicStoreStats', () => {
  it('hides numbers below their thresholds', () => {
    expect(shapePublicStoreStats(0, 9)).toEqual({ products: null, sold: null });
  });
  it('shows products from 1 and sold from 10', () => {
    expect(shapePublicStoreStats(1, 10)).toEqual({ products: 1, sold: 10 });
    expect(shapePublicStoreStats(25, 340)).toEqual({ products: 25, sold: 340 });
  });
  it('is safe with bad input', () => {
    expect(shapePublicStoreStats(NaN, -5)).toEqual({ products: null, sold: null });
  });
});
