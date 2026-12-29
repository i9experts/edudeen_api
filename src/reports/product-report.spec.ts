import 'reflect-metadata';
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- mock-heavy tests */
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { ReportsService, REPORTS_PER_HOUR } from './reports.service';
import { ProductReportDto } from './dto/create-report.dto';
import { AdminModerationService } from '../admin-moderation/admin-moderation.service';

const OID = (n: number) => `64f0c0ffee0c0ffee0c0ff${String(n).padStart(2, '0')}`;
const USER = OID(1), SELLER = OID(2), PRODUCT = OID(3), STORE = OID(4), ADMIN = OID(5), REPORT = OID(6);
const lean = (v: any) => ({ select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(v) })), lean: jest.fn().mockResolvedValue(v) });
const NOTE = 'The cover is copied from a published book.';

function build(o: { product?: any; duplicate?: any; recent?: number } = {}) {
  const reportModel: any = {
    exists: jest.fn().mockResolvedValue(o.duplicate ?? null),
    countDocuments: jest.fn().mockResolvedValue(o.recent ?? 0),
    create: jest.fn(async (d: any) => ({ _id: REPORT, ...d })),
  };
  const productModel: any = { findOne: jest.fn(() => lean(o.product ?? null)) };
  const activity = { log: jest.fn().mockResolvedValue(true) };
  const svc = new ReportsService({ repositories: { reportModel, productModel } } as any, activity as any);
  return { svc, reportModel, productModel, activity };
}
const dto = (p: Partial<ProductReportDto> = {}) => Object.assign(new ProductReportDto(), { reason: 'copyright', note: NOTE, ...p });
const live = { _id: PRODUCT, name: 'Maths Book', sellerId: SELLER, storeId: STORE };

describe('ReportsService.createProductReport', () => {
  it('saves a listing report for the Moderation queue and writes an awaited audit entry', async () => {
    const { svc, reportModel, productModel, activity } = build({ product: live });
    const res: any = await svc.createProductReport(USER, PRODUCT, dto());
    expect(productModel.findOne).toHaveBeenCalledWith(expect.objectContaining({ _id: PRODUCT, status: 'active' }));
    expect(reportModel.create).toHaveBeenCalledWith(expect.objectContaining({
      reporterId: USER, reporterRole: 'user', targetType: 'listing', targetId: PRODUCT, reason: 'copyright', details: NOTE, riskLevel: 'medium',
    }));
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'product_reported_by_buyer', actorId: USER, targetId: PRODUCT }));
    expect(res.data).toEqual({ reportId: REPORT, status: 'pending' });
  });

  it('strips HTML from the note and needs 10-500 plain characters', async () => {
    const { svc, reportModel } = build({ product: live });
    await svc.createProductReport(USER, PRODUCT, dto({ note: '<b>This</b> is   copied <script>x()</script> content' }));
    expect(reportModel.create.mock.calls[0][0].details).not.toMatch(/[<>]/);
    await expect(svc.createProductReport(USER, PRODUCT, dto({ note: '<b>short</b>' }))).rejects.toThrow(BadRequestException);
    await expect(svc.createProductReport(USER, PRODUCT, dto({ note: 'x'.repeat(501) }))).rejects.toThrow(BadRequestException);
  });

  it('404 when the product is missing or not live', async () => {
    const { svc, reportModel } = build();
    await expect(svc.createProductReport(USER, PRODUCT, dto())).rejects.toThrow(NotFoundException);
    expect(reportModel.create).not.toHaveBeenCalled();
  });

  it('refuses a seller reporting their own resource', async () => {
    const { svc, reportModel } = build({ product: { ...live, sellerId: USER } });
    await expect(svc.createProductReport(USER, PRODUCT, dto())).rejects.toThrow(BadRequestException);
    expect(reportModel.create).not.toHaveBeenCalled();
  });

  it('409 when the same user already has an open report on this product', async () => {
    const { svc, reportModel } = build({ product: live, duplicate: { _id: OID(8) } });
    await expect(svc.createProductReport(USER, PRODUCT, dto())).rejects.toThrow(ConflictException);
    expect(reportModel.exists).toHaveBeenCalledWith(expect.objectContaining({ status: { $in: ['pending', 'reviewed'] } }));
    expect(reportModel.create).not.toHaveBeenCalled();
  });

  it('429 past the hourly per-user limit', async () => {
    const { svc } = build({ product: live, recent: REPORTS_PER_HOUR });
    await expect(svc.createProductReport(USER, PRODUCT, dto())).rejects.toBeInstanceOf(HttpException);
  });
});

describe('ProductReportDto', () => {
  const check = (o: object) => validate(plainToInstance(ProductReportDto, o));
  it('accepts the 5 reasons and rejects others', async () => {
    for (const reason of ['copyright', 'wrong_content', 'offensive', 'spam', 'other']) expect(await check({ reason, note: NOTE })).toHaveLength(0);
    expect(await check({ reason: 'rude', note: NOTE })).not.toHaveLength(0);
    expect(await check({ reason: 'spam' })).not.toHaveLength(0);
  });
});

