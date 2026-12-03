import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { PlatformPlansModule } from '../platform-plans/platform-plans.module';
import { UploadModule } from '../upload/upload.module';
import { AdminConfigModule } from '../admin-config/admin-config.module';
import { StaffRole, StaffRoleSchema } from '../staff/staff.schemas';
import {
  ArProject,
  ArProjectSchema,
  ArScanDaily,
  ArScanDailySchema,
  ArSettings,
  ArSettingsSchema,
} from './ar.schemas';
import { ArService } from './ar.service';
import {
  ArAdminController,
  ArPublicController,
  ArSellerController,
} from './ar.controllers';

/** AR Studio: AR requests, quotes and payments, the AR builder, and the public phone viewer. */
@Module({
  imports: [
    RedisModule,
    PlatformPlansModule,
    UploadModule,
    AdminConfigModule,
    MongooseModule.forFeature([
      { name: ArProject.name, schema: ArProjectSchema },
      { name: ArScanDaily.name, schema: ArScanDailySchema },
      { name: ArSettings.name, schema: ArSettingsSchema },
      { name: StaffRole.name, schema: StaffRoleSchema },
    ]),
  ],
  controllers: [ArSellerController, ArAdminController, ArPublicController],
  providers: [ArService],
})
export class ArModule {}
