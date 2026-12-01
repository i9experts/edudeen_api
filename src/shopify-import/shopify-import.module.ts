import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { ProductsModule } from '../products/product.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { UploadModule } from '../upload/upload.module';
import { ShopifyImportController } from './shopify-import.controller';
import { ShopifyImportService } from './shopify-import.service';
import {
  ImportedOrder,
  ImportedOrderSchema,
  ShopifyConnection,
  ShopifyConnectionSchema,
  ShopifyImportJob,
  ShopifyImportJobSchema,
  ShopifyImportLink,
  ShopifyImportLinkSchema,
  StoreContact,
  StoreContactSchema,
} from './shopify-import.schemas';

@Module({
  imports: [
    RedisModule,
    ProductsModule,
    ExchangeRateModule,
    UploadModule,
    MongooseModule.forFeature([
      { name: ShopifyConnection.name, schema: ShopifyConnectionSchema },
      { name: ShopifyImportJob.name, schema: ShopifyImportJobSchema },
      { name: ShopifyImportLink.name, schema: ShopifyImportLinkSchema },
      { name: StoreContact.name, schema: StoreContactSchema },
      { name: ImportedOrder.name, schema: ImportedOrderSchema },
    ]),
  ],
  controllers: [ShopifyImportController],
  providers: [ShopifyImportService],
})
export class ShopifyImportModule {}
