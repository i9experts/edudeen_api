/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { createHash } from 'crypto';
import { Model, isValidObjectId } from 'mongoose';
import { v2 as cloudinary } from 'cloudinary';
import { DatabaseService } from '../database/databaseservice';
import { ProductsService } from '../products/products.service';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { RedisService } from '../redis/redis.service';
import { escapeRegex, searchTerm } from '../common/query-safety.util';
import { clampInt } from '../products/product-public-view.util';
import {
  ShopifyConnection, ShopifyImportJob, ShopifyImportLink, StoreContact, ImportedOrder, IMPORT_ENTITIES, type ImportEntity,
} from './shopify-import.schemas';
import {
  ShopifyClient, ShopifyError, exchangeClientCredentials, Q_SHOP, Q_PRODUCTS, Q_CUSTOMERS, Q_ORDERS, REQUIRED_SCOPES, HISTORY_SCOPE,
} from './shopify-client';
import {
  customerFromGraphql, normalizeShopDomain, orderFromGraphql, productFromGraphql,
  type NormCustomer, type NormOrder, type NormProduct,
} from './shopify-normalize';
import { customersFromCsv, detectShopifyCsv, ordersFromCsv, productsFromCsv } from './shopify-csv';
import { mapProduct, MAX_IMAGES_PER_PRODUCT, type MapContext } from './shopify-map';
import { decryptIntegrationSecret, encryptIntegrationSecret } from './integration-secret.util';

export const SYNC_DAYS = 30;
const MAX_ISSUES = 2000;
const STALE_MS = 10 * 60_000;
/** A local edit this long after Edudeen's own write counts as "changed by the seller". */
const EDIT_GRACE_MS = 5_000;

type Item = NormProduct | NormCustomer | NormOrder;
interface Source {
  /** Pages of items per entity; `total` known up front when possible. */
  entity: ImportEntity;
  total: number | null;
  pages: () => AsyncGenerator<Item[]>;
}

const sha = (v: unknown) => createHash('sha1').update(JSON.stringify(v)).digest('hex');
const errText = (e: any): string => {
  const m = e?.response?.message ?? e?.message ?? 'Unknown error';
  return (Array.isArray(m) ? m.join(', ') : String(m)).slice(0, 500);
};

async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k]); }
  }));
}

@Injectable()
export class ShopifyImportService {
  private readonly logger = new Logger('ShopifyImport');

