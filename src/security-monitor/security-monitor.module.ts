import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module';
import { EmailService } from '../otp/services/email.service';
import { SecurityMonitorService } from './security-monitor.service';

@Module({
  imports: [RedisModule],
  providers: [SecurityMonitorService, EmailService],
  exports: [SecurityMonitorService],
})
export class SecurityMonitorModule {}
