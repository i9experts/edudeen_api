/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { UploadModule } from '../upload/upload.module';
import { AdminConfigModule } from '../admin-config/admin-config.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { PlatformPlansModule } from '../platform-plans/platform-plans.module';
import { ReceiptCheckService } from '../manual-payments/receipt-check.service';
import { StaffRole, StaffRoleSchema } from '../staff/staff.schemas';
import { PremiumPayment, PremiumPaymentSchema } from '../premium/premium.schemas';
import { PlatformBankPayment, PlatformBankPaymentSchema } from './bank-payments.schemas';
import { BankPaymentsService } from './bank-payments.service';
import { BankPaymentsAdminController, BankPaymentsSellerController } from './bank-payments.controllers';

/** Paying Edudeen by bank transfer: seller plans and AI credit packs (QR + receipt check + instant access on a match). */
@Module({
  imports: [
    AuthModule, RedisModule, UploadModule, AdminConfigModule, ExchangeRateModule, PlatformPlansModule,
    MongooseModule.forFeature([
      { name: PlatformBankPayment.name, schema: PlatformBankPaymentSchema },
      { name: PremiumPayment.name, schema: PremiumPaymentSchema },
      { name: StaffRole.name, schema: StaffRoleSchema },
    ]),
  ],
  controllers: [BankPaymentsSellerController, BankPaymentsAdminController],
  providers: [BankPaymentsService, ReceiptCheckService],
  exports: [BankPaymentsService],
})
export class BankPaymentsModule {}
