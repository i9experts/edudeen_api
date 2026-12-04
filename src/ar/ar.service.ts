/* eslint-disable prettier/prettier */
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import { Model, isValidObjectId } from 'mongoose';
import { randomBytes, randomUUID } from 'crypto';
import { v2 as cloudinary } from 'cloudinary';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { PaymentGatewayService } from '../stripe-billing/payment-gateway/payment-gateway.service';
import { EntitlementsService } from '../platform-plans/entitlements.service';
import { UploadService } from '../upload/upload.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import { assertRasterImage, looksLikeMarkup, sniffKind } from '../common/file-signature.util';
import { escapeRegex } from '../common/query-safety.util';
import { StaffRole } from '../staff/staff.schemas';
import { effectivePermissions } from '../staff/permissions';
import { ArProject, ArScanDaily, ArSettings } from './ar.schemas';
import {
  AR_ASSET_EXTENSIONS, AR_ASSET_LIMITS, DEFAULT_RATE_CARD, RateCard, normaliseRateCard, AR_LANGUAGES, AR_STATUSES, AR_STATUS_LABEL, ArAssetKind, ArStatus,
  MAX_BRIEF_ATTACHMENTS, MAX_MESSAGE_LENGTH, cleanPlace, deviceFromUserAgent, instalmentsFor, isAllowedAssetUrl, isArCode,
  newArCode, newPreviewToken, normalisePages, normaliseQuote, pagesSignature, payableInstalment, pktDay, statusAfterApproval,
  statusAfterPayment, stripeUnitAmount,
} from './ar.util';

const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/+$/, '');
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const INSTALMENT_LABEL: Record<string, string> = { full: 'full payment', advance: 'advance', balance: 'balance' };
const PLAN_STATUSES_OK = ['active', 'trialing', 'past_due'];
/** Statuses in which the seller can open the phone preview. */
const PREVIEW_STATUSES: string[] = ['in_review', 'approved', 'live', 'paused'];

@Injectable()
export class ArService {
  private readonly logger = new Logger('ArStudio');

  constructor(
    @InjectModel(ArProject.name) private readonly arModel: Model<ArProject>,
    @InjectModel(ArScanDaily.name) private readonly scanModel: Model<ArScanDaily>,
    @InjectModel(StaffRole.name) private readonly roles: Model<StaffRole>,
    @InjectModel(ArSettings.name) private readonly settingsModel: Model<ArSettings>,
    private readonly db: DatabaseService,
    private readonly activityLog: ActivityLogService,
    private readonly notifications: NotificationsService,
    private readonly gateway: PaymentGatewayService,
    private readonly entitlements: EntitlementsService,
    @Optional() private readonly uploads?: UploadService,
    @Optional() private readonly adminConfig?: AdminConfigService,
  ) {}

  // ── shared helpers ────────────────────────────────────────────────────────

  private async ownStore(sellerId: string, storeId: string) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('Invalid store');
    const store: any = await this.db.repositories.storeModel
      .findOne({ _id: storeId, sellerId, isDelete: false }).select('name sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    return store;
  }

  /** AR Studio is offered to stores on a paid Edudeen plan. */
  async eligibility(storeId: string): Promise<{ eligible: boolean; planName: string; reason: string }> {
    const active = await this.entitlements.getActivePlanForStore(storeId).catch(() => null);
    const plan: any = active?.plan;
    const sub: any = active?.subscription;
    const planName = plan?.name ?? 'Free';
    if (!plan || plan.isFree) return { eligible: false, planName, reason: 'AR Studio is part of Edudeen\'s paid plans. Upgrade your plan to request AR for your books.' };
    if (!PLAN_STATUSES_OK.includes(sub?.status)) return { eligible: false, planName, reason: 'Your plan is not active. Renew it to request AR for your books.' };
    return { eligible: true, planName, reason: '' };
  }

  private async sellerProject(sellerId: string, storeId: string, id: string) {
    await this.ownStore(sellerId, storeId);
    if (!isValidObjectId(id)) throw new NotFoundException('AR project not found');
    const p = await this.arModel.findOne({ _id: id, storeId, sellerId });
    if (!p) throw new NotFoundException('AR project not found');
    return p;
  }

  private async adminProject(id: string, withToken = false) {
    if (!isValidObjectId(id)) throw new NotFoundException('AR project not found');
    const q = this.arModel.findById(id);
    const p = withToken ? await q.select('+previewToken') : await q;
    if (!p) throw new NotFoundException('AR project not found');
    return p;
  }

  private async adminName(adminId: string) {
    const a: any = isValidObjectId(adminId) ? await this.db.repositories.adminModel.findById(adminId).select('name').lean() : null;
    return a?.name || 'Edudeen team';
  }

  private pushHistory(p: any, status: string, by: string, note = '') {
    p.history.push({ status, at: new Date(), by, note: note.slice(0, 300) });
  }

  private setStatus(p: any, status: ArStatus, by: string, note = '') {
    if (p.status === status) return;
    p.status = status;
    if (status === 'live' && !p.liveAt) p.liveAt = new Date();
    this.pushHistory(p, status, by, note);
  }

  private viewerUrl(code: string, token?: string | null) {
    return `${WEB()}/ar/${code}${token ? `?preview=${encodeURIComponent(token)}` : ''}`;
  }

  /** The seller's view: no internal note, no Edudeen-only fields; the phone preview once there is something to see. */
  private sellerView(p: any, token?: string | null) {
    const o = typeof p.toObject === 'function' ? p.toObject() : p;
    const canPreview = PREVIEW_STATUSES.includes(o.status);
    return {
      _id: String(o._id), code: o.code, title: o.title, status: o.status, statusLabel: AR_STATUS_LABEL[o.status as ArStatus] ?? o.status,
      source: o.source, productId: o.productId, brief: o.brief, quote: o.quote,
      payments: (o.payments ?? []).map((x: any) => ({
        key: x.key, amount: x.amount, currency: x.currency, status: x.status, method: x.method,
        submittedAt: x.submittedAt, paidAt: x.paidAt, rejectReason: x.rejectReason, reference: x.reference,
      })),
      messages: o.messages ?? [], history: o.history ?? [],
      pageCount: (o.pages ?? []).length, liveAt: o.liveAt, scanCount: o.scanCount ?? 0,
      viewerUrl: o.status === 'live' ? this.viewerUrl(o.code) : null,
      previewUrl: canPreview && token ? this.viewerUrl(o.code, token) : null,
      createdAt: o.createdAt, updatedAt: o.updatedAt,
    };
  }

