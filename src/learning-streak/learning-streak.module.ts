/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { LearningStreak, LearningStreakSchema } from './learning-streak.schema';
import { LearningStreakService } from './learning-streak.service';
import { LearningStreakController } from './learning-streak.controller';

@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: LearningStreak.name, schema: LearningStreakSchema }])],
  controllers: [LearningStreakController],
  providers: [LearningStreakService],
  exports: [LearningStreakService],
})
export class LearningStreakModule {}
