import 'reflect-metadata';
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- mock-heavy tests */
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { ReportsService, REPORTS_PER_HOUR } from './reports.service';
import { CreateReportDto } from './dto/create-report.dto';

const OID = (n: number) => `64f0c0ffee0c0ffee0c0ff${String(n).padStart(2, '0')}`;
const USER = OID(1), SELLER = OID(2), PRODUCT = OID(3), STORE = OID(4);
const lean = (v: any) => ({ select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(v) })), lean: jest.fn().mockResolvedValue(v) });

function build(o: { product?: any; seller?: any; store?: any; duplicate?: any; recent?: number } = {}) {
  const reportModel: any = {
    exists: jest.fn().mockResolvedValue(o.duplicate ?? null),
    countDocuments: jest.fn().mockResolvedValue(o.recent ?? 0),
    create: jest.fn(async (d: any) => ({ _id: OID(9), ...d })),
  };
  const repos: any = {
    reportModel,
    productModel: { findOne: jest.fn(() => lean(o.product ?? null)) },
    sellerModel: { findById: jest.fn((id: string) => lean(o.seller && id === SELLER ? o.seller : null)) },
    storeModel: { findOne: jest.fn(() => lean(o.store ?? null)) },
  };
  return { svc: new ReportsService({ repositories: repos } as any), reportModel };
}
const dto = (p: Partial<CreateReportDto>) => Object.assign(new CreateReportDto(), { targetType: 'listing', targetId: PRODUCT, reason: 'spam', ...p });

describe('ReportsService.create', () => {
  it('stores a valid listing report as pending-queue material', async () => {
    const { svc, reportModel } = build({ product: { _id: PRODUCT, name: 'Maths Book', sellerId: SELLER } });
    const res: any = await svc.create(USER, 'user', dto({ note: ' fake ' }));
    expect(reportModel.create).toHaveBeenCalledWith(expect.objectContaining({ reporterId: USER, reporterRole: 'user', targetType: 'listing', targetId: PRODUCT, reason: 'spam', details: 'fake' }));
    expect(res.data).toEqual({ reportId: OID(9), status: 'pending' });
  });

  it('stores a valid seller report', async () => {
    const { svc, reportModel } = build({ seller: { _id: SELLER, name: 'Bilal' } });
    await svc.create(USER, 'user', dto({ targetType: 'seller', targetId: SELLER, reason: 'prohibited_item' }));
    expect(reportModel.create).toHaveBeenCalledWith(expect.objectContaining({ targetType: 'seller', targetId: SELLER, riskLevel: 'high' }));
  });

  it('resolves a store id to its seller id', async () => {
    const { svc, reportModel } = build({ seller: { _id: SELLER, name: 'Bilal' }, store: { _id: STORE, sellerId: SELLER, name: 'Noor Books' } });
    await svc.create(USER, 'user', dto({ targetType: 'seller', targetId: STORE }));
    expect(reportModel.create).toHaveBeenCalledWith(expect.objectContaining({ targetType: 'seller', targetId: SELLER }));
  });

  it('404s when the listing or seller does not exist', async () => {
    const { svc, reportModel } = build();
    await expect(svc.create(USER, 'user', dto({}))).rejects.toThrow(NotFoundException);
    await expect(svc.create(USER, 'user', dto({ targetType: 'seller', targetId: OID(7) }))).rejects.toThrow(NotFoundException);
    expect(reportModel.create).not.toHaveBeenCalled();
  });

  it('409s on a duplicate pending report', async () => {
    const { svc, reportModel } = build({ product: { name: 'x', sellerId: SELLER }, duplicate: { _id: OID(8) } });
    await expect(svc.create(USER, 'user', dto({}))).rejects.toThrow(ConflictException);
    expect(reportModel.create).not.toHaveBeenCalled();
  });

  it('429s past the hourly per-user limit', async () => {
    const { svc, reportModel } = build({ product: { name: 'x', sellerId: SELLER }, recent: REPORTS_PER_HOUR });
    await expect(svc.create(USER, 'user', dto({}))).rejects.toThrow(HttpException);
    await expect(svc.create(USER, 'user', dto({}))).rejects.toMatchObject({ status: 429 });
    expect(reportModel.create).not.toHaveBeenCalled();
  });

  it('rejects reporting your own listing', async () => {
    const { svc } = build({ product: { name: 'x', sellerId: USER } });
    await expect(svc.create(USER, 'seller', dto({}))).rejects.toThrow(BadRequestException);
  });
});

describe('CreateReportDto', () => {
  const check = (o: object) => validate(plainToInstance(CreateReportDto, o));
  it('accepts valid input and rejects bad type / reason / long note / bad id', async () => {
    expect(await check({ targetType: 'listing', targetId: PRODUCT, reason: 'inappropriate_content' })).toHaveLength(0);
    expect(await check({ targetType: 'product', targetId: PRODUCT, reason: 'spam' })).not.toHaveLength(0);
    expect(await check({ targetType: 'seller', targetId: PRODUCT, reason: 'rude' })).not.toHaveLength(0);
    expect(await check({ targetType: 'seller', targetId: PRODUCT, reason: 'other', note: 'x'.repeat(501) })).not.toHaveLength(0);
    expect(await check({ targetType: 'seller', targetId: 'nope', reason: 'other' })).not.toHaveLength(0);
  });
});
