import { isOnHold } from '../orders/order-hold.util';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { actingStaffId } from '../common/acting-staff.context';
import { courierDeliveryEnabled, DEFAULT_COURIER_SETTINGS, DELIVERY_COURIER_IDS } from 'src/checkout/courier-settings.util';
import { ShippingRatesService } from 'src/checkout/shipping-rates.service';
import { timingSafeEqual } from 'crypto';
import { DatabaseService } from 'src/database/databaseservice';
import { OrdersService } from 'src/orders/orders.service';
import { TrustService } from '../trust/trust.service';
import { cashAfterAdvance } from '../trust/trust.util';
import { parseWeightKg } from 'src/products/price-rules.util';
import { buildCouriers } from './courier.adapters';
import type {
  CourierAdapter,
  CourierEvent,
  CourierId,
  ShipmentInput,
} from './courier.types';
import { PostexSettingsService } from './postex/postex-settings.service';

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

@Injectable()
export class CouriersService {
  private readonly logger = new Logger(CouriersService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ordersService: OrdersService,
    @Optional() private readonly shippingRates?: ShippingRatesService,
    @Optional() private readonly trust?: TrustService,
    @Optional() private readonly postex?: PostexSettingsService,
  ) {}

  /** Delivery methods a seller may choose, each with a reason when it is not selectable. */
  async deliveryOptions() {
    const settings = this.shippingRates ? await this.shippingRates.getCourierSettings() : DEFAULT_COURIER_SETTINGS;
    const adapters = this.adapters();
    const switchedOn = courierDeliveryEnabled();
    const couriers = DELIVERY_COURIER_IDS.map((id) => {
      const a = adapters.find((x) => x.id === id);
      const configured = !!a?.isConfigured();
      const enabled = settings.enabled[id] === true;
      const available = switchedOn && enabled && configured;
      return {
        id,
        label: a?.label ?? id,
        available,
        reason: available ? null : !switchedOn ? 'Coming soon' : !enabled ? 'Not offered by Edudeen yet' : 'Edudeen has not connected this courier yet',
      };
    });
    const anyCourier = couriers.some((c) => c.available);
    // Read-only hint for the seller Shipping page: is the admin's weight-based table switched on?
    let weightBasedRates = false;
    try { weightBasedRates = (await this.shippingRates?.get?.())?.enabled === true; } catch { weightBasedRates = false; }
    return {
      success: true,
      data: {
        self: { available: true, reason: null },
        couriers,
        auto: { available: anyCourier, reason: anyCourier ? null : switchedOn ? 'No courier is available yet' : 'Coming soon' },
        useLiveRates: settings.useLiveRates,
        weightBasedRates,
      },
    };
  }

  private adapters(): CourierAdapter[] { return buildCouriers(process.env); }
  private adapter(id: string): CourierAdapter | null { return this.adapters().find((c) => c.id === (id as CourierId)) ?? null; }

  /** Couriers a seller can pick. Manual tracking is always available and is not listed here. */
  listCouriers() {
    return { success: true, data: this.adapters().map((c) => ({ id: c.id, label: c.label, configured: c.isConfigured() })) };
  }

  private async loadSellerOrder(sellerId: string, storeId: string, orderId: string) {
    const { orderModel, storeModel } = this.db.repositories;
    const store: any = await storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('_id deliveryMethod').lean();
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    const order: any = await orderModel.findOne({ _id: orderId, isDelete: false });
    if (!order) throw new NotFoundException('Order not found');
    const idx = order.sellerOrders.findIndex((so: any) => so.storeId === storeId && so.sellerId === sellerId);
    if (idx === -1) throw new ForbiddenException('Unauthorized');
    return { order, idx, so: order.sellerOrders[idx], store };
  }

