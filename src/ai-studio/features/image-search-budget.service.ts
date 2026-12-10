/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from 'src/database/databaseservice';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { EmailService } from 'src/otp/services/email.service';
import { AiFlagsService } from '../core/ai-flags.service';

export const IMAGE_SEARCH_DEFAULT_LIMIT_USD = 2;
const SPENT_CACHE_MS = 15_000;
const SETTINGS_CACHE_MS = 10_000;

export interface ImageSearchBudgetSettings { monthlyLimitUsd: number; autoOff: boolean; autoOffMonth: string | null; autoOffAt: Date | null }

/** 'YYYY-MM' of the calendar month in UTC (Anthropic bills by calendar month). */
export function budgetMonthKey(d: Date = new Date()): string { return d.toISOString().slice(0, 7); }
export function budgetMonthStart(key: string): Date { return new Date(`${key}-01T00:00:00.000Z`); }

/** Pure: has the month's estimated spend reached the limit? */
export function isOverBudget(spentUsd: number, s: Pick<ImageSearchBudgetSettings, 'monthlyLimitUsd' | 'autoOff'>): boolean {
  return s.autoOff && s.monthlyLimitUsd > 0 && spentUsd >= s.monthlyLimitUsd;
}

/**
 * Money guard for "Search by photo". Spend = sum of the per-call cost the AI gateway already logs for feature `image_search`
 * (Mongo, this calendar month; estimate from token counts, so it can differ a little from Anthropic's invoice). When it
 * reaches the admin's monthly limit the feature switches ITSELF off (same kill switch as the admin toggle), once, and the
 * owner gets an e-mail plus a security-style entry in the Activity Log. The admin can raise the limit and turn it back on.
 */
