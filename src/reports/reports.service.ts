/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { notifyAdminsOfReport } from '../common/report-alert.util';
import { CreateReportDto } from './dto/create-report.dto';

/** Per-user cap on new reports (any type) in a rolling hour — keeps one account from flooding the moderation queue. */
export const REPORTS_PER_HOUR = 10;

@Injectable()
export class ReportsService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get r() {
    return this.databaseService.repositories;
  }

  /** User-facing report of a product listing or a seller/store. No conversation needed. Lands in the existing
   *  `reports` collection (status 'pending') so the admin Content Moderation queue picks it up. */
  async create(reporterId: string, reporterRole: string, dto: CreateReportDto) {
    const reporter = String(reporterId);
    let targetId = dto.targetId;
    let label: string | null = null;

    if (dto.targetType === 'listing') {
      const product: any = await this.r.productModel.findOne({ _id: dto.targetId, isDelete: { $ne: true } }).select('name sellerId').lean();
      if (!product) throw new NotFoundException('Listing not found');
      if (String(product.sellerId) === reporter) throw new BadRequestException('You cannot report your own listing');
      label = product.name ?? null;
    } else {
      // The app may hold a seller id or a store id; reports are always stored against the SELLER id,
      // which is what Content Moderation "Remove" suspends.
      let seller: any = await this.r.sellerModel.findById(dto.targetId).select('name').lean();
      if (!seller) {
        const store: any = await this.r.storeModel.findOne({ _id: dto.targetId, isDelete: { $ne: true } }).select('sellerId name').lean();
        if (store?.sellerId) {
          seller = await this.r.sellerModel.findById(store.sellerId).select('name').lean();
          if (seller) { targetId = String(store.sellerId); label = store.name ?? seller.name ?? null; }
        }
      } else {
        label = seller.name ?? null;
      }
      if (!seller) throw new NotFoundException('Seller not found');
      if (targetId === reporter) throw new BadRequestException('You cannot report yourself');
    }

    const duplicate = await this.r.reportModel.exists({ reporterId: reporter, targetType: dto.targetType, targetId, status: 'pending' });
    if (duplicate) throw new ConflictException('You have already reported this — it is awaiting review');

    const since = new Date(Date.now() - 3600_000);
    const recent = await this.r.reportModel.countDocuments({ reporterId: reporter, createdAt: { $gte: since } });
    if (recent >= REPORTS_PER_HOUR) throw new HttpException('You have sent many reports. Please try again later.', HttpStatus.TOO_MANY_REQUESTS);

    const note = dto.note?.trim() || null;
    const report: any = await this.r.reportModel.create({
      reporterId: reporter,
      reporterRole,
      targetType: dto.targetType,
      targetId,
      reason: dto.reason,
      details: note,
      riskLevel: dto.reason === 'prohibited_item' ? 'high' : 'low',
    });
    notifyAdminsOfReport({ id: String(report._id), targetType: dto.targetType, targetId, reason: dto.reason, details: note, reporterId: reporter, reporterRole, label });
    return { success: true, message: 'Thanks. Edudeen will review this report.', data: { reportId: String(report._id), status: 'pending' } };
  }
}
