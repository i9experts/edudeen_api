/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { escapeRegex } from '../common/query-safety.util';
import { AdminOrdersQueryDto } from './dto/admin-orders-query.dto';
import { addressWarnings, findPossibleDuplicatesAcrossStores } from '../orders/order-warnings.util';
import { publicPickupView } from '../orders/order-pickup.util';
import { autoCompleteBlockReason } from '../orders/auto-complete.util';
import { EXCEPTION_VIEWS, exceptionViewFilter, type ExceptionView } from './order-exceptions.util';

/**
 * Read-only order console for the Edudeen team: find any order by number,
 * buyer or store, and see everything about it in one place. Order changes
 * still go through the existing endpoints (mark paid, refunds, manual
 * payments) so their rules and audit trail stay in one place.
 */
@Injectable()
export class AdminOrdersService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get r() {
    return this.databaseService.repositories;
  }

  async list(query: AdminOrdersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const filter: Record<string, any> = { isDelete: { $ne: true } };

    if (query.status) filter.orderStatus = query.status;
    if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
    if (query.paymentType) filter.paymentType = query.paymentType;
    if (query.storeId) filter['sellerOrders.storeId'] = query.storeId;
    // Console views (combined with the search box below through $and, since both use $or).
    const and: Record<string, any>[] = [];
    if (query.view === 'on_hold') filter['adminHold.onHold'] = true;
    if (query.view === 'flagged') filter['adminFlags.0'] = { $exists: true };
    if (query.view === 'delivery_issue') filter['sellerOrders.deliveryIssues.0'] = { $exists: true };
    if (query.view === 'refunded') and.push({ $or: [{ paymentStatus: 'refunded' }, { 'sellerOrders.items.refundedAmount': { $gt: 0 } }] });
    if (query.from || query.to) {
      filter.createdAt = {};
      if (query.from) filter.createdAt.$gte = new Date(query.from);
      if (query.to) { const end = new Date(query.to); end.setHours(23, 59, 59, 999); filter.createdAt.$lte = end; }
    }

    // One box: an order number, an order id, or a buyer's name / email / phone.
    const q = query.q?.trim();
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      const buyers = await this.r.userModel
        .find({ $or: [{ email: rx }, { name: rx }, { phone: rx }] })
        .select('_id').limit(200).lean();
      and.push({ $or: [
        { orderNumber: rx },
        ...(isValidObjectId(q) ? [{ _id: q }] : []),
        ...(buyers.length ? [{ userId: { $in: buyers.map((b: any) => String(b._id)) } }] : []),
      ] });
    }
    // A single $or clause stays top-level; two (search + refunded view) are combined with $and.
    if (and.length === 1) filter.$or = and[0].$or;
    else if (and.length > 1) filter.$and = and;
    // Delivery-exception views (read-only filters, see order-exceptions.util).
    if (query.view && (EXCEPTION_VIEWS as string[]).includes(query.view)) {
      const ex = exceptionViewFilter(query.view as ExceptionView);
      Object.assign(filter, ex.top);
      filter.$and = [...(filter.$and ?? []), ...ex.and];
    }

    const [orders, total, totals] = await Promise.all([
      this.r.orderModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.r.orderModel.countDocuments(filter),
      this.r.orderModel.aggregate([
        { $match: filter },
        { $group: { _id: '$paymentStatus', count: { $sum: 1 } } },
      ]),
    ]);

    const userIds = [...new Set(orders.map((o: any) => o.userId).filter(Boolean))];
    const storeIds = [...new Set(orders.flatMap((o: any) => (o.sellerOrders ?? []).map((s: any) => s.storeId)).filter(Boolean))];
    const [users, stores, dupMap] = await Promise.all([
      this.r.userModel.find({ _id: { $in: userIds } }).select('name email phone isGuest guestContactEmail').lean(),
      this.r.storeModel.find({ _id: { $in: storeIds } }).select('name slug').lean(),
      // One bounded query for the whole page, same pattern as the seller order list.
      findPossibleDuplicatesAcrossStores(this.r.orderModel, orders),
    ]);
    const userById = new Map(users.map((u: any) => [String(u._id), u]));
    const storeById = new Map(stores.map((s: any) => [String(s._id), s]));

    const items = orders.map((o: any) => {
      const buyer: any = userById.get(String(o.userId));
      return {
        id: String(o._id),
        orderNumber: o.orderNumber,
        createdAt: o.createdAt,
        buyer: buyer ? { id: String(buyer._id), name: buyer.name, email: buyer.isGuest ? (buyer.guestContactEmail ?? '') : buyer.email, ...(buyer.isGuest ? { phone: buyer.phone ?? null } : {}) } : null,
        isGuestOrder: o.isGuestOrder === true,
        stores: (o.sellerOrders ?? []).map((s: any) => ({
          id: s.storeId,
          name: (storeById.get(String(s.storeId)) as any)?.name ?? 'Unknown store',
          status: s.status,
          possibleDuplicate: dupMap.get(`${String(o._id)}:${s.storeId}`) ?? null,
          // Only in the 'completion blocked' view: why this delivered, paid package has not completed yet.
          blockReason: query.view === 'completion_blocked' && s.status === 'delivered'
            ? (autoCompleteBlockReason(o, s) ?? 'Waiting for the next automatic run (or a refund request is pending).')
            : undefined,
        })),
        itemCount: (o.sellerOrders ?? []).reduce((n: number, s: any) => n + (s.items ?? []).reduce((m: number, i: any) => m + (i.quantity ?? 0), 0), 0),
        totalAmount: o.totalAmount,
        currency: o.currency,
        paymentType: o.paymentType,
        paymentStatus: o.paymentStatus,
        orderStatus: o.orderStatus,
        fulfillment: [...new Set((o.sellerOrders ?? []).map((s: any) => s.fulfillmentType))],
        onHold: o.adminHold?.onHold === true,
        deliveryType: o.deliveryType ?? null,
        flags: (o.adminFlags ?? []).map((f: any) => f.kind),
        deliveryIssue: (o.sellerOrders ?? []).some((s: any) => (s.deliveryIssues ?? []).length > 0),
        refunded: o.paymentStatus === 'refunded' || (o.sellerOrders ?? []).some((s: any) => (s.items ?? []).some((i: any) => (i.refundedAmount ?? 0) > 0)),
      };
    });

    const byPayment = Object.fromEntries(totals.map((t: any) => [t._id ?? 'unknown', t.count]));
    return { success: true, data: { items, total, page, limit, byPaymentStatus: byPayment } };
  }

  private exceptionCache: { at: number; data: Record<string, number> } | null = null;

  /** Counts for the three exception chips. Cached for 45 s (the late-to-ship count is the heavy one). */
  async exceptionCounts() {
    const now = Date.now();
    if (this.exceptionCache && now - this.exceptionCache.at < 45_000) return { success: true, data: this.exceptionCache.data };
    const counts = await Promise.all(EXCEPTION_VIEWS.map(async (v) => {
      const ex = exceptionViewFilter(v);
      const f: Record<string, any> = { isDelete: { $ne: true }, ...ex.top, $and: ex.and };
      return [v, await this.r.orderModel.countDocuments(f)] as const;
    }));
    const data = Object.fromEntries(counts) as Record<string, number>;
    this.exceptionCache = { at: now, data };
    return { success: true, data };
  }

  async detail(id: string) {
    const order: any = await this.r.orderModel.findOne({ _id: id }).lean();
    if (!order) throw new NotFoundException('Order not found');
    const storeIds = (order.sellerOrders ?? []).map((s: any) => s.storeId).filter(Boolean);
    const [buyer, stores, dupMap] = await Promise.all([
      order.userId ? this.r.userModel.findById(order.userId).select('name email phone isGuest guestContactEmail').lean() : null,
      this.r.storeModel.find({ _id: { $in: storeIds } }).select('name slug sellerId').lean(),
      findPossibleDuplicatesAcrossStores(this.r.orderModel, [order]),
    ]);
    const storeById = new Map(stores.map((s: any) => [String(s._id), s]));
    // Same "does this order need a street address" rule as the seller detail view.
    const needsAddress = (order.sellerOrders ?? []).some((s: any) => s.fulfillmentType === 'physical' || s.fulfillmentType === 'mixed');
    return {
      success: true,
      data: {
        ...order,
        id: String(order._id),
        buyer: buyer ? { id: String((buyer as any)._id), name: (buyer as any).name, email: (buyer as any).isGuest ? ((buyer as any).guestContactEmail ?? '') : (buyer as any).email, phone: (buyer as any).phone ?? null, isGuest: (buyer as any).isGuest === true } : null,
        isGuestOrder: order.isGuestOrder === true,
        sellerOrders: (order.sellerOrders ?? []).map((s: any) => ({
          ...s,
          // The team checks the code the buyer tells them: it is never shown to the team, only state and dates.
          pickupHandover: undefined,
          pickup: publicPickupView(order, s),
          id: String(s._id),
          storeName: (storeById.get(String(s.storeId)) as any)?.name ?? 'Unknown store',
          storeSlug: (storeById.get(String(s.storeId)) as any)?.slug ?? null,
          possibleDuplicate: dupMap.get(`${String(order._id)}:${s.storeId}`) ?? null,
        })),
        addressWarnings: needsAddress && order.deliveryType !== 'pickup' ? addressWarnings(order.shippingAddress, (buyer as any)?.phone) : [],
      },
    };
  }
}
