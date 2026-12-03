/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- raw lean order/store/job documents */
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomInt } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { RealtimeService } from '../realtime/realtime.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { TrustService } from '../trust/trust.service';
import { StaffService } from '../staff/staff.service';
import { OrdersService } from '../orders/orders.service';
import { CouriersService } from '../couriers/couriers.service';
import { AdminOrderActionsService } from '../admin-orders/admin-order-actions.service';
import { AccountingService } from '../accounting/accounting.service';
import { FxResolver } from '../accounting/posting/posting.service';
import { BASE_CURRENCY } from '../accounting/accounting.constants';
import { encryptKycValue } from '../kyc/kyc.util';
import { DispatchJob } from './schemas/dispatch.schemas';
import {
  RIDER_AVAILABILITY,
  RiderProfile,
  RiderWalletEntry,
  VEHICLE_TYPES,
} from './schemas/rider.schemas';
import {
  RIDER_ACTIONS,
  RIDER_ACTIVE,
  RIDER_BEFORE_PICKUP,
  WALLET_SOURCE,
  buyerTrackingText,
  canAssignPickup,
  cleanGeo,
  codDueFor,
  codMatches,
  dailySummary,
  isHttpsUrl,
  makePickupCode,
  pickupProofProblem,
  riderCanBeUnassigned,
  riderCanTransition,
  suggestRiders,
  walletBalance,
  walletPostingLines,
  type RiderAction,
  type RiderStatus,
} from './rider.util';

