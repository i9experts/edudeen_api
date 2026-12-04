import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { EmailService } from '../otp/services/email.service';
import { PremiumPayment, PremiumPaymentSchema } from '../premium/premium.schemas';
import { ArProject, ArProjectSchema } from '../ar/ar.schemas';
import { StripeBalanceTxn, StripeBalanceTxnSchema } from '../accounting/schemas/settlement.schemas';
import {
  GrowthAcquisition,
  GrowthAcquisitionSchema,
  GrowthAlert,
  GrowthAlertSchema,
  GrowthEvent,
  GrowthEventSchema,
  GrowthSearchDaily,
  GrowthSearchDailySchema,
  GrowthSettings,
  GrowthSettingsSchema,
  GrowthSpend,
  GrowthSpendSchema,
  GrowthTarget,
  GrowthTargetSchema,
} from './growth.schemas';
import { GrowthTrackingService } from './growth-tracking.service';
import { GrowthAnalyticsService } from './growth-analytics.service';
import { GrowthOpsService } from './growth-ops.service';
import { GrowthAdminController, GrowthTrackingController } from './growth.controllers';

/**
 * Growth Intelligence: behaviour tracking, funnels, cohorts, unit economics, demand gaps, marketing return,
 * the leadership cockpit with targets, the Monday report and hourly alerts. Global so search can count queries.
 */
@Global()
@Module({
  imports: [
    RedisModule,
    ExchangeRateModule,
    MongooseModule.forFeature([
      { name: GrowthEvent.name, schema: GrowthEventSchema },
      { name: GrowthSearchDaily.name, schema: GrowthSearchDailySchema },
      { name: GrowthAcquisition.name, schema: GrowthAcquisitionSchema },
      { name: GrowthTarget.name, schema: GrowthTargetSchema },
      { name: GrowthSpend.name, schema: GrowthSpendSchema },
      { name: GrowthSettings.name, schema: GrowthSettingsSchema },
      { name: GrowthAlert.name, schema: GrowthAlertSchema },
      { name: PremiumPayment.name, schema: PremiumPaymentSchema },
      { name: ArProject.name, schema: ArProjectSchema },
      { name: StripeBalanceTxn.name, schema: StripeBalanceTxnSchema },
    ]),
  ],
  controllers: [GrowthTrackingController, GrowthAdminController],
  providers: [GrowthTrackingService, GrowthAnalyticsService, GrowthOpsService, EmailService],
  exports: [GrowthTrackingService],
})
export class GrowthModule {}
