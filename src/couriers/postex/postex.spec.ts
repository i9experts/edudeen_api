/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- mock-heavy tests */
import { BadRequestException } from '@nestjs/common';
import { PostexClient, PostexError } from './postex.client';
import { chunk, cityKey, currentStatus, isOverdue, mapPostexCode, mapPostexStatus, matchPostexCity, parseTrack } from './postex.util';
import { PostexService } from './postex.service';

const res = (body: any, status = 200, type = 'application/json') => ({
  status, ok: status >= 200 && status < 300, headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? type : null) },
  json: () => Promise.resolve(body), arrayBuffer: () => Promise.resolve(new TextEncoder().encode('%PDF-1.4 test').buffer),
});

describe('PostEx helpers', () => {
  it('maps PostEx status names and history codes', () => {
    expect(mapPostexStatus('Booked')).toBe('booked');
    expect(mapPostexStatus('Unbooked')).toBe('booked');
    expect(mapPostexStatus('Picked By PostEx')).toBe('picked_up');
    expect(mapPostexStatus('PostEx WareHouse')).toBe('in_transit');
    expect(mapPostexStatus('En-Route to PostEx warehouse')).toBe('in_transit');
    expect(mapPostexStatus('Out For Delivery')).toBe('out_for_delivery');
    expect(mapPostexStatus('Delivered')).toBe('delivered');
    expect(mapPostexStatus('Attempted')).toBe('failed');
    expect(mapPostexStatus('Returned')).toBe('returned');
    expect(mapPostexStatus('Out For Return')).toBe('returned');
    expect(mapPostexStatus('Something new')).toBe('unknown');
    expect(mapPostexCode('0005')).toBe('delivered');
    expect(mapPostexCode('0013')).toBe('failed');
  });

  it('reads a tracking response and finds the attempt reason', () => {
    const t = parseTrack({
      trackingResponse: {
        trackingNumber: 'CX-1', transactionStatus: 'Attempted', orderPickupDate: '2026-12-01',
        transactionStatusHistory: [
          { transactionStatusMessage: 'Booked', transactionStatusMessageCode: '0001' },
          { transactionStatusMessage: 'Attempt Made: Customer not available', transactionStatusMessageCode: '0013' },
        ],
      },
    })!;
    expect(t.trackingNumber).toBe('CX-1');
    expect(currentStatus(t)).toEqual({ status: 'failed', description: 'Attempted', attemptReason: 'Customer not available' });
    // No transactionStatus: the last history code decides.
    const h = parseTrack({ trackingNumber: 'CX-2', transactionStatusHistory: [{ transactionStatusMessage: 'Package on route', transactionStatusMessageCode: '0004' }] })!;
    expect(currentStatus(h).status).toBe('out_for_delivery');
    expect(parseTrack({})).toBeNull();
  });

  it('matches the buyer city to PostEx spelling', () => {
    const cities = ['Karachi', 'Lahore', 'Islamabad', 'Rawalpindi', 'Dera Ghazi Khan', 'Dera Ismail Khan'];
    expect(cityKey(' Khi ')).toBe('karachi');
    expect(matchPostexCity('Khi', cities)).toBe('Karachi');
    expect(matchPostexCity('lahore', cities)).toBe('Lahore');
    expect(matchPostexCity('Pindi', cities)).toBe('Rawalpindi');
    expect(matchPostexCity('Islamabad Capital', cities)).toBe('Islamabad');
    expect(matchPostexCity('Dera', cities)).toBeNull(); // two candidates: not guessed
    expect(matchPostexCity('Timbuktu', cities)).toBeNull();
    expect(matchPostexCity('Karachi', [])).toBeNull();
  });

  it('chunks and flags overdue payouts', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    const now = new Date('2026-12-20T00:00:00Z');
    expect(isOverdue('2026-12-05T00:00:00Z', now)).toBe(true);
    expect(isOverdue('2026-12-15T00:00:00Z', now)).toBe(false);
    expect(isOverdue(null, now)).toBe(false);
  });
});