const OID = /^[a-f0-9]{24}$/i;
const TOPIC = 'dispatch';
const COURIERS = ['tcs', 'leopards', 'postex'];
const clip = (v: unknown, n: number) =>
  (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    .trim()
    .slice(0, n) || null;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Admin, rider or system acting on a pickup; `isOwner`/`perms` come from the staff middleware (owner: no set). */
export interface RiderActor {
  id: string;
  isOwner: boolean;
  perms: Set<string> | null;
  ip?: string;
  userAgent?: string;
}

@Injectable()
export class RidersService {
  private readonly logger = new Logger(RidersService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectModel(DispatchJob.name) private readonly jobs: Model<DispatchJob>,
    @InjectModel(RiderProfile.name)
    private readonly profiles: Model<RiderProfile>,
    @InjectModel(RiderWalletEntry.name)
    private readonly wallet: Model<RiderWalletEntry>,
    private readonly staff: StaffService,
    private readonly orders: OrdersService,
    private readonly couriers: CouriersService,
    private readonly orderActions: AdminOrderActionsService,
    private readonly ledger: AccountingService,
    private readonly notifications: NotificationsService,
    private readonly activity: ActivityLogService,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly trust?: TrustService,
  ) {}

  can(actor: RiderActor, ...perms: string[]) {
    return actor.isOwner || perms.some((p) => actor.perms?.has(p));
  }
  need(actor: RiderActor, ...perms: string[]) {
    if (!this.can(actor, ...perms))
      throw new ForbiddenException('Your role does not allow this.');
  }

  // ── Rider profiles (admin) ────────────────────────────────────────────────
  private profileView(p: any, extra: Record<string, unknown> = {}) {
    return {
      adminId: p.adminId,
      name: p.name,
      phone: p.phone ?? null,
      cnicMasked: p.cnicLast4
        ? `*****-****${String(p.cnicLast4).slice(0, 3)}-${String(p.cnicLast4).slice(3)}`
        : null,
      cnicLast4: p.cnicLast4 ?? null,
      vehicleType: p.vehicleType,
      vehicleNumber: p.vehicleNumber ?? null,
      city: p.city ?? null,
      zone: p.zone ?? null,
      availability: p.availability,
      active: p.active !== false,
      createdAt: p.createdAt ?? null,
      ...extra,
    };
  }

  /** Cash each rider holds (posted entries) and handovers waiting for approval. */
  private async balances(riderIds?: string[]) {
    const rows = await this.wallet.aggregate<{
      _id: string;
      balance: number;
      pendingHandover: number;
    }>([
      {
        $match: {
          ...(riderIds ? { riderId: { $in: riderIds } } : {}),
          status: { $in: ['posted', 'pending'] },
        },
      },
      {
        $group: {
          _id: '$riderId',
          balance: {
            $sum: {
              $cond: [
                { $ne: ['$status', 'posted'] },
                0,
                {
                  $switch: {
                    branches: [
                      {
                        case: { $eq: ['$type', 'cod_collected'] },
                        then: '$amount',
                      },
                      {
                        case: {
                          $in: ['$type', ['seller_payment', 'handover']],
                        },
                        then: { $multiply: ['$amount', -1] },
                      },
                      { case: { $eq: ['$direction', 'in'] }, then: '$amount' },
                    ],
                    default: { $multiply: ['$amount', -1] },
                  },
                },
              ],
            },
          },
          pendingHandover: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$status', 'pending'] },
                    { $eq: ['$type', 'handover'] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
        },
      },
    ]);
    return new Map(
      rows.map((r) => [
        String(r._id),
        { balance: r2(r.balance), pendingHandover: r2(r.pendingHandover) },
      ]),
    );
  }

  private async openJobCounts(riderIds?: string[]) {
    const rows = await this.jobs.aggregate<{ _id: string; n: number }>([
      {
        $match: {
          pickupMethod: 'rider',
          riderStatus: { $in: RIDER_ACTIVE },
          ...(riderIds ? { riderId: { $in: riderIds } } : {}),
        },
      },
      { $group: { _id: '$riderId', n: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), r.n]));
  }

  async listRiders() {
    const profiles: any[] = await this.profiles
      .find({})
      .sort({ active: -1, name: 1 })
      .lean();
    const ids = profiles.map((p) => p.adminId);
    const [bal, open, admins] = await Promise.all([
      this.balances(ids),
      this.openJobCounts(ids),
      this.db.repositories.adminModel
        .find({ _id: { $in: ids.filter((i) => OID.test(i)) } })
        .select('email staffStatus')
        .lean(),
    ]);
    const adminById = new Map((admins as any[]).map((a) => [String(a._id), a]));
    const since = new Date(Date.now() - 86_400_000);
    const todays = await this.jobs.aggregate<{
      _id: string;
      delivered: number;
    }>([
      {
        $match: {
          riderId: { $in: ids },
          riderStatus: 'delivered',
          deliveredAt: { $gte: since },
        },
      },
      { $group: { _id: '$riderId', delivered: { $sum: 1 } } },
    ]);
    const deliveredToday = new Map(
      todays.map((t) => [String(t._id), t.delivered]),
    );
    return profiles.map((p) =>
      this.profileView(p, {
        email: adminById.get(p.adminId)?.email ?? null,
        accountStatus: adminById.get(p.adminId)?.staffStatus ?? null,
        openJobs: open.get(p.adminId) ?? 0,
        delivered24h: deliveredToday.get(p.adminId) ?? 0,
        ...(bal.get(p.adminId) ?? { balance: 0, pendingHandover: 0 }),
      }),
    );
  }

  private cleanProfile(dto: any, partial: boolean) {
    const out: Record<string, unknown> = {};
    if (!partial || dto.name !== undefined) {
      const name = clip(dto.name, 80);
      if (!name) throw new BadRequestException("Enter the rider's name.");
      out.name = name;
    }
    if (dto.phone !== undefined) {
      const phone = clip(dto.phone, 20);
      if (phone && !/^\+?[0-9 -]{7,20}$/.test(phone))
        throw new BadRequestException('Enter a valid phone number.');
      out.phone = phone;
    } else if (!partial)
      throw new BadRequestException("Enter the rider's phone number.");
    if (
      dto.cnic !== undefined &&
      dto.cnic !== null &&
      String(dto.cnic).trim() !== ''
    ) {
      const digits = String(dto.cnic).replace(/\D/g, '');
      if (digits.length !== 13)
        throw new BadRequestException('A CNIC has 13 digits.');
      out.cnicEnc = encryptKycValue(digits);
      out.cnicLast4 = digits.slice(-4);
    }
    if (dto.vehicleType !== undefined) {
      if (
        !(VEHICLE_TYPES as readonly string[]).includes(String(dto.vehicleType))
      )
        throw new BadRequestException('Choose a vehicle type.');
      out.vehicleType = String(dto.vehicleType);
    }
    if (dto.vehicleNumber !== undefined)
      out.vehicleNumber = clip(dto.vehicleNumber, 20);
    if (dto.city !== undefined) out.city = clip(dto.city, 60);
    if (dto.zone !== undefined) out.zone = clip(dto.zone, 60);
    if (dto.active !== undefined) out.active = dto.active === true;
    return out;
  }

  /**
   * New rider: invites a staff account with the fixed "Rider" role (rider.app only) and creates the profile, or
   * attaches a profile to an existing staff account (`adminId`). The invite email lets them set a password.
   */
  async createRider(actor: RiderActor, dto: any) {
    this.need(actor, 'riders.manage');
    const profile = this.cleanProfile(dto ?? {}, false);
    let adminId: string;
    let invite: any = null;
    if (dto?.adminId) {
      if (!OID.test(String(dto.adminId)))
        throw new BadRequestException('Choose a team member.');
      const a: any = await this.db.repositories.adminModel
        .findOne({ _id: dto.adminId, isDelete: { $ne: true } })
        .select('isStaff')
        .lean();
      if (!a?.isStaff)
        throw new BadRequestException('Only staff accounts can be riders.');
      adminId = String(dto.adminId);
    } else {
      const roles: any[] = await this.staff.listRoles();
      const role = roles.find((r) => r.slug === 'rider');
      if (!role)
        throw new BadRequestException(
          'The Rider role is missing. Open Team settings once and try again.',
        );
      const res: any = await this.staff.invite(actor.id, {
        email: String(dto?.email ?? ''),
        name: String(profile.name),
        roleId: String(role._id),
      });
      adminId = String(res.staff._id);
      invite = {
        inviteToken: res.inviteToken,
        expiresAt: res.expiresAt,
        emailSent: res.emailSent,
      };
    }
    if (await this.profiles.exists({ adminId }))
      throw new BadRequestException('This person is already a rider.');
    const doc = await this.profiles.create({
      adminId,
      availability: 'offline',
      active: true,
      createdBy: actor.id,
      vehicleType: 'bike',
      ...profile,
    });
    this.log(actor, 'rider_created', `Rider ${profile.name as string} added`, {
      riderId: adminId,
    });
    return { rider: this.profileView(doc.toObject()), invite };
  }

  async updateRider(actor: RiderActor, adminId: string, dto: any) {
    this.need(actor, 'riders.manage');
    const set = this.cleanProfile(dto ?? {}, true);
    if (dto?.availability !== undefined) {
      if (
        !(RIDER_AVAILABILITY as readonly string[]).includes(
          String(dto.availability),
        )
      )
        throw new BadRequestException('Unknown availability.');
      set.availability = String(dto.availability);
    }
    const doc: any = await this.profiles
      .findOneAndUpdate({ adminId }, { $set: set }, { new: true })
      .lean();
    if (!doc) throw new NotFoundException('Rider not found.');
    this.log(actor, 'rider_updated', `Rider ${doc.name} updated`, {
      riderId: adminId,
      fields: Object.keys(set),
    });
    this.emit([]);
    return this.profileView(doc);
  }

  async riderDetail(adminId: string) {
    const p: any = await this.profiles.findOne({ adminId }).lean();
    if (!p) throw new NotFoundException('Rider not found.');
    const [entries, jobs, bal] = await Promise.all([
      this.wallet
        .find({ riderId: adminId })
        .sort({ createdAt: -1 })
        .limit(300)
        .lean(),
      this.jobs
        .find({ riderId: adminId })
        .sort({ updatedAt: -1 })
        .limit(100)
        .lean(),
      this.balances([adminId]),
    ]);
    return {
      rider: this.profileView(
        p,
        bal.get(adminId) ?? { balance: 0, pendingHandover: 0 },
      ),
      jobs: (jobs as any[]).map((j) => this.adminJobView(j)),
      wallet: {
        ...walletBalance(entries as any[]),
        entries: (entries as any[]).map((e) => this.entryView(e)),
        daily: dailySummary(entries as any[]).slice(0, 30),
      },
    };
  }

  // ── Assignment (dispatch board) ───────────────────────────────────────────
  async suggestions(job: any) {
    const profiles: any[] = await this.profiles.find({ active: true }).lean();
    const open = await this.openJobCounts(profiles.map((p) => p.adminId));
    return suggestRiders(
      profiles.map((p) => ({
        adminId: p.adminId,
        name: p.name,
        city: p.city ?? null,
        availability: p.availability,
        active: p.active !== false,
        phone: p.phone ?? null,
        vehicleType: p.vehicleType,
        vehicleNumber: p.vehicleNumber ?? null,
      })),
      open,
      job.buyerCity ?? null,
    );
  }

  private async pickupAddressFor(job: any): Promise<string | null> {
    const [kyc, seller, store]: any[] = await Promise.all([
      this.jobs.db
        .collection('seller_kyc')
        .findOne(
          { sellerId: String(job.sellerId) },
          { projection: { address: 1 } },
        ),
      OID.test(String(job.sellerId))
        ? this.db.repositories.sellerModel
            .findById(job.sellerId)
            .select('address')
            .lean()
        : null,
      OID.test(String(job.storeId))
        ? this.db.repositories.storeModel
            .findById(job.storeId)
            .select('shipFrom')
            .lean()
        : null,
    ]);
    const k = kyc?.address;
    const fromKyc = [k?.line, k?.city].filter(Boolean).join(', ');
    return clip(fromKyc || seller?.address || store?.shipFrom?.city, 300);
  }

  async assign(actor: RiderActor, job: any, body: any) {
    const method = String(body?.method ?? '');
    const blocked = canAssignPickup(job.status, job.fulfillmentMode);
    if (blocked) throw new BadRequestException(blocked);
    if (
      job.pickupMethod === 'rider' &&
      job.riderId &&
      !riderCanBeUnassigned(job.riderStatus)
    ) {
      throw new BadRequestException(
        'The current rider already has the parcel. It cannot be reassigned now.',
      );
    }
    if (job.pickupMethod === 'courier' && job.courier?.trackingNumber) {
      throw new BadRequestException(
        'A courier is already booked for this parcel. Cancel it with the courier first.',
      );
    }
    const order: any = await this.db.repositories.orderModel
      .findById(job.orderId)
      .select(
        'orderNumber userId paymentType isPaid totalAmount currency sellerOrders shippingAddress adminHold',
      )
      .lean();
    if (!order) throw new NotFoundException('Order not found.');
    const so = (order.sellerOrders ?? []).find(
      (x: any) => String(x._id) === String(job.sellerOrderId),
    );
    if (!so) throw new NotFoundException('Package not found.');
    const pickupAddress =
      clip(body?.pickupAddress, 300) ??
      job.pickupAddress ??
      (await this.pickupAddressFor(job));

    if (method === 'courier') {
      const courier = String(body?.courier ?? '');
      if (!COURIERS.includes(courier))
        throw new BadRequestException('Choose TCS, Leopards or PostEx.');
      const res: any = await this.couriers.createShipment(
        String(job.sellerId),
        {
          orderId: job.orderId,
          storeId: job.storeId,
          courier,
          weightKg: Number(body?.weightKg) || undefined,
        },
      );
      const d = res?.data ?? {};
      const now = new Date();
      const prevRider = job.riderId;
      const updated = await this.jobs
        .findOneAndUpdate(
          { _id: job._id, updatedAt: job.updatedAt },
          {
            $set: {
              pickupMethod: 'courier',
              courier: {
                courier: d.courier ?? courier,
                trackingNumber: d.trackingNumber ?? null,
                bookedAt: now,
              },
              riderId: null,
              riderName: null,
              riderPhone: null,
              riderVehicle: null,
              riderStatus: null,
              riderAssignedAt: null,
              pickupAddress,
            },
            $push: {
              history: {
                action: 'courier_booked',
                at: now,
                actorId: actor.id,
                actorRole: 'admin',
                note: `${d.carrier ?? courier} ${d.trackingNumber ?? ''}`.trim(),
              },
            },
          },
          { new: true },
        )
        .lean();
      if (!updated)
        throw new BadRequestException(
          'This order was just updated by someone else. Refresh and try again.',
        );
      if (prevRider)
        void this.tellRider(
          prevRider,
          'Pickup cancelled',
          `Order #${job.orderNumber ?? ''} now goes by courier. You don't need to collect it.`,
          job,
          false,
        );
      this.log(
        actor,
        'dispatch_courier_booked',
        `Order #${job.orderNumber ?? job.orderId}: booked with ${d.carrier ?? courier} (${d.trackingNumber ?? 'no number'})`,
        { jobId: String(job._id) },
        job,
      );
      this.emit([job.storeId]);
      return this.adminJobView(updated);
    }

    if (method !== 'rider')
      throw new BadRequestException('Choose a rider or a courier.');
    const riderId = String(body?.riderId ?? '');
    const rider: any = OID.test(riderId)
      ? await this.profiles.findOne({ adminId: riderId, active: true }).lean()
      : null;
    if (!rider) throw new BadRequestException('Choose an active rider.');
    const now = new Date();
    const prevRider =
      job.riderId && job.riderId !== riderId ? job.riderId : null;
    const updated: any = await this.jobs
      .findOneAndUpdate(
        { _id: job._id, updatedAt: job.updatedAt },
        {
          $set: {
            pickupMethod: 'rider',
            riderId,
            riderName: rider.name,
            riderPhone: rider.phone ?? null,
            riderVehicle:
              [rider.vehicleType, rider.vehicleNumber]
                .filter(Boolean)
                .join(' · ') || null,
            riderStatus: 'assigned',
            riderAssignedAt: now,
            pickupCode: job.pickupCode ?? makePickupCode(randomInt),
            codDue: codDueFor(order, so),
            codCollected: null,
            failedReason: null,
            courier: null,
            pickupAddress,
          },
          $push: {
            riderSteps: {
              status: 'assigned',
              at: now,
              actorId: actor.id,
              note: clip(body?.note, 200),
            },
            history: {
              action: prevRider ? 'rider_reassigned' : 'rider_assigned',
              at: now,
              actorId: actor.id,
              actorRole: 'admin',
              note: rider.name,
            },
          },
        },
        { new: true },
      )
      .lean();
    if (!updated)
      throw new BadRequestException(
        'This order was just updated by someone else. Refresh and try again.',
      );
    if (prevRider)
      void this.tellRider(
        prevRider,
        'Pickup moved to another rider',
        `Order #${job.orderNumber ?? ''} was given to another rider.`,
        job,
        false,
      );
    void this.tellRider(
      riderId,
      `New pickup: order #${job.orderNumber ?? ''}`,
      `${job.itemCount || 1} item(s)${updated.codDue ? `, collect ${updated.currency ?? ''} ${updated.codDue}` : ''}. Open the Rider app and tap Accept.`,
      updated,
      true,
    );
    void this.trackForBuyer(updated, 'assigned');
    this.log(
      actor,
      prevRider ? 'dispatch_rider_reassigned' : 'dispatch_rider_assigned',
      `Order #${job.orderNumber ?? job.orderId}: rider ${rider.name}`,
      { jobId: String(job._id), riderId },
      job,
    );
    this.emit([job.storeId]);
    return this.adminJobView(updated);
  }

  /** Takes the job back from its rider (before pickup). Used by the board and when a rider declines. */
  async unassign(
    actor: RiderActor | { id: string; rider: true },
    job: any,
    reason: string,
    byRider = false,
  ) {
    if (job.pickupMethod !== 'rider' || !job.riderId)
      throw new BadRequestException('No rider is assigned to this order.');
    if (!riderCanBeUnassigned(job.riderStatus))
      throw new BadRequestException('The rider already has the parcel.');
    const why = clip(reason, 200);
    if (!why) throw new BadRequestException('Give a reason.');
    const now = new Date();
    const res = await this.jobs.updateOne(
      { _id: job._id, riderId: job.riderId, riderStatus: job.riderStatus },
      {
        $set: {
          pickupMethod: null,
          riderId: null,
          riderName: null,
          riderPhone: null,
          riderVehicle: null,
          riderStatus: null,
          riderAssignedAt: null,
        },
        $push: {
          riderSteps: {
            status: byRider ? 'declined' : 'unassigned',
            at: now,
            actorId: actor.id,
            note: why,
          },
          history: {
            action: byRider ? 'rider_declined' : 'rider_unassigned',
            at: now,
            actorId: actor.id,
            actorRole: byRider ? 'rider' : 'admin',
            note: why,
          },
        },
      },
    );
    if (!res.modifiedCount)
      throw new BadRequestException(
        'This order was just updated. Refresh and try again.',
      );
    if (byRider)
      void this.alertTeam(
        job,
        `Rider declined order #${job.orderNumber ?? ''}`,
        `${job.riderName ?? 'The rider'}: ${why}. Assign another rider.`,
      );
    else
      void this.tellRider(
        job.riderId,
        'Pickup cancelled',
        `Order #${job.orderNumber ?? ''} was taken off your list: ${why}`,
        job,
        false,
      );
    this.log(
      actor as RiderActor,
      byRider ? 'dispatch_rider_declined' : 'dispatch_rider_unassigned',
      `Order #${job.orderNumber ?? job.orderId}: ${job.riderName ?? 'rider'} ${byRider ? 'declined' : 'unassigned'} (${why})`,
      { jobId: String(job._id) },
      job,
    );
    this.emit([job.storeId]);
    return { ok: true };
  }

  // ── Rider app ─────────────────────────────────────────────────────────────
  private async riderProfile(riderId: string) {
    const p: any = await this.profiles.findOne({ adminId: riderId }).lean();
    if (!p || p.active === false)
      throw new ForbiddenException(
        'Your rider profile is not active. Contact the Edudeen team.',
      );
    return p;
  }

  async me(riderId: string) {
    const p = await this.riderProfile(riderId);
    const [bal, open] = await Promise.all([
      this.balances([riderId]),
      this.openJobCounts([riderId]),
    ]);
    return this.profileView(p, {
      ...(bal.get(riderId) ?? { balance: 0, pendingHandover: 0 }),
      openJobs: open.get(riderId) ?? 0,
    });
  }

  async setAvailability(riderId: string, value: string) {
    if (!(RIDER_AVAILABILITY as readonly string[]).includes(value))
      throw new BadRequestException('Choose available, busy or offline.');
    await this.riderProfile(riderId);
    await this.profiles.updateOne(
      { adminId: riderId },
      { $set: { availability: value } },
    );
    this.emit([]);
    return this.me(riderId);
  }

  async myJobs(riderId: string, scope: string) {
    await this.riderProfile(riderId);
    const filter: Record<string, unknown> =
      scope === 'done'
        ? {
            riderId,
            riderStatus: { $in: ['delivered', 'returned'] },
            updatedAt: { $gte: new Date(Date.now() - 7 * 86_400_000) },
          }
        : {
            riderId,
            pickupMethod: 'rider',
            riderStatus: { $in: RIDER_ACTIVE },
          };
    const rows: any[] = await this.jobs
      .find(filter)
      .sort(scope === 'done' ? { updatedAt: -1 } : { riderAssignedAt: 1 })
      .limit(100)
      .lean();
    return this.riderViews(rows);
  }

  async myJob(riderId: string, jobId: string) {
    const job = await this.riderJob(riderId, jobId);
    return (await this.riderViews([job]))[0];
  }

  private async riderJob(riderId: string, jobId: string) {
    if (!OID.test(jobId)) throw new BadRequestException('Invalid job.');
    const job: any = await this.jobs
      .findOne({ _id: jobId, riderId, pickupMethod: 'rider' })
      .lean();
    if (!job) throw new NotFoundException('This job is not on your list.');
    return job;
  }

  /** What the rider sees: seller and buyer contacts for the trip, items, cash to collect. Never the pickup code. */
  private async riderViews(rows: any[]) {
    if (!rows.length) return [];
    const orderIds = [...new Set(rows.map((r) => r.orderId))].filter((id) =>
      OID.test(id),
    );
    const storeIds = [...new Set(rows.map((r) => r.storeId))].filter((id) =>
      OID.test(id),
    );
    const [orders, stores]: any[][] = await Promise.all([
      this.db.repositories.orderModel
        .find({ _id: { $in: orderIds } })
        .select('shippingAddress')
        .lean(),
      this.db.repositories.storeModel
        .find({ _id: { $in: storeIds } })
        .select('name phone sellerId')
        .lean(),
    ]);
    const sellerIds = [
      ...new Set(
        stores.map((s) => String(s.sellerId)).filter((id) => OID.test(id)),
      ),
    ];
    const sellers: any[] = sellerIds.length
      ? await this.db.repositories.sellerModel
          .find({ _id: { $in: sellerIds } })
          .select('name phone')
          .lean()
      : [];
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const storeById = new Map(stores.map((s) => [String(s._id), s]));
    const sellerById = new Map(sellers.map((s) => [String(s._id), s]));
    return rows.map((r) => {
      const a = orderById.get(r.orderId)?.shippingAddress ?? {};
      const st = storeById.get(r.storeId);
      const seller = st ? sellerById.get(String(st.sellerId)) : null;
      return {
        id: String(r._id),
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        dispatchStatus: r.status,
        riderStatus: r.riderStatus,
        readyBy: r.readyBy ?? null,
        readyAt: r.readyAt ?? null,
        items: r.items ?? [],
        itemCount: r.itemCount ?? 0,
        codDue: r.codDue ?? 0,
        codCollected: r.codCollected ?? null,
        currency: r.currency ?? null,
        seller: {
          storeName: st?.name ?? null,
          contactName: seller?.name ?? null,
          phone: st?.phone ?? seller?.phone ?? null,
          address: r.pickupAddress ?? null,
        },
        buyer: {
          name: a.recipientName ?? null,
          phone: a.phoneNumber ?? null,
          address:
            [a.addressLine1, a.addressLine2].filter(Boolean).join(', ') || null,
          city: a.city ?? null,
          state: a.state ?? null,
        },
        steps: (r.riderSteps ?? []).map((s: any) => ({
          status: s.status,
          at: s.at,
          lat: s.lat ?? null,
          lng: s.lng ?? null,
          note: s.note ?? null,
        })),
        assignedAt: r.riderAssignedAt ?? null,
        deliveredAt: r.deliveredAt ?? null,
        failedReason: r.failedReason ?? null,
        // Cash the rider hands the seller at pickup (Phase 3); other methods are not the rider's business.
        sellerCash:
          r.sellerPayment?.method === 'cash'
            ? {
                amount: r.sellerPayment.share,
                currency: r.sellerPayment.currency,
                paid: (r.sellerPayment.paidAmount ?? 0) > 0,
              }
            : null,
      };
    });
  }

  /** One rider-app step. Picked up and delivered also move the package through the existing order status paths. */
  async step(
    riderId: string,
    jobId: string,
    action: string,
    body: any,
    meta: { ip?: string; userAgent?: string },
  ) {
    const job = await this.riderJob(riderId, jobId);
    const actor: RiderActor = {
      id: riderId,
      isOwner: false,
      perms: null,
      ...meta,
    };
    if (action === 'decline') {
      if (job.riderStatus !== 'assigned')
        throw new BadRequestException(
          'You can only decline before accepting. Call the dispatch team.',
        );
      await this.unassign(
        { id: riderId, rider: true },
        job,
        String(body?.reason ?? ''),
        true,
      );
      return { declined: true };
    }
    if (!(action in RIDER_ACTIONS))
      throw new BadRequestException('Unknown step.');
    const to = RIDER_ACTIONS[action as RiderAction] as RiderStatus;
    if (!riderCanTransition(job.riderStatus, to))
      throw new BadRequestException(
        `That step is not possible now (current step: ${String(job.riderStatus).replace(/_/g, ' ')}).`,
      );
    const geo = cleanGeo(body ?? {});
    const note = clip(body?.note, 300);
    const now = new Date();
    const set: Record<string, unknown> = { riderStatus: to };

    if (to === 'picked_up') {
      if (['new', 'closed', 'cannot_fulfil'].includes(job.status))
        throw new BadRequestException(
          'The seller has not accepted this order. Call the dispatch team.',
        );
      const problem = pickupProofProblem(job.pickupCode, body ?? {});
      if (problem) throw new BadRequestException(problem);
      if (isHttpsUrl(body?.photoUrl)) set.pickupProofUrl = body.photoUrl;
      await this.movePackage(job, 'shipped', riderId, meta);
      set.status = 'picked_up';
      set.pickedUpAt = now;
    }
    if (to === 'delivered') {
      const recipientName = clip(body?.recipientName, 80);
      const photo = isHttpsUrl(body?.photoUrl) ? body.photoUrl : null;
      if (!recipientName && !photo)
        throw new BadRequestException(
          'Add who received the parcel, or a photo of the delivery.',
        );
      let collected: number | null = null;
      if ((job.codDue ?? 0) > 0) {
        collected = Number(body?.codCollected);
        if (!Number.isFinite(collected) || collected < 0)
          throw new BadRequestException(
            `Enter the cash you collected (${job.currency ?? ''} ${job.codDue} due).`,
          );
        collected = r2(collected);
      }
      await this.movePackage(job, 'delivered', riderId, meta);
      Object.assign(set, {
        recipientName,
        deliveryPhotoUrl: photo,
        deliverySignatureUrl: isHttpsUrl(body?.signatureUrl)
          ? body.signatureUrl
          : null,
        deliveredAt: now,
        codCollected: collected,
      });
    }
    if (to === 'failed_delivery') {
      const reason = clip(body?.reason, 200);
      if (!reason || reason.length < 3)
        throw new BadRequestException('Say why the delivery failed.');
      set.failedReason = reason;
      try {
        await this.orderActions.failedDelivery(
          job.orderId,
          { id: riderId, ...meta },
          {
            sellerOrderId: job.sellerOrderId,
            reason,
            note: note ?? undefined,
            notifyBuyer: true,
          },
        );
      } catch (e: any) {
        this.logger.warn(
          `failed-delivery record for ${job.orderId}: ${e?.message}`,
        );
      }
    }

    const updated: any = await this.jobs
      .findOneAndUpdate(
        { _id: job._id, riderId, riderStatus: job.riderStatus },
        {
          $set: set,
          $push: {
            riderSteps: {
              status: to,
              at: now,
              actorId: riderId,
              note:
                to === 'failed_delivery' ? (set.failedReason as string) : note,
              ...geo,
            },
            history: {
              action: `rider_${to}`,
              at: now,
              actorId: riderId,
              actorRole: 'rider',
              note:
                to === 'failed_delivery' ? (set.failedReason as string) : note,
            },
          },
        },
        { new: true },
      )
      .lean();
    if (!updated)
      throw new BadRequestException(
        'This job was just updated. Refresh and try again.',
      );
    if (to === 'accepted')
      await this.profiles.updateOne(
        { adminId: riderId, availability: 'available' },
        { $set: { availability: 'busy' } },
      );

    if (to === 'delivered' && (job.codDue ?? 0) > 0)
      await this.collectCod(updated, actor);
    if (to === 'returned' && job.sellerOrderId)
      void this.trust?.recordDeliveryOutcome(
        String(job.orderId),
        String(job.sellerOrderId),
        'returned',
        'rider',
        'Rider took the parcel back',
      );
    if (to === 'failed_delivery' || to === 'returned') {
      void this.alertTeam(
        updated,
        to === 'returned'
          ? `Returning to seller: order #${job.orderNumber ?? ''}`
          : `Delivery failed: order #${job.orderNumber ?? ''}`,
        to === 'returned'
          ? `${job.riderName ?? 'The rider'} is taking the parcel back. Use Return to sender on the order to restock and refund or cancel.`
          : `${job.riderName ?? 'The rider'}: ${set.failedReason as string}.`,
      );
    }
    if (
      [
        'picked_up',
        'en_route_to_buyer',
        'delivered',
        'failed_delivery',
        'returned',
      ].includes(to)
    )
      void this.trackForBuyer(
        updated,
        to,
        to === 'failed_delivery' ? (set.failedReason as string) : null,
      );
    this.log(
      actor,
      `dispatch_rider_${to}`,
      `Order #${job.orderNumber ?? job.orderId}: ${job.riderName ?? 'rider'} — ${to.replace(/_/g, ' ')}`,
      { jobId: String(job._id), ...geo },
      job,
    );
    this.emit([job.storeId]);
    return (await this.riderViews([updated]))[0];
  }

  /** Moves the package via OrdersService (the same path the admin "Mark shipped / delivered" buttons use). */
  private async movePackage(
    job: any,
    status: 'shipped' | 'delivered',
    riderId: string,
    meta: { ip?: string; userAgent?: string },
  ) {
    const order: any = await this.db.repositories.orderModel
      .findById(job.orderId)
      .select('orderNumber sellerOrders._id sellerOrders.status')
      .lean();
    const so = (order?.sellerOrders ?? []).find(
      (x: any) => String(x._id) === String(job.sellerOrderId),
    );
    if (!so) throw new NotFoundException('Package not found.');
    const rank: Record<string, number> = {
      pending: 0,
      processing: 1,
      shipped: 2,
      delivered: 3,
      completed: 4,
    };
    if (so.status === 'cancelled' || so.status === 'refunded')
      throw new BadRequestException(
        'This order was cancelled. Do not deliver it; call the dispatch team.',
      );
    if ((rank[so.status] ?? 0) >= rank[status]) return; // already there (e.g. the team marked it)
    const tracking =
      status === 'shipped'
        ? {
            carrier: 'Edudeen rider',
            trackingNumber:
              `ER-${order.orderNumber ?? ''}-${String(job.sellerOrderId).slice(-4)}`.toUpperCase(),
          }
        : undefined;
    await this.orders.updateSellerOrderStatus(
      riderId,
      {
        orderId: job.orderId,
        storeId: job.storeId,
        status,
        ...(tracking ? { tracking } : {}),
      },
      meta.ip,
      meta.userAgent,
      'admin',
    );
  }

  /** Cash collected at the door: wallet entry (+ its journal), then the package is marked paid when the amount matches. */
  private async collectCod(job: any, actor: RiderActor) {
    const collected = Number(job.codCollected) || 0;
    if (collected > 0) {
      const order: any = await this.db.repositories.orderModel
        .findById(job.orderId)
        .select('userId shippingAddress')
        .lean();
      await this.addEntry(
        {
          riderId: job.riderId,
          type: 'cod_collected',
          amount: collected,
          currency: job.currency ?? BASE_CURRENCY,
          status: 'posted',
          key: `cod:${String(job._id)}`,
          jobId: String(job._id),
          orderId: job.orderId,
          orderNumber: job.orderNumber,
          storeId: job.storeId,
          note: `COD for order #${job.orderNumber ?? ''}`,
          preparedBy: job.riderId,
          approvedBy: 'system',
          approvedAt: new Date(),
        },
        {
          customer: order?.userId
            ? {
                id: String(order.userId),
                name: order?.shippingAddress?.recipientName ?? null,
              }
            : null,
        },
      );
    }
    if (codMatches(job.codDue, collected)) {
      try {
        await this.orders.markPaid(
          job.orderId,
          { userId: job.riderId, role: 'admin' },
          job.storeId,
        );
      } catch (e: any) {
        this.logger.warn(`COD mark-paid for ${job.orderId}: ${e?.message}`);
      }
    } else {
      void this.alertTeam(
        job,
        `Cash short: order #${job.orderNumber ?? ''}`,
        `${job.riderName ?? 'The rider'} collected ${job.currency ?? ''} ${collected} of ${job.codDue}. Check with the rider, then mark the order paid or record an adjustment.`,
      );
    }
    void actor;
  }

  // ── Phase 3: the rider pays the seller at pickup ──────────────────────────
  /** Cash the rider handed the seller (posted at once, like COD: Dr Seller payables / Cr Cash with riders). Once per job. */
  async recordSellerCash(
    job: any,
    amount: number,
    currency: string,
    paymentId: string,
  ): Promise<{
    entryId: string | null;
    journalId: string | null;
    riderBalance: number;
  }> {
    await this.addEntry(
      {
        riderId: job.riderId,
        type: 'seller_payment',
        amount: r2(amount),
        currency,
        status: 'posted',
        key: `seller_payment:${String(job._id)}`,
        jobId: String(job._id),
        orderId: job.orderId,
        orderNumber: job.orderNumber,
        storeId: job.storeId,
        note: `Paid the seller in cash for order #${job.orderNumber ?? ''}`,
        reference: paymentId,
        preparedBy: job.riderId,
        approvedBy: 'system',
        approvedAt: new Date(),
      },
      {},
    );
    const entry: any = await this.wallet
      .findOne({ key: `seller_payment:${String(job._id)}` })
      .lean();
    const all: any[] = await this.wallet
      .find({ riderId: job.riderId })
      .select('type amount direction status currency')
      .lean();
    return {
      entryId: entry ? String(entry._id) : null,
      journalId: entry?.journalId ?? null,
      riderBalance: walletBalance(all).balance,
    };
  }

  // ── Wallet ────────────────────────────────────────────────────────────────
  private entryView(e: any) {
    return {
      id: String(e._id),
      riderId: e.riderId,
      type: e.type,
      amount: e.amount,
      direction: e.direction ?? null,
      currency: e.currency,
      status: e.status,
      jobId: e.jobId ?? null,
      orderId: e.orderId ?? null,
      orderNumber: e.orderNumber ?? null,
      storeId: e.storeId ?? null,
      note: e.note ?? null,
      account: e.account ?? null,
      reference: e.reference ?? null,
      preparedBy: e.preparedBy ?? null,
      approvedBy: e.approvedBy ?? null,
      approvedAt: e.approvedAt ?? null,
      rejectReason: e.rejectReason ?? null,
      journalId: e.journalId ?? null,
      postingError: e.postingError ?? null,
      createdAt: e.createdAt,
    };
  }

  async myWallet(riderId: string) {
    await this.riderProfile(riderId);
    const entries: any[] = await this.wallet
      .find({ riderId })
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();
    return {
      ...walletBalance(entries),
      entries: entries.map((e) => this.entryView(e)),
      daily: dailySummary(entries).slice(0, 30),
    };
  }

  async listEntries(q: { riderId?: string; status?: string; type?: string }) {
    const f: Record<string, unknown> = {};
    if (q.riderId && OID.test(q.riderId)) f.riderId = q.riderId;
    if (q.status && ['pending', 'posted', 'rejected'].includes(q.status))
      f.status = q.status;
    if (q.type && Object.keys(WALLET_SOURCE).includes(q.type)) f.type = q.type;
    const rows: any[] = await this.wallet
      .find(f)
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();
    const names = new Map(
      (
        (await this.profiles
          .find({ adminId: { $in: [...new Set(rows.map((r) => r.riderId))] } })
          .select('adminId name')
          .lean()) as any[]
      ).map((p) => [p.adminId, p.name]),
    );
    return rows.map((r) => ({
      ...this.entryView(r),
      riderName: names.get(r.riderId) ?? null,
    }));
  }

  /** Office receives cash from a rider (prepare); someone else approves it before it leaves the rider's balance. */
  async prepareHandover(actor: RiderActor, dto: any) {
    this.need(actor, 'riders.manage', 'dispatch.manage');
    const riderId = String(dto?.riderId ?? '');
    const p: any = OID.test(riderId)
      ? await this.profiles.findOne({ adminId: riderId }).lean()
      : null;
    if (!p) throw new BadRequestException('Choose a rider.');
    const amount = r2(Number(dto?.amount));
    if (!(amount > 0))
      throw new BadRequestException('Enter the amount handed in.');
    const { balance, pendingHandover } = (await this.balances([riderId])).get(
      riderId,
    ) ?? { balance: 0, pendingHandover: 0 };
    if (amount > r2(balance - pendingHandover) + 0.01)
      throw new BadRequestException(
        `The rider holds ${r2(balance - pendingHandover)} not yet handed in. Record a smaller amount or an adjustment.`,
      );
    const account = String(dto?.account ?? '1010');
    if (!/^\d{3,6}$/.test(account))
      throw new BadRequestException(
        'Choose the bank or cash account the money went into.',
      );
    const doc = await this.wallet.create({
      riderId,
      type: 'handover',
      amount,
      currency: String(dto?.currency ?? BASE_CURRENCY).toUpperCase(),
      status: 'pending',
      account,
      reference: clip(dto?.reference, 80),
      note: clip(dto?.note, 300),
      preparedBy: actor.id,
    });
    this.log(
      actor,
      'rider_handover_prepared',
      `Cash handover from ${p.name}: ${amount}`,
      { entryId: String(doc._id), riderId },
    );
    this.emit([]);
    return this.entryView(doc.toObject());
  }

  async prepareAdjustment(actor: RiderActor, dto: any) {
    this.need(actor, 'riders.manage', 'dispatch.manage');
    const riderId = String(dto?.riderId ?? '');
    const p: any = OID.test(riderId)
      ? await this.profiles.findOne({ adminId: riderId }).lean()
      : null;
    if (!p) throw new BadRequestException('Choose a rider.');
    const amount = r2(Number(dto?.amount));
    if (!(amount > 0)) throw new BadRequestException('Enter the amount.');
    const direction =
      dto?.direction === 'in' ? 'in' : dto?.direction === 'out' ? 'out' : null;
    if (!direction)
      throw new BadRequestException(
        'Say whether the rider has more (cash over) or less (cash short) than expected.',
      );
    const note = clip(dto?.note, 300);
    if (!note) throw new BadRequestException('Explain the adjustment.');
    const account = dto?.account
      ? String(dto.account)
      : direction === 'in'
        ? '4800'
        : '1300';
    if (!/^\d{3,6}$/.test(account))
      throw new BadRequestException('Choose the other account.');
    const doc = await this.wallet.create({
      riderId,
      type: 'adjustment',
      amount,
      direction,
      currency: String(dto?.currency ?? BASE_CURRENCY).toUpperCase(),
      status: 'pending',
      account,
      note,
      preparedBy: actor.id,
    });
    this.log(
      actor,
      'rider_adjustment_prepared',
      `Rider cash ${direction === 'in' ? 'over' : 'short'} for ${p.name}: ${amount}`,
      { entryId: String(doc._id), riderId },
    );
    this.emit([]);
    return this.entryView(doc.toObject());
  }

  async decide(
    actor: RiderActor,
    entryId: string,
    approve: boolean,
    reason?: string,
  ) {
    this.need(actor, 'accounting.approve');
    if (!OID.test(entryId)) throw new BadRequestException('Invalid entry.');
    const e: any = await this.wallet.findById(entryId).lean();
    if (!e) throw new NotFoundException('Entry not found.');
    if (e.status !== 'pending')
      throw new BadRequestException('This entry is already decided.');
    if (!actor.isOwner && e.preparedBy === actor.id)
      throw new ForbiddenException(
        'Someone else must approve what you recorded.',
      );
    if (!approve) {
      const why = clip(reason, 300);
      if (!why) throw new BadRequestException('Give a reason.');
      await this.wallet.updateOne(
        { _id: e._id, status: 'pending' },
        {
          $set: {
            status: 'rejected',
            rejectReason: why,
            approvedBy: actor.id,
            approvedAt: new Date(),
          },
        },
      );
      this.log(
        actor,
        'rider_wallet_rejected',
        `Rider ${e.type} of ${e.amount} rejected: ${why}`,
        { entryId, riderId: e.riderId },
      );
      this.emit([]);
      return this.entryView({ ...e, status: 'rejected', rejectReason: why });
    }
    // Post first: if the books refuse (closed month, unknown account) the entry stays pending with the reason.
    const posted = await this.post({ ...e, approvedBy: actor.id }, null);
    if (!posted.ok)
      throw new BadRequestException(
        `Could not post to the books: ${posted.error}`,
      );
    const res: any = await this.wallet
      .findOneAndUpdate(
        { _id: e._id, status: 'pending' },
        {
          $set: {
            status: 'posted',
            approvedBy: actor.id,
            approvedAt: new Date(),
            journalId: posted.journalId,
            postingError: null,
          },
        },
        { new: true },
      )
      .lean();
    this.log(
      actor,
      'rider_wallet_approved',
      `Rider ${e.type} of ${e.amount} approved and posted`,
      { entryId, riderId: e.riderId },
    );
    this.emit([]);
    return this.entryView(res ?? e);
  }

  /** Creates a posted (automatic) entry once per key and posts its journal; a posting failure is kept for retry. */
  private async addEntry(
    doc: Record<string, any>,
    ctx: { customer?: { id: string; name?: string | null } | null },
  ) {
    let entry: any;
    try {
      entry = (await this.wallet.create(doc)).toObject();
    } catch (err: any) {
      if (err?.code === 11000) return; // already recorded (retried request)
      throw err;
    }
    const res = await this.post(entry, ctx);
    await this.wallet.updateOne(
      { _id: entry._id },
      {
        $set: res.ok
          ? { journalId: res.journalId, postingError: null }
          : { postingError: res.error },
      },
    );
  }

  private async post(
    e: any,
    ctx: { customer?: { id: string; name?: string | null } | null } | null,
  ): Promise<{ ok: true; journalId: string } | { ok: false; error: string }> {
    try {
      const rider: any = await this.profiles
        .findOne({ adminId: e.riderId })
        .select('name')
        .lean();
      const date = e.createdAt ? new Date(e.createdAt) : new Date();
      const cur = String(e.currency || BASE_CURRENCY).toUpperCase();
      const fxRate =
        cur === BASE_CURRENCY
          ? 1
          : (await new FxResolver(this.db).rate(cur, date)).fxRate;
      let customer = ctx?.customer ?? null;
      if (
        !customer &&
        e.type === 'cod_collected' &&
        e.orderId &&
        OID.test(e.orderId)
      ) {
        const o: any = await this.db.repositories.orderModel
          .findById(e.orderId)
          .select('userId')
          .lean();
        customer = o?.userId ? { id: String(o.userId) } : null;
      }
      const store =
        e.storeId && OID.test(e.storeId)
          ? ((await this.db.repositories.storeModel
              .findById(e.storeId)
              .select('name')
              .lean()) as any)
          : null;
      const lines = walletPostingLines(e, {
        riderId: e.riderId,
        riderName: rider?.name ?? null,
        fxRate,
        baseCurrency: BASE_CURRENCY,
        customer,
        store: store
          ? { id: String(store._id), name: store.name ?? null }
          : null,
        bankAccount: e.type === 'handover' ? e.account : null,
        contraAccount: e.type === 'adjustment' ? e.account : null,
      });
      const label = {
        cod_collected: 'COD collected by rider',
        seller_payment: 'Rider paid seller at pickup',
        handover: 'Rider cash handed in',
        adjustment: 'Rider cash adjustment',
      }[e.type as 'handover'];
      const { entry } = await this.ledger.postJournal({
        date,
        memo: `${label}${rider?.name ? ` — ${rider.name}` : ''}${e.orderNumber ? ` · order #${e.orderNumber}` : ''}${e.reference ? ` · ${e.reference}` : ''}`.slice(
          0,
          500,
        ),
        lines: lines as any,
        kind: 'auto',
        preparedBy: e.preparedBy ?? 'system',
        approvedBy: e.approvedBy ?? 'system',
        source: {
          type: WALLET_SOURCE[e.type as 'handover'],
          id: String(e._id),
          ref: e.orderNumber ?? e.reference ?? null,
        },
      });
      return { ok: true, journalId: String(entry._id) };
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err).slice(0, 300) };
    }
  }

  /**
   * Minute job: takes cancelled orders (job closed) off riders who have not collected them yet, and retries wallet
   * postings that failed. Both steps are conditional updates / idempotent journals, so several instances are safe.
   */
  async housekeeping() {
    const stale: any[] = await this.jobs
      .find({
        status: 'closed',
        pickupMethod: 'rider',
        riderStatus: { $in: RIDER_BEFORE_PICKUP },
      })
      .limit(200)
      .lean();
    for (const job of stale) {
      const now = new Date();
      const res = await this.jobs.updateOne(
        { _id: job._id, riderId: job.riderId, riderStatus: job.riderStatus },
        {
          $set: {
            pickupMethod: null,
            riderId: null,
            riderName: null,
            riderPhone: null,
            riderVehicle: null,
            riderStatus: null,
            riderAssignedAt: null,
          },
          $push: {
            riderSteps: {
              status: 'unassigned',
              at: now,
              actorId: 'system',
              note: 'Order cancelled',
            },
            history: {
              action: 'rider_unassigned',
              at: now,
              actorRole: 'system',
              note: 'Order cancelled',
            },
          },
        },
      );
      if (res.modifiedCount)
        void this.tellRider(
          job.riderId,
          'Pickup cancelled',
          `Order #${job.orderNumber ?? ''} was cancelled. Do not collect it.`,
          job,
          true,
        );
    }
    if (stale.length)
      this.emit([...new Set(stale.map((j) => String(j.storeId)))]);
    await this.retryPostings();
  }

  /** Minute job: posts automatic wallet entries whose journal failed earlier (e.g. a missing FX rate). */
  async retryPostings(limit = 50) {
    const rows: any[] = await this.wallet
      .find({ status: 'posted', journalId: null, postingError: { $ne: null } })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();
    let fixed = 0;
    for (const e of rows) {
      const res = await this.post(e, null);
      if (res.ok) {
        fixed += 1;
        await this.wallet.updateOne(
          { _id: e._id },
          { $set: { journalId: res.journalId, postingError: null } },
        );
      }
    }
    return fixed;
  }

  // ── Views and helpers ─────────────────────────────────────────────────────
  /** Board / admin / seller view of the pickup part of a job (includes the pickup code). */
  adminJobView(j: any) {
    return {
      id: String(j._id),
      orderId: j.orderId,
      orderNumber: j.orderNumber,
      storeId: j.storeId,
      status: j.status,
      pickupMethod: j.pickupMethod ?? null,
      riderId: j.riderId ?? null,
      riderName: j.riderName ?? null,
      riderPhone: j.riderPhone ?? null,
      riderVehicle: j.riderVehicle ?? null,
      riderStatus: j.riderStatus ?? null,
      riderAssignedAt: j.riderAssignedAt ?? null,
      pickupCode: j.pickupCode ?? null,
      pickupAddress: j.pickupAddress ?? null,
      codDue: j.codDue ?? 0,
      codCollected: j.codCollected ?? null,
      currency: j.currency ?? null,
      courier: j.courier ?? null,
      deliveredAt: j.deliveredAt ?? null,
      failedReason: j.failedReason ?? null,
      recipientName: j.recipientName ?? null,
      pickupProofUrl: j.pickupProofUrl ?? null,
      deliveryPhotoUrl: j.deliveryPhotoUrl ?? null,
      deliverySignatureUrl: j.deliverySignatureUrl ?? null,
      sellerPayment: j.sellerPayment ?? null,
      riderSteps: (j.riderSteps ?? []).map((s: any) => ({
        status: s.status,
        at: s.at,
        lat: s.lat ?? null,
        lng: s.lng ?? null,
        note: s.note ?? null,
      })),
    };
  }

  /** Buyer-visible tracking line on the package (first name only), like courier webhook updates. */
  private async trackForBuyer(
    job: any,
    status: RiderStatus,
    note: string | null = null,
  ) {
    const text = buyerTrackingText(status, job.riderName ?? null, note);
    if (!text) return;
    try {
      await this.db.repositories.orderModel.updateOne(
        { _id: job.orderId, 'sellerOrders._id': job.sellerOrderId },
        {
          $push: {
            'sellerOrders.$.trackingEvents': {
              status,
              description: text,
              location: null,
              at: new Date(),
              source: 'edudeen_rider',
            },
          },
        },
      );
    } catch (e: any) {
      this.logger.warn(
        `rider tracking event for ${job.orderId}: ${e?.message}`,
      );
    }
  }

  private async tellRider(
    riderId: string,
    title: string,
    body: string,
    job: any,
    urgent: boolean,
  ) {
    await this.notifications.notify({
      recipientId: riderId,
      recipientRole: 'admin',
      type: NOTIFICATION_TYPES.RIDER_JOB,
      title,
      body,
      data: {
        type: 'rider_job',
        urgent: urgent ? '1' : '0',
        jobId: String(job._id ?? ''),
        orderId: String(job.orderId ?? ''),
        link: '/rider',
        tag: `rider-${String(job._id ?? '')}`,
      },
    });
  }

  /** Dispatch team alert (account managers of the store + dispatch.manage), reusing the Phase 1 recipients via notifications. */
  private async alertTeam(job: any, title: string, body: string) {
    try {
      const admins: any[] = await this.db.repositories.adminModel
        .find({ isDelete: { $ne: true }, isStaff: { $ne: true } })
        .select('_id')
        .lean();
      const mgrs: any[] = await this.jobs.db
        .collection('store_assignments')
        .find(
          { storeId: String(job.storeId), active: true },
          { projection: { adminId: 1 } },
        )
        .toArray();
      const ids = new Set<string>([
        ...admins.map((a) => String(a._id)),
        ...mgrs.map((m) => String(m.adminId)),
      ]);
      for (const id of ids) {
        await this.notifications.notify({
          recipientId: id,
          recipientRole: 'admin',
          type: NOTIFICATION_TYPES.DISPATCH_ALERT,
          title,
          body,
          data: {
            type: 'dispatch_alert',
            urgent: '1',
            jobId: String(job._id ?? ''),
            orderId: String(job.orderId ?? ''),
            storeId: String(job.storeId ?? ''),
            link: '/admin/dispatch',
            tag: `dispatch-rider-${String(job._id ?? '')}`,
          },
        });
      }
    } catch (e: any) {
      this.logger.error(`rider team alert failed: ${e?.message}`);
    }
  }

  private emit(storeIds: string[]) {
    try {
      this.realtime?.emitTo({ stores: storeIds, admin: true }, [
        TOPIC,
        'orders',
      ]);
    } catch {
      /* best effort */
    }
  }

  private log(
    actor: RiderActor | { id: string },
    action: string,
    description: string,
    metadata?: Record<string, unknown>,
    job?: any,
  ) {
    const a = actor as RiderActor;
    void this.activity
      .log({
        storeId: job?.storeId ?? 'platform',
        category: 'orders',
        action,
        description,
        actorId: actor.id,
        actorRole: 'admin',
        targetId: job?.orderId ?? null,
        targetType: job ? 'order' : 'rider',
        ip: a.ip,
        userAgent: a.userAgent,
        metadata,
      })
      .catch(() => undefined);
  }
}
