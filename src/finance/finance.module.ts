import { Module } from '@nestjs/common';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
import { GiftCardSettlementsController } from './gift-card-settlements.controller';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { AdminConfigModule } from '../admin-config/admin-config.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';

@Module({
  imports: [AuthModule, RedisModule, AdminConfigModule, ExchangeRateModule],
  controllers: [FinanceController, GiftCardSettlementsController],
  providers: [FinanceService],
  exports: [FinanceService],
})
export class FinanceModule {}