  /**
   * The courier this package must be booked with, or null when the seller is free to choose.
   * Store method 'self'/none = free choice. A specific courier (or 'auto' that already priced a courier) locks it.
   */
  requiredCourier(store: { deliveryMethod?: string | null } | null, so: any): CourierId | null {
    const m = courierDeliveryEnabled() ? store?.deliveryMethod : null;
    if (m !== 'tcs' && m !== 'leopards' && m !== 'postex' && m !== 'auto') return null;
    const quoted = so?.shippingCourier?.courier;
    if (quoted === 'tcs' || quoted === 'leopards' || quoted === 'postex') return quoted;
    return m === 'auto' ? null : m;
  }

  /** Books a shipment with the chosen courier and stores the tracking number (order status is NOT changed; the seller still marks it shipped). */
  async createShipment(sellerId: string, body: { orderId?: string; storeId?: string; courier?: string; weightKg?: number }) {
    const { orderId, storeId } = body ?? {};
    if (!orderId || !storeId) throw new BadRequestException('orderId and storeId are required');

    const { order, idx, so, store } = await this.loadSellerOrder(sellerId, storeId, orderId);
    // Store method / quoted courier decides the courier; the seller cannot book a different one.
    // A pickup order is sent to a courier OFFICE the buyer chose (hold at office), so that courier is the only choice.
    const pickup = order.deliveryType === 'pickup' ? (order.pickupPoint as any) : null;
    const pickupCourier: CourierId | null =
      pickup?.courier === 'tcs' || pickup?.courier === 'leopards' || pickup?.courier === 'postex' ? pickup.courier : null;
    if (pickup && !pickupCourier) {
      throw new BadRequestException(
        'This order is collected at an Edudeen pickup point, not a courier office. Hand it over there and enter the tracking details yourself.',
      );
    }
    const required = pickupCourier ?? this.requiredCourier(store, so);
    const courierId = body.courier || required;
    if (!courierId) throw new BadRequestException('orderId, storeId and courier are required');
    if (required && body.courier && body.courier !== required) {
      throw new BadRequestException(`This package was priced for ${this.adapter(required)?.label ?? required}, so it must be booked with that courier`);
    }
    const adapter = this.adapter(courierId);
    if (!adapter || !adapter.isConfigured()) throw new BadRequestException('This courier is not set up yet');
    if (so.fulfillmentType === 'digital') throw new BadRequestException('Digital orders are not shipped');
    if (!['pending', 'processing'].includes(so.status)) throw new BadRequestException(`This order is already ${so.status}`);
    if (so.shipment?.trackingNumber) throw new BadRequestException('A shipment is already booked for this order');
    if (isOnHold(order)) throw new BadRequestException("This order is on hold by the Edudeen team — don't book a courier yet");
    const a = order.shippingAddress;
    if (pickup) {
      // The parcel goes to the office; the buyer's address only supplies the name and phone the office will ask for.
      if (!a?.recipientName || !a?.phoneNumber) throw new BadRequestException("The buyer's name or phone number is missing");
    } else if (!a?.addressLine1 || !a?.city || !a?.phoneNumber) throw new BadRequestException('The delivery address is incomplete');

    // Per-package paid state wins on a multi-seller COD order (this package may already be collected).
    const isCod = order.paymentType === 'cash_on_delivery' && !order.isPaid && so.isPaid !== true;
    if (isCod && order.currency !== 'PKR') throw new BadRequestException('Cash on delivery bookings need a PKR order');
    // One seller on the order: the buyer pays the whole total (incl. shipping) at the door; otherwise only this store's items.
    // A multi-seller order stores each package's amount (items + its own shipping); older orders fall back to the subtotal.
    // Less any advance the buyer paid online (Trust & Safety).
    const codAmount = isCod
      ? cashAfterAdvance(Math.round(order.sellerOrders.length === 1 ? order.totalAmount : (so.codAmount > 0 ? so.codAmount : so.subtotal)), so.advancePaid)
      : 0;
    let weight = Number(body.weightKg);
    if (!(Number.isFinite(weight) && weight > 0 && weight <= 100)) {
      // Seller left the weight blank: use the products' own weights (same rule checkout uses) before falling back to 0.5 kg.
      const ids = [...new Set((so.items ?? []).map((i: any) => String(i.variantId)).filter((v: string) => v && v !== 'null' && v !== 'undefined'))] as string[];
      const variants: any[] = ids.length ? await this.db.repositories.productVariantModel.find({ _id: { $in: ids } }).select('shippingWeight').lean() : [];
      const byId = new Map(variants.map((v) => [String(v._id), v]));
      const sum = (so.items ?? []).reduce((n: number, i: any) => n + (parseWeightKg(byId.get(String(i.variantId))?.shippingWeight) ?? 0) * (i.quantity || 1), 0);
      weight = sum > 0 ? Math.round(sum * 1000) / 1000 : 0;
    }
    // PostEx: every parcel leaves from the Edudeen warehouse, and the city must be one PostEx delivers to (its own spelling).
    let city = String(pickup ? pickup.city : a.city);
    let pickupAddressCode: string | null = null;
    let dropOff: string | null = null;
    if (adapter.id === 'postex' && this.postex) {
      const setup = await this.postex.get();
      if (!setup.pickupAddressCode)
        throw new BadRequestException(
          'Edudeen has not chosen its PostEx warehouse yet. Please ask the Edudeen team.',
        );
      const m = await this.postex.cityFor(city);
      if (!m.known)
        throw new BadRequestException(
          `PostEx does not deliver to "${city}" (or spells it differently). Ask the buyer to check the city, or ship this order another way.`,
        );
      city = m.city;
      pickupAddressCode = setup.pickupAddressCode;
      dropOff = setup.pickupAddress;
    }
    const input: ShipmentInput = {
      orderRef: String(order.orderNumber ?? order._id),
      consignee: {
        name: a.recipientName,
        phone: a.phoneNumber,
        address: pickup
          ? `HOLD AT OFFICE - ${[pickup.name, pickup.address].filter(Boolean).join(', ')}`.slice(0, 250)
          : [a.addressLine1, a.addressLine2].filter(Boolean).join(', '),
        city,
      },
      pickupAddressCode,
      pieces: Math.max(1, so.items.reduce((n: number, i: any) => n + (i.quantity || 1), 0)),
      weightKg: weight > 0 ? weight : 0.5,
      codAmount,
      description: so.items.map((i: any) => i.name).join(', ').slice(0, 150),
      remarks: `${pickup ? 'Hold at office - customer will collect. ' : ''}Edudeen order ${order.orderNumber ?? ''}`.trim(),
    };

    const res = await adapter.createShipment(input);
    if (!res.ok || !res.trackingNumber) {
      this.logger.warn(`Courier booking failed (${adapter.id}) for order ${orderId}: ${res.error}`);
      throw new BadRequestException(`${adapter.label} could not book this shipment: ${res.error ?? 'unknown error'}`);
    }

    const trackingUrl = res.trackingUrl ?? adapter.trackingUrl(res.trackingNumber);
    await this.db.repositories.orderModel.updateOne(
      { _id: orderId },
      {
        $set: {
          [`sellerOrders.${idx}.shipment`]: {
            courier: adapter.id,
            trackingNumber: res.trackingNumber,
            labelUrl: res.labelUrl ?? null,
            bookedAt: new Date(),
            codAmount,
          },
          [`sellerOrders.${idx}.tracking`]: { carrier: adapter.label, trackingNumber: res.trackingNumber, trackingUrl },
        },
        $push: {
          [`sellerOrders.${idx}.trackingEvents`]: { status: 'booked', description: `Booked with ${adapter.label}`, location: null, at: new Date(), source: 'seller' },
          ...(actingStaffId() ? { [`sellerOrders.${idx}.staffActions`]: { action: 'courier_booked', staffId: actingStaffId(), at: new Date() } } : {}),
        },
      },
    );
    return {
      success: true,
      data: {
        courier: adapter.id,
        carrier: adapter.label,
        trackingNumber: res.trackingNumber,
        trackingUrl,
        labelUrl: res.labelUrl ?? null,
        codAmount,
        // PostEx: print the airway bill from Edudeen (GET /api/couriers/postex/airway-bill) and bring the parcel to the warehouse.
        ...(adapter.id === 'postex' ? { airwayBill: true, dropOff } : {}),
      },
    };
  }