  private summary(o: any) {
    const paid = (o.payments ?? []).filter((x: any) => x.status === 'paid').reduce((s: number, x: any) => s + x.amount, 0);
    return {
      _id: String(o._id), code: o.code, title: o.title, status: o.status, statusLabel: AR_STATUS_LABEL[o.status as ArStatus] ?? o.status,
      storeId: o.storeId, source: o.source, currency: o.quote?.currency ?? null, total: o.quote?.total ?? null, paid,
      awaitingProof: (o.payments ?? []).some((x: any) => x.status === 'submitted'),
      pageCount: (o.pages ?? []).length, requestedPages: o.brief?.pageCount ?? null, scanCount: o.scanCount ?? 0,
      assignedTo: o.assignedTo, createdAt: o.createdAt, updatedAt: o.updatedAt,
      lastMessageFrom: o.messages?.length ? o.messages[o.messages.length - 1].from : null,
    };
  }

  private normaliseBrief(body: any) {
    const pageCount = Number(body?.pageCount);
    if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 1000) throw new BadRequestException('How many pages should have AR? Enter 1 to 1,000.');
    const description = str(body?.description, 4000);
    if (description.length < 10) throw new BadRequestException('Describe what should come alive on the pages (at least a sentence).');
    const language = AR_LANGUAGES.includes(body?.language) ? body.language : 'en';
    let deadline: Date | null = null;
    if (body?.deadline) {
      const d = new Date(body.deadline);
      if (Number.isNaN(d.getTime())) throw new BadRequestException('Invalid deadline');
      deadline = d;
    }
    const raw = Array.isArray(body?.attachments) ? body.attachments : [];
    if (raw.length > MAX_BRIEF_ATTACHMENTS) throw new BadRequestException(`At most ${MAX_BRIEF_ATTACHMENTS} files`);
    const attachments = raw
      .filter((a: any) => isAllowedAssetUrl(a?.url))
      .map((a: any) => ({ url: a.url, name: str(a?.name, 120) || 'File', kind: str(a?.kind, 20) || 'file' }));
    return {
      pageCount, description, language, deadline, attachments,
      subjects: str(body?.subjects, 200), classLevel: str(body?.classLevel, 100), contactPhone: str(body?.contactPhone, 30),
    };
  }

  private async newCode(): Promise<string> {
    for (let i = 0; i < 6; i++) {
      const code = newArCode();
      if (!(await this.arModel.exists({ code }))) return code;
    }
    throw new ConflictException('Could not create a code, try again');
  }

  private async validProductId(storeId: string, productId: unknown): Promise<string | null> {
    if (!productId) return null;
    if (!isValidObjectId(productId)) throw new BadRequestException('Invalid product');
    const ok = await this.db.repositories.productModel.exists({ _id: productId, storeId, isDelete: false });
    if (!ok) throw new BadRequestException('That product is not in this store');
    return String(productId);
  }

  // ── notifications ─────────────────────────────────────────────────────────

  /** Edudeen people who handle AR: the owner accounts and staff with ar.manage. */
  private async teamRecipients(): Promise<string[]> {
    const admins: any[] = await this.db.repositories.adminModel
      .find({ isDelete: { $ne: true }, status: { $ne: 'suspended' } })
      .select('isStaff staffStatus staffRoleId permissionsAdd permissionsRemove').lean();
    const roleIds = [...new Set(admins.map((a) => a.staffRoleId).filter(Boolean))];
    const roles: any[] = roleIds.length ? await this.roles.find({ _id: { $in: roleIds } }).select('permissions').lean() : [];
    const rolePerms = new Map(roles.map((r) => [String(r._id), r.permissions ?? []]));
    return admins
      .filter((a) => !a.isStaff || ((!a.staffStatus || a.staffStatus === 'active')
        && effectivePermissions(rolePerms.get(String(a.staffRoleId)) ?? [], a.permissionsAdd, a.permissionsRemove).includes('ar.manage')))
      .map((a) => String(a._id));
  }

  private async notifyTeam(p: any, title: string, body: string, withEmail = false) {
    try {
      const store: any = await this.db.repositories.storeModel.findById(p.storeId).select('name').lean();
      const fullBody = `${store?.name ?? 'A store'}: ${body}`;
      const link = `/admin/ar/${p._id}`;
      for (const id of await this.teamRecipients()) {
        await this.notifications.notify({
          recipientId: id, recipientRole: 'admin', type: NOTIFICATION_TYPES.AR_UPDATE, title, body: fullBody,
          email: withEmail ? { subject: title, html: `<p>${escapeHtml(fullBody)}</p><p><a href="${WEB()}${link}">Open in AR Studio</a></p>` } : undefined,
          data: { type: 'ar_update', projectId: String(p._id), link, tag: `ar-${p._id}` },
        });
      }
    } catch (err: any) {
      this.logger.warn(`AR team notification failed: ${err?.message}`);
    }
  }

  private async notifySeller(p: any, title: string, body: string, withEmail = false) {
    try {
      const link = `/store/${p.storeId}/ar/${p._id}`;
      await this.notifications.notify({
        recipientId: p.sellerId, recipientRole: 'seller', type: NOTIFICATION_TYPES.AR_UPDATE, title, body,
        email: withEmail ? { subject: title, html: `<p>${escapeHtml(body)}</p><p><a href="${WEB()}${link}">Open AR Studio</a></p>` } : undefined,
        data: { type: 'ar_update', projectId: String(p._id), storeId: p.storeId, link, tag: `ar-${p._id}` },
      });
    } catch (err: any) {
      this.logger.warn(`AR seller notification failed: ${err?.message}`);
    }
  }

  private log(p: any, action: string, description: string, actorId: string, actorRole: 'seller' | 'admin' | 'system') {
    void this.activityLog.log({
      storeId: p.storeId, category: 'ar', action, description, actorId, actorRole, targetId: String(p._id), targetType: 'ar_project',
    } as any).catch(() => undefined);
  }

  // ── seller ────────────────────────────────────────────────────────────────

  async sellerOverview(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    const [elig, rows] = await Promise.all([
      this.eligibility(storeId),
      this.arModel.find({ storeId, sellerId }).sort({ createdAt: -1 }).limit(200).lean(),
    ]);
    return { success: true, data: { ...elig, projects: rows.map((r) => this.summary(r)) } };
  }

  async sellerCreate(sellerId: string, storeId: string, body: any) {
    await this.ownStore(sellerId, storeId);
    const elig = await this.eligibility(storeId);
    if (!elig.eligible) throw new ForbiddenException(elig.reason);
    const title = str(body?.title, 150);
    if (!title) throw new BadRequestException('Enter the book title');
    const open = await this.arModel.countDocuments({ storeId, status: { $in: ['new', 'quoted'] } });
    if (open >= 10) throw new BadRequestException('You already have 10 requests waiting for a quote. Edudeen will reply to those first.');
    const brief = this.normaliseBrief(body);
    const productId = await this.validProductId(storeId, body?.productId);
    const p = new this.arModel({
      code: await this.newCode(), storeId, sellerId, productId, title, brief, source: 'seller', status: 'new',
      previewToken: newPreviewToken(), history: [{ status: 'new', at: new Date(), by: 'seller', note: '' }],
    });
    await p.save();
    this.log(p, 'ar_requested', `AR requested for "${title}" (${brief.pageCount} pages)`, sellerId, 'seller');
    void this.notifyTeam(p, `New AR request: ${title}`, `${brief.pageCount} page(s) requested.`, true);
    return { success: true, message: 'Request sent. Edudeen will reply with a quote.', data: this.sellerView(p) };
  }

  async sellerGet(sellerId: string, storeId: string, id: string) {
    await this.sellerProject(sellerId, storeId, id);
    const p: any = await this.arModel.findById(id).select('+previewToken').lean();
    return { success: true, data: this.sellerView(p, p.previewToken) };
  }

  async sellerMessage(sellerId: string, storeId: string, id: string, body: any) {
    const p = await this.sellerProject(sellerId, storeId, id);
    const text = str(body?.body, MAX_MESSAGE_LENGTH);
    if (!text) throw new BadRequestException('Write a message');
    const store = await this.ownStore(sellerId, storeId);
    p.messages.push({ id: randomUUID(), from: 'seller', authorId: sellerId, authorName: store.name, body: text, at: new Date(), attachments: [] });
    await p.save();
    void this.notifyTeam(p, `Message about AR: ${p.title}`, text.slice(0, 140));
    return this.sellerGet(sellerId, storeId, id);
  }

  async sellerAcceptQuote(sellerId: string, storeId: string, id: string) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (p.status !== 'quoted' || !p.quote) throw new BadRequestException('There is no quote waiting for you.');
    if (p.quote.validUntil && new Date(p.quote.validUntil) < new Date()) throw new BadRequestException('This quote has expired. Ask Edudeen for a new one.');
    const insts = instalmentsFor(p.quote.total, p.quote.advancePercent, p.quote.currency);
    p.payments = insts.map((i) => ({ key: i.key, amount: i.amount, currency: p.quote.currency, status: 'due', method: null, reference: '', rejectReason: '' }));
    p.quote = { ...p.quote, acceptedAt: new Date() };
    p.markModified('quote');
    this.setStatus(p, insts.length ? 'accepted' : 'in_production', 'seller', 'Quote accepted');
    await p.save();
    this.log(p, 'ar_quote_accepted', `AR quote accepted: ${p.quote.currency} ${p.quote.total}`, sellerId, 'seller');
    void this.notifyTeam(p, `Quote accepted: ${p.title}`, insts.length ? `Waiting for the ${INSTALMENT_LABEL[insts[0].key]}.` : 'Free project: production can start.', true);
    return this.sellerGet(sellerId, storeId, id);
  }

  async sellerDeclineQuote(sellerId: string, storeId: string, id: string, body: any) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (p.status !== 'quoted' || !p.quote) throw new BadRequestException('There is no quote waiting for you.');
    const reason = str(body?.reason, 500);
    p.quote = { ...p.quote, declinedAt: new Date(), declineReason: reason };
    p.markModified('quote');
    this.setStatus(p, 'declined', 'seller', reason);
    await p.save();
    void this.notifyTeam(p, `Quote declined: ${p.title}`, reason || 'No reason given.', true);
    return this.sellerGet(sellerId, storeId, id);
  }

  async sellerCancel(sellerId: string, storeId: string, id: string) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (!['new', 'quoted', 'accepted', 'declined'].includes(p.status)) throw new BadRequestException('Production has started, so this request cannot be cancelled here. Message Edudeen instead.');
    if ((p.payments ?? []).some((x: any) => x.status === 'paid' || x.status === 'submitted')) throw new BadRequestException('A payment was made. Message Edudeen to cancel.');
    this.setStatus(p, 'cancelled', 'seller');
    await p.save();
    void this.notifyTeam(p, `AR request cancelled: ${p.title}`, 'The seller cancelled the request.');
    return this.sellerGet(sellerId, storeId, id);
  }

  async sellerApprove(sellerId: string, storeId: string, id: string) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (p.status !== 'in_review') throw new BadRequestException('There is nothing waiting for your review.');
    const next = statusAfterApproval(p.payments ?? []);
    this.setStatus(p, next, 'seller', 'Approved by the seller');
    await p.save();
    this.log(p, 'ar_approved', `AR approved for "${p.title}"`, sellerId, 'seller');
    void this.notifyTeam(p, `AR approved: ${p.title}`, next === 'live' ? 'It is live now.' : 'Waiting for the balance payment.', true);
    if (next === 'live') void this.notifySeller(p, `Your AR is live: ${p.title}`, 'Readers can now scan your book. Download the QR codes from AR Studio and print them in the book.', true);
    return this.sellerGet(sellerId, storeId, id);
  }

  async sellerRequestChanges(sellerId: string, storeId: string, id: string, body: any) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (p.status !== 'in_review') throw new BadRequestException('There is nothing waiting for your review.');
    const text = str(body?.body, MAX_MESSAGE_LENGTH);
    if (text.length < 5) throw new BadRequestException('Tell Edudeen what to change');
    const store = await this.ownStore(sellerId, storeId);
    p.messages.push({ id: randomUUID(), from: 'seller', authorId: sellerId, authorName: store.name, body: `Changes requested: ${text}`, at: new Date(), attachments: [] });
    this.setStatus(p, 'in_production', 'seller', 'Changes requested');
    await p.save();
    void this.notifyTeam(p, `Changes requested: ${p.title}`, text.slice(0, 160), true);
    return this.sellerGet(sellerId, storeId, id);
  }

  // ── payments ──────────────────────────────────────────────────────────────

  async sellerPayByCard(sellerId: string, storeId: string, id: string, body: any) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (!['accepted', 'in_production', 'in_review', 'approved', 'live'].includes(p.status)) throw new BadRequestException('Nothing to pay on this project right now.');
    const key = String(body?.instalment ?? '');
    const check = payableInstalment(p.payments ?? [], key);
    if (!check.ok) throw new BadRequestException(check.reason);
    const stripe: any = this.gateway.stripeClient;
    if (!stripe) throw new ServiceUnavailableException('Card payments are not available right now. Please pay by bank transfer.');
    const inst = p.payments.find((x: any) => x.key === key);
    const seller: any = await this.db.repositories.sellerModel.findById(sellerId).select('email').lean();
    const base = `${WEB()}/store/${storeId}/ar/${id}`;
    const meta = { arProjectId: String(p._id), arInstalment: key };
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        quantity: 1,
        price_data: {
          currency: String(inst.currency).toLowerCase(),
          unit_amount: stripeUnitAmount(inst.amount),
          product_data: { name: `Edudeen AR Studio: ${p.title} (${INSTALMENT_LABEL[key] ?? key})` },
        },
      }],
      success_url: `${base}?paid={CHECKOUT_SESSION_ID}`,
      cancel_url: base,
      metadata: meta,
      payment_intent_data: { metadata: meta, description: `AR Studio ${p.code} ${key}` },
      ...(seller?.email ? { customer_email: seller.email } : {}),
    });
    inst.stripeSessionId = session.id;
    p.markModified('payments');
    await p.save();
    return { success: true, data: { url: session.url } };
  }

  /** Called when the seller returns from Stripe: checks the session with Stripe itself (never trusts the browser). */
  async sellerConfirmCard(sellerId: string, storeId: string, id: string, body: any) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    const sessionId = str(body?.sessionId, 200);
    const stripe: any = this.gateway.stripeClient;
    if (!stripe || !sessionId.startsWith('cs_')) throw new BadRequestException('Invalid payment session');
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session?.metadata?.arProjectId !== String(p._id)) throw new BadRequestException('This payment belongs to another project');
    if (session.payment_status === 'paid') {
      const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
      await this.markPaid(String(p._id), session.metadata.arInstalment, { method: 'card', stripePaymentIntentId: pi, by: 'stripe' });
    }
    return this.sellerGet(sellerId, storeId, id);
  }

  @OnEvent('stripe.payment_intent.succeeded')
  async onStripePaid(pi: any): Promise<void> {
    const projectId = pi?.metadata?.arProjectId;
    const key = pi?.metadata?.arInstalment;
    if (!projectId || !key) return; // not an AR payment
    await this.markPaid(projectId, key, { method: 'card', stripePaymentIntentId: pi.id, by: 'stripe' }).catch((err) =>
      this.logger.error(`AR payment ${pi.id} could not be recorded: ${err?.message}`));
  }

  /** Marks an instalment paid exactly once (atomic), then moves the project on and tells both sides. */
  async markPaid(projectId: string, key: string, opts: { method: string; stripePaymentIntentId?: string | null; by: string; note?: string }) {
    if (!isValidObjectId(projectId)) return false;
    const res = await this.arModel.updateOne(
      { _id: projectId, payments: { $elemMatch: { key, status: { $ne: 'paid' } } } },
      { $set: {
        'payments.$.status': 'paid', 'payments.$.paidAt': new Date(), 'payments.$.method': opts.method,
        'payments.$.stripePaymentIntentId': opts.stripePaymentIntentId ?? null, 'payments.$.reviewedBy': opts.by, 'payments.$.rejectReason': '',
      } },
    );
    if (!res.modifiedCount) return false;
    const p: any = await this.arModel.findById(projectId);
    const inst = p.payments.find((x: any) => x.key === key);
    const before = p.status;
    const next = statusAfterPayment(p.status, p.payments);
    this.setStatus(p, next, opts.by, `${INSTALMENT_LABEL[key] ?? key} received`);
    this.pushHistory(p, 'payment', opts.by, `${inst.currency} ${inst.amount.toLocaleString()} ${INSTALMENT_LABEL[key] ?? key} received (${opts.method})${opts.note ? `: ${opts.note}` : ''}`);
    await p.save();
    this.log(p, 'ar_payment_received', `AR ${key} received: ${inst.currency} ${inst.amount}`, opts.by, opts.by === 'stripe' ? 'system' : 'admin');
    const amount = `${inst.currency} ${inst.amount.toLocaleString()}`;
    void this.notifySeller(p, `Payment received: ${p.title}`,
      next === 'in_production' && before !== next ? `We received your ${INSTALMENT_LABEL[key]} of ${amount}. Production has started.`
        : next === 'live' && before !== next ? `We received your ${INSTALMENT_LABEL[key]} of ${amount}. Your AR is live now.`
          : `We received your ${INSTALMENT_LABEL[key]} of ${amount}. Thank you.`, true);
    void this.notifyTeam(p, `Payment received: ${p.title}`, `${amount} (${INSTALMENT_LABEL[key]}, ${opts.method}).`, true);
    return true;
  }

  /** Edudeen's own account for bank transfers (the same details Premium and plan payments use). */
  async sellerBankDetails(sellerId: string, storeId: string) {
    await this.ownStore(sellerId, storeId);
    const dp: any = await this.adminConfig?.getPlatformTransferDetails().catch(() => null);
    if (!dp) throw new BadRequestException('Bank transfer is not available right now. Pay by card or ask Edudeen in the messages.');
    return {
      success: true,
      data: {
        payeeName: dp.accountTitle ?? 'Edudeen', bankName: dp.bankName ?? null, accountTitle: dp.accountTitle ?? null,
        accountNumber: dp.accountNumber ?? null, iban: dp.iban ?? null, jazzcashNumber: dp.jazzcashNumber ?? null,
        easypaisaNumber: dp.easypaisaNumber ?? null, instructions: dp.instructions ?? null, qrImageUrl: dp.qrImageUrl || null,
      },
    };
  }

  async sellerPayByBank(sellerId: string, storeId: string, id: string, body: any, file?: Express.Multer.File) {
    const p: any = await this.sellerProject(sellerId, storeId, id);
    if (!['accepted', 'in_production', 'in_review', 'approved', 'live'].includes(p.status)) throw new BadRequestException('Nothing to pay on this project right now.');
    const key = String(body?.instalment ?? '');
    const check = payableInstalment(p.payments ?? [], key);
    if (!check.ok) throw new BadRequestException(check.reason);
    if (!file) throw new BadRequestException('Attach the bank receipt (photo or PDF)');
    if (!this.uploads) throw new ServiceUnavailableException('Uploads are not available right now');
    const kind = sniffKind(file.buffer);
    if (!['jpeg', 'png', 'webp', 'pdf'].includes(kind)) throw new BadRequestException('The receipt must be a photo (jpg, png, webp) or a PDF');
    const up = await this.uploads.uploadPrivateFile(file, 'private/ar-payment-proofs');
    const inst = p.payments.find((x: any) => x.key === key);
    inst.status = 'submitted';
    inst.method = 'bank';
    inst.proofUrl = `${up.resourceType}|${up.publicId}`;
    inst.reference = str(body?.reference, 120);
    inst.submittedAt = new Date();
    inst.rejectReason = '';
    p.markModified('payments');
    this.pushHistory(p, 'payment', 'seller', `Bank transfer for the ${INSTALMENT_LABEL[key]} sent for checking`);
    await p.save();
    void this.notifyTeam(p, `Bank transfer to check: ${p.title}`, `${inst.currency} ${inst.amount.toLocaleString()} (${INSTALMENT_LABEL[key]}). Check the receipt and approve it.`, true);
    return this.sellerGet(sellerId, storeId, id);
  }

  // ── stats (seller and admin) ──────────────────────────────────────────────

  async stats(projectId: string, daysRaw?: unknown) {
    const days = Math.min(365, Math.max(1, Number(daysRaw) || 30));
    const from = pktDay(new Date(Date.now() - (days - 1) * 86400000));
    const match = { projectId, day: { $gte: from } };
    const [byDay, byPage, byCity, byDevice] = await Promise.all([
      this.scanModel.aggregate([{ $match: match }, { $group: { _id: { day: '$day', event: '$event' }, n: { $sum: '$count' } } }]),
      this.scanModel.aggregate([{ $match: { ...match, event: 'page' } }, { $group: { _id: '$pageId', n: { $sum: '$count' } } }, { $sort: { n: -1 } }]),
      this.scanModel.aggregate([{ $match: { ...match, event: 'open' } }, { $group: { _id: { city: '$city', country: '$country' }, n: { $sum: '$count' } } }, { $sort: { n: -1 } }, { $limit: 20 }]),
      this.scanModel.aggregate([{ $match: { ...match, event: 'open' } }, { $group: { _id: '$device', n: { $sum: '$count' } } }, { $sort: { n: -1 } }]),
    ]);
    const daysList: { day: string; opens: number; pages: number }[] = [];
    for (let i = days - 1; i >= 0; i--) daysList.push({ day: pktDay(new Date(Date.now() - i * 86400000)), opens: 0, pages: 0 });
    const idx = new Map(daysList.map((d, i) => [d.day, i]));
    for (const r of byDay) {
      const i = idx.get(r._id.day);
      if (i === undefined) continue;
      if (r._id.event === 'open') daysList[i].opens += r.n; else daysList[i].pages += r.n;
    }
    const p: any = await this.arModel.findById(projectId).select('pages').lean();
    const names = new Map((p?.pages ?? []).map((x: any) => [x.id, x.name]));
    return {
      success: true,
      data: {
        days,
        totals: { opens: daysList.reduce((s, d) => s + d.opens, 0), pages: daysList.reduce((s, d) => s + d.pages, 0) },
        byDay: daysList,
        byPage: byPage.map((r) => ({ pageId: r._id, name: names.get(r._id) ?? 'Removed page', count: r.n })),
        byCity: byCity.map((r) => ({ city: r._id.city || 'Unknown', country: r._id.country || '', count: r.n })),
        byDevice: byDevice.map((r) => ({ device: r._id, count: r.n })),
      },
    };
  }

  async sellerStats(sellerId: string, storeId: string, id: string, days?: unknown) {
    const p = await this.sellerProject(sellerId, storeId, id);
    return this.stats(String(p._id), days);
  }

  // ── admin ─────────────────────────────────────────────────────────────────

  async adminList(q: any) {
    const filter: any = {};
    if (q?.status && AR_STATUSES.includes(q.status)) filter.status = q.status;
    if (q?.status === 'open') filter.status = { $nin: ['live', 'cancelled', 'declined', 'paused'] };
    if (q?.storeId && isValidObjectId(q.storeId)) filter.storeId = q.storeId;
    const search = str(q?.search, 80);
    if (search) filter.$or = [{ title: { $regex: escapeRegex(search), $options: 'i' } }, { code: search.toLowerCase() }];
    const limit = Math.min(100, Math.max(1, Number(q?.limit) || 25));
    const page = Math.max(1, Number(q?.page) || 1);
    const [rows, total, counts] = await Promise.all([
      this.arModel.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.arModel.countDocuments(filter),
      this.arModel.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const storeIds = [...new Set(rows.map((r) => r.storeId))];
    const stores: any[] = storeIds.length ? await this.db.repositories.storeModel.find({ _id: { $in: storeIds } }).select('name slug').lean() : [];
    const storeName = new Map(stores.map((s) => [String(s._id), s.name]));
    const revenue = await this.arModel.aggregate([
      { $unwind: '$payments' }, { $match: { 'payments.status': 'paid' } },
      { $group: { _id: '$payments.currency', amount: { $sum: '$payments.amount' } } },
    ]);
    return {
      success: true,
      data: {
        rows: rows.map((r) => ({ ...this.summary(r), storeName: storeName.get(r.storeId) ?? 'Store' })),
        total, page, limit,
        counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
        revenue: revenue.map((r) => ({ currency: r._id, amount: r.amount })),
      },
    };
  }

  async adminCreate(adminId: string, body: any) {
    const storeId = String(body?.storeId ?? '');
    if (!isValidObjectId(storeId)) throw new BadRequestException('Choose the store');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('name sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    const title = str(body?.title, 150);
    if (!title) throw new BadRequestException('Enter the book title');
    const brief = this.normaliseBrief(body);
    const productId = await this.validProductId(storeId, body?.productId);
    const p = new this.arModel({
      code: await this.newCode(), storeId, sellerId: String(store.sellerId), productId, title, brief, source: 'admin', status: 'new',
      previewToken: newPreviewToken(), assignedTo: adminId, history: [{ status: 'new', at: new Date(), by: adminId, note: 'Opened by Edudeen' }],
    });
    await p.save();
    this.log(p, 'ar_created_by_admin', `AR project opened by Edudeen for "${title}"`, adminId, 'admin');
    return this.adminGet(String(p._id));
  }

  async adminGet(id: string) {
    const p: any = await this.adminProject(id, true);
    const o = p.toObject();
    const store: any = await this.db.repositories.storeModel.findById(o.storeId).select('name slug baseCurrency').lean();
    const seller: any = await this.db.repositories.sellerModel.findById(o.sellerId).select('name email phone').lean();
    const elig = await this.eligibility(o.storeId);
    const signature = pagesSignature(o.pages ?? []);
    return {
      success: true,
      data: {
        ...o, _id: String(o._id),
        payments: (o.payments ?? []).map((x: any) => ({ ...x, proofUrl: undefined, hasProof: !!x.proofUrl })),
        store: store ? { _id: String(store._id), name: store.name, slug: store.slug, baseCurrency: store.baseCurrency } : null,
        seller: seller ? { name: seller.name, email: seller.email, phone: seller.phone } : null,
        plan: elig,
        statusLabel: AR_STATUS_LABEL[o.status as ArStatus] ?? o.status,
        targetsStale: !!(o.pages ?? []).length && (!o.targets || o.targets.signature !== signature),
        viewerUrl: this.viewerUrl(o.code),
        previewUrl: this.viewerUrl(o.code, o.previewToken),
      },
    };
  }

  async adminUpdate(adminId: string, id: string, body: any) {
    const p: any = await this.adminProject(id);
    if (body?.title !== undefined) {
      const t = str(body.title, 150);
      if (!t) throw new BadRequestException('Enter the book title');
      p.title = t;
    }
    if (body?.internalNote !== undefined) p.internalNote = str(body.internalNote, 4000);
    if (body?.assignedTo !== undefined) p.assignedTo = body.assignedTo && isValidObjectId(body.assignedTo) ? String(body.assignedTo) : null;
    if (body?.productId !== undefined) p.productId = await this.validProductId(p.storeId, body.productId);
    if (body?.brief !== undefined) p.brief = this.normaliseBrief(body.brief);
    if (body?.status !== undefined && body.status !== p.status) {
      if (!AR_STATUSES.includes(body.status)) throw new BadRequestException('Unknown status');
      if (body.status === 'live' && !p.targets) throw new BadRequestException('Build and compile the AR pages before going live');
      this.setStatus(p, body.status, adminId, str(body?.statusNote, 300) || 'Changed by Edudeen');
      this.log(p, 'ar_status_changed', `AR "${p.title}" set to ${body.status}`, adminId, 'admin');
      if (body.status === 'live') void this.notifySeller(p, `Your AR is live: ${p.title}`, 'Readers can now scan your book. Download the QR codes from AR Studio.', true);
      if (body.status === 'paused') void this.notifySeller(p, `AR paused: ${p.title}`, 'Edudeen has paused the AR for this book. Readers will see a short notice until it is back.', true);
    }
    await p.save();
    return this.adminGet(id);
  }

  // ── rate card ─────────────────────────────────────────────────────────────

  /** The saved rate card, or the starter one (usual items, no prices) until Edudeen saves its own. */
  async getRateCard(): Promise<{ success: true; data: RateCard & { saved: boolean; updatedAt: Date | null } }> {
    const doc: any = await this.settingsModel.findOne({ key: 'default' }).lean();
    if (!doc?.items) return { success: true, data: { ...DEFAULT_RATE_CARD, items: DEFAULT_RATE_CARD.items.map((i) => ({ ...i })), saved: false, updatedAt: null } };
    return {
      success: true,
      data: { items: doc.items, advancePercent: doc.advancePercent ?? 50, validDays: doc.validDays ?? 14, note: doc.note ?? '', saved: true, updatedAt: doc.updatedAt ?? null },
    };
  }

  async setRateCard(adminId: string, body: any) {
    const card = normaliseRateCard(body);
    await this.settingsModel.updateOne({ key: 'default' }, { $set: { ...card, updatedBy: adminId } }, { upsert: true });
    void this.activityLog.log({
      category: 'ar', action: 'ar_rate_card_updated', description: `AR rate card updated (${card.items.length} items)`,
      actorId: adminId, actorRole: 'admin', targetType: 'ar_settings',
    } as any).catch(() => undefined);
    return this.getRateCard();
  }

  async adminQuote(adminId: string, id: string, body: any) {
    const p: any = await this.adminProject(id);
    if (!['new', 'quoted', 'declined'].includes(p.status)) throw new BadRequestException('A quote can only be sent before it is accepted.');
    const q = normaliseQuote(body);
    const version = (p.quote?.version ?? 0) + 1;
    p.quote = {
      currency: q.currency, lines: q.lines, total: q.total, advancePercent: q.advancePercent, note: q.note,
      validUntil: new Date(Date.now() + q.validDays * 86400000), sentAt: new Date(), sentBy: adminId, version,
      acceptedAt: null, declinedAt: null, declineReason: '',
    };
    p.markModified('quote');
    p.payments = [];
    this.setStatus(p, 'quoted', adminId, `${q.currency} ${q.total.toLocaleString()}`);
    await p.save();
    this.log(p, 'ar_quoted', `AR quote sent: ${q.currency} ${q.total}`, adminId, 'admin');
    void this.notifySeller(p, `Your AR quote is ready: ${p.title}`,
      `Edudeen quoted ${q.currency} ${q.total.toLocaleString()} for AR in "${p.title}". Open AR Studio to accept it.`, true);
    return this.adminGet(id);
  }

  async adminMessage(adminId: string, id: string, body: any) {
    const p: any = await this.adminProject(id);
    const text = str(body?.body, MAX_MESSAGE_LENGTH);
    if (!text) throw new BadRequestException('Write a message');
    p.messages.push({ id: randomUUID(), from: 'admin', authorId: adminId, authorName: await this.adminName(adminId), body: text, at: new Date(), attachments: [] });
    await p.save();
    void this.notifySeller(p, `Edudeen replied about AR: ${p.title}`, text.slice(0, 160), true);
    return this.adminGet(id);
  }

  async adminProofUrl(id: string, key: string) {
    const p: any = await this.adminProject(id);
    const inst = (p.payments ?? []).find((x: any) => x.key === key);
    if (!inst?.proofUrl || !this.uploads) throw new NotFoundException('No receipt for this payment');
    const [resourceType, publicId] = String(inst.proofUrl).split('|');
    return { success: true, data: { url: this.uploads.generateSignedUrl(publicId, resourceType || 'raw', 600, `receipt-${p.code}-${key}`, true) } };
  }

  async adminApprovePayment(adminId: string, id: string, key: string, body: any) {
    const p: any = await this.adminProject(id);
    const inst = (p.payments ?? []).find((x: any) => x.key === key);
    if (!inst) throw new NotFoundException('No such payment');
    if (inst.status === 'paid') throw new BadRequestException('Already paid');
    // A bank transfer with a receipt, or money received another way (cash, cheque) recorded by Edudeen.
    const method = inst.status === 'submitted' ? 'bank' : (str(body?.method, 30) || 'other');
    const ok = await this.markPaid(id, key, { method, by: adminId, note: str(body?.note, 200) });
    if (!ok) throw new ConflictException('This payment changed meanwhile. Reload.');
    return this.adminGet(id);
  }

  async adminRejectPayment(adminId: string, id: string, key: string, body: any) {
    const p: any = await this.adminProject(id);
    const inst = (p.payments ?? []).find((x: any) => x.key === key);
    if (!inst || inst.status !== 'submitted') throw new BadRequestException('There is no bank transfer waiting for a decision.');
    const reason = str(body?.reason, 300);
    if (reason.length < 3) throw new BadRequestException('Tell the seller why the receipt was not accepted');
    inst.status = 'rejected';
    inst.rejectReason = reason;
    inst.reviewedBy = adminId;
    p.markModified('payments');
    this.pushHistory(p, 'payment', adminId, `Bank transfer for the ${INSTALMENT_LABEL[key]} not accepted: ${reason}`);
    await p.save();
    void this.notifySeller(p, `Payment not confirmed: ${p.title}`, `Your bank transfer for the ${INSTALMENT_LABEL[key]} could not be confirmed: ${reason}. Please send it again.`, true);
    return this.adminGet(id);
  }

  // ── builder ───────────────────────────────────────────────────────────────

  async adminSavePages(adminId: string, id: string, body: any) {
    const p: any = await this.adminProject(id);
    if (['cancelled', 'declined'].includes(p.status)) throw new BadRequestException('This project is closed');
    const expected = Number(body?.contentVersion);
    if (Number.isFinite(expected) && expected !== p.contentVersion) {
      throw new ConflictException('Someone else saved this project meanwhile. Reload to get their changes.');
    }
    p.pages = normalisePages(body?.pages);
    p.markModified('pages');
    p.contentVersion = (p.contentVersion ?? 0) + 1;
    await p.save();
    return this.adminGet(id);
  }

  /** After the builder compiled the page images into one targets file (in the browser) and uploaded it. */
  async adminSetTargets(adminId: string, id: string, body: any) {
    const p: any = await this.adminProject(id);
    if (!isAllowedAssetUrl(body?.url)) throw new BadRequestException('Upload the compiled targets file first');
    const signature = String(body?.signature ?? '');
    if (signature !== pagesSignature(p.pages ?? [])) throw new ConflictException('The pages changed since the targets were compiled. Compile again.');
    const scores: Record<string, number> = {};
    for (const pg of p.pages ?? []) {
      const s = Number(body?.scores?.[pg.id]);
      scores[pg.id] = Number.isFinite(s) ? Math.max(0, Math.min(100, Math.round(s))) : 0;
    }
    p.targets = { url: body.url, signature, scores, compiledAt: new Date() };
    p.markModified('targets');
    await p.save();
    this.log(p, 'ar_targets_compiled', `AR targets compiled for "${p.title}" (${(p.pages ?? []).length} pages)`, adminId, 'admin');
    return this.adminGet(id);
  }

  async adminSendForReview(adminId: string, id: string) {
    const p: any = await this.adminProject(id);
    if (p.status !== 'in_production') throw new BadRequestException('Only a project in production (first payment received) can be sent for review');
    if (!(p.pages ?? []).length) throw new BadRequestException('Add the AR pages first');
    if (!p.targets || p.targets.signature !== pagesSignature(p.pages)) throw new BadRequestException('Compile the page targets before sending for review');
    this.setStatus(p, 'in_review', adminId, 'Sent for review');
    await p.save();
    void this.notifySeller(p, `Your AR is ready to check: ${p.title}`,
      'Open AR Studio on your phone, scan the preview QR code and point the camera at your book pages. Then approve it or ask for changes.', true);
    return this.adminGet(id);
  }

  async adminNewPreviewToken(adminId: string, id: string) {
    const p: any = await this.adminProject(id);
    p.previewToken = newPreviewToken();
    await p.save();
    return this.adminGet(id);
  }

  async adminOverview() {
    const [byStatus, revenue, scans] = await Promise.all([
      this.arModel.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      this.arModel.aggregate([{ $unwind: '$payments' }, { $match: { 'payments.status': 'paid' } }, { $group: { _id: '$payments.currency', amount: { $sum: '$payments.amount' } } }]),
      this.scanModel.aggregate([{ $match: { event: 'open', day: { $gte: pktDay(new Date(Date.now() - 29 * 86400000)) } } }, { $group: { _id: null, n: { $sum: '$count' } } }]),
    ]);
    return {
      success: true,
      data: {
        byStatus: Object.fromEntries(byStatus.map((r) => [r._id, r.n])),
        revenue: revenue.map((r) => ({ currency: r._id, amount: r.amount })),
        scans30d: scans[0]?.n ?? 0,
      },
    };
  }

  /** Page images, 3D models, videos, audio and the compiled targets file. Stored on the public media host. */
  async adminUploadAsset(adminId: string, id: string, kindRaw: string, file?: Express.Multer.File) {
    await this.adminProject(id);
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file');
    const kind = kindRaw as ArAssetKind;
    if (!(kind in AR_ASSET_LIMITS)) throw new BadRequestException('Unknown file kind');
    const ext = (file.originalname?.split('.').pop() ?? '').toLowerCase();
    if (!AR_ASSET_EXTENSIONS[kind].includes(ext)) throw new BadRequestException(`Allowed: ${AR_ASSET_EXTENSIONS[kind].map((e) => '.' + e).join(', ')}`);
    if (file.size > AR_ASSET_LIMITS[kind]) throw new BadRequestException(`Too big: the limit is ${Math.round(AR_ASSET_LIMITS[kind] / 1048576)} MB so it loads fast on phones`);
    const buf = file.buffer;
    if (kind === 'image') assertRasterImage(file);
    if (kind === 'model' && buf.subarray(0, 4).toString('latin1') !== 'glTF') throw new BadRequestException('This is not a binary glTF (.glb) model');
    if ((kind === 'video' || kind === 'audio' || kind === 'targets') && looksLikeMarkup(buf)) throw new BadRequestException('This file type is not allowed');
    if (kind === 'video' && !(buf.subarray(4, 8).toString('latin1') === 'ftyp' || buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])))) {
      throw new BadRequestException('Use an mp4, mov or webm video');
    }
    const resourceType = kind === 'image' ? 'image' : kind === 'video' || kind === 'audio' ? 'video' : 'raw';
    const publicId = `${randomBytes(8).toString('hex')}${resourceType === 'raw' ? `.${ext}` : ''}`;
    const result: any = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: `ar/${id}`, public_id: publicId, resource_type: resourceType as any, type: 'upload', overwrite: false },
        (error, res) => (error || !res ? reject(new BadRequestException(error?.message || 'Upload failed')) : resolve(res)),
      );
      stream.end(buf);
    });
    return { success: true, data: { url: result.secure_url, bytes: result.bytes ?? file.size, width: result.width ?? null, height: result.height ?? null, duration: result.duration ?? null } };
  }

  // ── public viewer ─────────────────────────────────────────────────────────

  /** What the phone viewer needs: the targets file and each page's content. Live projects, or a valid preview link. */
  async viewerManifest(code: string, preview?: string) {
    if (!isArCode(code)) throw new NotFoundException('This AR code does not exist');
    const p: any = await this.arModel.findOne({ code }).select('+previewToken').lean();
    if (!p || ['cancelled', 'declined'].includes(p.status)) throw new NotFoundException('This AR code does not exist');
    const isPreview = !!preview && !!p.previewToken && preview === p.previewToken;
    if (!isPreview && p.status !== 'live') {
      return { success: true, data: { code, available: false, reason: p.status === 'paused' ? 'paused' : 'not_live', title: p.title } };
    }
    if (!p.targets || p.targets.signature !== pagesSignature(p.pages ?? [])) {
      return { success: true, data: { code, available: false, reason: 'not_ready', title: p.title } };
    }
    const store: any = await this.db.repositories.storeModel.findById(p.storeId).select('name slug logo').lean();
    return {
      success: true,
      data: {
        code, available: true, preview: isPreview && p.status !== 'live', title: p.title,
        language: p.brief?.language ?? 'en',
        store: store ? { name: store.name, slug: store.slug } : null,
        productId: p.productId,
        targetsUrl: p.targets.url,
        pages: (p.pages ?? []).map((pg: any, index: number) => ({
          id: pg.id, index, name: pg.name, imageUrl: pg.imageUrl, aspect: pg.height / pg.width, items: pg.items ?? [],
        })),
        version: p.contentVersion,
      },
    };
  }

  /** One scan event from the viewer, rolled up per day. Preview opens are not counted. */
  async recordScan(code: string, body: any, userAgent: unknown) {
    if (!isArCode(code)) return;
    const event = body?.event === 'page' ? 'page' : body?.event === 'open' ? 'open' : null;
    if (!event) return;
    const p: any = await this.arModel.findOne({ code, status: 'live' }).select('_id pages').lean();
    if (!p) return;
    let pageId = '';
    if (event === 'page') {
      pageId = typeof body?.pageId === 'string' ? body.pageId : '';
      if (!(p.pages ?? []).some((x: any) => x.id === pageId)) return;
    }
    const key = {
      projectId: String(p._id), day: pktDay(), event, pageId,
      city: cleanPlace(body?.city), country: cleanPlace(body?.country, 2).toUpperCase(), device: deviceFromUserAgent(userAgent),
    };
    await this.scanModel.updateOne(key, { $inc: { count: 1 } }, { upsert: true }).catch((err) => {
      if (err?.code !== 11000) throw err; // a parallel first scan created the row: count it on the next one
    });
    if (event === 'open') await this.arModel.updateOne({ _id: p._id }, { $inc: { scanCount: 1 } });
  }
}
