/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from 'src/database/databaseservice';
import { clampInt } from 'src/products/product-public-view.util';

/** A buyer never follows more than this many rows we will read for the list (safety cap). */
const FOLLOW_ROW_CAP = 1000;

export interface FollowingItem {
  storeId: string;
  name: string;
  slug: string | null;
  logo: string | null;
  tagline: string | null;
  productCount: number;
  followedAt: string | null;
  latestProduct: { name: string; slug: string | null; image: string | null; createdAt: string | null } | null;
}

/**
 * PURE mapping: follow rows (newest first) + the ACTIVE stores + per-store product info -> one page.
 * A follow whose store is not in `storesById` (inactive / deleted / missing) is dropped, so it never
 * counts toward the total or the page; the follow row itself is left in the DB.
 */
export function buildFollowingPage(
  follows: Array<{ storeId: any; createdAt?: any }>,
  storesById: Map<string, any>,
  page: number,
  limit: number,
): { visible: Array<{ follow: { storeId: any; createdAt?: any }; store: any }>; total: number } {
  const all = follows
    .map((f) => ({ follow: f, store: storesById.get(String(f.storeId)) }))
    .filter((x) => !!x.store);
  const start = (page - 1) * limit;
  return { visible: all.slice(start, start + limit), total: all.length };
}

export function toFollowingItem(
  follow: { storeId: any; createdAt?: any },
  store: any,
  info: { count: number; latest: any } | undefined,
): FollowingItem {
  const latest = info?.latest ?? null;
  return {
    storeId: String(follow.storeId),
    name: store.name,
    slug: store.slug ?? null,
    logo: store.logo ?? null,
    tagline: store.tagline ? String(store.tagline) : null,
    productCount: info?.count ?? 0,
    followedAt: follow.createdAt ? new Date(follow.createdAt).toISOString() : null,
    latestProduct: latest
      ? {
          name: latest.name,
          slug: latest.slug ?? null,
          image: Array.isArray(latest.images) && latest.images[0] ? latest.images[0] : null,
          createdAt: latest.createdAt ? new Date(latest.createdAt).toISOString() : null,
        }
      : null,
  };
}

@Injectable()
export class StoreFollowingService {
  constructor(private readonly databaseService: DatabaseService) {}

  /** GET /api/store/following — stores this buyer follows, newest follow first. Batched, no N+1. */
  async listFollowing(userId: string, query: { page?: any; limit?: any }) {
    const page = clampInt(query?.page, 1, 1, 100000);
    const limit = clampInt(query?.limit, 20, 1, 50);
    const { storeFollowerModel, storeModel, productModel } = this.databaseService.repositories;

    const follows: any[] = await storeFollowerModel
      .find({ userId })
      .sort({ createdAt: -1, _id: -1 })
      .limit(FOLLOW_ROW_CAP)
      .lean();

    const ids = [...new Set(follows.map((f) => String(f.storeId)))].filter((id) => isValidObjectId(id));
    const stores: any[] = ids.length
      ? await storeModel
          .find({ _id: { $in: ids }, isDelete: false, status: 'active' })
          .select('name slug logo tagline')
          .lean()
      : [];
    const storesById = new Map<string, any>(stores.map((s) => [String(s._id), s]));

    const { visible, total } = buildFollowingPage(follows, storesById, page, limit);

    // ONE aggregation for count + newest live product of every store on this page.
    const pageIds = visible.map((v) => String(v.follow.storeId));
    const infoRows: any[] = pageIds.length
      ? await productModel.aggregate([
          {
            $match: {
              storeId: { $in: pageIds },
              status: 'active',
              isDelete: false,
              isTest: { $ne: true },
              isListedOnEdudeen: { $ne: false },
            },
          },
          { $sort: { createdAt: -1 } },
          {
            $group: {
              _id: '$storeId',
              count: { $sum: 1 },
              latest: { $first: { name: '$name', slug: '$slug', images: '$images', createdAt: '$createdAt' } },
            },
          },
        ])
      : [];
    const infoByStore = new Map<string, { count: number; latest: any }>(
      infoRows.map((r) => [String(r._id), { count: r.count, latest: r.latest }]),
    );

    const items = visible.map((v) =>
      toFollowingItem(v.follow, v.store, infoByStore.get(String(v.follow.storeId))),
    );

    return {
      success: true,
      data: {
        items,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      },
    };
  }
}