  constructor(
    @InjectModel(ShopifyConnection.name) private readonly connModel: Model<ShopifyConnection>,
    @InjectModel(ShopifyImportJob.name) private readonly jobModel: Model<ShopifyImportJob>,
    @InjectModel(ShopifyImportLink.name) private readonly linkModel: Model<ShopifyImportLink>,
    @InjectModel(StoreContact.name) private readonly contactModel: Model<StoreContact>,
    @InjectModel(ImportedOrder.name) private readonly orderModel: Model<ImportedOrder>,
    private readonly db: DatabaseService,
    private readonly products: ProductsService,
    private readonly fx: ExchangeRateService,
    private readonly activityLog: ActivityLogService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  // ── Ownership ──────────────────────────────────────────────────────────────

  private async ownStore(sellerId: string, storeId: string) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('Invalid store');
    const store: any = await this.db.repositories.storeModel
      .findOne({ _id: storeId, sellerId, isDelete: false }).select('name sellerId baseCurrency productTypes status').lean();
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  private publicConnection(c: any) {
    if (!c) return null;
    return {
      shopDomain: c.shopDomain, shopName: c.shopName, shopCurrency: c.shopCurrency, authType: c.authType,
      status: c.status, lastError: c.lastError || '', scopes: c.scopes ?? [],
      syncUntil: c.syncUntil, lastSyncAt: c.lastSyncAt, connectedAt: c.createdAt,
    };
  }

  // ── Connection ─────────────────────────────────────────────────────────────

  async status(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    const [conn, jobs, contacts, orders, productLinks] = await Promise.all([
      this.connModel.findOne({ storeId }).lean(),
      this.jobModel.find({ storeId }).sort({ createdAt: -1 }).limit(10).select('-issues').lean(),
      this.contactModel.countDocuments({ storeId }),
      this.orderModel.countDocuments({ storeId }),
      this.linkModel.countDocuments({ storeId, entity: 'product' }),
    ]);
    return {
      success: true,
      data: {
        connection: this.publicConnection(conn),
        jobs: jobs.map((j) => this.publicJob(j)),
        imported: { products: productLinks, contacts, orders },
      },
    };
  }

  /**
   * Check the details with Shopify and save the connection. Nothing is imported yet: the seller sees the shop name
   * and how many products / customers / orders it has, then starts the import.
   */
  async connect(sellerId: string, storeId: string, body: { shop?: string; clientId?: string; clientSecret?: string; accessToken?: string }) {
    await this.ownStore(sellerId, storeId);
    const shop = normalizeShopDomain(body?.shop);
    if (!shop) throw new BadRequestException('Enter your Shopify store address, e.g. mystore.myshopify.com');
    const clientId = String(body?.clientId ?? '').trim();
    const clientSecret = String(body?.clientSecret ?? '').trim();
    const legacy = String(body?.accessToken ?? '').trim();
    if (!legacy && !(clientId && clientSecret)) throw new BadRequestException('Paste the app\'s Client ID and Client secret (or an Admin API access token)');
    if (clientId.length > 200 || clientSecret.length > 500 || legacy.length > 500) throw new BadRequestException('Those details look too long');

    let token = legacy;
    let expiresAt: Date | null = null;
    let scopes: string[] = [];
    try {
      if (!legacy) ({ accessToken: token, expiresAt, scopes } = await exchangeClientCredentials(shop, clientId, clientSecret));
      const data: any = await new ShopifyClient(shop, token).graphql(Q_SHOP);
      const granted: string[] = (data?.currentAppInstallation?.accessScopes ?? []).map((s: any) => String(s.handle));
      if (granted.length) scopes = granted;
      const has = (s: string) => scopes.includes(s) || scopes.includes(s.replace(/^read_/, 'write_'));
      const missing = REQUIRED_SCOPES.filter((s) => !has(s));
      if (missing.includes('read_products')) throw new BadRequestException('The app cannot read products. Add the read_products permission to the app, then connect again.');

      await this.connModel.updateOne({ storeId }, {
        $set: {
          storeId, shopDomain: shop, authType: legacy ? 'access_token' : 'client_credentials',
          clientId: legacy ? null : clientId,
          clientSecretEnc: legacy ? null : encryptIntegrationSecret(clientSecret),
          accessTokenEnc: encryptIntegrationSecret(token), tokenExpiresAt: expiresAt,
          scopes, shopName: String(data?.shop?.name ?? ''), shopCurrency: String(data?.shop?.currencyCode ?? ''),
          status: 'connected', lastError: '', connectedBy: sellerId,
        },
      }, { upsert: true });

      const warnings: string[] = [];
      if (missing.length) warnings.push(`Missing permissions: ${missing.join(', ')}. Those items will be skipped.`);
      if (!has(HISTORY_SCOPE)) warnings.push('Without the read_all_orders permission Shopify only shares the last 60 days of orders.');
      return {
        success: true,
        message: `Connected to ${data?.shop?.name || shop}`,
        data: {
          shop: { name: data?.shop?.name ?? '', domain: shop, currency: data?.shop?.currencyCode ?? '' },
          counts: {
            products: Number(data?.productsCount?.count) || 0,
            customers: Number(data?.customersCount?.count) || 0,
            orders: Number(data?.ordersCount?.count) || 0,
          },
          missingScopes: missing, warnings,
        },
      };
    } catch (e: any) {
      if (e instanceof ShopifyError) throw new BadRequestException(e.message);
      if (/ENCRYPTION_KEY/.test(String(e?.message))) throw new ServiceUnavailableException('Store connections are not switched on yet. Please contact Edudeen support.');
      throw e;
    }
  }

  async disconnect(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    await this.connModel.updateOne({ storeId }, {
      $set: { status: 'disconnected', clientSecretEnc: null, accessTokenEnc: null, tokenExpiresAt: null, syncUntil: null },
    });
    return { success: true, message: 'Shopify disconnected. Everything already imported stays on Edudeen.' };
  }

  /** Stop the changeover sync early (the connection stays for manual "Sync now"). */
  async stopSync(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    await this.connModel.updateOne({ storeId }, { $set: { syncUntil: null } });
    return { success: true, message: 'Automatic sync stopped.' };
  }

  /** A client with a valid token; Dev Dashboard tokens (24 h) are renewed a few minutes before they expire. */
  private async clientFor(storeId: string): Promise<{ client: ShopifyClient; conn: any }> {
    const conn: any = await this.connModel.findOne({ storeId }).select('+clientSecretEnc +accessTokenEnc').lean();
    if (!conn || conn.status === 'disconnected' || !conn.accessTokenEnc) throw new BadRequestException('Connect your Shopify store first');
    const renew = async (): Promise<string | null> => {
      if (conn.authType !== 'client_credentials' || !conn.clientSecretEnc) return null;
      const t = await exchangeClientCredentials(conn.shopDomain, conn.clientId, decryptIntegrationSecret(conn.clientSecretEnc));
      await this.connModel.updateOne({ storeId }, { $set: { accessTokenEnc: encryptIntegrationSecret(t.accessToken), tokenExpiresAt: t.expiresAt } });
      return t.accessToken;
    };
    let token = decryptIntegrationSecret(conn.accessTokenEnc);
    if (conn.authType === 'client_credentials' && conn.tokenExpiresAt && new Date(conn.tokenExpiresAt).getTime() - Date.now() < 10 * 60_000) {
      token = (await renew()) ?? token;
    }
    return { client: new ShopifyClient(conn.shopDomain, token, renew), conn };
  }

  // ── Jobs ───────────────────────────────────────────────────────────────────

  private publicJob(j: any) {
    return {
      _id: String(j._id), source: j.source, kind: j.kind, entities: j.entities, status: j.status, stage: j.stage,
      totals: j.totals ?? {}, counts: j.counts ?? {}, error: j.error || '',
      createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
      ...(j.issues ? { issues: j.issues } : {}),
      issueCount: Array.isArray(j.issues) ? j.issues.length : undefined,
    };
  }

  private async assertNoRunningJob(storeId: string) {
    const running: any = await this.jobModel.findOne({ storeId, status: { $in: ['queued', 'running'] } }).lean();
    if (!running) return;
    const beat = new Date(running.heartbeatAt ?? running.createdAt).getTime();
    if (Date.now() - beat < STALE_MS) throw new ConflictException('An import is already running for this store');
    // Interrupted (e.g. the server restarted): close it; the new run carries on where it stopped (nothing duplicates).
    await this.jobModel.updateOne({ _id: running._id }, { $set: { status: 'failed', error: 'Interrupted. The next run continues from where this one stopped.', finishedAt: new Date() } });
  }

  private parseEntities(v: unknown): ImportEntity[] {
    const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((x) => String(x).trim());
    const out = IMPORT_ENTITIES.filter((e) => list.includes(e));
    if (!out.length) throw new BadRequestException('Choose what to import: products, customers and/or orders');
    return out;
  }

  /** Full import from the connected store (or a manual "Sync now" with kind = sync). Runs in the background. */
  async startApiImport(sellerId: string, storeId: string, body: { entities?: unknown; kind?: string; includeArchived?: boolean }, actorId = sellerId) {
    const store = await this.ownStore(sellerId, storeId);
    const entities = this.parseEntities(body?.entities ?? IMPORT_ENTITIES);
    const kind = body?.kind === 'sync' ? 'sync' : 'full';
    await this.assertNoRunningJob(storeId);
    const { client, conn } = await this.clientFor(storeId);
    const job = await this.jobModel.create({ storeId, source: 'api', kind, entities, status: 'queued', startedBy: actorId, heartbeatAt: new Date() });
    void this.runApiJob(String(job._id), store, client, conn, entities, kind, !!body?.includeArchived).catch((e) => this.logger.error(`job ${String(job._id)}: ${errText(e)}`));
    return { success: true, data: this.publicJob(job.toObject()) };
  }

  /** Shopify CSV exports (any of products / customers / orders, any order). Parsed now, so a bad file fails at once. */
  async startCsvImport(sellerId: string, storeId: string, files: { buffer: Buffer; originalname?: string }[], shopCurrency?: string, actorId = sellerId) {
    const store = await this.ownStore(sellerId, storeId);
    if (!files?.length) throw new BadRequestException('Choose at least one Shopify export file');
    if (files.length > 3) throw new BadRequestException('Upload at most 3 files: products, customers and orders');
    const parsed: Partial<Record<ImportEntity, Item[]>> = {};
    for (const f of files) {
      const kind = detectShopifyCsv(f.buffer);
      if (parsed[kind]) throw new BadRequestException(`Two ${kind} files were uploaded. Upload one of each.`);
      parsed[kind] = kind === 'products' ? productsFromCsv(f.buffer) : kind === 'customers' ? customersFromCsv(f.buffer) : ordersFromCsv(f.buffer);
    }
    const currency = String(shopCurrency ?? '').trim().toUpperCase() || store.baseCurrency;
    if (!/^[A-Z]{3}$/.test(currency)) throw new BadRequestException('Choose the currency your Shopify prices are in');
    await this.assertNoRunningJob(storeId);
    const entities = IMPORT_ENTITIES.filter((e) => parsed[e]);
    const job = await this.jobModel.create({
      storeId, source: 'csv', kind: 'full', entities, status: 'queued', startedBy: actorId, heartbeatAt: new Date(),
      totals: Object.fromEntries(entities.map((e) => [e, parsed[e]!.length])),
    });
    const sources: Source[] = entities.map((entity) => ({
      entity, total: parsed[entity]!.length,
      pages: async function* () { const all = parsed[entity]!; for (let i = 0; i < all.length; i += 50) yield all.slice(i, i + 50); },
    }));
    void this.runJob(String(job._id), store, sources, currency, false).catch((e) => this.logger.error(`job ${String(job._id)}: ${errText(e)}`));
    return { success: true, data: this.publicJob(job.toObject()) };
  }

  async getJob(sellerId: string, storeId: string, jobId: string) {
    await this.ownStore(sellerId, storeId);
    if (!isValidObjectId(jobId)) throw new NotFoundException('Import not found');
    const job = await this.jobModel.findOne({ _id: jobId, storeId }).lean();
    if (!job) throw new NotFoundException('Import not found');
    return { success: true, data: this.publicJob(job) };
  }

  async cancelJob(sellerId: string, storeId: string, jobId: string) {
    await this.ownStore(sellerId, storeId);
    if (!isValidObjectId(jobId)) throw new NotFoundException('Import not found');
    await this.jobModel.updateOne({ _id: jobId, storeId, status: { $in: ['queued', 'running'] } }, { $set: { cancelRequested: true } });
    return { success: true, message: 'Stopping after the current batch. Everything imported so far stays.' };
  }

  private async runApiJob(jobId: string, store: any, client: ShopifyClient, conn: any, entities: ImportEntity[], kind: 'full' | 'sync', includeArchived: boolean) {
    const marks: Record<string, string> = conn.watermarks ?? {};
    const startedAt = new Date().toISOString();
    let counts: any = {};
    if (kind === 'full') {
      try { counts = await client.graphql(Q_SHOP); } catch { /* totals are only for the progress bar */ }
    }
    const QUERIES: Record<ImportEntity, { q: string; key: string; map: (n: any) => Item; total: number | null }> = {
      products: { q: Q_PRODUCTS, key: 'products', map: productFromGraphql, total: Number(counts?.productsCount?.count) || null },
      customers: { q: Q_CUSTOMERS, key: 'customers', map: customerFromGraphql, total: Number(counts?.customersCount?.count) || null },
      orders: { q: Q_ORDERS, key: 'orders', map: orderFromGraphql, total: Number(counts?.ordersCount?.count) || null },
    };
    const sources: Source[] = entities.map((entity) => {
      const def = QUERIES[entity];
      // A sync only reads what changed since the last run (10 minutes of overlap for clock differences).
      const since = kind === 'sync' && marks[entity] ? new Date(new Date(marks[entity]).getTime() - 10 * 60_000).toISOString() : null;
      const q = since ? `updated_at:>='${since}'` : null;
      return {
        entity, total: since ? null : def.total,
        pages: async function* () {
          let after: string | null = null;
          for (;;) {
            const data: any = await client.graphql(def.q, { after, q });
            const conn = data?.[def.key];
            yield (conn?.nodes ?? []).map(def.map);
            if (!conn?.pageInfo?.hasNextPage) return;
            after = conn.pageInfo.endCursor;
          }
        },
      };
    });
    const ok = await this.runJob(jobId, store, sources, conn.shopCurrency || store.baseCurrency, includeArchived);
    const set: Record<string, unknown> = { lastSyncAt: new Date() };
    if (ok) {
      for (const e of entities) set[`watermarks.${e}`] = startedAt;
      // The first full import opens the changeover window.
      if (kind === 'full' && !conn.syncUntil) set.syncUntil = new Date(Date.now() + SYNC_DAYS * 86_400_000);
      set.status = 'connected'; set.lastError = '';
    }
    await this.connModel.updateOne({ storeId: String(store._id) }, { $set: set });
  }

  /** Returns true when the job finished (done), false when it failed or was cancelled. */
  private async runJob(jobId: string, store: any, sources: Source[], shopCurrency: string, includeArchived: boolean): Promise<boolean> {
    const storeId = String(store._id);
    const counts: Record<string, any> = {};
    const issues: any[] = [];
    let dirty = false;
    let lastFlush = 0;
    const flush = async (extra: Record<string, unknown> = {}, force = false) => {
      if (!force && !dirty && !Object.keys(extra).length) return;
      if (!force && Date.now() - lastFlush < 2000 && !Object.keys(extra).length) return;
      lastFlush = Date.now(); dirty = false;
      await this.jobModel.updateOne({ _id: jobId }, { $set: { counts, issues: issues.slice(0, MAX_ISSUES), heartbeatAt: new Date(), ...extra } });
    };
    const bump = (entity: string, key: string) => { (counts[entity] ??= { seen: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 })[key]++; dirty = true; };
    const issue = (entity: string, level: 'info' | 'warning' | 'error', ref: string, title: string, message: string, localId?: string) => {
      if (issues.length < MAX_ISSUES) issues.push({ entity, level, ref, title, message, ...(localId ? { localId } : {}) });
      dirty = true;
    };
    const cancelled = async () => !!(await this.jobModel.findOne({ _id: jobId }).select('cancelRequested').lean())?.cancelRequested;

    await this.jobModel.updateOne({ _id: jobId }, {
      $set: { status: 'running', startedAt: new Date(), heartbeatAt: new Date(), ...Object.fromEntries(sources.filter((s) => s.total !== null).map((s) => [`totals.${s.entity}`, s.total])) },
    });

    try {
      const ctx = await this.mapContext(store, shopCurrency);
      for (const src of sources) {
        await flush({ stage: src.entity }, true);
        const skuIndex = src.entity === 'orders' ? await this.skuIndex(storeId) : null;
        for await (const page of src.pages()) {
          if (await cancelled()) {
            await flush({ status: 'cancelled', finishedAt: new Date(), stage: '' }, true);
            return false;
          }
          if (src.entity === 'products') {
            await mapLimit(page as NormProduct[], 3, async (p) => {
              bump('products', 'seen');
              try { await this.importProduct(store, ctx, p, includeArchived, bump, issue); }
              catch (e) { bump('products', 'failed'); issue('products', 'error', p.externalId, p.title, errText(e)); }
              await flush();
            });
          } else if (src.entity === 'customers') {
            const list = page as NormCustomer[];
            for (let i = 0; i < list.length; i++) bump('customers', 'seen');
            try { await this.importContactsPage(storeId, list, bump); }
            catch {
              // One bad record must not lose the page: retry one by one so only that record fails.
              for (const c of list) {
                try { await this.importContact(storeId, c, bump); }
                catch (e) { bump('customers', 'failed'); issue('customers', 'error', c.externalId, [c.firstName, c.lastName].join(' ').trim() || c.email, errText(e)); }
              }
            }
            await flush();
          } else {
            const list = page as NormOrder[];
            for (let i = 0; i < list.length; i++) bump('orders', 'seen');
            try { await this.importOrdersPage(storeId, list, skuIndex!, bump); }
            catch {
              for (const o of list) {
                try { await this.importOrder(storeId, o, skuIndex!, bump); }
                catch (e) { bump('orders', 'failed'); issue('orders', 'error', o.externalId, o.name, errText(e)); }
              }
            }
            await flush();
          }
        }
      }
      await flush({ status: 'done', finishedAt: new Date(), stage: '' }, true);
      const c = (e: string, k: string) => counts[e]?.[k] ?? 0;
      await this.activityLog.log({
        storeId, category: 'products', action: 'shopify_imported', actorRole: 'seller', targetType: 'store',
        description: `Shopify import: ${c('products', 'created')} product(s), ${c('customers', 'created')} contact(s), ${c('orders', 'created')} past order(s) added`,
        metadata: { jobId, counts },
      } as any).catch(() => undefined);
      return true;
    } catch (e: any) {
      const message = e instanceof ShopifyError ? e.message : `The import stopped: ${errText(e)}`;
      await flush({ status: 'failed', error: message, finishedAt: new Date(), stage: '' }, true);
      await this.connModel.updateOne({ storeId }, { $set: { lastError: message, ...(e instanceof ShopifyError && e.code === 'unauthorized' ? { status: 'error' } : {}) } });
      return false;
    }
  }

  private async mapContext(store: any, shopCurrency: string): Promise<MapContext> {
    const types: string[] = store.productTypes ?? [];
    const currency = store.baseCurrency || 'PKR';
    let rate = 1;
    const from = (shopCurrency || currency).toUpperCase();
    if (from !== currency) {
      try { rate = await this.fx.convert(1, from, currency); }
      catch { throw new BadRequestException(`No exchange rate from ${from} to ${currency} is available, so prices cannot be converted. Ask Edudeen support to add the rate, then try again.`); }
      if (!(rate > 0)) throw new BadRequestException(`No exchange rate from ${from} to ${currency}`);
    }
    return {
      currency, rate,
      canPhysical: types.includes('physical_products') || types.includes('educational_resources'),
      canDigital: types.includes('digital_downloads') || types.includes('educational_resources'),
    };
  }

  // ── Products ───────────────────────────────────────────────────────────────

  private async findProductLink(storeId: string, p: NormProduct) {
    let link: any = await this.linkModel.findOne({ storeId, entity: 'product', externalId: p.externalId }).lean();
    if (!link && p.handle) {
      // Imported from a CSV before (keyed by handle): adopt it under the real Shopify id.
      link = await this.linkModel.findOne({ storeId, entity: 'product', handle: p.handle }).lean();
      if (link && link.externalId !== p.externalId) {
        await this.linkModel.updateOne({ _id: link._id }, { $set: { externalId: p.externalId } }).catch(() => undefined);
        link.externalId = p.externalId;
      }
    }
    return link;
  }

  private async importProduct(
    store: any, ctx: MapContext, p: NormProduct, includeArchived: boolean,
    bump: (e: string, k: string) => void,
    issue: (e: string, l: 'info' | 'warning' | 'error', ref: string, t: string, m: string, id?: string) => void,
  ) {
    const storeId = String(store._id);
    const { productModel, productVariantModel } = this.db.repositories;
    const hash = sha({ ...p, updatedAt: null });
    const link = await this.findProductLink(storeId, p);

    if (link) {
      if (link.hash === hash) { bump('products', 'unchanged'); return; }
      const product: any = await productModel.findById(link.localId).select('updatedAt isDelete name').lean();
      if (!product || product.isDelete) { bump('products', 'skipped'); issue('products', 'info', p.externalId, p.title, 'Deleted on Edudeen, so it was not brought back.'); await this.linkModel.updateOne({ _id: link._id }, { $set: { hash } }); return; }
      const mapped = mapProduct(p, ctx);
      if (!mapped.ok) { bump('products', 'skipped'); issue('products', 'warning', p.externalId, p.title, mapped.reason, link.localId); return; }
      const syncedAt = link.syncedAt ? new Date(link.syncedAt).getTime() : 0;
      const editedHere = new Date(product.updatedAt).getTime() > syncedAt + EDIT_GRACE_MS;
      if (editedHere) issue('products', 'info', p.externalId, product.name, 'Changed on both Shopify and Edudeen: the Edudeen version was kept.', link.localId);
      else await productModel.updateOne({ _id: link.localId }, { $set: { name: mapped.body.name, description: mapped.body.description, tags: mapped.body.tags } });

      // Prices and stock of variants nobody edited on Edudeen since the last sync.
      const vLinks: any[] = await this.linkModel.find({ storeId, entity: 'variant', parentLocalId: link.localId }).lean();
      const byExt = new Map(vLinks.map((v) => [v.externalId, v]));
      const vBodies: any[] = mapped.type === 'physical' ? mapped.body.variants : [{ price: mapped.body.price, compareAtPrice: mapped.body.compareAtPrice }];
      let added = 0;
      for (let i = 0; i < mapped.variantIds.length; i++) {
        const vl = byExt.get(mapped.variantIds[i]);
        if (!vl) { added++; continue; }
        const v: any = await productVariantModel.findById(vl.localId).select('updatedAt').lean();
        if (!v) continue;
        if (new Date(v.updatedAt).getTime() > (vl.syncedAt ? new Date(vl.syncedAt).getTime() : 0) + EDIT_GRACE_MS) continue;
        const b = vBodies[i];
        await productVariantModel.updateOne({ _id: vl.localId }, {
          $set: {
            price: b.price, compareAtPrice: b.compareAtPrice ?? null,
            ...(b.unlimitedStock ? { unlimitedStock: true } : b.stock !== undefined ? { stock: b.stock, unlimitedStock: false } : {}),
          },
        });
        await this.linkModel.updateOne({ _id: vl._id }, { $set: { syncedAt: new Date() } });
      }
      if (added) issue('products', 'warning', p.externalId, product.name, `${added} new variant(s) on Shopify. Add them to this product on Edudeen.`, link.localId);
      await this.linkModel.updateOne({ _id: link._id }, { $set: { hash, ...(editedHere ? {} : { syncedAt: new Date() }) } });
      bump('products', 'updated');
      return;
    }

    if (p.status === 'archived' && !includeArchived) { bump('products', 'skipped'); issue('products', 'info', p.externalId, p.title, 'Archived on Shopify, so it was not imported.'); return; }
    const mapped = mapProduct(p, ctx);
    if (!mapped.ok) { bump('products', 'failed'); issue('products', 'error', p.externalId, p.title, mapped.reason); return; }
    const notes = [...mapped.notes];

    // Photos are copied to Edudeen's own image storage, so nothing depends on Shopify after the move.
    const hosted = new Map<string, string>();
    const wanted = [...new Set([...p.images.map((i) => i.url), ...(mapped.type === 'physical' ? mapped.body.variants.map((v: any) => v.shopifyImageUrl).filter(Boolean) : [])])].slice(0, MAX_IMAGES_PER_PRODUCT);
    let lost = 0;
    await mapLimit(wanted, 3, async (url) => {
      try { hosted.set(url, await this.rehost(url, storeId)); } catch { lost++; }
    });
    if (lost) notes.push(`${lost} photo(s) could not be copied from Shopify. Add them on Edudeen.`);
    if (p.images.length > MAX_IMAGES_PER_PRODUCT) notes.push(`Only the first ${MAX_IMAGES_PER_PRODUCT} of ${p.images.length} photos were copied.`);
    const images = p.images.map((i) => hosted.get(i.url)).filter((u): u is string => !!u);
    if (!images.length) notes.push('No photo: add at least one before publishing.');
    const body: Record<string, any> = { ...mapped.body, storeId, images };
    if (mapped.type === 'physical') {
      body.variants = mapped.body.variants.map(({ shopifyImageUrl, ...v }: any) => ({ ...v, ...(shopifyImageUrl && hosted.get(shopifyImageUrl) ? { images: [hosted.get(shopifyImageUrl)] } : {}) }));
    }

    const create = (b: Record<string, any>) => mapped.type === 'physical'
      ? this.products.addPhysicalProduct(String(store.sellerId), b)
      : this.products.addDigitalProduct(String(store.sellerId), b);
    let res: any;
    try {
      res = await create(body);
    } catch (e: any) {
      // A SKU Edudeen does not accept (e.g. used twice on Shopify): let Edudeen number the variants instead.
      if (/sku/i.test(errText(e)) && mapped.type === 'physical') {
        res = await create({ ...body, variants: body.variants.map((v: any) => { const { sku, ...rest } = v; void sku; return rest; }) });
        notes.push('Shopify SKUs could not be used (duplicates), so Edudeen gave this product new SKUs.');
      } else throw e;
    }
    const productId = String(res?.data?.product?._id ?? '');
    if (!productId) throw new Error('The product was not created');
    const createdVariants: any[] = res?.data?.variants ?? (res?.data?.defaultVariant ? [res.data.defaultVariant] : []);
    const now = new Date();
    await this.linkModel.updateOne(
      { storeId, entity: 'product', externalId: p.externalId },
      { $set: { localId: productId, handle: p.handle, hash, syncedAt: now } }, { upsert: true },
    );
    for (let i = 0; i < mapped.variantIds.length && i < createdVariants.length; i++) {
      const vid = String(createdVariants[i]?._id ?? '');
      if (!vid) continue;
      await this.linkModel.updateOne(
        { storeId, entity: 'variant', externalId: mapped.variantIds[i] },
        { $set: { localId: vid, parentLocalId: productId, syncedAt: now } }, { upsert: true },
      );
      const barcode = String(mapped.barcodes[i] ?? '').trim();
      if (barcode) await productVariantModel.updateOne({ _id: vid }, { $set: { barcode } }).catch(() => undefined);
    }
    bump('products', 'created');
    for (const w of [...notes, ...(res?.data?.warnings ?? [])]) issue('products', 'warning', p.externalId, String(body.name), String(w), productId);
  }

  private async rehost(url: string, storeId: string): Promise<string> {
    if (!/^https:\/\//i.test(url)) throw new Error('Only https image links can be copied');
    const r = await cloudinary.uploader.upload(url, {
      folder: `uploads/images/shopify/${storeId}`, resource_type: 'image', timeout: 60_000,
      transformation: [{ width: 2400, height: 2400, crop: 'limit' }],
    });
    return r.secure_url;
  }

  // ── Customers → store contacts ─────────────────────────────────────────────

  private contactDoc(storeId: string, c: NormCustomer) {
    const name = [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || c.phone || 'Customer';
    return {
      storeId, source: 'shopify', externalId: c.externalId, firstName: c.firstName, lastName: c.lastName, name,
      email: c.email, phone: c.phone, acceptsEmailMarketing: c.acceptsEmailMarketing, acceptsSmsMarketing: c.acceptsSmsMarketing,
      ordersCount: c.ordersCount, totalSpent: c.totalSpent, currency: c.currency, tags: c.tags, note: c.note,
      addresses: c.addresses.slice(0, 3), sourceCreatedAt: c.createdAt ? new Date(c.createdAt) : null,
    };
  }

  /** A page of customers in two round trips (one lookup, one bulk write) instead of two per customer. */
  private async importContactsPage(storeId: string, list: NormCustomer[], bump: (e: string, k: string) => void) {
    const docs = [...new Map(list.map((c) => [c.externalId, this.contactDoc(storeId, c)])).values()];
    if (!docs.length) return;
    const emails = docs.map((d) => d.email).filter(Boolean);
    const existing: any[] = await this.contactModel.find({
      storeId, source: 'shopify', $or: [{ externalId: { $in: docs.map((d) => d.externalId) } }, ...(emails.length ? [{ email: { $in: emails } }] : [])],
    }).select('_id externalId email').lean();
    const byId = new Map(existing.map((e) => [e.externalId, e]));
    const byEmail = new Map(existing.filter((e) => e.email).map((e) => [e.email, e]));
    let inserts = 0;
    let updates = 0;
    const ops = docs.map((d) => {
      // Same person imported before under a CSV key (email) or the other way round.
      const hit = byId.get(d.externalId) ?? (d.email ? byEmail.get(d.email) : undefined);
      if (hit) { updates++; return { updateOne: { filter: { _id: hit._id }, update: { $set: d } } }; }
      inserts++;
      return { insertOne: { document: d } };
    });
    const r: any = await this.contactModel.bulkWrite(ops as any, { ordered: true });
    const modified = Number(r?.modifiedCount ?? 0);
    for (let i = 0; i < inserts; i++) bump('customers', 'created');
    for (let i = 0; i < updates; i++) bump('customers', i < modified ? 'updated' : 'unchanged');
  }

  private async importContact(storeId: string, c: NormCustomer, bump: (e: string, k: string) => void) {
    const doc = this.contactDoc(storeId, c);
    let existing: any = await this.contactModel.findOne({ storeId, source: 'shopify', externalId: c.externalId }).select('_id').lean();
    // Same person imported before under a CSV key (email) or the other way round.
    if (!existing && c.email) existing = await this.contactModel.findOne({ storeId, source: 'shopify', email: c.email }).select('_id').lean();
    if (existing) {
      const r = await this.contactModel.updateOne({ _id: existing._id }, { $set: doc });
      bump('customers', r.modifiedCount ? 'updated' : 'unchanged');
    } else {
      await this.contactModel.create(doc);
      bump('customers', 'created');
    }
  }

  // ── Orders → read-only history ─────────────────────────────────────────────

  /** SKU → Edudeen product id for this store (CSV orders carry SKUs, not Shopify ids). */
  private async skuIndex(storeId: string): Promise<Map<string, string>> {
    const { productModel, productVariantModel } = this.db.repositories;
    const ids = (await productModel.find({ storeId, isDelete: false }).select('_id').lean()).map((p: any) => String(p._id));
    const vs: any[] = ids.length ? await productVariantModel.find({ productId: { $in: ids }, sku: { $ne: '' } }).select('sku productId').lean() : [];
    return new Map(vs.map((v) => [String(v.sku).toLowerCase(), String(v.productId)]));
  }

  private orderDoc(storeId: string, o: NormOrder, contactId: string | null, vMap: Map<string, string>, pMap: Map<string, string>, skus: Map<string, string>) {
    return {
      storeId, source: 'shopify', externalId: o.externalId, orderNumber: o.name,
      contactId, customerName: o.customerName, email: o.email, phone: o.phone,
      placedAt: o.createdAt ? new Date(o.createdAt) : null, cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
      financialStatus: o.financialStatus, fulfillmentStatus: o.fulfillmentStatus, currency: o.currency,
      subtotal: o.subtotal, shipping: o.shipping, tax: o.tax, discounts: o.discounts, total: o.total, refunded: o.refunded,
      tags: o.tags, note: o.note, shippingAddress: o.shippingAddress,
      lineItems: o.lineItems.slice(0, 200).map((l) => ({
        title: l.title, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice, total: l.total,
        productId: vMap.get(l.variantExternalId) ?? pMap.get(l.productExternalId) ?? (l.sku ? skus.get(l.sku.toLowerCase()) : undefined) ?? null,
      })),
    };
  }

  /** A page of orders in four round trips (contacts, product links, existing orders, one bulk write + contact dates). */
  private async importOrdersPage(storeId: string, list: NormOrder[], skus: Map<string, string>, bump: (e: string, k: string) => void) {
    const orders = [...new Map(list.map((o) => [o.externalId, o])).values()];
    if (!orders.length) return;
    const custIds = orders.map((o) => o.customerExternalId).filter(Boolean);
    const emails = orders.map((o) => o.email).filter(Boolean);
    const variantIds = orders.flatMap((o) => o.lineItems.map((l) => l.variantExternalId)).filter(Boolean);
    const productIds = orders.flatMap((o) => o.lineItems.map((l) => l.productExternalId)).filter(Boolean);
    const [contacts, links, existing] = await Promise.all([
      custIds.length || emails.length
        ? this.contactModel.find({ storeId, source: 'shopify', $or: [...(custIds.length ? [{ externalId: { $in: custIds } }] : []), ...(emails.length ? [{ email: { $in: emails } }] : [])] }).select('_id externalId email').lean()
        : Promise.resolve([] as any[]),
      variantIds.length || productIds.length
        ? this.linkModel.find({ storeId, $or: [{ entity: 'variant', externalId: { $in: variantIds } }, { entity: 'product', externalId: { $in: productIds } }] }).lean()
        : Promise.resolve([] as any[]),
      this.orderModel.find({ storeId, source: 'shopify', $or: [{ externalId: { $in: orders.map((o) => o.externalId) } }, { orderNumber: { $in: orders.map((o) => o.name).filter(Boolean) } }] }).select('_id externalId orderNumber').lean(),
    ]);
    const cById = new Map((contacts as any[]).map((c) => [c.externalId, String(c._id)]));
    const cByEmail = new Map((contacts as any[]).filter((c) => c.email).map((c) => [c.email, String(c._id)]));
    const vMap = new Map((links as any[]).filter((l) => l.entity === 'variant').map((l) => [l.externalId, l.parentLocalId]));
    const pMap = new Map((links as any[]).filter((l) => l.entity === 'product').map((l) => [l.externalId, l.localId]));
    const oById = new Map((existing as any[]).map((e) => [e.externalId, e]));
    const oByName = new Map((existing as any[]).map((e) => [e.orderNumber, e]));

    let inserts = 0;
    let updates = 0;
    const lastOrder = new Map<string, Date>();
    const ops = orders.map((o) => {
      const contactId = (o.customerExternalId ? cById.get(o.customerExternalId) : undefined) ?? (o.email ? cByEmail.get(o.email) : undefined) ?? null;
      const doc = this.orderDoc(storeId, o, contactId, vMap, pMap, skus);
      if (contactId && doc.placedAt && !(lastOrder.get(contactId) && lastOrder.get(contactId)! >= doc.placedAt)) lastOrder.set(contactId, doc.placedAt);
      const hit = oById.get(o.externalId) ?? (o.name ? oByName.get(o.name) : undefined);
      if (hit) { updates++; return { updateOne: { filter: { _id: hit._id }, update: { $set: doc } } }; }
      inserts++;
      return { insertOne: { document: doc } };
    });
    const r: any = await this.orderModel.bulkWrite(ops as any, { ordered: true });
    const modified = Number(r?.modifiedCount ?? 0);
    for (let i = 0; i < inserts; i++) bump('orders', 'created');
    for (let i = 0; i < updates; i++) bump('orders', i < modified ? 'updated' : 'unchanged');
    if (lastOrder.size) {
      await this.contactModel.bulkWrite([...lastOrder].map(([id, at]) => ({ updateOne: { filter: { _id: id }, update: { $max: { lastOrderAt: at } } } })) as any, { ordered: false });
    }
  }

  private async importOrder(storeId: string, o: NormOrder, skus: Map<string, string>, bump: (e: string, k: string) => void) {
    let contact: any = null;
    if (o.customerExternalId) contact = await this.contactModel.findOne({ storeId, source: 'shopify', externalId: o.customerExternalId }).select('_id lastOrderAt').lean();
    if (!contact && o.email) contact = await this.contactModel.findOne({ storeId, source: 'shopify', email: o.email }).select('_id lastOrderAt').lean();

    const variantIds = o.lineItems.map((l) => l.variantExternalId).filter(Boolean);
    const productIds = o.lineItems.map((l) => l.productExternalId).filter(Boolean);
    const links: any[] = variantIds.length || productIds.length
      ? await this.linkModel.find({ storeId, $or: [{ entity: 'variant', externalId: { $in: variantIds } }, { entity: 'product', externalId: { $in: productIds } }] }).lean()
      : [];
    const vMap = new Map(links.filter((l) => l.entity === 'variant').map((l) => [l.externalId, l.parentLocalId]));
    const pMap = new Map(links.filter((l) => l.entity === 'product').map((l) => [l.externalId, l.localId]));

    const doc = this.orderDoc(storeId, o, contact ? String(contact._id) : null, vMap, pMap, skus);
    const placedAt = doc.placedAt;
    let existing: any = await this.orderModel.findOne({ storeId, source: 'shopify', externalId: o.externalId }).select('_id').lean();
    if (!existing && o.name) existing = await this.orderModel.findOne({ storeId, source: 'shopify', orderNumber: o.name }).select('_id').lean();
    if (existing) {
      const r = await this.orderModel.updateOne({ _id: existing._id }, { $set: doc });
      bump('orders', r.modifiedCount ? 'updated' : 'unchanged');
    } else {
      await this.orderModel.create(doc);
      bump('orders', 'created');
    }
    if (contact && placedAt && (!contact.lastOrderAt || new Date(contact.lastOrderAt) < placedAt)) {
      await this.contactModel.updateOne({ _id: contact._id }, { $set: { lastOrderAt: placedAt } });
    }
  }

  // ── Read-only lists for the seller ─────────────────────────────────────────

  async listContacts(sellerId: string, storeId: string, query: any) {
    await this.ownStore(sellerId, storeId);
    const page = clampInt(query?.page, 1, 1, 100000);
    const limit = clampInt(query?.limit, 25, 1, 100);
    const filter: any = { storeId };
    const q = searchTerm(query?.q);
    if (q) { const rx = new RegExp(escapeRegex(q), 'i'); filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { tags: rx }]; }
    if (query?.marketing === '1') filter.acceptsEmailMarketing = true;
    const sortKey = ({ spent: 'totalSpent', orders: 'ordersCount', name: 'name', recent: 'lastOrderAt' } as Record<string, string>)[String(query?.sort)] ?? 'totalSpent';
    const [rows, total] = await Promise.all([
      this.contactModel.find(filter).sort({ [sortKey]: sortKey === 'name' ? 1 : -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.contactModel.countDocuments(filter),
    ]);
    // Contacts who have since bought on Edudeen with the same e-mail are shown as linked (nothing is merged).
    const emails = rows.map((r: any) => r.email).filter(Boolean);
    const buyers: any[] = emails.length ? await this.db.repositories.userModel.find({ email: { $in: emails } }).select('email').lean() : [];
    const onEdudeen = new Set(buyers.map((b) => String(b.email).toLowerCase()));
    return {
      success: true,
      data: {
        total, page, limit,
        contacts: rows.map((r: any) => ({
          _id: String(r._id), name: r.name, email: r.email, phone: r.phone, tags: r.tags, note: r.note,
          acceptsEmailMarketing: r.acceptsEmailMarketing, acceptsSmsMarketing: r.acceptsSmsMarketing,
          ordersCount: r.ordersCount, totalSpent: r.totalSpent, currency: r.currency, lastOrderAt: r.lastOrderAt,
          city: r.addresses?.[0]?.city ?? '', country: r.addresses?.[0]?.country ?? '', addresses: r.addresses ?? [],
          source: r.source, onEdudeen: !!r.email && onEdudeen.has(String(r.email).toLowerCase()),
        })),
      },
    };
  }

  async listImportedOrders(sellerId: string, storeId: string, query: any) {
    await this.ownStore(sellerId, storeId);
    const page = clampInt(query?.page, 1, 1, 100000);
    const limit = clampInt(query?.limit, 25, 1, 100);
    const filter: any = { storeId };
    const q = searchTerm(query?.q);
    if (q) { const rx = new RegExp(escapeRegex(q), 'i'); filter.$or = [{ orderNumber: rx }, { customerName: rx }, { email: rx }, { 'lineItems.title': rx }]; }
    if (query?.contactId && isValidObjectId(query.contactId)) filter.contactId = String(query.contactId);
    const [rows, total] = await Promise.all([
      this.orderModel.find(filter).sort({ placedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.orderModel.countDocuments(filter),
    ]);
    return { success: true, data: { total, page, limit, orders: rows.map((r: any) => ({ ...r, _id: String(r._id) })) } };
  }

  /** Sales history at a glance: totals, the last 24 months, best sellers and repeat customers. */
  async importedSummary(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    const live = { storeId, cancelledAt: null };
    const since = new Date(); since.setMonth(since.getMonth() - 23); since.setDate(1); since.setHours(0, 0, 0, 0);
    const [totals, monthly, top, repeat, contacts] = await Promise.all([
      this.orderModel.aggregate([{ $match: live }, { $group: { _id: '$currency', orders: { $sum: 1 }, revenue: { $sum: '$total' }, refunded: { $sum: '$refunded' }, first: { $min: '$placedAt' }, last: { $max: '$placedAt' } } }, { $sort: { orders: -1 } }]),
      this.orderModel.aggregate([{ $match: { ...live, placedAt: { $gte: since } } }, { $group: { _id: { m: { $dateToString: { format: '%Y-%m', date: '$placedAt' } }, c: '$currency' }, orders: { $sum: 1 }, revenue: { $sum: '$total' } } }, { $sort: { '_id.m': 1 } }]),
      this.orderModel.aggregate([{ $match: live }, { $unwind: '$lineItems' }, { $group: { _id: '$lineItems.title', units: { $sum: '$lineItems.quantity' }, revenue: { $sum: '$lineItems.total' }, productId: { $first: '$lineItems.productId' } } }, { $sort: { units: -1 } }, { $limit: 10 }]),
      this.orderModel.aggregate([{ $match: { ...live, contactId: { $ne: null } } }, { $group: { _id: '$contactId', n: { $sum: 1 } } }, { $group: { _id: null, buyers: { $sum: 1 }, repeat: { $sum: { $cond: [{ $gt: ['$n', 1] }, 1, 0] } } } }]),
      this.contactModel.countDocuments({ storeId }),
    ]);
    return {
      success: true,
      data: {
        byCurrency: totals.map((t: any) => ({ currency: t._id, orders: t.orders, revenue: t.revenue, refunded: t.refunded, first: t.first, last: t.last })),
        monthly: monthly.map((m: any) => ({ month: m._id.m, currency: m._id.c, orders: m.orders, revenue: m.revenue })),
        topProducts: top.map((t: any) => ({ title: t._id, units: t.units, revenue: t.revenue, productId: t.productId ?? null })),
        buyers: repeat[0]?.buyers ?? 0, repeatBuyers: repeat[0]?.repeat ?? 0, contacts,
      },
    };
  }

  // ── Changeover sync ────────────────────────────────────────────────────────

  /** Every 3 hours: stores in their changeover window get Shopify's new and changed items. One instance per store. */
  @Cron('17 */3 * * *')
  async syncDue() {
    const due: any[] = await this.connModel.find({ status: 'connected', syncUntil: { $gt: new Date() } }).select('storeId').lean();
    for (const c of due) {
      const run = async () => {
        try {
          const store: any = await this.db.repositories.storeModel.findOne({ _id: c.storeId, isDelete: false }).select('sellerId').lean();
          if (!store) return;
          await this.startApiImport(String(store.sellerId), c.storeId, { kind: 'sync' }, 'system');
        } catch (e) {
          if (!(e instanceof ConflictException)) this.logger.warn(`sync ${c.storeId}: ${errText(e)}`);
        }
      };
      if (this.redis?.isConnected) await this.redis.withLock(`shopify:sync:${c.storeId}`, 300_000, run).catch(() => undefined);
      else await run();
    }
  }
}
