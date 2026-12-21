/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { CareerJob } from './career.schema';
import { CAREER_LIMITS, normaliseJob, openProblems, slugifyJob } from './career.util';
import { ActivityLogService } from '../activity-log/activity-log.service';

/** Platform default for applications when a role has none of its own. */
export const careersFallbackEmail = () => (process.env.CAREERS_EMAIL || process.env.SUPPORT_EMAIL || 'sales@edudeen.com').trim();

@Injectable()
export class CareersService {
  constructor(
    @InjectModel(CareerJob.name) private readonly model: Model<CareerJob>,
    private readonly activity: ActivityLogService,
  ) {}

  private shape(j: any) {
    return {
      slug: j.slug, title: j.title, department: j.department || '', location: j.location || '', type: j.type, remote: !!j.remote,
      description: j.description || '', requirements: j.requirements || '', applyEmail: j.applyEmail || careersFallbackEmail(),
      publishedAt: j.publishedAt ?? null, updatedAt: j.updatedAt ?? null,
    };
  }

  // ── public ────────────────────────────────────────────────────────────────
  async publicList() {
    const list: any[] = await this.model.find({ status: 'open' }).sort({ sortOrder: 1, publishedAt: -1 }).lean();
    return { success: true, data: { jobs: list.map((j) => this.shape(j)), applyEmail: careersFallbackEmail() } };
  }

  async publicGet(slug: string) {
    const j: any = await this.model.findOne({ slug: slugifyJob(slug), status: 'open' }).lean();
    if (!j) throw new NotFoundException('This role is no longer open');
    return { success: true, data: this.shape(j) };
  }

  /** For the crawler HTML. */
  async openForSeo() {
    const list: any[] = await this.model.find({ status: 'open' }).sort({ sortOrder: 1, publishedAt: -1 }).select('slug title location type').lean();
    return list.map((j) => ({ slug: String(j.slug), title: String(j.title), location: String(j.location || ''), type: String(j.type) }));
  }

  // ── admin ─────────────────────────────────────────────────────────────────
  async adminList() {
    const list: any[] = await this.model.find({}).sort({ status: -1, sortOrder: 1, createdAt: -1 }).lean();
    return { success: true, data: { jobs: list.map((j) => ({ ...j, _id: String(j._id) })), fallbackEmail: careersFallbackEmail() } };
  }

  private async load(id: string) {
    if (!isValidObjectId(id)) throw new BadRequestException('Invalid job id');
    const j: any = await this.model.findById(id).lean();
    if (!j) throw new NotFoundException('Role not found');
    return j;
  }

  private async log(adminId: string, action: string, jobId: string, title: string) {
    await this.activity.log({ actorId: adminId, actorRole: 'admin', category: 'settings', action, description: `${action.replace('career_', 'Career role ')}: ${title}`, targetType: 'career_job', targetId: jobId } as any);
  }

  async create(adminId: string, body: Record<string, unknown>) {
    const data = normaliseJob(body ?? {});
    if (!data.title) throw new BadRequestException('Give the role a title');
    const slug = data.slug || slugifyJob(data.title);
    if (!slug) throw new BadRequestException('Give the role a web address');
    if (await this.model.exists({ slug })) throw new ConflictException('Another role already uses this web address');
    const count = await this.model.countDocuments({});
    const doc = await this.model.create({ ...data, slug, status: 'closed', sortOrder: count });
    await this.log(adminId, 'career_created', String(doc._id), doc.title);
    return { success: true, data: { ...doc.toObject(), _id: String(doc._id) } };
  }

  async update(adminId: string, id: string, body: Record<string, unknown>) {
    const j = await this.load(id);
    const data = normaliseJob({ ...(body ?? {}), status: undefined });
    if (data.slug !== undefined && data.slug !== j.slug) {
      if (j.status === 'open') throw new BadRequestException('Close the role before changing its web address (published links would break)');
      if (await this.model.exists({ slug: data.slug, _id: { $ne: j._id } })) throw new ConflictException('Another role already uses this web address');
    }
    if (j.status === 'open') {
      const merged = { ...j, ...data };
      const problems = openProblems(merged, careersFallbackEmail());
      if (problems.length) throw new BadRequestException(`An open role must stay complete: ${problems[0]}`);
    }
    const doc: any = await this.model.findByIdAndUpdate(j._id, { $set: data }, { new: true }).lean();
    await this.log(adminId, 'career_updated', id, doc.title);
    return { success: true, data: { ...doc, _id: String(doc._id) } };
  }

  async setStatus(adminId: string, id: string, status: 'open' | 'closed') {
    const j = await this.load(id);
    if (status === 'open') {
      const problems = openProblems(j, careersFallbackEmail());
      if (problems.length) throw new BadRequestException(`Not ready to open: ${problems.join('; ')}`);
      const openCount = await this.model.countDocuments({ status: 'open', _id: { $ne: j._id } });
      if (openCount >= CAREER_LIMITS.maxOpen) throw new BadRequestException(`You can have at most ${CAREER_LIMITS.maxOpen} open roles`);
    }
    const doc: any = await this.model.findByIdAndUpdate(j._id, { $set: { status, ...(status === 'open' && !j.publishedAt ? { publishedAt: new Date() } : {}) } }, { new: true }).lean();
    await this.log(adminId, status === 'open' ? 'career_opened' : 'career_closed', id, doc.title);
    return { success: true, data: { ...doc, _id: String(doc._id) } };
  }

  async remove(adminId: string, id: string) {
    const j = await this.load(id);
    if (j.status === 'open') throw new BadRequestException('Close the role before deleting it');
    await this.model.deleteOne({ _id: j._id });
    await this.log(adminId, 'career_deleted', id, j.title);
    return { success: true, data: { deleted: true } };
  }
}
