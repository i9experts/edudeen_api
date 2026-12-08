import { buildAllowedPaymentMethods, isStripeCheckoutEnabled } from './stripe-checkout.flag';
import { configuredHostedProviderIds } from './providers/hosted-providers.registry';
import { PaymentService } from './payment.service';

const base = { finalTotal: 100, hasDigital: false, hasPhysical: false, codOffered: false, manualTransferEnabled: false, hostedProviderIds: [] as string[], stripeEnabled: false };

describe('isStripeCheckoutEnabled', () => {
  it.each([[undefined, false], ['', false], ['false', false], ['0', false], ['true', true], [' TRUE ', true]])('%s -> %s', (v, want) => {
    expect(isStripeCheckoutEnabled({ STRIPE_CHECKOUT_ENABLED: v })).toBe(want);
  });
});

describe('allowedPaymentMethods with STRIPE_CHECKOUT_ENABLED off', () => {
  it('physical cart: COD only (never stripe)', () => {
    expect(buildAllowedPaymentMethods({ ...base, hasPhysical: true, codOffered: true })).toEqual(['cash_on_delivery']);
  });
  it('physical cart with manual transfer + hosted rails', () => {
    expect(buildAllowedPaymentMethods({ ...base, hasPhysical: true, codOffered: true, manualTransferEnabled: true, hostedProviderIds: ['jazzcash'] }))
      .toEqual(['cash_on_delivery', 'manual_bank_transfer', 'jazzcash']);
  });
  it('physical cart where COD is not offered: nothing but the other rails', () => {
    expect(buildAllowedPaymentMethods({ ...base, hasPhysical: true })).toEqual([]);
    expect(buildAllowedPaymentMethods({ ...base, hasPhysical: true, manualTransferEnabled: true })).toEqual(['manual_bank_transfer']);
  });
  it('digital cart: no stripe', () => {
    expect(buildAllowedPaymentMethods({ ...base, hasDigital: true, manualTransferEnabled: true })).toEqual(['manual_bank_transfer']);
  });
  it('mixed cart: neither stripe nor split (COD is never offered for a mixed cart)', () => {
    const r = buildAllowedPaymentMethods({ ...base, hasDigital: true, hasPhysical: true, codOffered: true, manualTransferEnabled: true, hostedProviderIds: ['jazzcash'] });
    expect(r).toEqual(['manual_bank_transfer', 'jazzcash']);
    expect(r).not.toContain('split');
    expect(r).not.toContain('stripe');
  });
  it('free cart: free only', () => {
    expect(buildAllowedPaymentMethods({ ...base, finalTotal: 0, hasPhysical: true, codOffered: true, manualTransferEnabled: true })).toEqual(['free']);
  });
});

describe('allowedPaymentMethods with the flag on (unchanged behaviour)', () => {
  const on = { ...base, stripeEnabled: true };
  it('physical', () => expect(buildAllowedPaymentMethods({ ...on, hasPhysical: true, codOffered: true })).toEqual(['stripe', 'cash_on_delivery']));
  it('physical, no COD', () => expect(buildAllowedPaymentMethods({ ...on, hasPhysical: true })).toEqual(['stripe']));
  it('digital', () => expect(buildAllowedPaymentMethods({ ...on, hasDigital: true })).toEqual(['stripe']));
  it('mixed', () => expect(buildAllowedPaymentMethods({ ...on, hasDigital: true, hasPhysical: true, codOffered: true })).toEqual(['stripe', 'split']));
  it('free', () => expect(buildAllowedPaymentMethods({ ...on, finalTotal: 0 })).toEqual(['free']));
});

describe('Easypaisa / JazzCash hidden by their ENABLED flags', () => {
  const ep = { EASYPAISA_STORE_ID: '1', EASYPAISA_HASH_KEY: '1234567890ABCDEF', EASYPAISA_ACCOUNT_NUM: 'A', EASYPAISA_USERNAME: 'u', EASYPAISA_PASSWORD: 'p' };
  const jc = { JAZZCASH_MERCHANT_ID: 'm', JAZZCASH_PASSWORD: 'p', JAZZCASH_INTEGRITY_SALT: 's' };
  it('offered when configured', () => expect(configuredHostedProviderIds('PKR', { ...ep, ...jc })).toEqual(['jazzcash', 'easypaisa']));
  it('EASYPAISA_ENABLED=false hides only Easypaisa', () => expect(configuredHostedProviderIds('PKR', { ...ep, ...jc, EASYPAISA_ENABLED: 'false' })).toEqual(['jazzcash']));
  it('EASYPAISA_ENABLED=FALSE (any case) hides it', () => expect(configuredHostedProviderIds('PKR', { ...ep, EASYPAISA_ENABLED: 'FALSE' })).toEqual([]));
});

describe('POST initiate-payment with the flag off', () => {
  const saved = process.env.STRIPE_CHECKOUT_ENABLED;
  afterEach(() => { if (saved === undefined) delete process.env.STRIPE_CHECKOUT_ENABLED; else process.env.STRIPE_CHECKOUT_ENABLED = saved; });
  it('rejects with 400 "Card payments are not available" before touching Stripe or the DB', async () => {
    delete process.env.STRIPE_CHECKOUT_ENABLED;
    const svc: any = Object.create(PaymentService.prototype);
    await expect(svc.initiatePayment('u1', { checkoutId: 'c1' })).rejects.toMatchObject({
      status: 400,
      message: 'Card payments are not available',
    });
  });
});
