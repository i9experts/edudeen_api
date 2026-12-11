import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { DatabaseService } from 'src/database/databaseservice';
import { ActivityLogService } from 'src/activity-log/activity-log.service';
import { AddReviewDto } from './dto/add-review.dto';
import { EditReviewDto } from './dto/edit-review.dto';
import { SellerReplyDto } from './dto/seller-reply.dto';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NOTIFICATION_TYPES } from 'src/notifications/notification.types';

import { clampInt } from 'src/common/query-safety.util';
import { recalcProductRating, recalcStoreRating } from './rating-aggregate.util';
import { checkVerifiedPurchase } from './verified-purchase.util';
import { canEditReply } from './review-request.util';
import { customersSay, starPercentages } from './review-insights.util';
import { cleanImageUrls, cleanVideoUrl } from 'src/common/media-url.util';
const DELIVERED_ITEM_STATUSES = ['delivered', 'completed'];
/** Max photos on one review (one short video on top of this). */
export const REVIEW_MAX_PHOTOS = 4;

@Injectable()
export class RatingService {
  constructor(
    private databaseService: DatabaseService,
    private loyaltyService: LoyaltyService,
    @Optional() private activityLogService?: ActivityLogService,
    @Optional() private notificationsService?: NotificationsService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  // Admins can moderate any store's reviews; sellers only their own.
  private async verifyStoreAccess(
    storeId: string,
    userId: string,
    role: string,
  ) {
    const { storeModel } = this.r;
    const filter: any = { _id: storeId, isDelete: false };
    if (role !== 'admin') filter.sellerId = userId;

    const store = await storeModel.findOne(filter);
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    return store;
  }

  private async findReviewOrThrow(reviewId: string) {
    const { ratingModel } = this.r;
    const review = await ratingModel.findOne({
      _id: reviewId,
      isDelete: false,
    });
    if (!review) throw new NotFoundException('Review not found');
    return review;
  }

  // Recomputes from scratch instead of incrementing — avoids drift after
  // edits/deletes and keeps Product.averageRating/ratingSum always correct.
  // (Shared with AdminModerationService via rating-aggregate.util.)
  private async recalcProductRating(productId: string) {
    await recalcProductRating(this.r, productId);
  }

  // Same recompute-from-scratch approach as recalcProductRating, but scoped
  // to Rating.storeId (denormalized from Product.storeId at review-create
  // time) so Store.averageRating/reviewCount stay correct across stores that
  // sell many products.
  private async recalcStoreRating(storeId: string | null | undefined) {
    await recalcStoreRating(this.r, storeId);
  }

  // A review is a "Verified Purchase" if the reviewer has a non-deleted order
  // containing this product (and variant, if given) with an item that was
  // actually delivered/completed — not just placed.
  // The rule lives in verified-purchase.util.ts so the UI's `canReview` flags use exactly the same code.
  private checkVerifiedPurchase(
    userId: string,
    productId: string,
    productVariantId: string | null,
    orderId?: string | null,
  ) {
    return checkVerifiedPurchase(this.r.orderModel, userId, productId, productVariantId, orderId);
  }

  // ── BUYER: WRITE ──────────────────────────────────────────────────────────

  async addReview(userId: string, dto: AddReviewDto) {
    const {
      productId,
      productVariantId,
      orderId,
      rating,
      comment,
      isAnonymous,
      media,
    } = dto;

    const { productModel, ratingModel } = this.r;

    const product = await productModel.findOne({
      _id: productId,
      isDelete: false,
    });
    if (!product) throw new BadRequestException('Product not found');

    const existing = await ratingModel.findOne({
      userId,
      productId,
      isDelete: false,
    });

    if (existing) {
      if (
        rating !== undefined ||
        media !== undefined ||
        dto.video !== undefined ||
        isAnonymous !== undefined
      ) {
        throw new BadRequestException(
          'Rating, media and isAnonymous can only be set once — use edit instead',
        );
      }
      if (!comment)
        throw new BadRequestException(
          'Only comment can be added to an existing review',
        );

      await ratingModel.findByIdAndUpdate(existing._id, {
        $push: { comments: { text: comment, createdAt: new Date() } },
      });

      return {
        success: true,
        message: 'Comment added',
        data: await ratingModel.findById(existing._id).lean(),
      };
    }

    const isVerifiedPurchase = await this.checkVerifiedPurchase(
      userId,
      productId,
      productVariantId ?? null,
      orderId,
    );

    // Education marketplaces (e.g. TPT) only accept reviews from buyers —
    // otherwise any account can review-bomb a competitor's resource, since
    // every rating counts toward Product.averageRating.
    if (!isVerifiedPurchase) {
      throw new ForbiddenException('Only customers who purchased this product can review it');
    }

    // Only images/videos uploaded through Edudeen are accepted (400 otherwise).
    const cleanMedia = cleanImageUrls(media, REVIEW_MAX_PHOTOS);
    const cleanVideo = cleanVideoUrl(dto.video) ?? null;

    const reviewData: any = {
      userId,
      productId,
      storeId: product.storeId || null,
      productVariantId: productVariantId || null,
      orderId: orderId || null,
      rating: rating ?? null,
      media: cleanMedia,
      video: cleanVideo,
      isAnonymous: isAnonymous ?? false,
      isVerifiedPurchase,
      usedFor: dto.usedFor ?? null,
      comments: [],
    };

    if (comment) {
      reviewData.comments.push({ text: comment, createdAt: new Date() });
    }

    const review = await ratingModel.create(reviewData);

    if (rating) {
      await this.recalcProductRating(productId);
      await this.recalcStoreRating(product.storeId);
    }

    if (isVerifiedPurchase && rating && product.storeId) {
      this.loyaltyService
        .awardReviewPoints(product.storeId, userId)
        .catch(() => {});
    }

    // Tell the store owner about the new review (best effort).
    if (product.storeId && this.notificationsService) {
      void this.r.storeModel
        .findById(product.storeId)
        .select('sellerId')
        .lean()
        .then((store: any) => {
          if (!store?.sellerId) return;
          return this.notificationsService!.notify({
            recipientId: String(store.sellerId),
            recipientRole: 'seller',
            type: NOTIFICATION_TYPES.REVIEW_RECEIVED,
            title: rating ? `New ${rating}-star review` : 'New review comment',
            body: `A buyer reviewed "${String((product as any).title ?? (product as any).name ?? 'your product').slice(0, 80)}"${comment ? `: ${String(comment).slice(0, 120)}` : '.'}`,
            data: { productId, storeId: String(product.storeId), link: `/store/${product.storeId}/reviews` },
          });
        })
        .catch(() => {});
    }

    return { success: true, message: 'Review added', data: review };
  }

  async editReview(userId: string, reviewId: string, dto: EditReviewDto) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    if (review.userId !== userId)
      throw new ForbiddenException('You can only edit your own review');

    const update: any = {};
    if (dto.rating !== undefined) update.rating = dto.rating;
    if (dto.media !== undefined) update.media = cleanImageUrls(dto.media, REVIEW_MAX_PHOTOS);
    const editVideo = cleanVideoUrl(dto.video);
    if (editVideo !== undefined) update.video = editVideo;
    if (dto.usedFor !== undefined) update.usedFor = dto.usedFor;

    if (dto.comment !== undefined) {
      if (review.comments.length > 0) {
        update['comments.0.text'] = dto.comment;
        update['comments.0.createdAt'] = review.comments[0].createdAt;
      } else {
        update.comments = [{ text: dto.comment, createdAt: new Date() }];
      }
    }

    if (Object.keys(update).length === 0)
      throw new BadRequestException('Nothing to update');

    await ratingModel.findByIdAndUpdate(reviewId, { $set: update });

    if (dto.rating !== undefined) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    return {
      success: true,
      message: 'Review updated',
      data: await ratingModel.findById(reviewId).lean(),
    };
  }

