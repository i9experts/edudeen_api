/* eslint-disable prettier/prettier */
import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { DeliveryOfferSettingsDoc, DeliveryOfferSettingsDocSchema } from './delivery-offer.schemas';
import { DeliveryOfferService } from './delivery-offer.service';
import { DeliveryOfferAdminController, DeliveryOfferCheckoutController, DeliveryOfferPublicController } from './delivery-offer.controllers';

/** Free delivery offer (checkout popup). Global so checkout and payment can use it without importing each other. */
@Global()
@Module({
  imports: [AuthModule, RedisModule, ExchangeRateModule, MongooseModule.forFeature([{ name: DeliveryOfferSettingsDoc.name, schema: DeliveryOfferSettingsDocSchema }])],
  controllers: [DeliveryOfferPublicController, DeliveryOfferCheckoutController, DeliveryOfferAdminController],
  providers: [DeliveryOfferService],
  exports: [DeliveryOfferService],
})
export class DeliveryOfferModule {}
