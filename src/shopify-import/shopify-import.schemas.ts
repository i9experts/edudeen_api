/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema } from 'mongoose';

/** A store's link to its Shopify shop. Secrets are AES-256-GCM encrypted and never sent to any client. */
@Schema({ timestamps: true, collection: 'shopify_connections' })
export class ShopifyConnection {
  @Prop({ type: String, required: true, unique: true, index: true }) storeId: string;
  /** "<name>.myshopify.com" — the only host ever contacted. */
  @Prop({ type: String, required: true }) shopDomain: string;
  /** client_credentials = Dev Dashboard app (Client ID + secret); access_token = a legacy custom app's token. */
  @Prop({ type: String, enum: ['client_credentials', 'access_token'], required: true }) authType: string;
  @Prop({ type: String, default: null }) clientId: string | null;
  @Prop({ type: String, default: null, select: false }) clientSecretEnc: string | null;
  @Prop({ type: String, default: null, select: false }) accessTokenEnc: string | null;
  @Prop({ type: Date, default: null }) tokenExpiresAt: Date | null;
  @Prop({ type: [String], default: [] }) scopes: string[];
  @Prop({ type: String, default: '' }) shopName: string;
  @Prop({ type: String, default: '' }) shopCurrency: string;
  @Prop({ type: String, enum: ['connected', 'error', 'disconnected'], default: 'connected' }) status: string;
  @Prop({ type: String, default: '' }) lastError: string;
  @Prop({ type: String, default: null }) connectedBy: string | null;
  /** Changeover sync runs every few hours until this date (30 days after the first full import). */
  @Prop({ type: Date, default: null }) syncUntil: Date | null;
  @Prop({ type: Date, default: null }) lastSyncAt: Date | null;
  /** Per entity: the newest Shopify updated_at already read, so a sync only fetches what changed. */
  @Prop({ type: MSchema.Types.Mixed, default: {} }) watermarks: Record<string, string>;
}
export type ShopifyConnectionDocument = HydratedDocument<ShopifyConnection>;
export const ShopifyConnectionSchema = SchemaFactory.createForClass(ShopifyConnection);

export const IMPORT_ENTITIES = ['products', 'customers', 'orders'] as const;
export type ImportEntity = (typeof IMPORT_ENTITIES)[number];

@Schema({ _id: false })
export class ImportCounts {
  @Prop({ type: Number, default: 0 }) seen: number;
  @Prop({ type: Number, default: 0 }) created: number;
  @Prop({ type: Number, default: 0 }) updated: number;
  @Prop({ type: Number, default: 0 }) unchanged: number;
  @Prop({ type: Number, default: 0 }) skipped: number;
  @Prop({ type: Number, default: 0 }) failed: number;
}

/** One import or sync run, with live counts and a report of everything that needs the seller's attention. */
@Schema({ timestamps: true, collection: 'shopify_import_jobs' })
export class ShopifyImportJob {
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, enum: ['api', 'csv'], required: true }) source: string;
  @Prop({ type: String, enum: ['full', 'sync'], required: true }) kind: string;
  @Prop({ type: [String], default: [] }) entities: string[];
  @Prop({ type: String, enum: ['queued', 'running', 'done', 'failed', 'cancelled'], default: 'queued' }) status: string;
  @Prop({ type: String, default: '' }) stage: string;
  @Prop({ type: Object, default: {} }) totals: Record<string, number>;
  @Prop({ type: Object, default: {} }) counts: Record<string, ImportCounts>;
  /** What the seller should look at: changed titles, placeholder weights, failed items… (capped at 2000). */
  @Prop({ type: [Object], default: [] }) issues: { entity: string; level: 'info' | 'warning' | 'error'; ref: string; title: string; message: string; localId?: string }[];
  @Prop({ type: String, default: '' }) error: string;
  @Prop({ type: String, default: null }) startedBy: string | null;
  @Prop({ type: Date, default: null }) startedAt: Date | null;
  @Prop({ type: Date, default: null }) finishedAt: Date | null;
  /** Updated while running; a running job whose heartbeat stopped (server restart) can be started again. */
  @Prop({ type: Date, default: null }) heartbeatAt: Date | null;
  @Prop({ type: Boolean, default: false }) cancelRequested: boolean;
}
export type ShopifyImportJobDocument = HydratedDocument<ShopifyImportJob>;
export const ShopifyImportJobSchema = SchemaFactory.createForClass(ShopifyImportJob);
ShopifyImportJobSchema.index({ storeId: 1, createdAt: -1 });

/** Shopify record ↔ Edudeen record, so a re-import or sync updates instead of duplicating. */
@Schema({ timestamps: true, collection: 'shopify_import_links' })
export class ShopifyImportLink {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, enum: ['product', 'variant', 'contact', 'order'], required: true }) entity: string;
  @Prop({ type: String, required: true }) externalId: string;
  @Prop({ type: String, required: true }) localId: string;
  /** Products: Shopify handle (a CSV import is keyed by it); variants: the parent product's local id. */
  @Prop({ type: String, default: '' }) handle: string;
  @Prop({ type: String, default: '' }) parentLocalId: string;
  /** Hash of the Shopify data last written, so an unchanged record is skipped. */
  @Prop({ type: String, default: '' }) hash: string;
  /** When Edudeen last wrote this record: a later local edit means the seller changed it here (never overwritten). */
  @Prop({ type: Date, default: null }) syncedAt: Date | null;
}
export type ShopifyImportLinkDocument = HydratedDocument<ShopifyImportLink>;
export const ShopifyImportLinkSchema = SchemaFactory.createForClass(ShopifyImportLink);
ShopifyImportLinkSchema.index({ storeId: 1, entity: 1, externalId: 1 }, { unique: true });
ShopifyImportLinkSchema.index({ storeId: 1, entity: 1, handle: 1 });
ShopifyImportLinkSchema.index({ storeId: 1, entity: 1, localId: 1 });

