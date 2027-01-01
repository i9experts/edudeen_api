import { Module } from '@nestjs/common';
import { CheckoutModule } from '../checkout/checkout.modoule';
import { PaymentModule } from '../payment/payment.module';
import { CartModule } from '../cart/cart.module';
import { AdminConfigModule } from '../admin-config/admin-config.module';
import { GuestCheckoutController } from './guest-checkout.controller';
import { GuestCheckoutService } from './guest-checkout.service';

@Module({
  imports: [CheckoutModule, PaymentModule, CartModule, AdminConfigModule],
  controllers: [GuestCheckoutController],
  providers: [GuestCheckoutService],
})
export class GuestCheckoutModule {}
