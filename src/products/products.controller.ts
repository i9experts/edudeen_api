import { CURRICULA } from './schemas/product.schema';
import { isAudience } from '../common/edu-filters.const';
import { CLASS_VALUES } from './class-levels';
import { parseFileTypes, parseResourceTypes, parseLanguages, parseUnitFilter } from './product-file-types.util';
import { clampInt, queryString } from './product-public-view.util';
import {
  Controller,
  Get,
  Post,
  Delete,
  Patch,
  Body,
  Param,
  Req,
  Query,
  UseGuards,
  BadRequestException,
  UseInterceptors,
  UploadedFile,
  Res,
  Optional,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from '../redis/redis.service';
import { RealtimeService } from '../realtime/realtime.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ProductImportService } from './product-import.service';
import { IMPORT_MAX_BYTES, isImportType } from './product-import.util';
import { ProductSheetService } from './product-sheet.service';
import { SHEET_MAX_BYTES, isSheetType } from './product-sheet.util';

import { ProductsService } from './products.service';
import { ProductStockService } from './product-stock.service';
import { ProductOffersService } from './product-offers.service';
import { ProductLifecycleService } from './product-lifecycle.service';
import { ProductBulkService } from './product-bulk.service';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { BROWSE_VERSION_KEY } from '../common/guest-cache.util';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';

@Controller('api/products')
export class productController implements OnModuleInit, OnModuleDestroy {
  // Guest browse/rail lists are cached for a minute; any catalog/product/category/campaign change bumps the version (below).
  private static readonly BROWSE_TTL_S = 60;
  private static readonly BROWSE_VER_KEY = BROWSE_VERSION_KEY;
  private static readonly BROWSE_TOPICS = new Set(['catalog', 'products', 'categories', 'campaigns', 'store', 'storefront', 'marketplace', 'config']);
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly ProductsService: ProductsService,
    private readonly productStockService: ProductStockService,
    private readonly productOffersService: ProductOffersService,
    private readonly lifecycle: ProductLifecycleService,
    private readonly bulk: ProductBulkService,
    private readonly importer: ProductImportService,
    private readonly sheets: ProductSheetService,
    private readonly redis: RedisService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.realtime?.onTopics((topics) => {
      if (topics.some((t) => productController.BROWSE_TOPICS.has(t))) {
        this.redis.incrBy(productController.BROWSE_VER_KEY, 1, 86400).catch(() => undefined);
      }
    }) ?? null;
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  /** Guest-only cache (a signed-in buyer's list carries member prices / personal badges, so it is never shared). Failures fall through to the DB. */
  private async cachedBrowse(cacheable: boolean, keyParts: unknown, load: () => Promise<any>): Promise<any> {
    if (!cacheable) return load();
    let key = '';
    try {
      const ver = (await this.redis.get(productController.BROWSE_VER_KEY)) ?? '0';
      key = `pbc:v${ver}:` + createHash('sha1').update(JSON.stringify(keyParts)).digest('hex');
      const hit = await this.redis.get(key);
      if (hit) return JSON.parse(hit);
    } catch { key = ''; }
    const out = await load();
    if (key) { try { await this.redis.set(key, JSON.stringify(out), productController.BROWSE_TTL_S); } catch { /* optional */ } }
    return out;
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('products-by-category')
  async getProductsByCategoryId(
    @Req() req: any,
    @Query('id') id?: string,
    @Query('page') pageQuery?: string,
    @Query('limit') limitQuery?: string,
    @Query('productType') productType?: string,
    @Query('campaignId') campaignId?: string,
    @Query('minPrice') minPriceQuery?: string,
    @Query('maxPrice') maxPriceQuery?: string,
    @Query('minRating') minRatingQuery?: string,
    @Query('sortBy') sortByQuery?: string,
    @Query('attributes') attributesQuery?: string,
    @Query('q') searchQuery?: string,
    @Query('curriculum') curriculumQuery?: string,
    @Query('audience') audienceQuery?: string,
    @Query('age') ageQuery?: string,
    @Query('featured') featuredQuery?: string,
    @Query('class') classQuery?: string,
    @Query('classTo') classToQuery?: string,
    @Query('exact') exactQuery?: string,
    @Query('format') formatQuery?: string,
    @Query('resourceType') resourceTypeQuery?: string,
    @Query('fileType') fileTypeQuery?: string,
    @Query('language') languageQuery?: string,
    @Query('unit') unitQuery?: string,
  ) {
    // Express/qs hands back arrays and objects for ?x[]=1 / ?x[$ne]=1 even though these are typed as strings.
    id = queryString(id);
    searchQuery = queryString(searchQuery);
    productType = queryString(productType);
    campaignId = queryString(campaignId);
    const page = clampInt(pageQuery, 1, 1, 1000);
    const limit = clampInt(limitQuery, 10, 1, 100);
    const parseNum = (v?: string): number | undefined => {
      if (v === undefined) return undefined;
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const allowedSorts = [
      'newest',
      'price_asc',
      'price_desc',
      'rating',
      'popularity',
    ];
    const sortBy = allowedSorts.includes(sortByQuery as string)
      ? (sortByQuery as
          | 'newest'
          | 'price_asc'
          | 'price_desc'
          | 'rating'
          | 'popularity')
      : undefined;

    // Shareable-URL friendly: ?attributes={"subject":["phonics"],"format":["pdf","google_slides"]}
    // A malformed value is treated as "no attribute filter" rather than a 400 —
    // a stale/hand-edited URL shouldn't break browsing.
    let attributesFilter: Record<string, string[]> | undefined;
    if (attributesQuery) {
      try {
        const parsed = JSON.parse(attributesQuery);
        if (parsed && typeof parsed === 'object') {
          attributesFilter = Object.fromEntries(
            Object.entries(parsed).filter(([, v]) => Array.isArray(v)),
          ) as Record<string, string[]>;
        }
      } catch {
        attributesFilter = undefined;
      }
    }

    const run = (term: string | undefined) => this.ProductsService.getProductsByCategoryId(
      id,
      page,
      limit,
      req.user?.userId ?? null,
      productType,
      campaignId,
      parseNum(minPriceQuery),
      parseNum(maxPriceQuery),
      parseNum(minRatingQuery),
      sortBy,
      attributesFilter,
      term,
      {
        curriculum: CURRICULA.includes(curriculumQuery as any) ? curriculumQuery : undefined,
        audience: isAudience(queryString(audienceQuery)) ? (queryString(audienceQuery) as string) : undefined,
        age: ageQuery !== undefined && /^\d{1,2}$/.test(String(ageQuery)) ? Number(ageQuery) : undefined,
        featured: featuredQuery === '1' || featuredQuery === 'true',
        // ?class=class-3 or several: ?class=class-1,class-2,class-3 (a product matches when it covers ANY of them).
        classes: (() => {
          const list = Array.from(new Set((queryString(classQuery) ?? '').split(',').map((s) => s.trim()).filter((s) => CLASS_VALUES.includes(s)))).slice(0, 18);
          // Older links: ?class=class-3&classTo=class-5 = classes 3 to 5.
          const to = queryString(classToQuery) as string | undefined;
          if (list.length === 1 && to && CLASS_VALUES.includes(to) && CLASS_VALUES.indexOf(to) > CLASS_VALUES.indexOf(list[0])) {
            return CLASS_VALUES.slice(CLASS_VALUES.indexOf(list[0]), CLASS_VALUES.indexOf(to) + 1);
          }
          return list;
        })(),
        format: queryString(formatQuery) === 'course' ? (queryString(formatQuery) as string) : undefined,
        // Unknown values are ignored (like the other learning filters).
        resourceTypes: parseResourceTypes(queryString(resourceTypeQuery)),
        fileTypes: parseFileTypes(queryString(fileTypeQuery)),
        languages: parseLanguages(queryString(languageQuery)),
        unit: parseUnitFilter(queryString(unitQuery)),
      },
    );
    // Typo tolerance only for real keyword searches (?exact=1 = "search instead for what I typed").
    const userId = req.user?.userId ?? null;
    return this.cachedBrowse(
      !userId && !searchQuery,
      { id, page, limit, productType, campaignId, minPriceQuery, maxPriceQuery, minRatingQuery, sortBy, attributesQuery, curriculumQuery, audienceQuery, ageQuery, featuredQuery, classQuery, classToQuery: queryString(classToQuery), formatQuery, resourceTypeQuery: queryString(resourceTypeQuery), fileTypeQuery: queryString(fileTypeQuery), languageQuery: queryString(languageQuery), unitQuery: queryString(unitQuery) },
      () => this.ProductsService.withSpellFix(searchQuery, exactQuery === '1' || exactQuery === 'true', run),
    );
  }

  /** Public, read-only: option counts for the filter drawer (see ProductsService.getFilterCounts for what it respects). Guest-cached ~60 s. */
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('filter-counts')
  async filterCounts(
    @Req() req: any,
    @Query('id') id?: string,
    @Query('productType') productType?: string,
    @Query('q') searchQuery?: string,
    @Query('class') classQuery?: string,
  ) {
    const categoryId = queryString(id);
    const search = queryString(searchQuery);
    const type = queryString(productType);
    const classes = Array.from(new Set((queryString(classQuery) ?? '').split(',').map((s) => s.trim()).filter((s) => CLASS_VALUES.includes(s)))).slice(0, 18);
    const userId = req.user?.userId ?? null;
    return this.cachedBrowse(
      !userId,
      { filterCounts: 1, categoryId, search, type, classes },
      () => this.ProductsService.getFilterCounts({ categoryId, classes, search, productType: type }, userId),
    );
  }

  /** Public: up to 4 products for the Compare page (?ids=a,b,c) — same shaping/sanitising as listings. */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('compare')
  async compareProducts(@Req() req: any, @Query('ids') ids?: string) {
    const list = (queryString(ids, 400) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return this.ProductsService.getCompareProducts(list, req.user?.userId ?? null);
  }

  /** Members-only: the products with the biggest Premium discount (empty list for everyone else). */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('premium-deals')
  async premiumDeals(@Req() req: any, @Query('limit') limit?: string) {
    return this.ProductsService.getPremiumDeals(clampInt(limit, 12, 1, 24), req.user?.userId ?? null);
  }

  /** Public home shelf: real best sellers (by units on paid orders). */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('bestsellers')
  async bestsellers(@Req() req: any, @Query('limit') limit?: string) {
    const lim = clampInt(limit, 10, 1, 24);
    const userId = req.user?.userId ?? null;
    return this.cachedBrowse(!userId, { bestsellers: lim }, () => this.ProductsService.getBestsellers(lim, userId));
  }

  /**
   * Personalised home shelf. Signed-in: built from the buyer's own history. Guests: POST the ids they viewed in
   * their browser. Per-user, so never goes through the guest cache. Empty list when there is nothing relevant.
   */
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('recommended')
  async recommended(@Req() req: any, @Query('limit') limit?: string, @Query('class') cls?: string) {
    return this.ProductsService.getRecommended({ userId: req.user?.userId ?? null, classHint: queryString(cls) ?? null, limit: clampInt(limit, 12, 1, 24) });
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('recommended')
  async recommendedForGuest(@Req() req: any, @Body() body: any, @Query('limit') limit?: string) {
    const viewedIds = Array.isArray(body?.viewedIds) ? body.viewedIds.filter((x: unknown) => typeof x === 'string').slice(0, 20) : [];
    return this.ProductsService.getRecommended({
      userId: req.user?.userId ?? null,
      guestViewedIds: viewedIds,
      classHint: typeof body?.class === 'string' ? body.class : null,
      limit: clampInt(limit, 12, 1, 24),
    });
  }

  /** Public home shelf: free downloads and free samples. */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('free-resources')
  async freeResources(@Req() req: any, @Query('limit') limit?: string) {
    return this.ProductsService.getFreeResources(clampInt(limit, 10, 1, 24), req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('getProductById/:id')
  async getProductById(@Req() req: any, @Param('id') id: string) {
    return this.ProductsService.getProductById(id, req.user?.userId ?? null, req.user?.role ?? null);
  }

  @Get('getVariantById/:variantId')
  async getVariantById(@Param('variantId') variantId: string) {
    return this.ProductsService.getVariantById(variantId);
  }

  // Public, pre-purchase preview of a digital product — watermarked/trimmed
  // derivative only, never the original file. Same guard as getProductById.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('preview/:id')
  async getProductPreview(@Req() req: any, @Param('id') id: string) {
    return this.ProductsService.getProductPreview(id, req.ip);
  }

  @Get('sample/:id')
  async getProductSample(@Req() req: any, @Param('id') id: string) {
    return this.ProductsService.getProductSample(id, req.ip);
  }

  /** Public: the other books of this product's series (same store, max 8). */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('series/:id')
  async getSeries(@Req() req: any, @Param('id') id: string) {
    return this.ProductsService.getSeries(id, req.user?.userId ?? null);
  }

  /** Public: other versions (original / translation / sharh / summary) of the same book, from any store (max 8). */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('versions/:id')
  async getVersions(@Req() req: any, @Param('id') id: string) {
    return this.ProductsService.getVersions(id, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('also-bought/:id')
  async getAlsoBought(@Req() req: any, @Param('id') id: string, @Query('limit') limit?: string) {
    const userId = req.user?.userId ?? null;
    const lim = clampInt(limit, 8, 1, 20);
    return this.cachedBrowse(!userId, { alsoBought: String(id), lim }, () => this.ProductsService.getAlsoBought(id, lim, userId));
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('also-viewed/:id')
  async getAlsoViewed(@Req() req: any, @Param('id') id: string, @Query('limit') limit?: string) {
    const userId = req.user?.userId ?? null;
    const lim = clampInt(limit, 12, 1, 20);
    return this.cachedBrowse(!userId, { alsoViewed: String(id), lim }, () => this.ProductsService.getAlsoViewed(id, lim, userId));
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('add-physical-product')
  async addPhysicalProduct(@Req() req: any, @Body() body: any) {
    const { userId: sellerId } = req.user;
    return this.ProductsService.addPhysicalProduct(sellerId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('add-digital-product')
  async addDigitalProduct(@Req() req: any, @Body() body: any) {
    const { userId: sellerId } = req.user;
    return this.ProductsService.addDigitalProduct(sellerId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('get-my-product/:productId')
  async getSellerProductById(
    @Req() req: any,
    @Param('productId') productId: string,
  ) {
    const { userId: sellerId } = req.user;
    return this.ProductsService.getSellerProductById(sellerId, productId);
  }

  // ── Storefront promotion sections — public, no auth required ──────────────
  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/pinned')
  async getPinnedProducts(@Req() req: any, @Param('storeId') storeId: string) {
    return this.ProductsService.getPinnedProducts(storeId, req.user?.userId ?? null);
  }

  /** Published highlight rows (Featured / New arrivals / Best sellers) — never the seller's draft. */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/storefront-sections')
  async getStorefrontSections(@Req() req: any, @Param('storeId') storeId: string) {
    return this.ProductsService.getStorefrontSections(storeId, req.user?.userId ?? null);
  }

  /** Seller-only preview of unsaved highlights, scoped to the seller's own store. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('store/:storeId/storefront-sections/preview')
  async previewStorefrontSections(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Query('ids') ids?: string,
    @Query('newArrivals') newArrivals?: string,
    @Query('bestSellers') bestSellers?: string,
  ) {
    return this.ProductsService.getStorefrontPreview(storeId, req.user.userId, { ids, newArrivals, bestSellers });
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/new-arrivals')
  async getNewArrivals(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limitQuery?: string) {
    const limit = Math.min(24, Math.max(1, parseInt(limitQuery as string) || 12));
    return this.ProductsService.getNewArrivals(storeId, limit, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/best-sellers')
  async getBestSellers(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limitQuery?: string) {
    const limit = Math.min(24, Math.max(1, parseInt(limitQuery as string) || 12));
    return this.ProductsService.getBestSellers(storeId, limit, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('store/:storeId/trending')
  async getTrendingProducts(@Req() req: any, @Param('storeId') storeId: string, @Query('limit') limitQuery?: string) {
    const limit = Math.min(24, Math.max(1, parseInt(limitQuery as string) || 12));
    return this.ProductsService.getTrendingProducts(storeId, limit, req.user?.userId ?? null);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('store-products/:storeId')
  async getStoreProducts(
    @Req() req: any,
    @Param('storeId') storeId: string,
    @Query() query: any,
  ) {
    const { userId: sellerId } = req.user;
    return this.ProductsService.getStoreProducts(sellerId, storeId, query);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('edit-product')
  async editProduct(@Req() req: any, @Body() body: any) {
    const { userId: sellerId } = req.user;
    return this.ProductsService.editProduct(sellerId, body);
  }

  // Bulk stock editing for the seller Inventory page: { storeId, updates: [{ variantId, stock }] }.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('stock/bulk')
  async bulkUpdateStock(@Req() req: any, @Body() body: any) {
    const { userId: sellerId } = req.user;
    // Additive: { storeId, ids, mode: set|add|subtract, value } = product-level adjust (Inventory bulk bar).
    if (body?.mode !== undefined) return this.productStockService.bulkAdjustStock(sellerId, String(body?.storeId ?? ''), body);
    return this.productStockService.bulkUpdateStock(sellerId, String(body?.storeId ?? ''), body?.updates);
  }

  // Bulk Premium / platform-sale membership for the seller product list: { storeId, productIds[<=200], action, percent?, campaignId? }.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('bulk-offers')
  async bulkOffers(@Req() req: any, @Body() body: any) {
    const { userId: sellerId } = req.user;
    return this.productOffersService.bulkOffers(sellerId, body);
  }

  // Draft copy of one of the seller's products (new SKU + slug; sales, ratings and offers are not copied).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('duplicate/:productId')
  async duplicateProduct(@Req() req: any, @Param('productId', ParseObjectIdPipe) productId: string) {
    return this.lifecycle.duplicate(req.user.userId, productId);
  }

  // Seller Activate / Deactivate: { active: boolean }.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('visibility/:productId')
  async setVisibility(@Req() req: any, @Param('productId', ParseObjectIdPipe) productId: string, @Body() body: any) {
    return this.lifecycle.setVisibility(req.user.userId, productId, body);
  }

  // Bulk publish of drafts: { ids[<=25] }; each runs the product page's own publish checks. A foreign id = 403.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('bulk-publish')
  async bulkPublish(@Req() req: any, @Body() body: any) {
    return this.bulk.bulkPublish(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('draft-ids')
  async draftIds(@Req() req: any, @Query('storeId') storeId?: string) {
    return this.bulk.draftIds(req.user.userId, typeof storeId === 'string' ? storeId : '');
  }

  // Bulk delete: { ids[<=100] } (soft delete, same as the single Delete). A foreign id = 403.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('bulk-delete')
  async bulkDelete(@Req() req: any, @Body() body: any) {
    return this.bulk.bulkDelete(req.user.userId, body);
  }

  // Bulk unpublish: { ids[<=100] } back to drafts (approval kept). A foreign id = 403.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('bulk-unpublish')
  async bulkUnpublish(@Req() req: any, @Body() body: any) {
    return this.bulk.bulkUnpublish(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('live-ids')
  async liveIds(@Req() req: any, @Query('storeId') storeId?: string) {
    return this.bulk.liveIds(req.user.userId, typeof storeId === 'string' ? storeId : '');
  }

  // Bulk Activate / Deactivate: { ids[<=100], active }. A foreign id = 403 for the whole request.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('bulk-status')
  async bulkStatus(@Req() req: any, @Body() body: any) {
    return this.bulk.bulkSetStatus(req.user.userId, body);
  }

  // ── CSV import (drafts only): template -> preview (writes nothing) -> commit ──────────────────────────────────
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('import/template')
  importTemplate(@Query('type') type: string, @Res() res: Response) {
    if (!isImportType(type)) throw new BadRequestException('type must be physical or digital');
    res.header('Content-Type', 'text/csv; charset=utf-8');
    res.header('Content-Disposition', `attachment; filename="products-${type}-template.csv"`);
    res.header('Cache-Control', 'no-store');
    res.send(this.importer.template(type));
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  @Post('import/preview')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES, files: 1 } }))
  importPreview(@Req() req: any, @Body() body: any, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer) throw new BadRequestException('Choose a CSV file to upload');
    if (!isImportType(body?.type)) throw new BadRequestException('type must be physical or digital');
    return this.importer.preview(req.user.userId, String(body?.storeId ?? ''), body.type, file.buffer);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @Post('import/commit')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES, files: 1 } }))
  importCommit(@Req() req: any, @Body() body: any, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer) throw new BadRequestException('Choose a CSV file to upload');
    if (!isImportType(body?.type)) throw new BadRequestException('type must be physical or digital');
    return this.importer.commit(req.user.userId, String(body?.storeId ?? ''), body.type, file.buffer);
  }
  // ── Excel / CSV: create-many template + parse, and the "edit my products" file (export -> preview -> apply) ──────
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  @Get('import/sheet-template')
  async sheetTemplate(@Req() req: any, @Query('type') type: string, @Query('storeId') storeId: string, @Query('format') format: string, @Res() res: Response) {
    if (!isSheetType(type)) throw new BadRequestException('type must be physical or digital');
    const out = await this.sheets.createTemplate(req.user.userId, String(storeId ?? ''), type, format === 'csv' ? 'csv' : 'xlsx');
    res.header('Content-Type', out.contentType).header('Content-Disposition', `attachment; filename="${out.filename}"`).header('Cache-Control', 'no-store').send(out.body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  @Post('import/sheet-parse')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: SHEET_MAX_BYTES, files: 1 } }))
  sheetParse(@Req() req: any, @Body() body: any, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer) throw new BadRequestException('Choose the filled template (.xlsx or .csv)');
    if (!isSheetType(body?.type)) throw new BadRequestException('type must be physical or digital');
    return this.sheets.parseCreate(req.user.userId, String(body?.storeId ?? ''), body.type, file.buffer);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Get('import/edit-export')
  async editExport(@Req() req: any, @Query('storeId') storeId: string, @Query('format') format: string, @Res() res: Response) {
    const out = await this.sheets.exportEdit(req.user.userId, String(storeId ?? ''), format === 'csv' ? 'csv' : 'xlsx');
    res.header('Content-Type', out.contentType).header('Content-Disposition', `attachment; filename="${out.filename}"`).header('Cache-Control', 'no-store').send(out.body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  @Post('import/edit-preview')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: SHEET_MAX_BYTES, files: 1 } }))
  editPreview(@Req() req: any, @Body() body: any, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer) throw new BadRequestException('Choose the edited file (.xlsx or .csv)');
    return this.sheets.editPreview(req.user.userId, String(body?.storeId ?? ''), file.buffer);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 200, ttl: 3_600_000 } })
  @Post('import/edit-commit')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: SHEET_MAX_BYTES, files: 1 } }))
  editCommit(@Req() req: any, @Body() body: any, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer) throw new BadRequestException('Choose the edited file (.xlsx or .csv)');
    return this.sheets.editCommit(req.user.userId, String(body?.storeId ?? ''), file.buffer, Number(body?.from ?? 0));
  }

  // Bulk price: { ids[<=100], mode: 'set'|'percent', value, dryRun? }. All-or-nothing; dryRun = preview.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('bulk-price')
  async bulkPrice(@Req() req: any, @Body() body: any) {
    return this.bulk.bulkSetPrice(req.user.userId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Delete('delete-product/:productId')
  async deleteProduct(@Req() req: any, @Param('productId') productId: string) {
    const { userId: sellerId } = req.user;
    return this.ProductsService.deleteProduct(sellerId, productId);
  }
}
