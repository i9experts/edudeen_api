/* eslint-disable prettier/prettier */
import { randomUUID } from 'crypto';
import { Body, Controller, Get, Param, Post, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsMongoId, IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';
import { AdminReauthGuard, RequireReauth } from '../admin-reauth/admin-reauth.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { WalletService } from './wallet.service';

const PIPE = new ValidationPipe({ transform: true, whitelist: true });

export class AdminWalletCreditDto {
  @IsMongoId() userId: string;
  @IsIn(['PKR', 'USD']) currency: string;
  @IsNumber({ allowNaN: false, allowInfinity: false }) amount: number;
  @IsString() @MaxLength(300) note: string;
  @IsOptional() @IsMongoId() orderId?: string;
}

@ApiTags('Buyer wallet')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('user')
@Controller('api/wallet')
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  /** Balances (PKR + USD) and the last 20 movements. */
  @Get()
  async mine(@Req() req: any) {
    const userId = req.user.userId;
    const [balances, history] = await Promise.all([this.wallet.getBalances(userId), this.wallet.history(userId, 1, 20)]);
    return { success: true, data: { balances, recent: history.transactions, hasMore: history.hasMore } };
  }

  @Get('transactions')
  async transactions(@Req() req: any, @Query('page') page?: string, @Query('limit') limit?: string) {
    return { success: true, data: await this.wallet.history(req.user.userId, Number(page) || 1, Number(limit) || 20) };
  }
}

@ApiTags('Buyer wallet (admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
@Roles('admin')
@Controller('api/admin/wallet')
export class AdminWalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get(':userId')
  async view(@Param('userId', ParseObjectIdPipe) userId: string, @Query('page') page?: string) {
    const [balances, history] = await Promise.all([this.wallet.getBalances(userId), this.wallet.history(userId, Number(page) || 1, 20)]);
    return { success: true, data: { balances, ...history } };
  }

  /** Grants store credit. Needs the admin's password confirmation; the optional Idempotency-Key makes a retry harmless. */
  @RequireReauth()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UsePipes(PIPE)
  @Post('credit')
  credit(@Req() req: any, @Body() dto: AdminWalletCreditDto) {
    const key = typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
      ? `${req.user.userId}-${req.headers['idempotency-key'].trim().slice(0, 100)}`
      : randomUUID();
    return this.wallet.adminCredit({ id: req.user.userId, role: 'admin' }, dto, key);
  }
}