  async deleteReview(userId: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    if (review.userId !== userId)
      throw new ForbiddenException('You can only delete your own review');

    await ratingModel.findByIdAndUpdate(reviewId, { isDelete: true });

    if (review.rating) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    return { success: true, message: 'Review deleted' };
  }

  async getMyReviewedProductIds(userId: string) {
    const ids = await this.r.ratingModel.distinct('productId', { userId, isDelete: false });
    return { success: true, message: 'Reviewed products fetched', data: { productIds: ids.map(String) } };
  }

  async getMyReviews(userId: string, query: any) {
    const { ratingModel, productModel } = this.r;

    const page = clampInt(query.page, 1, 1, 100000);
    const limit = clampInt(query?.limit, 10, 1, 100); // rows per page: 25 / 50 / 100 in the buyer account
    const skip = (page - 1) * limit;

    const filter = { userId, isDelete: false };
    const total = await ratingModel.countDocuments(filter);
    const reviews = await ratingModel
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        const product = await productModel
          .findById(r.productId)
          .select('name images imageFit')
          .lean();
        return {
          reviewId: r._id,
          product: product
            ? {
                productId: product._id,
                name: (product as any).name,
                image: (product as any).images?.[0] ?? null,
              }
            : null,
          rating: r.rating,
          comments: r.comments,
          media: r.media,
          video: r.video ?? null,
          // Additive (app backend gap #7): the "Used for" answer and the review photos (same URLs as `media`).
          usedFor: r.usedFor ?? null,
          photos: Array.isArray(r.media) ? r.media : [],
          isVerifiedPurchase: r.isVerifiedPurchase,
          sellerReply: r.sellerReply || null,
          createdAt: r.createdAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        reviews: list,
      },
    };
  }

  // ── PUBLIC / BUYER-FACING: READ ───────────────────────────────────────────

  async getProductReviews(
    productId: string,
    query: any,
    viewerId: string | null = null,
  ) {
    const { ratingModel, userModel } = this.r;

    const page = clampInt(query.page, 1, 1, 100000);
    const limit = clampInt(query.limit, 10, 1, 100);
    const skip = (page - 1) * limit;

    const filter: any = { productId, isDelete: false };
    if (query.rating) filter.rating = parseInt(query.rating);
    // Flagged reviews are hidden from the public list; the writer still sees their own.
    filter.$and = [{ $or: [{ isFlagged: { $ne: true } }, ...(viewerId ? [{ userId: viewerId }] : [])] }];
    if (query.hasMedia === 'true') {
      filter.$and.push({ $or: [{ media: { $exists: true, $ne: [] } }, { 'video.url': { $exists: true, $ne: null } }] });
    }
    if (query.verifiedOnly === 'true') filter.isVerifiedPurchase = true;

    const sortMap: Record<string, any> = {
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      highest_rating: { rating: -1, createdAt: -1 },
      lowest_rating: { rating: 1, createdAt: -1 },
      most_helpful: { createdAt: -1 }, // re-sorted in-memory below (array length isn't sortable in Mongo without a stored count)
    };
    const sort = sortMap[query.sort] ?? sortMap.newest;

    const total = await ratingModel.countDocuments(filter);
    let reviews = await ratingModel
      .find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean();
    if (query.sort === 'most_helpful') {
      reviews = reviews.sort(
        (a: any, b: any) =>
          (b.helpfulUserIds?.length ?? 0) - (a.helpfulUserIds?.length ?? 0),
      );
    }

    const allForStats = await ratingModel
      .find({ productId, isDelete: false, rating: { $ne: null } })
      .select('rating comments')
      .lean();
    const ratingBreakdown: Record<string, number> = {
      '5': 0,
      '4': 0,
      '3': 0,
      '2': 0,
      '1': 0,
    };
    let sum = 0;
    for (const r of allForStats) {
      ratingBreakdown[String(r.rating)] =
        (ratingBreakdown[String(r.rating)] || 0) + 1;
      sum += r.rating as number;
    }
    const averageRating =
      allForStats.length > 0
        ? parseFloat((sum / allForStats.length).toFixed(2))
        : 0;

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        const isOwn = !!viewerId && r.userId === viewerId;
        const user =
          r.isAnonymous && !isOwn
            ? null
            : await userModel.findById(r.userId).select('name').lean();
        return {
          reviewId: r._id,
          customerName: isOwn
            ? 'You'
            : r.isAnonymous
              ? 'Anonymous'
              : (user as any)?.name || 'Unknown',
          isOwn,
          rating: r.rating,
          comments: r.comments,
          media: r.media,
          video: r.video ?? null,
          isVerifiedPurchase: r.isVerifiedPurchase,
          usedFor: r.usedFor ?? null,
          sellerReply: r.sellerReply || null,
          helpfulCount: r.helpfulUserIds?.length ?? 0,
          helpfulByMe:
            !!viewerId && (r.helpfulUserIds ?? []).includes(viewerId),
          createdAt: r.createdAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        stats: {
          averageRating,
          totalReviews: allForStats.length,
          ratingBreakdown,
          ratingPercentages: starPercentages(ratingBreakdown),
          customersSay: customersSay(allForStats.map((r: any) => r.comments), allForStats.length),
        },
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        reviews: list,
      },
    };
  }

  /**
   * Public, privacy-safe read of a store's best recent reviews — used as the
   * storefront Testimonials fallback when the seller hasn't written any
   * quotes. Only rated reviews (>= minRating) that carry a written comment,
   * never flagged ones; reviewer shown by first name (or "Anonymous").
   */
  async getPublicStoreReviews(storeId: string, query: any) {
    const { ratingModel, userModel, storeModel } = this.r;
    if (!storeId) throw new BadRequestException('storeId is required');
    const store = await storeModel
      .findOne({ _id: storeId, isDelete: false })
      .select('_id')
      .lean()
      .catch(() => null);
    if (!store) throw new NotFoundException('Store not found');

    const limit = clampInt(query.limit, 6, 1, 12);
    const minRating = clampInt(query.minRating, 4, 1, 5);

    const reviews = await ratingModel
      .find({
        storeId,
        isDelete: false,
        isFlagged: { $ne: true },
        rating: { $gte: minRating },
        'comments.0.text': { $exists: true, $ne: '' },
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        const user = r.isAnonymous
          ? null
          : await userModel.findById(r.userId).select('name profileImage').lean();
        const fullName = ((user as any)?.name || '').trim();
        return {
          reviewId: r._id,
          customerName: r.isAnonymous
            ? 'Anonymous'
            : fullName.split(/\s+/)[0] || 'Customer',
          avatarUrl: r.isAnonymous ? null : (user as any)?.profileImage || null,
          rating: r.rating,
          comment: r.comments?.[0]?.text ?? '',
          isVerifiedPurchase: !!r.isVerifiedPurchase,
          createdAt: r.createdAt,
        };
      }),
    );

    return { success: true, data: { reviews: list } };
  }

  /**
   * Public, READ-ONLY, paginated list of a store's latest buyer reviews (store page "Reviews" tab).
   * Unlike the testimonials fallback above it is NOT filtered by stars (that would hide bad reviews) and
   * comment text is optional; flagged and deleted reviews never show. Reviewer = first name or "Anonymous".
   */
  async getStoreReviewsPage(storeId: string, query: any) {
    const { ratingModel, userModel, storeModel, productModel } = this.r as any;
    if (!storeId || !/^[a-f\d]{24}$/i.test(storeId)) throw new BadRequestException('Invalid storeId');
    const store = await storeModel.findOne({ _id: storeId, isDelete: false }).select('_id averageRating reviewCount').lean().catch(() => null);
    if (!store) throw new NotFoundException('Store not found');

    const limit = clampInt(query.limit, 10, 1, 30);
    const page = clampInt(query.page, 1, 1, 10_000);
    const filter = { storeId, isDelete: false, isFlagged: { $ne: true }, rating: { $ne: null } };

    const [total, reviews] = await Promise.all([
      ratingModel.countDocuments(filter),
      ratingModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ]);

    const userIds = [...new Set(reviews.filter((r: any) => !r.isAnonymous).map((r: any) => r.userId))];
    const productIds = [...new Set(reviews.map((r: any) => r.productId).filter(Boolean))];
    const [users, products] = await Promise.all([
      userIds.length ? userModel.find({ _id: { $in: userIds } }).select('name').lean() : [],
      productIds.length ? productModel.find({ _id: { $in: productIds } }).select('title slug').lean() : [],
    ]);
    const nameById = new Map<string, string>(users.map((u: any) => [String(u._id), String(u.name ?? '').trim()]));
    const productById = new Map<string, any>(products.map((p: any) => [String(p._id), p]));

    return {
      success: true,
      data: {
        stats: { averageRating: store.averageRating ?? 0, totalReviews: store.reviewCount ?? total },
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        reviews: reviews.map((r: any) => {
          const p = productById.get(String(r.productId));
          return {
            reviewId: r._id,
            customerName: r.isAnonymous ? 'Anonymous' : (nameById.get(String(r.userId)) ?? '').split(/\s+/)[0] || 'Customer',
            rating: r.rating,
            comment: r.comments?.[0]?.text ?? '',
            isVerifiedPurchase: !!r.isVerifiedPurchase,
            usedFor: r.usedFor ?? null,
            sellerReply: r.sellerReply?.text ? { text: r.sellerReply.text } : null,
            product: p ? { title: p.title, slug: p.slug ?? null } : null,
            createdAt: r.createdAt,
          };
        }),
      },
    };
  }

  /** Toggle the caller's "helpful" vote on a review — idempotent, no self-vote block (own-review voting is harmless). */
  async toggleHelpful(userId: string, reviewId: string) {
    const { ratingModel } = this.r;
    const review = await this.findReviewOrThrow(reviewId);

    const alreadyVoted = (review.helpfulUserIds ?? []).includes(userId);
    await ratingModel.findByIdAndUpdate(
      reviewId,
      alreadyVoted
        ? { $pull: { helpfulUserIds: userId } }
        : { $addToSet: { helpfulUserIds: userId } },
    );

    const updated = await ratingModel
      .findById(reviewId)
      .select('helpfulUserIds')
      .lean();
    return {
      success: true,
      message: alreadyVoted ? 'Removed helpful vote' : 'Marked as helpful',
      data: {
        helpfulCount: (updated as any)?.helpfulUserIds?.length ?? 0,
        helpfulByMe: !alreadyVoted,
      },
    };
  }

  // ── SELLER / ADMIN: MANAGE ────────────────────────────────────────────────

  async getStoreReviews(
    sellerId: string,
    role: string,
    storeId: string,
    query: any,
  ) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const { ratingModel, userModel } = this.r;
    await this.verifyStoreAccess(storeId, sellerId, role);

    const page = clampInt(query.page, 1, 1, 100000);
    const limit = clampInt(query?.limit, 10, 1, 100); // rows per page: 25 / 50 / 100 in the seller dashboard
    const skip = (page - 1) * limit;

    const filter: any = { storeId, isDelete: false };
    if (query.rating && query.rating !== 'all')
      filter.rating = parseInt(query.rating);
    if (query.productId && query.productId !== 'all')
      filter.productId = query.productId;
    // ?status=replied|unreplied|flagged|reported — the dashboard's reply/report chips.
    const reportedClause = { $or: [{ isFlagged: true }, { 'sellerReport.status': { $in: ['pending', 'rejected'] } }] };
    // `scope` = store + product + keyword; chip counts are computed inside it so they always match the list.
    const scope: any = { storeId, isDelete: false };
    if (filter.productId) scope.productId = filter.productId;
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 60) : '';
    if (q) scope['comments.text'] = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    Object.assign(filter, scope);
    if (query.status === 'replied') filter.sellerReply = { $ne: null };
    else if (query.status === 'unreplied') filter.sellerReply = null;
    else if (query.status === 'flagged') filter.isFlagged = true;
    else if (query.status === 'reported') Object.assign(filter, reportedClause);

    const sortKey: Record<string, any> = {
      oldest: { createdAt: 1, _id: 1 },
      lowest: { rating: 1, createdAt: -1 },
      highest: { rating: -1, createdAt: -1 },
    };
    const sort = sortKey[String(query.sort)] ?? { createdAt: -1, _id: -1 };

    const [totalReviews, countAgg] = await Promise.all([
      ratingModel.countDocuments(filter),
      ratingModel.aggregate([
        { $match: scope },
        { $group: {
          _id: null,
          all: { $sum: 1 },
          replied: { $sum: { $cond: [{ $ne: ['$sellerReply', null] }, 1, 0] } },
          reported: { $sum: { $cond: [{ $or: [{ $eq: ['$isFlagged', true] }, { $in: ['$sellerReport.status', ['pending', 'rejected']] }] }, 1, 0] } },
          r5: { $sum: { $cond: [{ $eq: ['$rating', 5] }, 1, 0] } },
          r4: { $sum: { $cond: [{ $eq: ['$rating', 4] }, 1, 0] } },
          r3: { $sum: { $cond: [{ $eq: ['$rating', 3] }, 1, 0] } },
          r2: { $sum: { $cond: [{ $eq: ['$rating', 2] }, 1, 0] } },
          r1: { $sum: { $cond: [{ $eq: ['$rating', 1] }, 1, 0] } },
        } },
      ]),
    ]);
    const totalPages = Math.ceil(totalReviews / limit);
    const C = countAgg[0] ?? { all: 0, replied: 0, reported: 0, r1: 0, r2: 0, r3: 0, r4: 0, r5: 0 };
    const counts = {
      all: C.all, replied: C.replied, needsReply: C.all - C.replied, reported: C.reported,
      byRating: { '5': C.r5, '4': C.r4, '3': C.r3, '2': C.r2, '1': C.r1 },
    };

    const reviews = await ratingModel
      .find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean();
    const prodIds = [...new Set(reviews.map((x: any) => String(x.productId)))].filter(id => /^[a-f\d]{24}$/i.test(id));
    const prodRows: any[] = prodIds.length ? await this.r.productModel.find({ _id: { $in: prodIds } }).select('name').lean() : [];
    const prodName = new Map(prodRows.map(p => [String(p._id), p.name as string]));

    // stats
    const allReviews = await ratingModel
      .find({ storeId, isDelete: false })
      .lean();

    const ratingBreakdown: Record<string, number> = {
      '5': 0,
      '4': 0,
      '3': 0,
      '2': 0,
      '1': 0,
    };
    let ratingSum = 0;
    let ratingCount = 0;
    let flaggedCount = 0;
    let repliedCount = 0;
    let totalResponseMs = 0;
    let responseTimeCount = 0;

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    let reviewsThisMonth = 0;
    let reviewsLastMonth = 0;
    let reportedCount = 0;
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    for (const r of allReviews) {
      if (r.isFlagged || ['pending', 'rejected'].includes((r as any).sellerReport?.status)) reportedCount++;
      const created = new Date(r.createdAt);
      if (created >= lastMonthStart && created < monthStart) reviewsLastMonth++;
      if (r.rating) {
        ratingBreakdown[String(r.rating)] =
          (ratingBreakdown[String(r.rating)] || 0) + 1;
        ratingSum += r.rating;
        ratingCount++;
      }
      if (r.isFlagged) flaggedCount++;
      if (r.sellerReply) {
        repliedCount++;
        const replyCreatedAt = new Date(r.sellerReply.createdAt).getTime();
        const reviewCreatedAt = new Date(r.createdAt).getTime();
        const replyTime = replyCreatedAt - reviewCreatedAt;
        if (!isNaN(replyTime) && replyTime >= 0) {
          totalResponseMs += replyTime;
          responseTimeCount++;
        }
      }
      if (new Date(r.createdAt) >= monthStart) reviewsThisMonth++;
    }

    const averageRating =
      ratingCount > 0 ? parseFloat((ratingSum / ratingCount).toFixed(1)) : 0;
    const fiveStarRate =
      ratingCount > 0
        ? parseFloat(((ratingBreakdown['5'] / ratingCount) * 100).toFixed(1))
        : 0;
    const responseRate =
      allReviews.length > 0
        ? parseFloat(((repliedCount / allReviews.length) * 100).toFixed(1))
        : 0;
    const avgResponseHrs =
      responseTimeCount > 0
        ? parseFloat((totalResponseMs / responseTimeCount / 3600000).toFixed(1))
        : 0;

    const breakdownPercent: Record<string, string> = {};
    for (const star of ['5', '4', '3', '2', '1']) {
      breakdownPercent[star] =
        ratingCount > 0
          ? `${parseFloat(((ratingBreakdown[star] / ratingCount) * 100).toFixed(1))}%`
          : '0%';
    }

    const [completedOrders, productAgg] = await Promise.all([
      this.r.orderModel.countDocuments({
        isDelete: { $ne: true },
        sellerOrders: { $elemMatch: { storeId, status: { $in: ['delivered', 'completed'] } } },
      }),
      ratingModel.aggregate([
        { $match: { storeId, isDelete: false } },
        { $group: { _id: '$productId', n: { $sum: 1 } } },
        { $sort: { n: -1 } }, { $limit: 50 },
      ]),
    ]);
    const filterIds = productAgg.map((p: any) => String(p._id)).filter((id: string) => /^[a-f\d]{24}$/i.test(id));
    const filterRows: any[] = filterIds.length ? await this.r.productModel.find({ _id: { $in: filterIds } }).select('name').lean() : [];
    const productFilter = filterRows
      .map(p => ({ productId: String(p._id), title: p.name as string, count: productAgg.find((a: any) => String(a._id) === String(p._id))?.n ?? 0 }))
      .sort((a, b) => b.count - a.count);

    const list = await Promise.all(
      reviews.map(async (r: any) => {
        const user = await userModel
          .findById(r.userId)
          .select('name email')
          .lean();
        return {
          productTitle: prodName.get(String(r.productId)) ?? null,
          orderId: r.orderId ?? null,
          sellerReport: r.sellerReport
            ? { status: r.sellerReport.status, reasonCode: r.sellerReport.reasonCode, reportedAt: r.sellerReport.reportedAt, adminNote: r.sellerReport.adminNote ?? null }
            : null,
          canEditReply: !!r.sellerReply && (role === 'admin' || canEditReply(r.sellerReply.createdAt)),
          reviewId: r._id,
          customer: {
            name: r.isAnonymous
              ? 'Anonymous'
              : (user as any)?.name || 'Unknown',
            email: r.isAnonymous ? null : (user as any)?.email || null,
          },
          productId: r.productId,
          productVariantId: r.productVariantId || null,
          rating: r.rating,
          comments: r.comments,
          media: r.media,
          video: r.video ?? null,
          isVerifiedPurchase: r.isVerifiedPurchase,
          sellerReply: r.sellerReply || null,
          isFlagged: r.isFlagged,
          flaggedByAdmin: r.isFlagged && r.flaggedByRole === 'admin',
          createdAt: r.createdAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        stats: {
          averageRating,
          totalReviews: allReviews.length,
          ratingBreakdown: breakdownPercent,
          reviewsThisMonth,
          reviewsLastMonth,
          reportedReviews: reportedCount,
          completedOrders,
          flaggedReviews: flaggedCount,
          fiveStarRate: `${fiveStarRate}%`,
          responseRate: `${responseRate}%`,
          avgResponseTime: `${avgResponseHrs} hrs`,
        },
        pagination: { page, limit, totalPages, total: totalReviews },
        counts,
        productFilter,
        reviews: list,
      },
    };
  }

  async replyToReview(
    sellerId: string,
    role: string,
    reviewId: string,
    dto: SellerReplyDto,
  ) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (review.sellerReply)
      throw new BadRequestException(
        'Already replied. Use edit-reply to update.',
      );

    await ratingModel.findByIdAndUpdate(reviewId, {
      sellerReply: {
        text: dto.text,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    if (review.userId && this.notificationsService) {
      this.notificationsService
        .notify({
          recipientId: String(review.userId),
          recipientRole: 'user',
          type: NOTIFICATION_TYPES.REVIEW_REPLIED,
          title: 'The seller replied to your review',
          body: String(dto.text).slice(0, 160),
          data: { productId: String(review.productId), link: '/account/reviews' },
        })
        .catch(() => {});
    }

    return { success: true, message: 'Reply added' };
  }

  async editReply(
    sellerId: string,
    role: string,
    reviewId: string,
    dto: SellerReplyDto,
  ) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (!review.sellerReply)
      throw new BadRequestException('No reply exists. Use reply first.');
    if (role !== 'admin' && !canEditReply(review.sellerReply.createdAt))
      throw new ForbiddenException('Replies can only be edited within 24 hours of posting');

    await ratingModel.findByIdAndUpdate(reviewId, {
      'sellerReply.text': dto.text,
      'sellerReply.updatedAt': new Date(),
    });

    return { success: true, message: 'Reply updated' };
  }

  private logReviewAction(
    action: string,
    description: string,
    review: any,
    actorId: string,
    role: string,
  ) {
    this.activityLogService?.log({
      storeId: String(review.storeId ?? 'platform'),
      category: 'moderation',
      action,
      description,
      actorId,
      actorRole: role,
      targetId: String(review._id),
      targetType: 'review',
    });
  }

  async flagReview(sellerId: string, role: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    // Atomic: only one flag wins, and the flagger's role is recorded.
    const res = await ratingModel.updateOne(
      { _id: reviewId, isDelete: false, isFlagged: { $ne: true } },
      { isFlagged: true, flaggedByRole: role === 'admin' ? 'admin' : 'seller' },
    );
    if (!res.modifiedCount)
      throw new BadRequestException('Review is already flagged');

    this.logReviewAction('review_flagged', 'Review flagged', review, sellerId, role);
    return { success: true, message: 'Review flagged' };
  }

  async unflagReview(sellerId: string, role: string, reviewId: string) {
    const { ratingModel } = this.r;

    const review = await this.findReviewOrThrow(reviewId);
    await this.verifyStoreAccess(review.storeId as string, sellerId, role);

    if (!review.isFlagged)
      throw new BadRequestException('Review is not flagged');
    // A flag raised by an admin is the platform's call; the seller cannot lift it.
    if (role !== 'admin' && review.flaggedByRole === 'admin')
      throw new ForbiddenException(
        'This review was flagged by Edudeen and can only be unflagged by an admin',
      );

    const filter: any = { _id: reviewId, isDelete: false, isFlagged: true };
    if (role !== 'admin') filter.flaggedByRole = { $ne: 'admin' };
    const res = await ratingModel.updateOne(filter, {
      isFlagged: false,
      flaggedByRole: null,
    });
    if (!res.modifiedCount)
      throw new BadRequestException('Review is not flagged');

    this.logReviewAction('review_unflagged', 'Review unflagged', review, sellerId, role);
    return { success: true, message: 'Review unflagged' };
  }

  /** Removing a review is a platform decision: admin only (sellers flag/report instead). */
  async moderateDeleteReview(adminId: string, role: string, reviewId: string) {
    if (role !== 'admin')
      throw new ForbiddenException(
        'Only Edudeen admins can remove reviews. Flag the review and our team will look at it.',
      );
    const review = await this.findReviewOrThrow(reviewId);

    await this.r.ratingModel.findByIdAndUpdate(reviewId, { isDelete: true });

    if (review.rating) {
      await this.recalcProductRating(review.productId);
      await this.recalcStoreRating(review.storeId);
    }

    this.logReviewAction('review_removed', 'Review removed by admin', review, adminId, role);
    return { success: true, message: 'Review removed' };
  }
}