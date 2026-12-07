import { BadRequestException } from '@nestjs/common';
import { PaymentService } from './payment.service';

/** A coupon applied earlier must still be valid when the checkout is about to be paid (revoked / expired / used up). */
describe('PaymentService.assertAppliedCouponStillValid', () => {
  const build = (coupon: any, voucher: any = null) => {
    const svc: any = Object.create(PaymentService.prototype);
    const chain = (v: any) => ({ select: () => ({ lean: async () => v }) });
    const couponModel = { findOne: jest.fn(() => chain(coupon)) };
    const rewardVoucherModel = { findOne: jest.fn(() => chain(voucher)) };
    svc.databaseService = { repositories: { couponModel, rewardVoucherModel } };
    return { svc, couponModel, rewardVoucherModel };
  };
  const checkout = (over: any = {}) => ({
    couponCode: 'SAVE10',
    couponStoreId: 'store1',
    items: [{ couponDiscountUSD: 2 }],
    ...over,
  });
  const run = (svc: any, c: any) => svc.assertAppliedCouponStillValid(c);

  it('does nothing without a coupon, or when the coupon gave no discount (no lookup at all)', async () => {
    const { svc, couponModel } = build(null);
    await expect(run(svc, { couponCode: null, items: [] })).resolves.toBeUndefined();
    await expect(run(svc, checkout({ items: [{ couponDiscountUSD: 0 }] }))).resolves.toBeUndefined();
    expect(couponModel.findOne).not.toHaveBeenCalled();
  });

  it('accepts a coupon that is still active, unexpired and under its limit', async () => {
    const { svc } = build({ isActive: true, isDelete: false, expiresAt: new Date(Date.now() + 86_400_000), usageLimit: 5, usageCount: 4 });
    await expect(run(svc, checkout())).resolves.toBeUndefined();
  });

  it.each([
    ['switched off', { isActive: false, isDelete: false }],
    ['deleted', { isActive: true, isDelete: true }],
    ['expired', { isActive: true, isDelete: false, expiresAt: new Date(Date.now() - 1000) }],
    ['used up', { isActive: true, isDelete: false, usageLimit: 3, usageCount: 3 }],
  ])('refuses a coupon that was %s', async (_n, coupon) => {
    const { svc } = build(coupon);
    await expect(run(svc, checkout())).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a coupon that no longer exists', async () => {
    const { svc } = build(null);
    await expect(run(svc, checkout())).rejects.toThrow('no longer valid');
  });

  it('a platform coupon (no store) is looked up by scope', async () => {
    const { svc, couponModel } = build({ isActive: true, isDelete: false });
    await run(svc, checkout({ couponStoreId: null }));
    expect(couponModel.findOne).toHaveBeenCalledWith({ code: 'SAVE10', scope: 'platform' });
  });

  it('a reward voucher must still be unused', async () => {
    const used = build(null, null);
    await expect(run(used.svc, checkout({ couponSourceType: 'reward_voucher' }))).rejects.toBeInstanceOf(BadRequestException);
    const fresh = build(null, { _id: 'v1' });
    await expect(run(fresh.svc, checkout({ couponSourceType: 'reward_voucher' }))).resolves.toBeUndefined();
  });
});
