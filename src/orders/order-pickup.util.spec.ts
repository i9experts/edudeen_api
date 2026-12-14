import {
  generatePickupCode, pickupCodeMatches, pickupCollectBlockReason, pickupHoldDays, pickupReadyBlockReason,
  pickupReturnBlockReason, pickupState, publicPickupView,
} from './order-pickup.util';

const order = { deliveryType: 'pickup' as const };
const day = 86_400_000;
const base = { fulfillmentType: 'physical', status: 'shipped' };

describe('order pickup rules', () => {
  it('code is 6 digits and compared exactly', () => {
    const c = generatePickupCode();
    expect(c).toMatch(/^\d{6}$/);
    expect(pickupCodeMatches(c, c)).toBe(true);
    expect(pickupCodeMatches(c, ` ${c} `)).toBe(true);
    expect(pickupCodeMatches(c, '000000' === c ? '111111' : '000000')).toBe(false);
    expect(pickupCodeMatches(c, undefined)).toBe(false);
  });

  it('hold days default 7, env 1-30 only', () => {
    expect(pickupHoldDays({})).toBe(7);
    expect(pickupHoldDays({ PICKUP_HOLD_DAYS: '3' })).toBe(3);
    expect(pickupHoldDays({ PICKUP_HOLD_DAYS: '0' })).toBe(7);
    expect(pickupHoldDays({ PICKUP_HOLD_DAYS: '99' })).toBe(7);
  });

  it('ready needs a shipped physical pickup package, once', () => {
    expect(pickupReadyBlockReason(order, base)).toBeNull();
    expect(pickupReadyBlockReason({ deliveryType: null }, base)).toMatch(/not a pickup/);
    expect(pickupReadyBlockReason(order, { ...base, status: 'processing' })).toMatch(/shipped first/);
    expect(pickupReadyBlockReason(order, { ...base, fulfillmentType: 'digital' })).toMatch(/physical/);
    expect(pickupReadyBlockReason(order, { ...base, status: 'cancelled' })).toMatch(/cancelled/);
    expect(pickupReadyBlockReason(order, { ...base, pickupHandover: { readyAt: new Date() } })).toMatch(/already marked/);
  });

  it('collect needs a ready, unlocked package', () => {
    const now = new Date();
    const ready = { readyAt: now, deadlineAt: new Date(now.getTime() + day) };
    expect(pickupCollectBlockReason(order, base, now)).toMatch(/not marked ready/);
    expect(pickupCollectBlockReason(order, { ...base, pickupHandover: ready }, now)).toBeNull();
    expect(pickupCollectBlockReason(order, { ...base, pickupHandover: { ...ready, lockedUntil: new Date(now.getTime() + 60_000) } }, now)).toMatch(/Too many/);
    expect(pickupCollectBlockReason(order, { ...base, pickupHandover: { ...ready, lockedUntil: new Date(now.getTime() - 1) } }, now)).toBeNull();
    expect(pickupCollectBlockReason(order, { ...base, pickupHandover: { ...ready, collectedAt: now } }, now)).toMatch(/already collected/);
    expect(pickupCollectBlockReason(order, { ...base, pickupHandover: { ...ready, returnedAt: now } }, now)).toMatch(/returned/);
  });

  it('seller can record a return only after the deadline', () => {
    const now = new Date();
    const open = { readyAt: new Date(now.getTime() - 2 * day), deadlineAt: new Date(now.getTime() + day) };
    const past = { readyAt: new Date(now.getTime() - 9 * day), deadlineAt: new Date(now.getTime() - 2 * day) };
    expect(pickupReturnBlockReason(order, { ...base, pickupHandover: open }, now)).toMatch(/not passed/);
    expect(pickupReturnBlockReason(order, { ...base, pickupHandover: past }, now)).toBeNull();
    expect(pickupReturnBlockReason(order, { ...base, pickupHandover: { ...past, collectedAt: now } }, now)).toMatch(/collected/);
    expect(pickupReturnBlockReason(order, { ...base, pickupHandover: { ...past, returnedAt: now } }, now)).toMatch(/already recorded/);
  });

  it('state follows the dates; the public view never carries the code', () => {
    const now = new Date();
    expect(pickupState(null, now)).toBe('none');
    expect(pickupState({ readyAt: now, deadlineAt: new Date(now.getTime() + day) }, now)).toBe('ready');
    expect(pickupState({ readyAt: now, deadlineAt: new Date(now.getTime() - 1) }, now)).toBe('expired');
    expect(pickupState({ readyAt: now, deadlineAt: now, collectedAt: now }, now)).toBe('collected');
    expect(pickupState({ readyAt: now, deadlineAt: now, returnedAt: now }, now)).toBe('returned');
    const v: any = publicPickupView(order, { ...base, pickupHandover: { readyAt: now, deadlineAt: new Date(now.getTime() + day), codeEnc: 'secret' } }, now);
    expect(JSON.stringify(v)).not.toContain('secret');
    expect(publicPickupView({ deliveryType: null }, base)).toBeNull();
  });
});
