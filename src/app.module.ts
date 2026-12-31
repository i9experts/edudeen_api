import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { NoOperatorKeysInterceptor } from './common/no-operator-keys.interceptor';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { categoryModule } from './categories/categories.module';
import { ProductsModule } from './products/product.module';
import { ProductVariantsModule } from './product-variants/product-variants.module';
import { CartModule } from './cart/cart.module';
import { AddressModule } from './address/address.module';
import { UsersModule } from './users/users.module';
import { OtpModule } from './otp/otp.module';
import { UploadModule } from './upload/upload.module';
import { BannersModule } from './banner/banner.module';
import { HomeCardsModule } from './home-cards/home-cards.module';
import { CareersModule } from './careers/careers.module';
import { FaqModule } from './faqs/faq.module';
import { NewsletterModule } from './newsletter/newsletter.module';
import { ContactModule } from './contact/contact.module';
import { TestimonialsModule } from './testimonials/testimonials.module';
import { RefundRequestModule } from './refund-request/refund-request.module';
import { CheckoutModule } from './checkout/checkout.modoule';
import { OrdersModule } from './orders/orders.module';
import { PaymentModule } from './payment/payment.module';
import { GuestCheckoutModule } from './guest-checkout/guest-checkout.module';
import { StoreModule } from './store/store.module';
import { InventoryModule } from './inventory/inventory.module';
import { RatingModule } from './rating/rating.module';
import { SearchModule } from './search/search.module';
import { MessagingModule } from './messaging/messaging.module';
import { FinanceModule } from './finance/finance.module';
import { StripeBillingModule } from './stripe-billing/stripe-billing.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { ActivityLogModule } from './activity-log/activity-log.module';
import { MarketingModule } from './marketing/marketing.module';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { GiftCardsModule } from './gift-cards/gift-cards.module';
import { DiscountsModule } from './discounts/discounts.module';
import { CollectionsModule } from './collections/collections.module';
import { StripeConnectModule } from './stripe-connect/stripe-connect.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AnalyticsVisitsModule } from './analytics-visits/analytics-visits.module';
import { SecurityMonitorModule } from './security-monitor/security-monitor.module';
import { AdminAnalyticsModule } from './admin-analytics/admin-analytics.module';
import { AdminFinanceModule } from './admin-finance/admin-finance.module';
import { QueueModule } from './queues/queue.module';
import { HealthModule } from './health/health.module';
import { ShopifyImportModule } from './shopify-import/shopify-import.module';
import { ArModule } from './ar/ar.module';
import { GrowthModule } from './growth/growth.module';
import { TrustModule } from './trust/trust.module';
import { BankPaymentsModule } from './bank-payments/bank-payments.module';
import { DeliveryOfferModule } from './delivery-offer/delivery-offer.module';
import { GuidesModule } from './guides/guides.module';
import { PlatformPlansModule } from './platform-plans/platform-plans.module';
import { SeoModule } from './seo/seo.module';
import { AiStudioModule } from './ai-studio/ai-studio.module';
import { NotificationsModule } from './notifications/notifications.module';
import { RealtimeModule } from './realtime/realtime.module';
import { AdminReauthModule } from './admin-reauth/admin-reauth.module';
import { AdminConfigModule } from './admin-config/admin-config.module';
import { AdminAnnouncementsModule } from './admin-announcements/admin-announcements.module';
import { AdminMarketplaceModule } from './admin-marketplace/admin-marketplace.module';
import { AdminOrdersModule } from './admin-orders/admin-orders.module';
import { AdminModerationModule } from './admin-moderation/admin-moderation.module';
import { ReportsModule } from './reports/reports.module';
import { AdminUsersModule } from './admin-users/admin-users.module';
import { AdminExportsModule } from './admin-exports/admin-exports.module';
import { AdminPendingModule } from './admin-pending/admin-pending.module';
import { AdminMarketingModule } from './admin-marketing/admin-marketing.module';
import { MediaLibraryModule } from './media-library/media-library.module';
import { StoreBannerModule } from './store-banner/store-banner.module';
import { StoreThemeModule } from './store-theme/store-theme.module';
import { StorePagesModule } from './store-pages/store-pages.module';
import { StoreBlogModule } from './store-blog/store-blog.module';
import { ClassroomModule } from './classroom/classroom.module';
import { PromotionsModule } from './promotions/promotions.module';
import { CommissionRulesModule } from './commission-rules/commission-rules.module';
import { ManualPaymentsModule } from './manual-payments/manual-payments.module';
import { KycModule } from './kyc/kyc.module';
import { ExchangeRateModule } from './exchange-rate/exchange-rate.module';
import { OnboardingSlidesModule } from './onboarding-slides/onboarding-slides.module';
import { AttributesModule } from './attributes/attributes.module';
import { StoreDashboardModule } from './store-dashboard/store-dashboard.module';
import { CouriersModule } from './couriers/couriers.module';
import { RetentionModule } from './retention/retention.module';
import { EmailAlertsModule } from './email-alerts/email-alerts.module';
import { ChildrenModule } from './children/children.module';
import { PremiumModule } from './premium/premium.module';
import { WalletModule } from './wallet/wallet.module';
import { StaffModule } from './staff/staff.module';
import { AdminStoresModule } from './admin-stores/admin-stores.module';
import { StoreTeamModule } from './store-team/store-team.module';
import { PhoneVerificationModule } from './phone-verification/phone-verification.module';
import { AcademyModule } from './academy/academy.module';
import { SocialPostsModule } from './social-posts/social-posts.module';
import { ManagedStoresModule } from './managed-stores/managed-stores.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { OperationsModule } from './operations/operations.module';
import { AccountingModule } from './accounting/accounting.module';
import { PayrollModule } from './payroll/payroll.module';
import { StatutoryModule } from './statutory/statutory.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    ThrottlerModule.forRoot([
      // Platform-wide default: 300 req/min per IP (home + browse pages fire ~10 calls each, and schools / shared networks share one IP; auth/payment endpoints keep their own tight @Throttle limits). Endpoints that need a tighter
      // (payment/webhook) or looser (public browse) limit override via @Throttle().
      { name: 'default', ttl: 60_000, limit: 300 },
    ]),
    DatabaseModule,
    QueueModule,
    NotificationsModule,
    RealtimeModule,
    HealthModule,
    ShopifyImportModule,
    ArModule,
    GrowthModule,
    TrustModule,
    BankPaymentsModule,
    DeliveryOfferModule,
    GuidesModule,
    ActivityLogModule,
    AuthModule,
    categoryModule,
    AttributesModule,
    ProductsModule,
    ProductVariantsModule,
    CartModule,
    AddressModule,
    UsersModule,
    OtpModule,
    UploadModule,
    BannersModule,
    HomeCardsModule,
    CareersModule,
    OnboardingSlidesModule,
    FaqModule,
    NewsletterModule,
    ContactModule,
    TestimonialsModule,
    RefundRequestModule,
    CheckoutModule,
    // checkoutModule,
    OrdersModule,
    // OrdersModule,
    PaymentModule,
    GuestCheckoutModule,
    // PaymentProcessingModule,
    StoreModule,
    InventoryModule,
    RatingModule,
    SearchModule,
    MessagingModule,
    CommissionRulesModule,
    ManualPaymentsModule,
    KycModule,
    FinanceModule,
    StripeBillingModule,
    PlatformPlansModule,
    AiStudioModule,
    SchedulerModule,
    MarketingModule,
    LoyaltyModule,
    GiftCardsModule,
    DiscountsModule,
    CollectionsModule,
    StripeConnectModule,
    AnalyticsModule,
    AnalyticsVisitsModule,
    SecurityMonitorModule,
    AdminAnalyticsModule,
    AdminFinanceModule,
    SeoModule,
    AdminConfigModule,
    AdminReauthModule,
    AdminAnnouncementsModule,
    AdminMarketplaceModule,
    AdminOrdersModule,
    AdminModerationModule,
    ReportsModule,
    AdminUsersModule,
    AdminExportsModule,
    AdminPendingModule,
    AdminMarketingModule,
    MediaLibraryModule,
    StoreBannerModule,
    StoreThemeModule,
    StorePagesModule,
    StoreBlogModule,
    ClassroomModule,
    PromotionsModule,
    ExchangeRateModule,
    StoreDashboardModule,
    CouriersModule,
    RetentionModule,
    EmailAlertsModule,
    ChildrenModule,
    PremiumModule,
    WalletModule,
    StaffModule,
    AdminStoresModule,
    StoreTeamModule,
    PhoneVerificationModule,
    AcademyModule,
    SocialPostsModule,
    ManagedStoresModule,
    DispatchModule,
    OperationsModule,
    AccountingModule,
    PayrollModule,
    StatutoryModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: ThrottlerGuard }, { provide: APP_INTERCEPTOR, useClass: NoOperatorKeysInterceptor }],
})
export class AppModule {}
