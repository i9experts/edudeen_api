import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  NewsletterSubscriber,
  NewsletterSubscriberSchema,
} from './schemas/newsletter-subscriber.schema';
import { NewsletterService } from './newsletter.service';
import { NewsletterController } from './newsletter.controller';
import { EmailService } from '../otp/services/email.service';
import { AuthModule } from '../auth/auth.module';
import { AdminReauthModule } from '../admin-reauth/admin-reauth.module';
import { RedisModule } from '../redis/redis.module';
import { NewsletterAdminController } from './newsletter-admin.controller';
import { NewsletterAdminService } from './newsletter-admin.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: NewsletterSubscriber.name, schema: NewsletterSubscriberSchema },
    ]),
    AuthModule,
    AdminReauthModule,
    RedisModule,
  ],
  controllers: [NewsletterController, NewsletterAdminController],
  providers: [NewsletterService, NewsletterAdminService, EmailService],
  exports: [NewsletterAdminService],
})
export class NewsletterModule {}
