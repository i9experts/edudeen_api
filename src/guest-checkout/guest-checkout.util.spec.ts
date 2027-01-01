import { BadRequestException } from '@nestjs/common';
import {
  MAX_GUEST_LINES,
  buildWhatsAppOrder,
  guestPlaceholderEmail,
  maskPhone,
  parseGuestOrder,
  whatsappDigits,
} from './guest-checkout.util';

const P = 'a'.repeat(24);
const V = 'b'.repeat(24);
const Z = 'c'.repeat(24);

const valid = (over: any = {}) => ({
  items: [{ productId: P, variantId: V, quantity: 2 }],
  contact: { name: 'Ayesha Khan', phone: '0300 1234567' },
  address: { addressLine1: 'House 12, Street 4, Gulberg', city: 'Lahore' },
  shippingZoneId: Z,
  ...over,
});

describe('parseGuestOrder', () => {
  it('normalises a valid order', () => {
    const r = parseGuestOrder(valid());
    expect(r.lines).toEqual([{ productId: P, variantId: V, quantity: 2 }]);
    expect(r.contact).toEqual({
      name: 'Ayesha Khan',
      phoneE164: '+923001234567',
      email: null,
    });
    expect(r.address).toEqual({
      addressLine1: 'House 12, Street 4, Gulberg',
      addressLine2: null,
      city: 'Lahore',
      state: 'Lahore',
      zipCode: '00000',
    });
    expect(r.shippingZoneId).toBe(Z);
    // No zones on the site: delivery is priced per seller.
    expect(
      parseGuestOrder(valid({ shippingZoneId: '' })).shippingZoneId,
    ).toBeNull();
    expect(
      parseGuestOrder(valid({ shippingZoneId: undefined })).shippingZoneId,
    ).toBeNull();
  });

  it('merges repeated lines for the same product option', () => {
    const r = parseGuestOrder(
      valid({
        items: [
          { productId: P, variantId: V, quantity: 1 },
          { productId: P, variantId: V, quantity: 3 },
        ],
      }),
    );
    expect(r.lines).toEqual([{ productId: P, variantId: V, quantity: 4 }]);
  });

  it.each([
    ['no items', { items: [] }],
    [
      'too many lines',
      {
        items: Array.from({ length: MAX_GUEST_LINES + 1 }, (_, i) => ({
          productId: i.toString(16).padStart(24, '0'),
          variantId: V,
          quantity: 1,
        })),
      },
    ],
    [
      'bad product id',
      { items: [{ productId: 'x', variantId: V, quantity: 1 }] },
    ],
    ['zero quantity', { items: [{ productId: P, variantId: V, quantity: 0 }] }],
    [
      'huge quantity',
      { items: [{ productId: P, variantId: V, quantity: 500 }] },
    ],
    ['missing name', { contact: { name: ' ', phone: '03001234567' } }],
    ['bad phone', { contact: { name: 'Ali', phone: '12345' } }],
    ['Pakistani landline', { contact: { name: 'Ali', phone: '042 35761234' } }],
    [
      'bad email',
      { contact: { name: 'Ali', phone: '03001234567', email: 'not-an-email' } },
    ],
    ['short address', { address: { addressLine1: 'x', city: 'Lahore' } }],
    ['missing city', { address: { addressLine1: 'House 12, Street 4' } }],
    ['invalid delivery zone', { shippingZoneId: 'zone-1' }],
    ['filled honeypot', { website: 'http://spam.example' }],
  ])('rejects %s', (_label, over) => {
    expect(() => parseGuestOrder(valid(over))).toThrow(BadRequestException);
  });

  it('strips markup and control characters from text fields', () => {
    const r = parseGuestOrder(
      valid({
        contact: {
          name: '<b>Ali</b>\n Raza',
          phone: '+92 300 1234567',
          email: 'Ali@Example.COM',
        },
      }),
    );
    expect(r.contact.name).toBe('b Ali /b Raza');
    expect(r.contact.email).toBe('ali@example.com');
  });
});

describe('helpers', () => {
  it('makes a placeholder email from the phone', () => {
    expect(guestPlaceholderEmail('+923001234567')).toBe(
      'guest-923001234567@guest.edudeen.invalid',
    );
  });

  it('masks phone numbers', () => {
    expect(maskPhone('+923001234567')).toBe('+92 300 ***4567');
    expect(maskPhone('+447700900123')).toBe('+********0123');
  });

  it('reads WhatsApp numbers in local, international and landline forms', () => {
    expect(whatsappDigits('0300-1234567')).toBe('923001234567');
    expect(whatsappDigits('+92 21 34567890')).toBe('922134567890');
    expect(whatsappDigits('+971 50 123 4567')).toBe('971501234567');
    expect(whatsappDigits('call us')).toBeNull();
    expect(whatsappDigits('')).toBeNull();
    expect(whatsappDigits(undefined)).toBeNull();
  });

  it('builds a wa.me link with an encoded order message', () => {
    const { url, message } = buildWhatsAppOrder('923001234567', {
      name: 'Noorani Qaida',
      quantity: 2,
      price: 1250,
      currency: 'PKR',
      url: 'https://www.edudeen.com/product/noorani-qaida',
      variantLabel: 'Large',
    });
    expect(message).toContain('2 x Noorani Qaida - Large (Rs 1,250 each)');
    expect(message).toContain('https://www.edudeen.com/product/noorani-qaida');
    expect(message).toContain('Payment: Cash on delivery');
    expect(url.startsWith('https://wa.me/923001234567?text=')).toBe(true);
    expect(decodeURIComponent(url.split('text=')[1])).toBe(message);
  });

  it('leaves the price out when unknown', () => {
    const { message } = buildWhatsAppOrder('923001234567', {
      name: 'Book',
      quantity: 1,
      price: null,
      currency: null,
      url: 'u',
    });
    expect(message).toContain('1 x Book\n');
  });
});
