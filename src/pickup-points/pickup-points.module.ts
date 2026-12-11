import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { PickupPointsAdminController, PickupPointsPublicController } from './pickup-points.controller';
import { PickupPointsService } from './pickup-points.service';
import { PickupPoint, PickupPointSchema } from './schemas/pickup-point.schema';

@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: PickupPoint.name, schema: PickupPointSchema }])],
  controllers: [PickupPointsPublicController, PickupPointsAdminController],
  providers: [PickupPointsService],
  exports: [PickupPointsService],
})
export class PickupPointsModule {}