  async getLabel(sellerId: string, storeId: string, orderId: string) {
    const { so } = await this.loadSellerOrder(sellerId, storeId, orderId);
    if (!so.shipment?.trackingNumber) throw new NotFoundException('No courier shipment for this order');
    return { success: true, data: { trackingNumber: so.shipment.trackingNumber, courier: so.shipment.courier, labelUrl: so.shipment.labelUrl ?? null } };
  }

  /** Courier status webhook. Authenticated by a per-courier shared secret; with no secret configured it is refused. */
  async handleWebhook(courierId: string, presentedSecret: string | undefined, body: any) {
    const adapter = this.adapter(courierId);
    const secret = adapter?.webhookSecret();
    if (!adapter || !secret) throw new NotFoundException('Webhook not enabled');
    if (!presentedSecret || !safeEqual(presentedSecret, secret)) throw new ForbiddenException('Invalid webhook secret');

    const applied = await this.applyEvents(adapter, adapter.parseWebhook(body));
    return { success: true, data: { applied } };
  }

  /**
   * Applies courier status events to the orders that carry those tracking numbers: tracking timeline, Trust & Safety
   * outcome, and the order moves to shipped / delivered. Used by webhooks and by PostEx's scheduled status reads.
   */
  async applyEvents(
    adapter: Pick<CourierAdapter, 'id' | 'label'>,
    events: CourierEvent[],
    opts: { refusedOnly?: boolean } = {},
  ): Promise<number> {
    const { orderModel } = this.db.repositories;
    let applied = 0;
    for (const ev of events) {
      const order: any = await orderModel.findOne({ 'sellerOrders.shipment.trackingNumber': ev.trackingNumber, isDelete: false });
      if (!order) continue;
      const idx = order.sellerOrders.findIndex((s: any) => s.shipment?.trackingNumber === ev.trackingNumber);
      const so = order.sellerOrders[idx];
      const dup = (so.trackingEvents ?? []).some((e: any) => e.status === ev.status && new Date(e.at).getTime() === ev.at.getTime());
      if (dup) continue;

      await orderModel.updateOne(
        { _id: order._id },
        { $push: { [`sellerOrders.${idx}.trackingEvents`]: { status: ev.status, description: ev.description, location: ev.location, at: ev.at, source: adapter.id } } },
      );
      applied++;

      // Trust & Safety learns from refused / returned / undelivered COD parcels.
      // refusedOnly: a courier that retries (PostEx "Attempted") only counts an attempt the buyer refused.
      if (
        ev.status === 'returned' ||
        (ev.status === 'failed' &&
          (!opts.refusedOnly || /refus/i.test(ev.description ?? '')))
      ) {
        void this.trust?.recordDeliveryOutcome(String(order._id), String(so._id), /refus/i.test(ev.description ?? '') ? 'refused' : ev.status === 'returned' ? 'returned' : 'failed', `courier:${adapter.id}`, ev.description ?? '');
      }

      // Move the order forward through the normal path (notifications, activity log, ledger rules).
      try {
        const base = { orderId: String(order._id), storeId: so.storeId };
        const early = ['pending', 'processing'].includes(so.status);
        if (['picked_up', 'in_transit', 'out_for_delivery', 'delivered'].includes(ev.status) && early) {
          await this.ordersService.updateSellerOrderStatus(so.sellerId, { ...base, status: 'shipped', tracking: so.tracking ?? { carrier: adapter.label, trackingNumber: ev.trackingNumber } });
        }
        if (ev.status === 'delivered' && ['pending', 'processing', 'shipped'].includes(so.status)) {
          await this.ordersService.updateSellerOrderStatus(so.sellerId, { ...base, status: 'delivered' });
        }
      } catch (e: any) {
        this.logger.warn(`Courier status could not advance order ${order._id}: ${e?.message}`);
      }
    }
    return applied;
  }
}
