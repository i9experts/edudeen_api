import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { UploadModule } from '../upload/upload.module';
import { AdminConfigModule } from '../admin-config/admin-config.module';
import { StaffRole, StaffRoleSchema } from '../staff/staff.schemas';
import {
  TrustBlock,
  TrustBlockSchema,
  TrustBuyer,
  TrustBuyerSchema,
  TrustCase,
  TrustCaseSchema,
  TrustCodOtp,
  TrustCodOtpSchema,
  TrustIncident,
  TrustIncidentSchema,
  TrustSettingsDoc,
  TrustSettingsDocSchema,
  TrustAdvance,
  TrustAdvanceSchema,
} from './trust.schemas';
import { TrustAdvanceService } from './trust-advance.service';
import { TrustService } from './trust.service';
import {
  TrustAdminController,
  TrustAdvanceBuyerController,
  TrustBuyerController,
  TrustSellerController,
} from './trust.controllers';

/**
 * Trust & Safety: cash-on-delivery risk at checkout (score, phone code, hold, block), learning from refused
 * parcels, the team's review queue, blocklist, payout checks. Global so checkout, payment, couriers, riders,
 * the order console and finance can call it without importing each other.
 */
@Global()
@Module({
  imports: [
    RedisModule,
    ExchangeRateModule,
    UploadModule,
    AdminConfigModule,
    MongooseModule.forFeature([
      { name: TrustSettingsDoc.name, schema: TrustSettingsDocSchema },
      { name: TrustBlock.name, schema: TrustBlockSchema },
      { name: TrustBuyer.name, schema: TrustBuyerSchema },
      { name: TrustIncident.name, schema: TrustIncidentSchema },
      { name: TrustCodOtp.name, schema: TrustCodOtpSchema },
      { name: TrustCase.name, schema: TrustCaseSchema },
      { name: TrustAdvance.name, schema: TrustAdvanceSchema },
      { name: StaffRole.name, schema: StaffRoleSchema },
    ]),
  ],
  controllers: [
    TrustBuyerController,
    TrustAdvanceBuyerController,
    TrustSellerController,
    TrustAdminController,
  ],
  providers: [TrustService, TrustAdvanceService],
  exports: [TrustService, TrustAdvanceService],
})
export class TrustModule {}
