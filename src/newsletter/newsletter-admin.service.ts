/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { NewsletterSubscriber, NewsletterSubscriberDocument } from './schemas/newsletter-subscriber.schema';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { EXPORT_ROW_CAP, toExportCsv } from '../common/csv-export.util';
import { escapeRegex, parseDateParam, plainString, searchTerm } from '../common/query-safety.util';

export interface NewsletterAdminActor { id?: string; name?: string | null }

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : '');

/** Admin view of the newsletter list: filters, counts and a CSV export (audited, capped, formula-safe). */
@Injectable()
export class NewsletterAdminService {
  constructor(
    @InjectModel(NewsletterSubscriber.name) private readonly model: Model<NewsletterSubscriberDocument>,
    private readonly activityLog: ActivityLogService,
  ) {}

  /** status: active | unsubscribed | all (anything else = all). source: free text up to 30 chars. */
  buildFilter(query: any) {
    const filter: Record<string, any> = {};
    const status = plainString(query?.status);
    if (status === 'active') filter.isActive = true;
    else if (status === 'unsubscribed') filter.isActive = false;
    const source = plainString(query?.source);
    if (source) filter.source = source.slice(0, 30);
    const term = searchTerm(query?.search);
    if (term) filter.email = { $regex: escapeRegex(term), $options: 'i' };
    const from = parseDateParam(query?.from, 'from');
    const to = parseDateParam(query?.to, 'to');
    if (from || to) {
      const range: Record<string, Date> = {};
      if (from) range.$gte = from;
      if (to) { const t = new Date(to); t.setHours(23, 59, 59, 999); range.$lte = t; }
      filter.createdAt = range;
    }
    return filter;
  }

  async list(query: any) {
    const page = Math.max(1, parseInt(String(query?.page ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(query?.limit ?? '25'), 10) || 25));
    const filter = this.buildFilter(query);
    const [rows, total, active, unsubscribed, sources] = await Promise.all([
      this.model.find(filter, { email: 1, isActive: 1, source: 1, createdAt: 1, unsubscribedAt: 1 }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
      this.model.countDocuments({ isActive: true }),
      this.model.countDocuments({ isActive: false }),
      this.model.distinct('source'),
    ]);
    return {
      success: true,
      data: {
        items: rows.map((r: any) => ({ id: String(r._id), email: r.email, isActive: !!r.isActive, source: r.source ?? 'footer', subscribedAt: r.createdAt ?? null, unsubscribedAt: r.unsubscribedAt ?? null })),
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
        stats: { total: active + unsubscribed, active, unsubscribed },
        sources: (sources as string[]).filter(Boolean).sort(),
      },
    };
  }

  async exportCsv(query: any, actor?: NewsletterAdminActor): Promise<string> {
    const rows: any[] = await this.model.find(this.buildFilter(query), { email: 1, isActive: 1, source: 1, createdAt: 1, unsubscribedAt: 1 }).sort({ createdAt: -1, _id: -1 }).limit(EXPORT_ROW_CAP + 1).lean();
    const out = toExportCsv(
      ['Email', 'Status', 'Source', 'Subscribed', 'Unsubscribed'],
      rows.map((r) => [r.email, r.isActive ? 'active' : 'unsubscribed', r.source ?? '', iso(r.createdAt), iso(r.unsubscribedAt)]),
      { label: 'subscribers' },
    );
    // Awaited, like every other admin export: no audit entry = no file.
    const logged = await this.activityLog.logExport({ kind: 'newsletter subscribers', rowCount: out.rowCount, truncated: out.truncated, filters: query, actor: { id: actor?.id, name: actor?.name, role: 'admin' } });
    if (!logged) throw new Error('Export refused: the audit entry could not be saved');
    return out.csv;
  }
}
