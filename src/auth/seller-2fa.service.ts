import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { openSecret, seal } from '../common/secret-seal';
import { matchTotpStep, newTotpSecret, otpauthUrl } from '../staff/totp.util';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const LOCK_MS = 15 * 60_000;
const MAX_FAILS = 5;

/** Authenticator-app (TOTP) two-step sign-in for SELLER accounts. Optional: only sellers who turn it on are asked.
 *  Reuses the staff TOTP maths (RFC 6238), the encryption-at-rest helper and the one-time recovery-code idea. */
@Injectable()
export class Seller2faService {
  constructor(
    private readonly db: DatabaseService,
    private readonly activity: ActivityLogService,
  ) {}

  private get sellers() {
    return this.db.repositories.sellerModel;
  }

  private async load(sellerId: string) {
    const s: any = await this.sellers.findById(sellerId).select('+totpSecretEnc +totpPendingEnc +recoveryHashes');
    if (!s || s.isDelete) throw new NotFoundException('Account not found');
    return s;
  }

  private async log(sellerId: string, action: string, description: string) {
    try {
      const store: any = await this.db.repositories.storeModel.findOne({ sellerId, isDelete: false });
      if (!store) return;
      await this.activity.log({
        storeId: String(store._id),
        category: 'security',
        action,
        description,
        actorId: sellerId,
        actorRole: 'seller',
        isSecurityAlert: true,
      } as any);
    } catch {
      // logging must never break the flow
    }
  }

  /** A seller with a password must prove it before changing 2FA (a stolen session alone cannot lock the owner out).
   *  A social-only seller has no password, so this step is skipped for them. */
  private async assertPassword(s: any, password?: string) {
    if (!s.password) return;
    const ok = password ? await bcrypt.compare(String(password), s.password).catch(() => false) : false;
    if (!ok) throw new UnauthorizedException('Password is incorrect');
  }

  async status(sellerId: string) {
    const s = await this.load(sellerId);
    return {
      success: true,
      data: {
        enabled: !!s.totpEnabled,
        recoveryCodesLeft: s.totpEnabled ? (s.recoveryHashes ?? []).length : 0,
        hasPassword: !!s.password,
      },
    };
  }

  /** Step 1: new seed + otpauth link (shown once; not active until confirmed with a code). */
  async setup(sellerId: string, password?: string) {
    const s = await this.load(sellerId);
    if (s.totpEnabled) throw new BadRequestException('Two-step sign-in is already on.');
    await this.assertPassword(s, password);
    const secret = newTotpSecret();
    s.totpPendingEnc = seal(secret);
    await s.save();
    return { success: true, data: { secret, otpauthUrl: otpauthUrl(secret, s.email, 'Edudeen Seller') } };
  }

  /** Step 2: the seller types the 6-digit code from the app. On success 2FA is on and 8 recovery codes are returned ONCE. */
  async enable(sellerId: string, code: string) {
    const s = await this.load(sellerId);
    if (s.totpEnabled) throw new BadRequestException('Two-step sign-in is already on.');
    if (!s.totpPendingEnc) throw new BadRequestException('Start the set up first.');
    const step = matchTotpStep(openSecret(s.totpPendingEnc), code);
    if (step === null) throw new BadRequestException('That code is not right. Check the time on your phone and try again.');
    const recovery = Array.from({ length: 8 }, () => randomBytes(5).toString('hex'));
    s.totpSecretEnc = s.totpPendingEnc;
    s.totpPendingEnc = null;
    s.recoveryHashes = recovery.map(sha);
    s.totpEnabled = true;
    s.lastTotpStep = step;
    s.totpFailures = 0;
    s.totpLockedUntil = null;
    await s.save();
    await this.log(sellerId, 'two_factor_enabled', 'Authenticator-app two-step sign-in was turned on');
    return { success: true, data: { recoveryCodes: recovery } };
  }

  /** Turning it off needs the password AND a current code (or a recovery code). */
  async disable(sellerId: string, password: string | undefined, code: string) {
    const s = await this.load(sellerId);
    if (!s.totpEnabled) throw new BadRequestException('Two-step sign-in is not on.');
    await this.assertPassword(s, password);
    await this.verifyCode(s, code); // throws on a wrong code (and counts it)
    s.totpEnabled = false;
    s.totpSecretEnc = null;
    s.totpPendingEnc = null;
    s.recoveryHashes = [];
    s.lastTotpStep = null;
    await s.save();
    await this.log(sellerId, 'two_factor_disabled', 'Authenticator-app two-step sign-in was turned off');
    return { success: true, message: 'Two-step sign-in turned off' };
  }

  /** Shared by login and disable: accepts a current code (each code once) or a one-time recovery code. Counts wrong codes
   *  and locks for 15 minutes after 5. Throws 401 with `code` TOTP_REQUIRED / TOTP_INVALID / TOTP_REPLAY. */
  private async verifyCode(s: any, code: string | undefined) {
    const now = Date.now();
    if (s.totpLockedUntil && new Date(s.totpLockedUntil).getTime() > now) {
      throw new UnauthorizedException({ message: 'Too many wrong codes. Try again in a few minutes.', code: 'TOTP_INVALID', locked: true });
    }
    const clean = String(code ?? '').trim();
    if (!clean) {
      throw new UnauthorizedException({ message: 'Enter the 6-digit code from your authenticator app.', code: 'TOTP_REQUIRED' });
    }
    const step = s.totpSecretEnc ? matchTotpStep(openSecret(s.totpSecretEnc), clean, now) : null;
    let ok = step !== null;
    if (ok && s.lastTotpStep != null && (step as number) <= s.lastTotpStep) {
      throw new UnauthorizedException({ message: 'That code was already used. Wait for the next one and try again.', code: 'TOTP_REPLAY' });
    }
    if (!ok && /^[a-f0-9]{10}$/i.test(clean)) {
      const h = sha(clean.toLowerCase());
      if ((s.recoveryHashes ?? []).includes(h)) {
        s.recoveryHashes = s.recoveryHashes.filter((x: string) => x !== h);
        ok = true;
      }
    }
    if (!ok) {
      s.totpFailures = (s.totpFailures ?? 0) + 1;
      if (s.totpFailures >= MAX_FAILS) {
        s.totpLockedUntil = new Date(now + LOCK_MS);
        s.totpFailures = 0;
      }
      await s.save();
      throw new UnauthorizedException({ message: 'Wrong code.', code: 'TOTP_INVALID' });
    }
    if (step !== null) s.lastTotpStep = step;
    s.totpFailures = 0;
    s.totpLockedUntil = null;
    await s.save();
  }

  /** Called by login after the password matched. Does nothing for a seller without 2FA. */
  async gateLogin(sellerId: string, code: string | undefined): Promise<boolean> {
    const probe: any = await this.sellers.findById(sellerId).select('totpEnabled').lean();
    if (!probe?.totpEnabled) return false;
    const s = await this.load(sellerId);
    await this.verifyCode(s, code);
    return true;
  }

  /** True when this seller account has two-step sign-in on (used to refuse paths that would skip it). */
  async isEnabled(sellerId: string): Promise<boolean> {
    const probe: any = await this.sellers.findById(sellerId).select('totpEnabled').lean();
    return !!probe?.totpEnabled;
  }
}
