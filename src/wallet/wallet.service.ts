import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { DatabaseService } from '../database/databaseservice';
import {
  WALLET_CURRENCIES, Wallet, WalletCurrency, WalletDocument, WalletTransaction, WalletTransactionDocument, WalletTxnType,
} from './wallet.schemas';

/** One admin grant is capped (whole PKR / USD with cents). */
export const ADMIN_GRANT_MAX: Record<WalletCurrency, number> = { PKR: 100000, USD: 500 };
const MIN_NOTE = 10;

export interface WalletMeta {
  orderId?: string | null;
  checkoutId?: string | null;
  actorId?: string | null;
  note?: string | null;
}
export interface WalletMoveResult {
  applied: boolean;
  /** The same refKey was already booked: nothing moved this time. */
  already?: boolean;
  /** Debit only: the balance did not cover the amount. */
  insufficient?: boolean;
  balance: number;
}

export const toMinor = (major: number) => Math.round(Number(major) * 100);
export const fromMinor = (minor: number) => Math.round(minor) / 100;

class Insufficient extends Error {}
class AlreadyBooked extends Error {}

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    @InjectModel(Wallet.name) private readonly walletModel: Model<WalletDocument>,
    @InjectModel(WalletTransaction.name) private readonly txnModel: Model<WalletTransactionDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly activityLog: ActivityLogService,
    private readonly db: DatabaseService,
  ) {}

  static isSupportedCurrency(c: unknown): c is WalletCurrency {
    return (WALLET_CURRENCIES as readonly string[]).includes(String(c));
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /** A balance per supported currency (0 when the buyer has no wallet row yet). */
  async getBalances(userId: string): Promise<{ currency: WalletCurrency; balance: number }[]> {
    const rows: any[] = await this.walletModel.find({ userId }).lean();
    return WALLET_CURRENCIES.map((currency) => ({
      currency,
      balance: fromMinor(rows.find((r) => r.currency === currency)?.balanceMinor ?? 0),
    }));
  }

  async balanceOf(userId: string, currency: string): Promise<number> {
    if (!WalletService.isSupportedCurrency(currency)) return 0;
    const row: any = await this.walletModel.findOne({ userId, currency }).lean();
    return fromMinor(row?.balanceMinor ?? 0);
  }

  async history(userId: string, page = 1, limit = 20) {
    const p = Math.max(1, Math.floor(Number(page)) || 1);
    const l = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 20));
    const [rows, total] = await Promise.all([
      this.txnModel.find({ userId }).sort({ createdAt: -1, _id: -1 }).skip((p - 1) * l).limit(l).lean(),
      this.txnModel.countDocuments({ userId }),
    ]);
    return {
      transactions: (rows as any[]).map((t) => ({
        id: String(t._id),
        type: t.type,
        currency: t.currency,
        amount: t.amount,
        balanceAfter: t.balanceAfter,
        orderId: t.orderId ?? null,
        note: t.note ?? null,
        createdAt: t.createdAt,
      })),
      total,
      page: p,
      limit: l,
      hasMore: p * l < total,
    };
  }

  // ── writes ─────────────────────────────────────────────────────────────────

  /** Adds credit. Idempotent per `refKey` (a repeat returns `{applied:false, already:true}`). */
  credit(userId: string, currency: string, amount: number, refKey: string, type: WalletTxnType, meta: WalletMeta = {}) {
    return this.move(userId, currency, Math.abs(toMinor(amount)), refKey, type, meta);
  }

  /** Takes credit. Atomic with a `balance >= amount` guard, so it can never overspend; idempotent per `refKey`. */
  debit(userId: string, currency: string, amount: number, refKey: string, type: WalletTxnType, meta: WalletMeta = {}) {
    return this.move(userId, currency, -Math.abs(toMinor(amount)), refKey, type, meta);
  }

  private async move(
    userId: string, currency: string, signedMinor: number, refKey: string, type: WalletTxnType, meta: WalletMeta,
  ): Promise<WalletMoveResult> {
    if (!userId) throw new BadRequestException('userId is required');
    if (!WalletService.isSupportedCurrency(currency)) throw new BadRequestException('Wallet supports PKR and USD only');
    if (!refKey) throw new BadRequestException('refKey is required');
    if (!Number.isFinite(signedMinor) || signedMinor === 0) throw new BadRequestException('Amount must be greater than 0');

    try {
      return await this.runMove(userId, currency, signedMinor, refKey, type, meta);
    } catch (e: any) {
      // Two first-ever credits racing on the (userId, currency) upsert: the loser retries once on the now-existing row.
      if (e?.code === 11000) {
        return await this.runMove(userId, currency, signedMinor, refKey, type, meta);
      }
      throw e;
    }
  }

  private async runMove(
    userId: string, currency: WalletCurrency, signedMinor: number, refKey: string, type: WalletTxnType, meta: WalletMeta,
  ): Promise<WalletMoveResult> {
    // Cheap exit for a replay (the unique index below is the real guarantee).
    const seen = await this.txnModel.findOne({ refKey }).lean();
    if (seen) return { applied: false, already: true, balance: await this.balanceOf(userId, currency) };

    try {
      return await this.connection.transaction(async (session) => {
        // Ledger row first: a duplicate refKey throws E11000 here and the whole transaction (incl. the balance) rolls back.
        const wallet: any =
          signedMinor < 0
            ? await this.walletModel.findOneAndUpdate(
                { userId, currency, balanceMinor: { $gte: -signedMinor } },
                { $inc: { balanceMinor: signedMinor } },
                { new: true, session },
              )
            : await this.walletModel.findOneAndUpdate(
                { userId, currency },
                { $inc: { balanceMinor: signedMinor } },
                { new: true, upsert: true, session },
              );
        if (!wallet) throw new Insufficient();
        try {
          await this.txnModel.create(
            [{
              userId, currency, type, amount: fromMinor(signedMinor), balanceAfter: fromMinor(wallet.balanceMinor), refKey,
              orderId: meta.orderId ?? null, checkoutId: meta.checkoutId ?? null, actorId: meta.actorId ?? null, note: meta.note ?? null,
            }],
            { session },
          );
        } catch (e: any) {
          if (e?.code === 11000) throw new AlreadyBooked();
          throw e;
        }
        return { applied: true, balance: fromMinor(wallet.balanceMinor) };
      });
    } catch (e: any) {
      if (e instanceof Insufficient) return { applied: false, insufficient: true, balance: await this.balanceOf(userId, currency) };
      if (e instanceof AlreadyBooked) return { applied: false, already: true, balance: await this.balanceOf(userId, currency) };
      throw e;
    }
  }

  /** Display link only: remembers which order a ledger row paid for. Best effort. */
  async attachOrder(refKey: string, orderId: string) {
    if (!refKey || !orderId) return;
    await this.txnModel.updateOne({ refKey }, { $set: { orderId } });
  }

  // ── admin ──────────────────────────────────────────────────────────────────

  /**
   * Admin grants store credit. The grant is booked first and the audit entry second; if the audit entry cannot be
   * written the grant is taken back at once (503), so no credit ever exists without its audit trail.
   */
  async adminCredit(
    actor: { id: string; role?: string },
    dto: { userId: string; currency: string; amount: number; note: string; orderId?: string | null },
    requestKey: string,
  ) {
    const currency = String(dto.currency ?? '').toUpperCase();
    if (!WalletService.isSupportedCurrency(currency)) throw new BadRequestException('Currency must be PKR or USD');
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Amount must be greater than 0');
    if (currency === 'PKR' && !Number.isInteger(amount)) throw new BadRequestException('PKR credit must be a whole number of rupees');
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) throw new BadRequestException('At most 2 decimal places');
    if (amount > ADMIN_GRANT_MAX[currency]) throw new BadRequestException(`One grant is limited to ${ADMIN_GRANT_MAX[currency]} ${currency}`);
    const note = String(dto.note ?? '').trim();
    if (note.length < MIN_NOTE) throw new BadRequestException(`Give a note of at least ${MIN_NOTE} characters`);
    if (note.length > 300) throw new BadRequestException('Note is too long (max 300 characters)');

    const buyer = await this.db.repositories.userModel.findOne({ _id: dto.userId, isDelete: { $ne: true } }).select('_id').lean();
    if (!buyer) throw new NotFoundException('Buyer account not found');

    const refKey = `admin-credit-${requestKey}`;
    const res = await this.credit(dto.userId, currency, amount, refKey, 'admin_credit', {
      actorId: actor.id, note, orderId: dto.orderId ?? null,
    });
    if (res.already) return { success: true, data: { applied: false, balance: res.balance, currency } };

    const logged = await this.activityLog.log({
      category: 'finance',
      action: 'wallet_credit_granted',
      description: `Credited ${amount} ${currency} to buyer wallet: ${note}`,
      actorId: actor.id,
      actorRole: actor.role ?? 'admin',
      targetId: dto.userId,
      targetType: 'user',
      isSecurityAlert: false,
      metadata: { amount, currency, orderId: dto.orderId ?? null, refKey },
    });
    if (!logged) {
      await this.debit(dto.userId, currency, amount, `${refKey}-audit-undo`, 'admin_debit', {
        actorId: actor.id, note: 'Grant taken back: audit entry could not be written',
      }).catch((e) => this.logger.error(`Wallet grant ${refKey} could not be undone after an audit failure: ${e?.message}`));
      throw new ServiceUnavailableException('The credit was not saved because it could not be audited. Please try again.');
    }
    return { success: true, data: { applied: true, balance: res.balance, currency } };
  }
}