@Injectable()
export class ImageSearchBudgetService {
  private readonly logger = new Logger(ImageSearchBudgetService.name);
  private spentCache: { at: number; month: string; usd: number; searches: number } | null = null;
  private settingsCache: { at: number; v: ImageSearchBudgetSettings } | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly flags: AiFlagsService,
    private readonly activity: ActivityLogService,
    private readonly email: EmailService,
  ) {}

  invalidate() { this.spentCache = null; this.settingsCache = null; this.flags.invalidate(); }

  async settings(): Promise<ImageSearchBudgetSettings> {
    if (this.settingsCache && Date.now() - this.settingsCache.at < SETTINGS_CACHE_MS) return this.settingsCache.v;
    let raw: any = {};
    try { raw = (await this.db.repositories.platformConfigModel.findOne({}).select('aiConfig').lean() as any)?.aiConfig?.imageSearchBudget ?? {}; } catch { /* defaults */ }
    const limit = Number(raw.monthlyLimitUsd);
    const v: ImageSearchBudgetSettings = {
      monthlyLimitUsd: Number.isFinite(limit) && limit > 0 ? limit : IMAGE_SEARCH_DEFAULT_LIMIT_USD,
      autoOff: raw.autoOff !== false,
      autoOffMonth: typeof raw.autoOffMonth === 'string' ? raw.autoOffMonth : null,
      autoOffAt: raw.autoOffAt ? new Date(raw.autoOffAt) : null,
    };
    this.settingsCache = { at: Date.now(), v };
    return v;
  }

  /** Estimated spend and number of Claude calls this month. Short memory cache so a busy minute is one query. */
  async spent(fresh = false): Promise<{ month: string; usd: number; searches: number }> {
    const month = budgetMonthKey();
    if (!fresh && this.spentCache && this.spentCache.month === month && Date.now() - this.spentCache.at < SPENT_CACHE_MS) return this.spentCache;
    let usd = 0; let searches = 0;
    try {
      const rows: any[] = await this.db.repositories.aiGenerationModel.aggregate([
        { $match: { toolType: 'image_search', isCallLog: true, createdAt: { $gte: budgetMonthStart(month) } } },
        { $group: { _id: null, usd: { $sum: '$costUsd' }, searches: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } } } },
      ]);
      usd = rows[0]?.usd ?? 0; searches = rows[0]?.searches ?? 0;
    } catch (e) { this.logger.warn(`Could not read the photo-search spend: ${(e as Error).message}`); }
    this.spentCache = { at: Date.now(), month, usd, searches };
    return this.spentCache;
  }

  /** True when the limit is reached (the caller must NOT call Claude). */
  async isOver(): Promise<boolean> {
    const [s, spent] = await Promise.all([this.settings(), this.spent()]);
    return isOverBudget(spent.usd, s);
  }

  /** Call after every real Claude call: re-reads the spend and trips the switch the first time the limit is reached. */
  async afterCall(): Promise<void> {
    try {
      this.spentCache = null;
      const [s, spent] = await Promise.all([this.settings(), this.spent(true)]);
      if (isOverBudget(spent.usd, s)) await this.trip(spent.usd, s.monthlyLimitUsd);
    } catch (e) { this.logger.warn(`Photo-search budget check failed: ${(e as Error).message}`); }
  }

  private async trip(spentUsd: number, limitUsd: number) {
    const month = budgetMonthKey();
    // The claim is the database write itself: only the caller that really flips it (not already tripped this month) notifies.
    const claimed = await this.db.repositories.platformConfigModel.findOneAndUpdate(
      { 'aiConfig.imageSearchBudget.autoOffMonth': { $ne: month } },
      { $set: { 'aiConfig.featureFlags.image_search': false, 'aiConfig.imageSearchBudget.autoOffMonth': month, 'aiConfig.imageSearchBudget.autoOffAt': new Date() } },
    );
    this.invalidate();
    if (!claimed) return;
    const description = `Search by photo was switched OFF automatically: estimated spend $${spentUsd.toFixed(4)} reached the monthly limit of $${limitUsd.toFixed(2)} (${month}).`;
    this.logger.warn(description);
    try {
      await this.activity.log({
        category: 'ai_studio', action: 'image_search_budget_reached', description,
        actorRole: 'system', actorId: 'system', isSecurityAlert: true, metadata: { month, spentUsd, limitUsd },
      } as any);
    } catch (e) { this.logger.error(`Could not write the budget alert: ${(e as Error).message}`); }
    try {
      const owners: any[] = await (this.db.repositories.adminModel as any).find({ isStaff: { $ne: true } }).select('email').lean();
      const html = `<p><b>Edudeen: Search by photo is now OFF</b></p><p>${description}</p>` +
        `<p>Buyers no longer see the camera button. To turn it on again: Admin &rarr; Platform Config &rarr; AI settings &rarr; Search by photo &mdash; raise the monthly limit and press "Turn on". ` +
        `The amount is an estimate from token counts; the exact bill is in the Anthropic console.</p>`;
      await Promise.allSettled(owners.filter((a) => a?.email).map((a) => this.email.sendMail(a.email, 'Edudeen: Search by photo switched off (budget reached)', html)));
    } catch (e) { this.logger.error(`Could not e-mail the budget alert: ${(e as Error).message}`); }
  }

  /** Everything the admin card shows. */
  async status() {
    const [s, spent, enabled] = await Promise.all([this.settings(), this.spent(true), this.flags.isEnabled('image_search')]);
    const month = spent.month;
    return {
      month, spentUsd: round4(spent.usd), searches: spent.searches,
      limitUsd: s.monthlyLimitUsd, autoOff: s.autoOff, enabled,
      percent: s.monthlyLimitUsd > 0 ? Math.min(100, Math.round((spent.usd / s.monthlyLimitUsd) * 100)) : 0,
      reached: isOverBudget(spent.usd, s),
      autoOffAt: s.autoOffMonth === month ? s.autoOffAt : null,
    };
  }

  /** Refuses to switch the feature on while the limit is still reached (it would just turn itself off again). */
  async assertCanEnable(): Promise<void> {
    const [s, spent] = await Promise.all([this.settings(), this.spent(true)]);
    if (isOverBudget(spent.usd, s)) {
      throw new BadRequestException({ success: false, message: `This month's estimated spend ($${spent.usd.toFixed(4)}) has reached the limit of $${s.monthlyLimitUsd.toFixed(2)}. Raise the monthly limit first, then turn it on.` });
    }
  }

  async update(dto: { monthlyLimitUsd?: number; autoOff?: boolean; enable?: boolean }): Promise<void> {
    const cur = await this.settings();
    const next = { monthlyLimitUsd: dto.monthlyLimitUsd ?? cur.monthlyLimitUsd, autoOff: dto.autoOff ?? cur.autoOff };
    if (dto.enable === true && isOverBudget((await this.spent(true)).usd, next)) {
      const spent = (await this.spent()).usd;
      throw new BadRequestException({ success: false, message: `This month's estimated spend ($${spent.toFixed(4)}) has reached the limit of $${next.monthlyLimitUsd.toFixed(2)}. Raise the monthly limit first, then turn it on.` });
    }
    const set: Record<string, any> = {
      'aiConfig.imageSearchBudget.monthlyLimitUsd': next.monthlyLimitUsd,
      'aiConfig.imageSearchBudget.autoOff': next.autoOff,
    };
    if (dto.enable !== undefined) set['aiConfig.featureFlags.image_search'] = dto.enable;
    const update: Record<string, any> = { $set: set };
    // A new limit (or a manual on) lets the guard trip again later this month.
    if (dto.monthlyLimitUsd !== undefined || dto.enable === true) update.$unset = { 'aiConfig.imageSearchBudget.autoOffMonth': '', 'aiConfig.imageSearchBudget.autoOffAt': '' };
    await this.db.repositories.platformConfigModel.findOneAndUpdate({}, update, { upsert: true, setDefaultsOnInsert: true });
    this.invalidate();
    // A limit set at or below what was already spent switches the feature off right away (and alerts), not on the next call.
    if (dto.enable !== false && dto.monthlyLimitUsd !== undefined) await this.afterCall();
  }
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
