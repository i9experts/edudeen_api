import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { escapeRegex } from '../common/query-safety.util';
import { PICKUP_POINTS_MAX, PickupPoint, PickupPointDocument } from './schemas/pickup-point.schema';
import { cleanImportRow, IMPORT_MAX_ROWS, importKey, parseCourier, type CleanPickupRow } from './pickup-import.util';
import { CreatePickupPointDto, UpdatePickupPointDto } from './dto/pickup-point.dto';

/** What an order / checkout keeps about the point at the moment it was chosen. */
export interface PickupPointSnapshot {
  id: string;
  name: string;
  address: string;
  city: string;
  province: string;
  phone: string;
  hours: string;
  /** tcs | leopards | postex, or absent for an Edudeen partner point / older orders. */
  courier?: string;
}

export function pickupSnapshot(p: any): PickupPointSnapshot {
  return {
    ...(p.courier ? { courier: String(p.courier) } : {}),
    id: String(p._id),
    name: p.name,
    address: p.address,
    city: p.city,
    province: p.province ?? '',
    phone: p.phone ?? '',
    hours: p.hours ?? '',
  };
}

// Public view: never expose anything admin-only.
const PUBLIC_FIELDS = 'name city province address phone hours fee notes courier lat lng';

@Injectable()
export class PickupPointsService {
  constructor(
    @InjectModel(PickupPoint.name) private readonly model: Model<PickupPointDocument>,
    private readonly activityLog: ActivityLogService,
  ) {}

  async listPublic(q: { city?: string; province?: string; courier?: string }) {
    const filter: Record<string, unknown> = { isDelete: false, status: 'active' };
    if (typeof q.courier === 'string' && q.courier.trim()) {
      const c = parseCourier(q.courier);
      if (c === 'invalid') return { success: true, count: 0, data: [] };
      filter.courier = c; // null = Edudeen partner points only (also matches older points without the field)
    }
    if (typeof q.city === 'string' && q.city.trim()) filter.city = new RegExp(`^${escapeRegex(q.city.trim().slice(0, 60))}$`, 'i');
    if (typeof q.province === 'string' && q.province.trim()) filter.province = new RegExp(`^${escapeRegex(q.province.trim().slice(0, 60))}$`, 'i');
    const data = await this.model.find(filter).select(PUBLIC_FIELDS).sort({ city: 1, name: 1 }).limit(PICKUP_POINTS_MAX).lean();
    return { success: true, count: data.length, data };
  }

  /** Cities that have at least one active point (with a count), so a buyer can choose a city other than their address city. */
  async listCities() {
    const rows: { _id: string; count: number; province: string }[] = await this.model.aggregate([
      { $match: { isDelete: false, status: 'active' } },
      { $group: { _id: { $toLower: { $trim: { input: '$city' } } }, city: { $first: '$city' }, province: { $first: '$province' }, count: { $sum: 1 } } },
      { $sort: { city: 1 } },
      { $limit: 500 },
    ]);
    const data = rows.map((r: any) => ({ city: r.city as string, province: (r.province ?? '') as string, count: r.count as number }));
    return { success: true, count: data.length, data };
  }

  async listAdmin() {
    const data = await this.model.find({ isDelete: false }).sort({ city: 1, name: 1 }).limit(PICKUP_POINTS_MAX).lean();
    return { success: true, count: data.length, data };
  }

  /** Checkout: one ACTIVE, not-deleted point or null. Never throws on a bad id. */
  async findActive(id: unknown): Promise<any | null> {
    if (typeof id !== 'string' || !isValidObjectId(id)) return null;
    return this.model.findOne({ _id: id, isDelete: false, status: 'active' }).lean();
  }

  async create(dto: CreatePickupPointDto, actor: { id?: string; name?: string | null }) {
    if ((await this.model.countDocuments({ isDelete: false })) >= PICKUP_POINTS_MAX) {
      throw new BadRequestException(`You can have at most ${PICKUP_POINTS_MAX} pickup points`);
    }
    const doc = await this.model.create({
      name: dto.name,
      city: dto.city,
      province: dto.province ?? '',
      address: dto.address,
      phone: dto.phone ?? '',
      hours: dto.hours ?? '',
      fee: dto.fee ?? 0,
      notes: dto.notes ?? '',
      status: dto.status ?? 'active',
      courier: dto.courier ?? null,
      externalCode: dto.externalCode ?? '',
      lat: dto.lat ?? null,
      lng: dto.lng ?? null,
      isDelete: false,
    });
    await this.audit('pickup_point_created', doc._id.toString(), doc.name, actor);
    return { success: true, data: doc.toObject() };
  }

