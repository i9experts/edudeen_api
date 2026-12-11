import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AdminReauthModule } from '../admin-reauth/admin-reauth.module';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { AdminWalletController, WalletController } from './wallet.controller';
import { Wallet, WalletSchema, WalletTransaction, WalletTransactionSchema } from './wallet.schemas';
import { WalletService } from './wallet.service';

/**
 * Buyer wallet (store credit). @Global so checkout / payment can inject WalletService as an OPTIONAL dependency
 * without importing this module. AuthModule + RedisModule: the controllers use JwtAuthGuard (needs RedisService).
 */
@Global()
@Module({
  imports: [
    AdminReauthModule, AuthModule, RedisModule,
    MongooseModule.forFeature([
      { name: Wallet.name, schema: WalletSchema },
      { name: WalletTransaction.name, schema: WalletTransactionSchema },
    ]),
  ],
  controllers: [WalletController, AdminWalletController],
  providers: [WalletService],
  exports: [WalletService],
})
export class WalletModule {}
