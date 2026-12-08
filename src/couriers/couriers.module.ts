import { RedisModule } from '../redis/redis.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  PostexSettingsDoc,
  PostexSettingsDocSchema,
} from './postex/postex.schemas';
import { PostexSettingsService } from './postex/postex-settings.service';
import { PostexService } from './postex/postex.service';
import {
  PostexAdminController,
  PostexSellerController,
} from './postex/postex.controllers';
import { AuthModule } from '../auth/auth.module';
import { OrdersModule } from '../orders/orders.module';
import { CheckoutModule } from '../checkout/checkout.modoule';
import { CouriersController } from './couriers.controller';
import { CouriersService } from './couriers.service';

@Module({
  imports: [
    AuthModule,
    OrdersModule,
    RedisModule,
    CheckoutModule,
    MongooseModule.forFeature([
      { name: PostexSettingsDoc.name, schema: PostexSettingsDocSchema },
    ]),
  ],
  controllers: [
    PostexSellerController,
    PostexAdminController,
    CouriersController,
  ],
  providers: [CouriersService, PostexSettingsService, PostexService],
  // Dispatch books a courier from the board for Edudeen-shipped parcels.
  exports: [CouriersService, PostexSettingsService, PostexService],
})
export class CouriersModule {}
