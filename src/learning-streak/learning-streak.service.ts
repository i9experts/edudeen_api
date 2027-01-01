/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { LearningStreak, LearningStreakDocument } from './learning-streak.schema';
import { cleanGoal, dayKey, DAILY_GOAL_DEFAULT, DAILY_GOAL_MAX, DAILY_GOAL_MIN, staleDayKeys, summarize } from './learning-streak.util';

export type StreakActivity = 'practice' | 'lesson';

@Injectable()
export class LearningStreakService {
  private readonly logger = new Logger(LearningStreakService.name);

  constructor(@InjectModel(LearningStreak.name) private readonly model: Model<LearningStreakDocument>) {}

  /**
   * Counts one finished practice run or lesson for today. Called from other features, so it never throws:
   * a streak hiccup must not fail a learner's submit.
   */
  async record(userId: string | null | undefined, _kind: StreakActivity, now = new Date()): Promise<void> {
    if (!userId) return;
    try {
      const today = dayKey(now);
      const doc: any = await this.model
        .findOneAndUpdate({ userId: String(userId) }, { $inc: { [`days.${today}`]: 1 } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true })
        .lean();
      const s = summarize(doc?.days, doc?.dailyGoal ?? DAILY_GOAL_DEFAULT, doc?.bestStreak ?? 0, today);
      const stale = staleDayKeys(doc?.days, today);
      const update: any = {};
      if (s.best > (doc?.bestStreak ?? 0)) update.$set = { bestStreak: s.best };
      if (stale.length) update.$unset = Object.fromEntries(stale.map(k => [`days.${k}`, '']));
      if (Object.keys(update).length) await this.model.updateOne({ userId: String(userId) }, update);
    } catch (e: any) {
      this.logger.warn(`Could not record learning activity: ${e?.message ?? e}`);
    }
  }

  async get(userId: string, now = new Date()) {
    const doc: any = await this.model.findOne({ userId: String(userId) }).lean();
    const today = dayKey(now);
    return { success: true, data: summarize(doc?.days, doc?.dailyGoal ?? DAILY_GOAL_DEFAULT, doc?.bestStreak ?? 0, today) };
  }

  async setGoal(userId: string, raw: unknown, now = new Date()) {
    const goal = cleanGoal(raw);
    if (goal === null) throw new BadRequestException(`Daily goal must be a whole number from ${DAILY_GOAL_MIN} to ${DAILY_GOAL_MAX}`);
    await this.model.updateOne({ userId: String(userId) }, { $set: { dailyGoal: goal } }, { upsert: true });
    return this.get(userId, now);
  }
}
