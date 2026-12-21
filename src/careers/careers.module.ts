import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AdminReauthModule } from '../admin-reauth/admin-reauth.module';
import { RedisModule } from '../redis/redis.module';
import { CareerJob, CareerJobSchema } from './career.schema';
import { CareersAdminController, CareersPublicController } from './careers.controller';
import { CareersService } from './careers.service';

/** Global so the SEO module can list open roles in the crawler page. */
@Global()
@Module({
  imports: [AdminReauthModule, RedisModule, MongooseModule.forFeature([{ name: CareerJob.name, schema: CareerJobSchema }])],
  controllers: [CareersPublicController, CareersAdminController],
  providers: [CareersService],
  exports: [CareersService],
})
export class CareersModule {}
