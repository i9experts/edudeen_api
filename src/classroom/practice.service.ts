/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { LearningStreakService } from '../learning-streak/learning-streak.service';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { paidSeatFilter } from './course.util';
import { PracticeAttempt, PracticeAttemptDocument } from './schemas/practice-attempt.schema';
import { accessibleQuestions, PracticeConfig, PRACTICE_LIMITS, publicPractice, scorePractice } from './practice.util';

export type PracticeAccess = 'full' | 'preview' | 'none';

@Injectable()
export class PracticeService {
  constructor(
    @InjectModel(PracticeAttempt.name) private readonly attemptModel: Model<PracticeAttemptDocument>,
    private readonly databaseService: DatabaseService,
    @Optional() private readonly streak?: LearningStreakService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  /**
   * The product, with its practice. Live products are open for a preview; a product the seller later deleted or
   * deactivated is only found for its owners (like courses). Admin takedowns, test products and products without
   * practice are 404.
   */
  private async load(idOrSlug: string) {
    if (typeof idOrSlug !== 'string' || !idOrSlug || idOrSlug.length > 200) throw new NotFoundException('Practice not found');
    let product: any = await this.r.productModel.findOne({ slug: idOrSlug, isTest: { $ne: true } }).sort({ isDelete: 1 }).lean();
    if (!product && isValidObjectId(idOrSlug)) product = await this.r.productModel.findOne({ _id: idOrSlug, isTest: { $ne: true } }).lean();
    const qs = product?.practice?.questions;
    if (!product || product.removedByAdmin || !Array.isArray(qs) || qs.length === 0) throw new NotFoundException('Practice not found');
    return product;
  }

  /** True when this user has a paid (or free-claimed: those orders are isPaid too), non-refunded order line for the product. */
  private async owns(userId: string, productId: string) {
    const order = await this.r.orderModel.findOne({ ...paidSeatFilter(productId), userId }).select('_id').lean();
    return !!order;
  }

  private async accessFor(product: any, userId: string | null): Promise<{ access: PracticeAccess; isSeller: boolean }> {
    const isSeller = !!userId && String(product.sellerId) === String(userId);
    if (isSeller) return { access: 'full', isSeller: true };
    if (userId && await this.owns(String(userId), String(product._id))) return { access: 'full', isSeller: false };
    const live = !product.isDelete && product.status === 'active';
    if (!live) throw new NotFoundException('Practice not found');
    const preview = accessibleQuestions(product.practice as PracticeConfig, false).length;
    return { access: preview > 0 ? 'preview' : 'none', isSeller: false };
  }

  async get(idOrSlug: string, userId: string | null) {
    const product = await this.load(idOrSlug);
    const { access, isSeller } = await this.accessFor(product, userId);
    const practice = product.practice as PracticeConfig;
    let bestPercent: number | null = null;
    let attempts = 0;
    if (access === 'full' && !isSeller && userId) {
      const rows: any[] = await this.attemptModel.aggregate([
        { $match: { userId: String(userId), productId: String(product._id) } },
        { $group: { _id: null, best: { $max: '$percent' }, attempts: { $sum: 1 } } },
      ]);
      if (rows[0]) { bestPercent = rows[0].best ?? null; attempts = rows[0].attempts ?? 0; }
    }
    return {
      success: true,
      data: {
        productId: String(product._id),
        name: product.name,
        access,
        total: practice.questions.length,
        previewCount: Math.min(practice.questions.length, Math.max(0, Number(practice.previewCount ?? PRACTICE_LIMITS.defaultPreview))),
        questions: access === 'none' ? [] : publicPractice(practice, { full: access === 'full' }),
        bestPercent,
        attempts,
      },
    };
  }

  async submit(idOrSlug: string, userId: string | null, rawAnswers: unknown) {
    const product = await this.load(idOrSlug);
    const { access, isSeller } = await this.accessFor(product, userId);
    const questions = access === 'none' ? [] : accessibleQuestions(product.practice as PracticeConfig, access === 'full');
    // Only plain id -> number|string pairs; long text is cut (a short answer is at most 100 characters anyway).
    const answers: Record<string, number | string | string[]> = {};
    if (rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)) {
      for (const [k, v] of Object.entries(rawAnswers as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) answers[k] = v;
        else if (typeof v === 'string') answers[k] = v.slice(0, PRACTICE_LIMITS.answerInput);
        // Matching / ordering answers: a short list of texts (one per row, in the learner's order).
        else if (Array.isArray(v) && v.length <= PRACTICE_LIMITS.maxPairs && v.every((x) => typeof x === 'string')) {
          answers[k] = (v as string[]).map((x) => x.slice(0, PRACTICE_LIMITS.answerInput));
        }
      }
    }
    const scored = scorePractice(questions, answers);
    let saved = false;
    // Only a buyer who owns it keeps a record; previews and the seller trying their own questions are not saved.
    if (access === 'full' && !isSeller && userId && scored.total > 0) {
      try {
        await this.attemptModel.create({ userId: String(userId), productId: String(product._id), percent: scored.percent, correct: scored.correct, total: scored.total, mode: 'full' });
        saved = true;
      } catch { saved = false; }
      if (saved) await this.streak?.record(String(userId), 'practice');
    }
    return { success: true, data: { correct: scored.correct, total: scored.total, percent: scored.percent, results: scored.results, access, saved } };
  }
}
