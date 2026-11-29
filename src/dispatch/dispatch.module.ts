import { Injectable, Logger, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Cron } from '@nestjs/schedule';
import { AuthModule } from '../auth/auth.module';
// JwtAuthGuard (on both controllers) injects RedisService; the minute job also uses it for its lock.
import { RedisModule } from '../redis/redis.module';
import {
  StoreAssignment,
  StoreAssignmentSchema,
} from '../managed-stores/schemas/store-assignment.schema';
import { StaffRole, StaffRoleSchema } from '../staff/staff.schemas';
import {
  DispatchJob,
  DispatchJobSchema,
  DispatchSettingsDoc,
  DispatchSettingsSchema,
} from './schemas/dispatch.schemas';
import { DispatchService } from './dispatch.service';
import {
  AdminDispatchController,
  SellerDispatchController,
} from './dispatch.controller';

@Injectable()
export class DispatchJobs {
  private readonly logger = new Logger(DispatchJobs.name);
  constructor(private readonly dispatch: DispatchService) {}

  /** Every minute: missed jobs, closed packages, reminders, escalations and late-ready alerts. */
  @Cron('*/1 * * * *')
  async tick() {
    try {
      const r = await this.dispatch.tick();
      if (
        'reminded' in r &&
        (r.created || r.reminded || r.escalated || r.late)
      ) {
        this.logger.log(
          `dispatch: +${r.created} jobs, ${r.closed} closed, ${r.reminded} reminders, ${r.escalated} escalations, ${r.late} late`,
        );
      }
    } catch (err: unknown) {
      this.logger.error(
        `dispatch tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

@Module({
  imports: [
    AuthModule,
    RedisModule,
    MongooseModule.forFeature([
      { name: DispatchJob.name, schema: DispatchJobSchema },
      { name: DispatchSettingsDoc.name, schema: DispatchSettingsSchema },
      { name: StoreAssignment.name, schema: StoreAssignmentSchema },
      { name: StaffRole.name, schema: StaffRoleSchema },
    ]),
  ],
  controllers: [SellerDispatchController, AdminDispatchController],
  providers: [DispatchService, DispatchJobs],
  exports: [DispatchService],
})
export class DispatchModule {}
