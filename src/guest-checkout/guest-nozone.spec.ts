/* eslint-disable prettier/prettier */
import { parseGuestOrder } from './guest-checkout.util';

describe('guest checkout without delivery zones', () => {
  it('accepts an order with no zone (delivery priced per seller)', () => {
    const r = parseGuestOrder({
      items: [{ productId: 'a'.repeat(24), variantId: 'b'.repeat(24), quantity: 1 }],
      contact: { name: 'Ayesha Khan', phone: '0300 1234567' },
      address: { addressLine1: 'House 12, Street 4, Gulberg', city: 'Lahore' },
      website: '',
    });
    expect(r.shippingZoneId).toBeNull();
  });
});
