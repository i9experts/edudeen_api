/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- mock-heavy test */
import { guestTrust, TrustService } from '../trust/trust.service';
import { undeliverable } from '../common/mailer.util';

const base: any = {
  assessment: { score: 70, level: 'high', reasons: [] }, codAllowed: true, reason: null, otpRequired: true, phoneVerified: false,
  phoneMasked: '+92 300 ***4567', hold: false, holdReason: null, advance: { amountPKR: 500 }, phone: '+923001234567', city: 'Lahore', orderValuePKR: 3000,
};

describe('guest checkout safety', () => {
  it('a guest order is held for a call instead of a phone code or an online advance', () => {
    expect(guestTrust(base)).toMatchObject({ otpRequired: false, advance: null, hold: true, holdReason: expect.stringMatching(/call the buyer/) });
    expect(guestTrust({ ...base, holdReason: 'Repeat refusals' }).holdReason).toBe('Repeat refusals');
  });

  it('enforceCod: guests skip the phone code; registered buyers still get it', async () => {
    const make = (isGuest: boolean) => {
      const svc: any = Object.create(TrustService.prototype);
      svc.logger = { warn: jest.fn() };
      svc.assessCheckout = jest.fn().mockResolvedValue({ ...base });
      svc.db = { repositories: { userModel: { findById: () => ({ select: () => ({ lean: () => ({ catch: () => Promise.resolve({ isGuest }) }) }) }) } } };
      return svc as TrustService;
    };
    await expect(make(true).enforceCod('u1', {})).resolves.toMatchObject({ hold: true, otpRequired: false, advance: null });
    await expect(make(false).enforceCod('u1', {})).rejects.toMatchObject({ status: 409 });
  });

  it('never sends mail to placeholder .invalid addresses', () => {
    expect(undeliverable('guest-923001234567@guest.edudeen.invalid')).toBe(true);
    expect(undeliverable('ayesha@gmail.com')).toBe(false);
    expect(undeliverable(null)).toBe(false);
  });
});