describe('PostexClient', () => {
  it('sends the token header and reads lists', async () => {
    const fetcher = jest.fn().mockResolvedValue(res({ statusCode: '200', dist: [{ operationalCityName: 'Karachi', isDeliveryCity: true }, { operationalCityName: 'Lahore' }, { operationalCityName: 'Karachi' }] }));
    const c = new PostexClient('tok', fetcher);
    expect(await c.deliveryCities()).toEqual(['Karachi', 'Lahore']);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toContain('/v2/get-operational-city');
    expect(init.headers.token).toBe('tok');
  });

  it('falls back to every operational city when the delivery filter returns none', async () => {
    const fetcher = jest.fn()
      .mockResolvedValueOnce(res({ statusCode: '200', dist: [] }))
      .mockResolvedValueOnce(res({ statusCode: '200', dist: [{ operationalCityName: 'Quetta' }, 'Hyderabad'] }));
    expect(await new PostexClient('tok', fetcher).deliveryCities()).toEqual(['Hyderabad', 'Quetta']);
    expect(fetcher.mock.calls[1][0]).toMatch(/get-operational-city$/);
  });

  it('returns PDFs as buffers and PostEx errors as PostexError', async () => {
    const pdf = new PostexClient('tok', jest.fn().mockResolvedValue(res(null, 200, 'application/pdf')));
    expect((await pdf.airwayBills(['A1'])).toString()).toContain('%PDF');
    const bad = new PostexClient('tok', jest.fn().mockResolvedValue(res({ statusCode: '400', statusMessage: 'Invalid tracking number' }, 400)));
    await expect(bad.cancel('A1')).rejects.toMatchObject({ message: 'Invalid tracking number', status: 400 });
    await expect(new PostexClient('', jest.fn()).cancel('A1')).rejects.toBeInstanceOf(PostexError);
  });

  it('sends shipper advice to the documented /service/ path and reads payment status', async () => {
    const fetcher = jest.fn()
      .mockResolvedValueOnce(res({ statusCode: '200' }))
      .mockResolvedValueOnce(res({ statusCode: '200', dist: { settle: true, settlementDate: '2026-12-10', cprNumber_1: 'CPR-9', upfrontPaymentDate: '' } }));
    const c = new PostexClient('tok', fetcher);
    await c.shipperAdvice('A1', 2, 'Call after 5pm');
    expect(fetcher.mock.calls[0][0]).toBe('https://api.postex.pk/service/integration/api/order/v2/save-shipper-advice');
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ trackingNumber: 'A1', statusId: 2, remarks: 'Call after 5pm' });
    expect(await c.payout('A1')).toMatchObject({ settled: true, settlementDate: '2026-12-10', cprNumber1: 'CPR-9', upfrontPaymentDate: null });
  });
});

