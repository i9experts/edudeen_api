/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { Model, isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { EmailService } from '../otp/services/email.service';
import { RedisService } from '../redis/redis.service';
import { GrowthAlert, GrowthSettings, GrowthSpend, GrowthTarget } from './growth.schemas';
import { COCKPIT_METRICS, CockpitMetric, GrowthAnalyticsService } from './growth-analytics.service';
import { Channel, SPEND_CHANNELS, anomaly, isMonth, pct, pktDay, round2 } from './growth.util';

const WEB = () => (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/+$/, '');
const HOUR = 3600_000;

/** Default alert sensitivity; each can be changed in Growth settings. */
export const DEFAULT_THRESHOLDS: Record<string, number> = {
  ordersDropPct: 0.5,        // orders in the last 3 hours at least 50% below the usual for that time
  ordersMinBaseline: 3,      // ...when at least 3 orders are usual (fewer is noise)
  signupsDropPct: 0.6,
  signupsMinBaseline: 3,
  paymentFailureRate: 0.3,   // 30%+ of card payment attempts failed in the last 6 hours
  paymentMinAttempts: 5,
  refundsRisePct: 1,         // refund requests today at least double the usual
  refundsMinBaseline: 2,
  quietSellerHours: 72,      // a top-10 store that usually sells daily has had no order for 72 hours
  dbPingMs: 1000,            // database round trip slower than 1 second
};

const ALERT_KINDS: Record<string, string> = {
  orders_drop: 'Orders dropped', signups_drop: 'Sign-ups dropped', payment_failures: 'Card payments failing',
  refunds_spike: 'Refund requests spiking', seller_quiet: 'Top seller gone quiet', site_slow: 'Site slow',
};

const money = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `$${Math.round(v).toLocaleString('en-US')}`);
const num = (v: number | null | undefined) => (v === null || v === undefined ? '—' : Math.round(v).toLocaleString('en-US'));

@Injectable()
export class GrowthOpsService {
  private readonly logger = new Logger('GrowthOps');

  constructor(
    @InjectModel(GrowthTarget.name) private readonly targets: Model<GrowthTarget>,
    @InjectModel(GrowthSpend.name) private readonly spendModel: Model<GrowthSpend>,
    @InjectModel(GrowthSettings.name) private readonly settingsModel: Model<GrowthSettings>,
    @InjectModel(GrowthAlert.name) private readonly alerts: Model<GrowthAlert>,
    private readonly analytics: GrowthAnalyticsService,
    private readonly db: DatabaseService,
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
    @Optional() private readonly fx?: ExchangeRateService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private get r() { return this.db.repositories; }

  // ── targets ───────────────────────────────────────────────────────────

  async getTargets(month: string) {
    if (!isMonth(month)) throw new BadRequestException('month must be YYYY-MM');
    const rows = await this.targets.find({ month }).lean();
    return { success: true, data: { month, metrics: COCKPIT_METRICS, targets: Object.fromEntries(rows.map((t: any) => [t.metric, t.value])) } };
  }

  /** body: { month, targets: { gmv: 50000, orders: 800, … } }; an empty value removes that target. */
  async setTargets(adminId: string, body: any) {
    const month = body?.month;
    if (!isMonth(month)) throw new BadRequestException('month must be YYYY-MM');
    const input = body?.targets && typeof body.targets === 'object' ? body.targets : {};
    for (const [metric, raw] of Object.entries(input)) {
      if (!(metric in COCKPIT_METRICS)) throw new BadRequestException(`Unknown metric: ${metric}`);
      if (raw === null || raw === '' || raw === undefined) { await this.targets.deleteOne({ month, metric }); continue; }
      let v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > 1e12) throw new BadRequestException(`${COCKPIT_METRICS[metric as CockpitMetric].label}: enter a positive number`);
      if (COCKPIT_METRICS[metric as CockpitMetric].unit === 'percent' && v > 1) v = v / 100; // "3" means 3%
      await this.targets.updateOne({ month, metric }, { $set: { value: v, setBy: adminId } }, { upsert: true });
    }
    this.analytics.clearCache?.();
    return this.getTargets(month);
  }

  // ── marketing spend ───────────────────────────────────────────────────