@Schema({ _id: false })
export class ContactAddress {
  @Prop({ type: String, default: '' }) name: string;
  @Prop({ type: String, default: '' }) company: string;
  @Prop({ type: String, default: '' }) address1: string;
  @Prop({ type: String, default: '' }) address2: string;
  @Prop({ type: String, default: '' }) city: string;
  @Prop({ type: String, default: '' }) province: string;
  @Prop({ type: String, default: '' }) country: string;
  @Prop({ type: String, default: '' }) zip: string;
  @Prop({ type: String, default: '' }) phone: string;
}

/**
 * A store's own customer record brought from another platform. Not an Edudeen account: nobody is signed up and no
 * e-mail is sent. When a contact later buys on Edudeen with the same e-mail or phone, the list shows the link.
 */
@Schema({ timestamps: true, collection: 'store_contacts' })
export class StoreContact {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, enum: ['shopify'], default: 'shopify' }) source: string;
  @Prop({ type: String, required: true }) externalId: string;
  @Prop({ type: String, default: '' }) firstName: string;
  @Prop({ type: String, default: '' }) lastName: string;
  @Prop({ type: String, default: '' }) name: string;
  @Prop({ type: String, default: '' }) email: string;
  @Prop({ type: String, default: '' }) phone: string;
  @Prop({ type: Boolean, default: false }) acceptsEmailMarketing: boolean;
  @Prop({ type: Boolean, default: false }) acceptsSmsMarketing: boolean;
  @Prop({ type: Number, default: 0 }) ordersCount: number;
  @Prop({ type: Number, default: 0 }) totalSpent: number;
  @Prop({ type: String, default: '' }) currency: string;
  @Prop({ type: [String], default: [] }) tags: string[];
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: [ContactAddress], default: [] }) addresses: ContactAddress[];
  @Prop({ type: Date, default: null }) sourceCreatedAt: Date | null;
  @Prop({ type: Date, default: null }) lastOrderAt: Date | null;
}
export type StoreContactDocument = HydratedDocument<StoreContact>;
export const StoreContactSchema = SchemaFactory.createForClass(StoreContact);
StoreContactSchema.index({ storeId: 1, source: 1, externalId: 1 }, { unique: true });
StoreContactSchema.index({ storeId: 1, email: 1 });
StoreContactSchema.index({ storeId: 1, totalSpent: -1 });

@Schema({ _id: false })
export class ImportedLineItem {
  @Prop({ type: String, default: '' }) title: string;
  @Prop({ type: String, default: '' }) variantTitle: string;
  @Prop({ type: String, default: '' }) sku: string;
  @Prop({ type: Number, default: 0 }) quantity: number;
  @Prop({ type: Number, default: 0 }) unitPrice: number;
  @Prop({ type: Number, default: 0 }) total: number;
  /** The Edudeen product it was imported as, when known. */
  @Prop({ type: String, default: null }) productId: string | null;
}

/**
 * A past sale from another platform, READ-ONLY. Lives in its own collection, so it never reaches payouts,
 * commission, the accounting books, stock or the buyer side: it is history the seller can look at.
 */
@Schema({ timestamps: true, collection: 'imported_orders' })
export class ImportedOrder {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, enum: ['shopify'], default: 'shopify' }) source: string;
  @Prop({ type: String, required: true }) externalId: string;
  @Prop({ type: String, default: '' }) orderNumber: string;
  @Prop({ type: String, default: null }) contactId: string | null;
  @Prop({ type: String, default: '' }) customerName: string;
  @Prop({ type: String, default: '' }) email: string;
  @Prop({ type: String, default: '' }) phone: string;
  @Prop({ type: Date, default: null }) placedAt: Date | null;
  @Prop({ type: Date, default: null }) cancelledAt: Date | null;
  @Prop({ type: String, default: '' }) financialStatus: string;
  @Prop({ type: String, default: '' }) fulfillmentStatus: string;
  @Prop({ type: String, default: '' }) currency: string;
  @Prop({ type: Number, default: 0 }) subtotal: number;
  @Prop({ type: Number, default: 0 }) shipping: number;
  @Prop({ type: Number, default: 0 }) tax: number;
  @Prop({ type: Number, default: 0 }) discounts: number;
  @Prop({ type: Number, default: 0 }) total: number;
  @Prop({ type: Number, default: 0 }) refunded: number;
  @Prop({ type: [String], default: [] }) tags: string[];
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: ContactAddress, default: null }) shippingAddress: ContactAddress | null;
  @Prop({ type: [ImportedLineItem], default: [] }) lineItems: ImportedLineItem[];
}
export type ImportedOrderDocument = HydratedDocument<ImportedOrder>;
export const ImportedOrderSchema = SchemaFactory.createForClass(ImportedOrder);
ImportedOrderSchema.index({ storeId: 1, source: 1, externalId: 1 }, { unique: true });
ImportedOrderSchema.index({ storeId: 1, placedAt: -1 });
ImportedOrderSchema.index({ storeId: 1, contactId: 1 });