describe('PostexService', () => {
  const OLD = process.env;
  beforeEach(() => { process.env = { ...OLD, POSTEX_API_TOKEN: 'tok' }; });
  afterEach(() => { process.env = OLD; });

  function make(orders: any[], client: any) {
    const orderModel: any = {
      find: jest.fn(() => ({ select: () => ({ limit: () => ({ lean: () => Promise.resolve(orders) }), sort: () => ({ limit: () => ({ lean: () => Promise.resolve(orders) }) }), lean: () => Promise.resolve(orders) }) })),
      findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(orders[0]) }) })),
      updateOne: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({}),
    };
    const storeModel: any = { findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve({ _id: 'st1' }) }) })) };
    const settings: any = { client: () => ({ configured: true, ...client }), patch: jest.fn().mockResolvedValue(undefined), get: jest.fn().mockResolvedValue({ pickupAddress: 'Warehouse, Karachi' }) };
    const couriers: any = { applyEvents: jest.fn().mockResolvedValue(1) };
    const notifications: any = { notify: jest.fn().mockResolvedValue(undefined) };
    const svc = new PostexService({ repositories: { orderModel, storeModel } } as any, settings, couriers, notifications);
    return { svc, orderModel, couriers, notifications, settings };
  }

  const order = (sh: any, over: any = {}) => ({
    _id: '64b000000000000000000001', userId: 'u1', orderNumber: 'ORD-1',
    sellerOrders: [{ _id: '64b000000000000000000002', storeId: '64b000000000000000000003', sellerId: 'sel1', status: 'shipped', shipment: { courier: 'postex', trackingNumber: 'CX-1', bookedAt: new Date(), lastStatus: 'Picked By PostEx', ...sh }, ...over }],
  });

  it('applies a changed status once, records the attempt and tells the buyer', async () => {
    const track = jest.fn().mockResolvedValue([{ trackingNumber: 'CX-1', transactionStatus: 'Attempted', history: [{ message: 'Attempt Made: Refused by customer', code: '0013' }], orderPickupDate: null, orderDeliveryDate: null }]);
    const { svc, orderModel, couriers, notifications } = make([order({})], { track });
    const out = await svc.syncTracking();
    expect(out).toEqual({ checked: 1, changed: 1 });
    const set = orderModel.updateOne.mock.calls[0][1].$set;
    expect(set['sellerOrders.$.shipment.lastStatus']).toBe('Attempted');
    expect(set['sellerOrders.$.shipment.attempt']).toMatchObject({ reason: 'Refused by customer', advice: null });
    expect(couriers.applyEvents).toHaveBeenCalledWith(expect.objectContaining({ id: 'postex' }), [expect.objectContaining({ trackingNumber: 'CX-1', status: 'failed' })], { refusedOnly: true });
    await new Promise((r) => setImmediate(r));
    expect(notifications.notify).toHaveBeenCalledTimes(1);
  });

  it('does nothing new when PostEx still reports the same status', async () => {
    const track = jest.fn().mockResolvedValue([{ trackingNumber: 'CX-1', transactionStatus: 'Picked By PostEx', history: [], orderPickupDate: null, orderDeliveryDate: null }]);
    const { svc, couriers } = make([order({})], { track });
    expect((await svc.syncTracking()).changed).toBe(0);
    expect(couriers.applyEvents).not.toHaveBeenCalled();
  });

  it('cancels bookings of cancelled packages before pickup, and never after', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const before = make([order({ lastStatus: 'Booked' }, { status: 'cancelled' })], { cancel });
    expect(await before.svc.cancelForCancelledOrders()).toBe(1);
    expect(cancel).toHaveBeenCalledWith('CX-1');
    expect(before.orderModel.updateOne.mock.calls[0][1].$set['sellerOrders.$.shipment.cancelledAt']).toBeInstanceOf(Date);

    cancel.mockClear();
    const after = make([order({ lastStatus: 'PostEx WareHouse' }, { status: 'cancelled' })], { cancel });
    expect(await after.svc.cancelForCancelledOrders()).toBe(0);
    expect(cancel).not.toHaveBeenCalled();
    expect(after.orderModel.updateOne.mock.calls[0][1].$set['sellerOrders.$.shipment.cancelError']).toMatch(/Already with PostEx/);
  });

  it('relays retry / return only after a failed attempt, with a note', async () => {
    const shipperAdvice = jest.fn().mockResolvedValue(undefined);
    const none = make([order({ lastStatus: 'Out For Delivery' })], { shipperAdvice });
    await expect(none.svc.advice({ id: 'sel1', role: 'seller' }, { orderId: '64b000000000000000000001', storeId: '64b000000000000000000003' }, 'retry', 'Call after 5pm')).rejects.toBeInstanceOf(BadRequestException);

    const ok = make([order({ lastStatus: 'Attempted', attempt: { reason: 'Not home', at: new Date(), advice: null } })], { shipperAdvice });
    await expect(ok.svc.advice({ id: 'sel1', role: 'seller' }, { orderId: '64b000000000000000000001', storeId: '64b000000000000000000003' }, 'retry', 'x')).rejects.toBeInstanceOf(BadRequestException);
    await ok.svc.advice({ id: 'sel1', role: 'seller' }, { orderId: '64b000000000000000000001', storeId: '64b000000000000000000003' }, 'retry', 'Call after 5pm');
    expect(shipperAdvice).toHaveBeenCalledWith('CX-1', 2, 'Call after 5pm');
    expect(ok.orderModel.updateOne.mock.calls[0][1].$set['sellerOrders.$.shipment.attempt']).toMatchObject({ advice: 'retry', remarks: 'Call after 5pm' });
  });

  it('stores the payout result of delivered COD parcels', async () => {
    const payout = jest.fn().mockResolvedValue({ settled: true, settlementDate: '2026-12-10', upfrontPaymentDate: null, cprNumber1: 'CPR-1', reservePaymentDate: null, cprNumber2: null });
    const { svc, orderModel } = make([order({ lastStatus: 'Delivered', codAmount: 1750, payout: null }, { status: 'delivered' })], { payout });
    expect(await svc.checkPayouts()).toEqual({ checked: 1, settled: 1 });
    expect(orderModel.updateOne.mock.calls[0][1].$set['sellerOrders.$.shipment.payout']).toMatchObject({ settled: true, cprNumber1: 'CPR-1' });
  });

  it('prints only tracking numbers of Edudeen PostEx parcels', async () => {
    const airwayBills = jest.fn().mockResolvedValue(Buffer.from('%PDF'));
    const { svc } = make([order({})], { airwayBills });
    await expect(svc.adminAirwayBills(['CX-1', 'ZZ-9'])).rejects.toThrow(/Not an Edudeen PostEx parcel: ZZ-9/);
    expect((await svc.adminAirwayBills(['CX-1'])).pdf.toString()).toBe('%PDF');
  });
});