  async addSpend(adminId: string, body: any) {
    const month = body?.month;
    if (!isMonth(month)) throw new BadRequestException('Choose the month');
    const channel = String(body?.channel ?? '');
    if (!SPEND_CHANNELS.includes(channel as Channel)) throw new BadRequestException('Choose a channel');
    const amount = Number(body?.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e10) throw new BadRequestException('Enter the amount spent');
    const currency = String(body?.currency ?? 'PKR').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new BadRequestException('Invalid currency');
    let amountUSD = amount;
    if (currency !== 'USD') {
      try { amountUSD = this.fx ? await this.fx.convert(amount, currency, 'USD') : NaN; } catch { amountUSD = NaN; }
      if (!Number.isFinite(amountUSD)) throw new BadRequestException(`No exchange rate for ${currency} yet`);
    }
    await this.spendModel.create({
      month, channel, campaign: String(body?.campaign ?? '').trim().toLowerCase().slice(0, 80), amount, currency,
      amountUSD: round2(amountUSD), note: String(body?.note ?? '').trim().slice(0, 300), enteredBy: adminId,
    });
    this.analytics.clearCache?.();
    return { success: true };
  }

  async deleteSpend(id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Not found');
    await this.spendModel.deleteOne({ _id: id });
    this.analytics.clearCache?.();
    return { success: true };
  }

  // ── settings ──────────────────────────────────────────────────────────

  async getSettingsView() {
    const s = await this.analytics.getSettings();
    const admins: any[] = await this.r.adminModel.find({ isDelete: { $ne: true }, status: { $ne: 'suspended' } }).select('name email isStaff staffStatus').lean();
    return {
      success: true,
      data: {
        settings: { ...s, thresholds: { ...DEFAULT_THRESHOLDS, ...(s.thresholds ?? {}) } },
        team: admins.filter((a) => !a.isStaff || !a.staffStatus || a.staffStatus === 'active').map((a) => ({ _id: String(a._id), name: a.name || a.email, email: a.email, owner: !a.isStaff })),
        alertKinds: ALERT_KINDS,
      },
    };
  }