  async update(id: string, dto: UpdatePickupPointDto, actor: { id?: string; name?: string | null }) {
    const set: Record<string, unknown> = {};
    for (const k of ['name', 'city', 'province', 'address', 'phone', 'hours', 'fee', 'notes', 'status', 'courier', 'externalCode', 'lat', 'lng'] as const) {
      if (dto[k] !== undefined) set[k] = dto[k];
    }
    if ((set.lat === null || set.lat === undefined) !== (set.lng === null || set.lng === undefined) && ('lat' in set || 'lng' in set)) {
      throw new BadRequestException('Give both latitude and longitude, or neither');
    }
    if (!Object.keys(set).length) throw new BadRequestException('Nothing to update');
    const doc = await this.model.findOneAndUpdate({ _id: id, isDelete: false }, { $set: set }, { new: true, runValidators: true }).lean();
    if (!doc) throw new NotFoundException('Pickup point not found');
    await this.audit('pickup_point_updated', id, doc.name, actor, { fields: Object.keys(set) });
    return { success: true, data: doc };
  }

  async remove(id: string, actor: { id?: string; name?: string | null }) {
    const doc = await this.model.findOneAndUpdate({ _id: id, isDelete: false }, { $set: { isDelete: true, status: 'inactive' } }, { new: true }).lean();
    if (!doc) throw new NotFoundException('Pickup point not found');
    await this.audit('pickup_point_deleted', id, doc.name, actor);
    return { success: true };
  }

  /**
   * Admin bulk import (a courier's office list). Validates every row first; valid rows are created, or UPDATED when the
   * same office already exists (courier + branch code, else courier + name + city). Nothing is ever deleted here.
   * Returns per-row problems so the admin can fix the file and run it again (safe to repeat).
   */
  async importMany(rows: unknown, defaultCourier: string | undefined, actor: { id?: string; name?: string | null }) {
    if (!Array.isArray(rows) || rows.length === 0) throw new BadRequestException('No rows to import');
    if (rows.length > IMPORT_MAX_ROWS) throw new BadRequestException(`Import at most ${IMPORT_MAX_ROWS} rows at a time`);
    const dc = defaultCourier ? parseCourier(defaultCourier) : null;
    if (dc === 'invalid') throw new BadRequestException('Courier must be TCS, Leopards or PostEx');

    const problems: { row: number; reason: string }[] = [];
    const clean = new Map<string, CleanPickupRow>();
    let duplicatesInFile = 0;
    rows.forEach((raw, i) => {
      if (!raw || typeof raw !== 'object') { problems.push({ row: i + 1, reason: 'Not a valid row' }); return; }
      const r = cleanImportRow(raw as Record<string, unknown>, dc);
      if (!r.row) { problems.push({ row: i + 1, reason: r.error ?? 'Invalid row' }); return; }
      const k = importKey(r.row);
      if (clean.has(k)) duplicatesInFile++;
      clean.set(k, r.row); // the later line wins
    });

    const existing = await this.model.find({ isDelete: false }).select('courier externalCode name city').lean();
    const byKey = new Map<string, string>();
    for (const e of existing as any[]) byKey.set(importKey({ courier: e.courier ?? null, externalCode: e.externalCode ?? '', name: e.name, city: e.city }), String(e._id));

    const toCreate: CleanPickupRow[] = [];
    const ops: any[] = [];
    for (const [k, r] of clean) {
      const id = byKey.get(k);
      if (id) {
        ops.push({ updateOne: { filter: { _id: id, isDelete: false }, update: { $set: {
          name: r.name, city: r.city, province: r.province, address: r.address, phone: r.phone, hours: r.hours,
          notes: r.notes, courier: r.courier, externalCode: r.externalCode, lat: r.lat, lng: r.lng,
        } } } }); // fee + on/off status are the admin's own settings: a re-import never overwrites them
      } else {
        toCreate.push(r);
      }
    }
    if (existing.length + toCreate.length > PICKUP_POINTS_MAX) {
      throw new BadRequestException(`That would pass the limit of ${PICKUP_POINTS_MAX} pickup points`);
    }
    if (toCreate.length) {
      await this.model.insertMany(toCreate.map(r => ({ ...r, status: 'active', isDelete: false })), { ordered: false });
    }
    if (ops.length) await this.model.bulkWrite(ops, { ordered: false });

    await this.audit('pickup_point_imported', 'import', `${toCreate.length} added, ${ops.length} updated`, actor, {
      added: toCreate.length, updated: ops.length, skipped: problems.length, defaultCourier: dc,
    });
    return { success: true, data: { added: toCreate.length, updated: ops.length, duplicatesInFile, skipped: problems.length, problems: problems.slice(0, 50) } };
  }

  private async audit(action: string, targetId: string, name: string, actor: { id?: string; name?: string | null }, metadata?: object) {
    await this.activityLog.log({
      category: 'settings',
      action,
      description: `${action.replace('pickup_point_', 'Pickup point ')}: ${name}`,
      actorId: actor.id ?? null,
      actorName: actor.name ?? null,
      actorRole: 'admin',
      targetId,
      targetType: 'pickup_point',
      metadata: metadata ?? null,
    });
  }
}
