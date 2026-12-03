import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { AdminReauthModule } from '../admin-reauth/admin-reauth.module';
import { RedisModule } from '../redis/redis.module';
import { EmailService } from '../otp/services/email.service';
import { NewsletterSubscriber, NewsletterSubscriberSchema } from '../newsletter/schemas/newsletter-subscriber.schema';
import { AlertOutbox, AlertOutboxSchema, AlertProductEvent, AlertProductEventSchema, AlertSettings, AlertSettingsSchema } from './email-alerts.schemas';
import { SearchAlertService } from './search-alert.service';
import { DigestService } from './digest.service';
import { SellerDigestService } from './seller-digest.service';
import { VisitDaily, VisitDailySchema, TermDaily, TermDailySchema } from '../analytics-visits/visit-daily.schema';
import { AlertSettingsService } from './alert-settings.service';
import { AlertOutboxService } from './alert-outbox.service';
import { EmailAlertsPublicService } from './email-alerts-public.service';
import { AdminEmailAlertsController, PublicEmailAlertsController } from './email-alerts.controller';

/**
 * Search / new-arrival / weekly-digest e-mails. The outbox + daily budget live here; the producers (search match,
 * digests) are added as separate providers in this module.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AlertSettings.name, schema: AlertSettingsSchema },
      { name: AlertOutbox.name, schema: AlertOutboxSchema },
      { name: AlertProductEvent.name, schema: AlertProductEventSchema },
      { name: VisitDaily.name, schema: VisitDailySchema },
      { name: TermDaily.name, schema: TermDailySchema },
      { name: NewsletterSubscriber.name, schema: NewsletterSubscriberSchema },
    ]),
    AuthModule,
    AdminReauthModule,
    RedisModule,
  ],
  controllers: [AdminEmailAlertsController, PublicEmailAlertsController],
  providers: [AlertSettingsService, AlertOutboxService, EmailAlertsPublicService, SearchAlertService, DigestService, SellerDigestService, EmailService],
  exports: [AlertSettingsService, AlertOutboxService],
})
export class EmailAlertsModule {}