  async updateSettings(body: any) {
    const set: Record<string, any> = {};
    const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x) => isValidObjectId(x)).map(String))].slice(0, 50) : undefined);
    if (body?.reportRecipients !== undefined) set.reportRecipients = ids(body.reportRecipients) ?? [];
    if (body?.alertRecipients !== undefined) set.alertRecipients = ids(body.alertRecipients) ?? [];
    for (const k of ['weeklyReport', 'alertsEnabled', 'alertEmails']) if (typeof body?.[k] === 'boolean') set[k] = body[k];
    for (const k of ['offlinePaymentCostPercent', 'cardPaymentCostPercent']) {
      if (body?.[k] === undefined) continue;
      const v = Number(body[k]);
      if (!Number.isFinite(v) || v < 0 || v > 20) throw new BadRequestException('Payment cost must be 0 to 20%');
      set[k] = v;
    }
    if (body?.thresholds && typeof body.thresholds === 'object') {
      const t: Record<string, number> = {};
      for (const [k, raw] of Object.entries(body.thresholds)) {
        if (!(k in DEFAULT_THRESHOLDS)) continue;
        const v = Number(raw);
        if (Number.isFinite(v) && v >= 0 && v <= 100000) t[k] = v;
      }
      set.thresholds = t;
    }
    if (body?.mutedUntil && typeof body.mutedUntil === 'object') {
      const m: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.mutedUntil)) if (k in ALERT_KINDS && typeof v === 'string' && !Number.isNaN(Date.parse(v))) m[k] = new Date(v).toISOString();
      set.mutedUntil = m;
    }
    await this.settingsModel.updateOne({ key: 'default' }, { $set: set }, { upsert: true });
    this.analytics.clearCache?.();
    return this.getSettingsView();
  }

  // ── alerts ────────────────────────────────────────────────────────────

  async listAlerts(q: any) {
    const status = q?.status === 'resolved' ? 'resolved' : q?.status === 'all' ? null : 'open';
    const rows = await this.alerts.find(status ? { status } : {}).sort({ lastAt: -1 }).limit(100).lean();
    return { success: true, data: rows };
  }

  async resolveAlert(adminId: string, id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Not found');
    await this.alerts.updateOne({ _id: id, status: 'open' }, { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: adminId } });
    return this.listAlerts({ status: 'open' });
  }

  /** Same hours-long window on the same weekday in each of the last `weeks` weeks. */
  private async sameTimeHistory(count: (a: Date, b: Date) => Promise<number>, now: Date, hours: number, weeks = 4) {
    const out: number[] = [];
    for (let w = 1; w <= weeks; w++) {
      const end = new Date(now.getTime() - w * 7 * 24 * HOUR);
      out.push(await count(new Date(end.getTime() - hours * HOUR), end));
    }
    return out;
  }

  /** The hourly check. Opens, refreshes and closes alerts; notifies the chosen people about new ones. */
  async runAlertCheck(now = new Date()) {
    const s = await this.analytics.getSettings();
    if (s.alertsEnabled === false) return { checked: 0, raised: 0 };
    const t = { ...DEFAULT_THRESHOLDS, ...(s.thresholds ?? {}) };
    const found: { kind: string; key: string; severity: 'warning' | 'critical'; title: string; detail: string; observed: number | null; expected: number | null }[] = [];
    const muted = (kind: string) => { const until = s.mutedUntil?.[kind]; return !!until && Date.parse(until) > now.getTime(); };

    // 1. Orders and 2. sign-ups in the last 3 hours vs the same 3 hours in recent weeks.
    const ordersIn = (a: Date, b: Date) => this.r.orderModel.countDocuments({ isDelete: false, isFreeClaim: { $ne: true }, createdAt: { $gte: a, $lt: b } });
    const ordersNow = await ordersIn(new Date(now.getTime() - 3 * HOUR), now);
    const oa = anomaly(ordersNow, await this.sameTimeHistory(ordersIn, now, 3), { direction: 'drop', pct: t.ordersDropPct, minBaseline: t.ordersMinBaseline });
    if (oa) found.push({ kind: 'orders_drop', key: 'orders_drop', severity: oa.change <= -0.8 ? 'critical' : 'warning', title: `Orders down ${pct(-oa.change)} in the last 3 hours`, detail: `${ordersNow} orders vs about ${Math.round(oa.expected)} usually at this time on this day.`, observed: ordersNow, expected: oa.expected });

    const signupsIn = (a: Date, b: Date) => this.r.userModel.countDocuments({ createdAt: { $gte: a, $lt: b } });
    const signupsNow = await signupsIn(new Date(now.getTime() - 3 * HOUR), now);
    const sa = anomaly(signupsNow, await this.sameTimeHistory(signupsIn, now, 3), { direction: 'drop', pct: t.signupsDropPct, minBaseline: t.signupsMinBaseline });
    if (sa) found.push({ kind: 'signups_drop', key: 'signups_drop', severity: 'warning', title: `Sign-ups down ${pct(-sa.change)} in the last 3 hours`, detail: `${signupsNow} new accounts vs about ${Math.round(sa.expected)} usually.`, observed: signupsNow, expected: sa.expected });

    // 3. Card payment failures in the last 6 hours.
    const pay: any[] = await this.r.paymentTransactionModel.aggregate([
      { $match: { createdAt: { $gte: new Date(now.getTime() - 6 * HOUR) }, status: { $in: ['completed', 'failed'] } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]);
    const failed = pay.find((p) => p._id === 'failed')?.n ?? 0, done = pay.find((p) => p._id === 'completed')?.n ?? 0;
    if (failed + done >= t.paymentMinAttempts && failed / (failed + done) >= t.paymentFailureRate) {
      found.push({ kind: 'payment_failures', key: 'payment_failures', severity: failed / (failed + done) >= 0.6 ? 'critical' : 'warning', title: `${pct(failed / (failed + done))} of card payments failed in the last 6 hours`, detail: `${failed} failed, ${done} succeeded. Check Stripe and the checkout page.`, observed: failed / (failed + done), expected: null });
    }

    // 4. Refund requests today vs the same weekday in recent weeks.
    const refundsIn = (a: Date, b: Date) => this.r.refundRequestModel.countDocuments({ createdAt: { $gte: a, $lt: b } });
    const refundsNow = await refundsIn(new Date(now.getTime() - 24 * HOUR), now);
    const ra = anomaly(refundsNow, await this.sameTimeHistory(refundsIn, now, 24), { direction: 'rise', pct: t.refundsRisePct, minBaseline: t.refundsMinBaseline });
    if (ra) found.push({ kind: 'refunds_spike', key: 'refunds_spike', severity: 'warning', title: `Refund requests up ${pct(ra.change)} in the last 24 hours`, detail: `${refundsNow} requests vs about ${Math.round(ra.expected)} usually.`, observed: refundsNow, expected: ra.expected });

    // 5. Top stores that usually sell every day and have had no order for a while.
    const since28 = new Date(now.getTime() - 28 * 24 * HOUR);
    const top: any[] = await this.r.orderModel.aggregate([
      { $match: { isDelete: false, isFreeClaim: { $ne: true }, createdAt: { $gte: since28 } } },
      { $unwind: '$sellerOrders' },
      { $match: { 'sellerOrders.status': { $ne: 'cancelled' } } },
      { $group: { _id: '$sellerOrders.storeId', orders: { $sum: 1 }, last: { $max: '$createdAt' } } },
      { $sort: { orders: -1 } }, { $limit: 10 },
    ]);
    const quietMs = t.quietSellerHours * HOUR;
    const quiet = top.filter((x) => x.orders >= 28 && now.getTime() - new Date(x.last).getTime() >= quietMs);
    if (quiet.length) {
      const names: any[] = await this.r.storeModel.find({ _id: { $in: quiet.map((q) => q._id).filter((x) => isValidObjectId(x)) } }).select('name').lean();
      const nameOf = new Map(names.map((n) => [String(n._id), n.name]));
      for (const q of quiet) {
        const hours = Math.round((now.getTime() - new Date(q.last).getTime()) / HOUR);
        found.push({ kind: 'seller_quiet', key: `seller_quiet:${q._id}`, severity: 'warning', title: `${nameOf.get(String(q._id)) ?? 'A top store'} has had no order for ${hours} hours`, detail: `Usually about ${Math.round(q.orders / 28)} orders a day. Check the store is open, in stock and visible.`, observed: hours, expected: null });
      }
    }

    // 6. Database round trip (what every page waits on).
    const ping = await this.dbPingMs();
    if (ping !== null && ping >= t.dbPingMs) found.push({ kind: 'site_slow', key: 'site_slow', severity: ping >= t.dbPingMs * 2 ? 'critical' : 'warning', title: `Site slow: database answers in ${ping} ms`, detail: `Usually under ${t.dbPingMs} ms. Pages load slowly until it recovers.`, observed: ping, expected: t.dbPingMs });

    // Open / refresh what was found, close what recovered.
    const activeKeys = new Set(found.map((f) => f.key));
    let raised = 0;
    for (const f of found) {
      if (muted(f.kind)) continue;
      const open = await this.alerts.findOne({ key: f.key, status: 'open' });
      if (open) {
        await this.alerts.updateOne({ _id: open._id }, { $set: { lastAt: now, title: f.title, detail: f.detail, observed: f.observed, expected: f.expected, severity: f.severity } });
        continue;
      }
      await this.alerts.create({ ...f, status: 'open', firstAt: now, lastAt: now });
      raised++;
      await this.notifyAlert(f, s);
    }
    await this.alerts.updateMany({ status: 'open', key: { $nin: [...activeKeys] } }, { $set: { status: 'resolved', resolvedAt: now, resolvedBy: 'system' } });
    return { checked: 6, raised };
  }

  private async dbPingMs(): Promise<number | null> {
    try {
      const conn: any = (this.r.orderModel as any).db;
      const times: number[] = [];
      for (let i = 0; i < 3; i++) { const t0 = Date.now(); await conn.db.admin().command({ ping: 1 }); times.push(Date.now() - t0); }
      return times.sort((a, b) => a - b)[1];
    } catch { return null; }
  }

  private async notifyAlert(f: { kind: string; title: string; detail: string; severity: string }, s: any) {
    const recipients: string[] = s.alertRecipients?.length ? s.alertRecipients : await this.ownerIds();
    for (const id of recipients) {
      await this.notifications.notify({
        recipientId: id, recipientRole: 'admin', type: NOTIFICATION_TYPES.GROWTH_ALERT, title: f.title, body: f.detail,
        email: s.alertEmails === false ? undefined : {
          subject: `${f.severity === 'critical' ? 'Critical: ' : ''}${f.title}`,
          html: `<p><strong>${escapeHtml(f.title)}</strong></p><p>${escapeHtml(f.detail)}</p><p><a href="${WEB()}/admin/growth?tab=alerts">Open Growth alerts</a></p>`,
        },
        data: { type: 'growth_alert', kind: f.kind, link: '/admin/growth?tab=alerts', urgent: f.severity === 'critical' ? '1' : '0', tag: `growth-${f.kind}` },
      }).catch(() => undefined);
    }
  }

  private async ownerIds(): Promise<string[]> {
    const owners: any[] = await this.r.adminModel.find({ isDelete: { $ne: true }, isStaff: { $ne: true } }).select('_id').lean();
    return owners.map((o) => String(o._id));
  }

  @Cron('7 * * * *')
  async alertCron() {
    try {
      const run = () => this.runAlertCheck();
      if (this.redis) {
        const r = await this.redis.withLock('cron-lock:growth-alerts', 20 * 60_000, async () => { await run(); });
        if (r === 'lock_not_acquired') this.logger.debug('growth alerts skipped (lock held or Redis down)');
      } else await run();
    } catch (err: any) {
      this.logger.error(`growth alert check failed: ${err?.message}`);
    }
  }

  // ── weekly report ─────────────────────────────────────────────────────

  /** Last full week (Mon-Sun) vs the week before, month progress against targets, biggest changes, open alerts. */
  async buildReport(now = new Date()) {
    const w1 = GrowthAnalyticsService.weekRange(1, now), w2 = GrowthAnalyticsService.weekRange(2, now);
    const [cur, prev, cockpit, open] = await Promise.all([
      this.analytics.periodSummary(w1.start, w1.end),
      this.analytics.periodSummary(w2.start, w2.end),
      this.analytics.cockpit({}),
      this.alerts.find({ status: 'open' }).sort({ lastAt: -1 }).limit(10).lean(),
    ]);
    const rows: { label: string; now: number | null; before: number | null; fmt: (v: number | null) => string; lowerIsBetter?: boolean }[] = [
      { label: 'GMV (net of refunds)', now: cur.gmv, before: prev.gmv, fmt: money },
      { label: 'Edudeen revenue', now: cur.platformRevenue, before: prev.platformRevenue, fmt: money },
      { label: 'Orders', now: cur.orders, before: prev.orders, fmt: num },
      { label: 'New buyers', now: cur.newBuyers, before: prev.newBuyers, fmt: num },
      { label: 'Returning buyers', now: cur.returningBuyers, before: prev.returningBuyers, fmt: num },
      { label: 'Average order value', now: cur.aov, before: prev.aov, fmt: money },
      { label: 'Visits (sessions)', now: cur.sessions, before: prev.sessions, fmt: num },
      { label: 'Visit-to-order conversion', now: cur.conversionRate, before: prev.conversionRate, fmt: (v) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`) },
      { label: 'Stores with a sale', now: cur.sellingStores, before: prev.sellingStores, fmt: num },
      { label: 'Cost per new buyer', now: cur.costPerBuyer, before: prev.costPerBuyer, fmt: money, lowerIsBetter: true },
    ];
    const change = (a: number | null, b: number | null) => (a !== null && b ? (a - b) / Math.abs(b) : null);
    const movers = rows
      .map((r) => ({ ...r, ch: change(r.now, r.before) }))
      .filter((r) => r.ch !== null && Math.abs(r.ch) >= 0.05)
      .sort((a, b) => Math.abs(b.ch!) - Math.abs(a.ch!)).slice(0, 5);
    const arrow = (ch: number | null, lower?: boolean) => {
      if (ch === null) return '';
      const good = lower ? ch < 0 : ch > 0;
      return `<span style="color:${good ? '#15803D' : '#B91C1C'}">${ch > 0 ? '▲' : '▼'} ${Math.abs(Math.round(ch * 100))}%</span>`;
    };
    const label = `${w1.startDay} to ${pktDay(w1.end)}`;
    const td = 'style="padding:6px 10px;border-bottom:1px solid #E2E8F0"';
    const html = `<div style="font:14px/1.5 Arial,sans-serif;color:#0B1F44;max-width:640px">
<h2 style="margin:0 0 4px">Edudeen weekly growth report</h2><p style="margin:0 0 16px;color:#475569">Week of ${escapeHtml(label)} (Pakistan time), compared with the week before. Money in USD.</p>
<table style="border-collapse:collapse;width:100%"><tr style="background:#F1F5F9"><th ${td} align="left">Metric</th><th ${td} align="right">This week</th><th ${td} align="right">Week before</th><th ${td} align="right">Change</th></tr>
${rows.map((r) => `<tr><td ${td}>${r.label}</td><td ${td} align="right"><b>${r.fmt(r.now)}</b></td><td ${td} align="right">${r.fmt(r.before)}</td><td ${td} align="right">${arrow(change(r.now, r.before), r.lowerIsBetter)}</td></tr>`).join('')}
</table>
<h3 style="margin:20px 0 6px">Biggest changes</h3>${movers.length ? `<ol>${movers.map((m) => `<li>${m.label}: ${m.fmt(m.before)} → ${m.fmt(m.now)} ${arrow(m.ch, m.lowerIsBetter)}</li>`).join('')}</ol>` : '<p>No metric moved more than 5%.</p>'}
<h3 style="margin:20px 0 6px">This month against targets</h3><table style="border-collapse:collapse;width:100%">${cockpit.data.kpis.filter((k) => k.target !== null).map((k) => `<tr><td ${td}>${k.label}</td><td ${td} align="right">${k.unit === 'usd' ? money(k.value) : k.unit === 'percent' ? (k.value === null ? '—' : `${(k.value * 100).toFixed(1)}%`) : num(k.value)} of ${k.unit === 'usd' ? money(k.target) : k.unit === 'percent' ? `${((k.target ?? 0) * 100).toFixed(1)}%` : num(k.target)}</td><td ${td} align="right" style="color:${k.rag === 'green' ? '#15803D' : k.rag === 'amber' ? '#B45309' : '#B91C1C'}">${k.rag === 'green' ? 'On track' : k.rag === 'amber' ? 'Slightly behind' : k.rag === 'red' ? 'Behind' : ''}</td></tr>`).join('') || `<tr><td ${td}>No targets set for this month yet.</td></tr>`}</table>
<h3 style="margin:20px 0 6px">Open alerts</h3>${open.length ? `<ul>${open.map((a: any) => `<li>${escapeHtml(a.title)}</li>`).join('')}</ul>` : '<p>None.</p>'}
${cur.paymentCostsEstimated ? '<p style="color:#475569;font-size:12px">Card payment costs are estimated (no Stripe fee data synced for this week).</p>' : ''}
<p><a href="${WEB()}/admin/growth">Open the Growth cockpit</a></p></div>`;
    return { subject: `Edudeen weekly growth report: ${label}`, html, week: w1.startDay, summary: cur, previous: prev };
  }

  async previewReport() {
    const r = await this.buildReport();
    return { success: true, data: { subject: r.subject, html: r.html } };
  }

  /** Sends the report now; `onlyTo` = just this admin (a test send). */
  async sendReport(onlyTo?: string) {
    const s = await this.analytics.getSettings();
    const ids: string[] = onlyTo ? [onlyTo] : s.reportRecipients?.length ? s.reportRecipients : await this.ownerIds();
    const admins: any[] = await this.r.adminModel.find({ _id: { $in: ids.filter((x) => isValidObjectId(x)) } }).select('email').lean();
    const r = await this.buildReport();
    let sent = 0;
    for (const a of admins) {
      if (!a.email) continue;
      try { await this.email.sendMail(a.email, r.subject, r.html); sent++; } catch (err: any) { this.logger.warn(`report to ${a._id} failed: ${err?.message}`); }
    }
    return { success: true, data: { sent, week: r.week } };
  }

  @Cron('5 9 * * 1', { timeZone: 'Asia/Karachi' })
  async reportCron() {
    try {
      const s = await this.analytics.getSettings();
      if (s.weeklyReport === false) return;
      const run = async () => { await this.sendReport(); };
      if (this.redis) {
        const res = await this.redis.withLock(`cron-lock:growth-report:${GrowthAnalyticsService.weekRange(1).startDay}`, 6 * HOUR, run);
        if (res === 'lock_not_acquired') this.logger.debug('weekly growth report skipped (lock held or Redis down)');
      } else await run();
    } catch (err: any) {
      this.logger.error(`weekly growth report failed: ${err?.message}`);
    }
  }

}
