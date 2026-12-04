import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { AiStudioModule } from '../ai-studio/ai-studio.module';
import {
  AcademyCourse,
  AcademyCourseSchema,
} from '../academy/schemas/academy.schema';
import { SocialPost, SocialPostSchema } from './social-post.schema';
import { SocialPostsService } from './social-posts.service';
import {
  AdminSocialPostsController,
  SellerSocialPostsController,
} from './social-posts.controller';

@Module({
  imports: [
    AuthModule,
    RedisModule,
    AiStudioModule,
    MongooseModule.forFeature([
      { name: SocialPost.name, schema: SocialPostSchema },
      { name: AcademyCourse.name, schema: AcademyCourseSchema },
    ]),
  ],
  controllers: [AdminSocialPostsController, SellerSocialPostsController],
  providers: [SocialPostsService],
})
export class SocialPostsModule {}
