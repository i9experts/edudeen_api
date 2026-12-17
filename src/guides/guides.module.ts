/* eslint-disable prettier/prettier */
import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { Guide, GuideSchema } from './guide.schema';
import { GuidesService } from './guides.service';
import { GuideAiService } from './guide-ai.service';
import { GuidesAdminController, GuidesPublicController } from './guides.controllers';

/** SEO guide pages. Global so the SEO module (sitemap, crawler pages) can read published guides. */
@Global()
@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: Guide.name, schema: GuideSchema }])],
  controllers: [GuidesPublicController, GuidesAdminController],
  providers: [GuidesService, GuideAiService],
  exports: [GuidesService],
})
export class GuidesModule {}
