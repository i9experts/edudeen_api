import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { AddressModule } from '../address/address.module';
import { CheckoutModule } from '../checkout/checkout.modoule';
import { PaymentModule } from '../payment/payment.module';
import { RefundRequestModule } from '../refund-request/refund-request.module';
import { AdminOrdersController } from './admin-orders.controller';
import { AdminOrdersService } from './admin-orders.service';
import { AdminCreateOrderService } from './admin-create-order.service';
import { AdminOrderActionsService } from './admin-order-actions.service';
import { OrderEvent, OrderEventSchema } from './schemas/order-event.schema';

@Module({
  imports: [
    AuthModule, RedisModule, AddressModule, CheckoutModule, PaymentModule, RefundRequestModule,
    MongooseModule.forFeature([{ name: OrderEvent.name, schema: OrderEventSchema }]),
  ],
  controllers: [AdminOrdersController],
  providers: [AdminOrdersService, AdminCreateOrderService, AdminOrderActionsService],
  // Dispatch records a rider's failed delivery through the same action.
  exports: [AdminOrderActionsService],
})
export class AdminOrdersModule {}
