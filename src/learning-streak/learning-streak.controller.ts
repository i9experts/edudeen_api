/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { LearningStreakService } from './learning-streak.service';

/** The learner's study streak and daily goal. */
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('user')
@Controller('api/learning')
export class LearningStreakController {
  constructor(private readonly streak: LearningStreakService) {}

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('streak')
  get(@Req() req: any) {
    return this.streak.get(req.user.userId);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Put('goal')
  setGoal(@Req() req: any, @Body() body: { dailyGoal?: unknown }) {
    return this.streak.setGoal(req.user.userId, body?.dailyGoal);
  }
}
