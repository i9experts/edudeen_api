/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from 'src/database/databaseservice';
import { RedisService } from '../../redis/redis.service';
import { paidSeatFilter } from '../../classroom/course.util';
import { AI_UNAVAILABLE, AiService } from '../core/ai.service';
import { RedisBackedLimiter } from '../core/rate-limiter';
import { sanitizeHistory } from './assistant.service';
import { buildStudyContext, STUDY_QUICK_PROMPTS, studySystemPrompt } from './study-buddy.util';

/** Messages one learner may send per day (the per-minute limit is on the controller). */
export const STUDY_DAILY_LIMIT = 60;

@Injectable()
export class StudyBuddyService {
  private readonly daily: RedisBackedLimiter;

  constructor(private readonly db: DatabaseService, private readonly ai: AiService, @Optional() redis?: RedisService) {
    this.daily = new RedisBackedLimiter(STUDY_DAILY_LIMIT, 24 * 60 * 60 * 1000, redis ?? null, undefined, 'ai:study:');
  }

  private get r() { return this.db.repositories; }

  private async findProduct(idOrSlug: string) {
    if (typeof idOrSlug !== 'string' || !idOrSlug || idOrSlug.length > 200) throw new NotFoundException('Resource not found');
    let p: any = await this.r.productModel.findOne({ slug: idOrSlug, isTest: { $ne: true } }).sort({ isDelete: 1 }).lean();
    if (!p && isValidObjectId(idOrSlug)) p = await this.r.productModel.findOne({ _id: idOrSlug, isTest: { $ne: true } }).lean();
    if (!p || p.removedByAdmin) throw new NotFoundException('Resource not found');
    return p;
  }

  /** The buyer owns it (paid or claimed, not refunded), or this is the seller trying their own resource. */
  private async assertOwns(userId: string, product: any) {
    if (String(product.sellerId) === String(userId)) return;
    const order = await this.r.orderModel.findOne({ ...paidSeatFilter(String(product._id)), userId }).select('_id').lean();
    if (!order) throw new ForbiddenException('The Study Buddy is available once you have bought this resource.');
  }

  /** Quick prompts for the app (fixed list). */
  quickPrompts() { return { success: true, data: { prompts: [...STUDY_QUICK_PROMPTS] } }; }

  async chat(userId: string, idOrSlug: string, rawMessages: unknown) {
    const messages = sanitizeHistory(rawMessages);
    if (!messages.length || messages[messages.length - 1].role !== 'user') throw new BadRequestException('Send at least one user message.');
    const product = await this.findProduct(idOrSlug);
    await this.assertOwns(userId, product);
    // Switched off by the team: say so before the learner's daily quota is touched.
    if (!(await this.ai.isFeatureOn('study_buddy'))) {
      throw new HttpException({ success: false, errorCode: AI_UNAVAILABLE, message: 'The Study Buddy is not available right now. Please try again later.' }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (!(await this.daily.tryConsume(String(userId)))) {
      throw new HttpException({ success: false, errorCode: 'STUDY_DAILY_LIMIT', message: 'You have reached today\'s Study Buddy limit. Please come back tomorrow.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const course = product.deliveryFormat === 'course' || product.digital?.deliveryFormat === 'course'
      ? await this.r.courseModel.findOne({ productId: String(product._id) }).select('sections').lean()
      : null;
    const out = await this.ai.generate({
      feature: 'study_buddy', tier: 'fast', userId, maxTokens: 600,
      system: studySystemPrompt(buildStudyContext(product, course)),
      messages,
    });
    return { success: true, data: { reply: out.text.trim() } };
  }
}
