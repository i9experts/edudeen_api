import { ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';

const MAX_FAILS = 5;
const LOCK_SECONDS = 15 * 60;

/** "Type your password again" check for sensitive seller actions (payout requests, payout-method changes), so a stolen
 *  session alone cannot move money. 5 wrong passwords lock the check for 15 minutes. A social-only seller has no
 *  password, so nothing can be asked of them here (they are protected by the sign-in itself). */
@Injectable()
export class PasswordConfirmService {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  private key(sellerId: string) {
    return `pw-confirm-fail:${sellerId}`;
  }

  async assertSellerPassword(sellerId: string, password: string | undefined | null): Promise<void> {
    const seller: any = await this.db.repositories.sellerModel.findById(sellerId).select('password').lean();
    if (!seller?.password) return;

    if (this.redis.isConnected) {
      const n = Number(await this.redis.get(this.key(sellerId))) || 0;
      if (n >= MAX_FAILS) throw new HttpException('Too many wrong passwords. Try again in 15 minutes.', 429);
    }
    const given = typeof password === 'string' ? password : '';
    // 403 (not 401): a 401 would make the web app think the session expired and sign the seller out.
    if (!given) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Enter your password to continue.',
        error: 'Forbidden',
        code: 'PASSWORD_REQUIRED',
      });
    }
    const ok = await bcrypt.compare(given, seller.password).catch(() => false);
    if (!ok) {
      if (this.redis.isConnected) await this.redis.incrWithTtl(this.key(sellerId), LOCK_SECONDS);
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Password is incorrect.',
        error: 'Forbidden',
        code: 'PASSWORD_INVALID',
      });
    }
    if (this.redis.isConnected) await this.redis.del(this.key(sellerId));
  }
}
