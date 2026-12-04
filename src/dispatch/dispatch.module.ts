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
import { StaffModule } from '../staff/staff.module';
import { OrdersModule } from '../orders/orders.module';
import { CouriersModule } from '../couriers/couriers.module';
import { AdminOrdersModule } from '../admin-orders/admin-orders.module';
import { AccountingModule } from '../accounting/accounting.module';
import { FinanceModule } from '../finance/finance.module';
import {
  PickupCreditTerms,
  PickupCreditTermsSchema,
  PickupPayment,
  PickupPaymentSchema,
  PickupSettlement,
  PickupSettlementSchema,
} from './schemas/pickup-settlement.schemas';
import { PickupSettlementsService } from './pickup-settlements.service';
import { SellerCreditController } from './seller-credit.controller';
import {
  RiderProfile,
  RiderProfileSchema,
  RiderWalletEntry,
  RiderWalletEntrySchema,
} from './schemas/rider.schemas';
import { RidersService } from './riders.service';
import {
  AdminRidersController,
  DispatchAssignController,
  RiderAppController,
} from './riders.controller';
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
  constructor(
    private readonly dispatch: DispatchService,
    private readonly riders: RidersService,
    private readonly settlements: PickupSettlementsService,
  ) {}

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
    try {
      await this.riders.housekeeping();
    } catch (err: unknown) {
      this.logger.error(
        `rider housekeeping failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      await this.settlements.housekeeping();
    } catch (err: unknown) {
      this.logger.error(
        `seller payment housekeeping failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

@Module({
  imports: [
    AuthModule,
    RedisModule,
    StaffModule,
    OrdersModule,
    CouriersModule,
    AdminOrdersModule,
    AccountingModule,
    FinanceModule,
    MongooseModule.forFeature([
      { name: DispatchJob.name, schema: DispatchJobSchema },
      { name: DispatchSettingsDoc.name, schema: DispatchSettingsSchema },
      { name: StoreAssignment.name, schema: StoreAssignmentSchema },
      { name: StaffRole.name, schema: StaffRoleSchema },
      { name: RiderProfile.name, schema: RiderProfileSchema },
      { name: RiderWalletEntry.name, schema: RiderWalletEntrySchema },
      { name: PickupSettlement.name, schema: PickupSettlementSchema },
      { name: PickupPayment.name, schema: PickupPaymentSchema },
      { name: PickupCreditTerms.name, schema: PickupCreditTermsSchema },
    ]),
  ],
  controllers: [
    SellerDispatchController,
    AdminDispatchController,
    DispatchAssignController,
    AdminRidersController,
    RiderAppController,
    SellerCreditController,
  ],
  providers: [
    DispatchService,
    RidersService,
    PickupSettlementsService,
    DispatchJobs,
  ],
  exports: [DispatchService, PickupSettlementsService],
})
export class DispatchModule {}