describe('AdminModerationService.hideListing', () => {
  function buildAdmin(unpublish: jest.Mock, prev: any = { _id: REPORT, targetType: 'listing', targetId: PRODUCT, reason: 'copyright', status: 'pending', resolution: null }) {
    const reportModel: any = {
      findOneAndUpdate: jest.fn().mockResolvedValue(prev),
      exists: jest.fn().mockResolvedValue({ _id: REPORT }),
      updateOne: jest.fn().mockResolvedValue({}),
    };
    const activity = { log: jest.fn() };
    const svc = new AdminModerationService({ repositories: { reportModel } } as any, activity as any, undefined, { unpublish } as any);
    return { svc, reportModel, activity };
  }
  const meta = { adminId: ADMIN };

  it('calls the existing admin unpublish and closes the report', async () => {
    const unpublish = jest.fn().mockResolvedValue({ success: true });
    const { svc, reportModel, activity } = buildAdmin(unpublish);
    await svc.hideListing(REPORT, meta, 'Copied cover');
    expect(unpublish).toHaveBeenCalledWith(PRODUCT, 'Copied cover', meta);
    expect(reportModel.findOneAndUpdate).toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ status: 'resolved', resolution: 'removed' }) }, expect.anything());
    expect(activity.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'report_listing_hidden', actorId: ADMIN }));
  });

  it('puts the report back when unpublish refuses', async () => {
    const unpublish = jest.fn().mockRejectedValue(new ConflictException('Only a live or scheduled listing can be unpublished'));
    const { svc, reportModel, activity } = buildAdmin(unpublish);
    await expect(svc.hideListing(REPORT, meta)).rejects.toThrow(ConflictException);
    expect(reportModel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ status: 'pending', resolvedAt: null }) });
    expect(activity.log).not.toHaveBeenCalled();
  });

  it('refuses a non-listing report', async () => {
    const unpublish = jest.fn();
    const { svc } = buildAdmin(unpublish, { _id: REPORT, targetType: 'review', targetId: PRODUCT, reason: 'x', status: 'pending' });
    await expect(svc.hideListing(REPORT, meta)).rejects.toThrow(BadRequestException);
    expect(unpublish).not.toHaveBeenCalled();
  });
});

describe('ReportsService.createFileReport', () => {
  const download = { _id: PRODUCT, name: 'Maths Sheet', sellerId: SELLER, storeId: STORE, productType: 'digital', deliveryFormat: 'download' };
  function make(o: { product?: any; owns?: boolean; duplicate?: boolean } = {}) {
    const reportModel: any = {
      exists: jest.fn().mockResolvedValue(o.duplicate ? { _id: OID(8) } : null),
      countDocuments: jest.fn().mockResolvedValue(0),
      create: jest.fn(async (d: any) => ({ _id: REPORT, ...d })),
    };
    const productModel: any = { findById: jest.fn(() => lean(o.product === undefined ? download : o.product)) };
    const orderModel: any = { exists: jest.fn().mockResolvedValue(o.owns === false ? null : { _id: OID(9) }) };
    const notifications = { notify: jest.fn() };
    const svc = new ReportsService({ repositories: { reportModel, productModel, orderModel } } as any, { log: jest.fn() } as any, notifications as any);
    return { svc, reportModel, orderModel, notifications };
  }
  const body = { reason: 'file_wont_open', note: 'The PDF shows an error when opened.' };

  it('saves a file_* listing report, tells the seller and touches no order', async () => {
    const { svc, reportModel, orderModel, notifications } = make();
    await svc.createFileReport(USER, PRODUCT, body);
    expect(orderModel.exists).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, isPaid: true }));
    expect(reportModel.create).toHaveBeenCalledWith(expect.objectContaining({ targetType: 'listing', reason: 'file_wont_open' }));
    expect(notifications.notify).toHaveBeenCalledWith(expect.objectContaining({ recipientId: SELLER, recipientRole: 'seller' }));
  });

  it('403 for someone who did not buy it, 409 when already open', async () => {
    const a = make({ owns: false });
    await expect(a.svc.createFileReport(USER, PRODUCT, body)).rejects.toThrow('You can only report a file you have bought.');
    const b = make({ duplicate: true });
    await expect(b.svc.createFileReport(USER, PRODUCT, body)).rejects.toThrow(ConflictException);
    expect(a.reportModel.create).not.toHaveBeenCalled();
    expect(b.reportModel.create).not.toHaveBeenCalled();
  });

  it('404 for a physical product or a course', async () => {
    for (const product of [{ ...download, productType: 'physical' }, { ...download, deliveryFormat: 'course' }, null]) {
      await expect(make({ product }).svc.createFileReport(USER, PRODUCT, body)).rejects.toThrow(NotFoundException);
    }
  });
});
