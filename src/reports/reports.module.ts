import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { ProductReportsController, ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({
  imports: [AuthModule, RedisModule],
  controllers: [ReportsController, ProductReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
