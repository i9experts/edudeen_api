/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PracticeService } from './practice.service';
import { quizToPractice } from './practice.util';

/** Online practice (MCQ + short answer) attached to a digital product. Anyone may try the free preview. */
@Controller('api/practice')
export class PracticeController {
  constructor(private readonly practice: PracticeService) {}

  /** Seller helper: turns an AI Studio quiz into practice questions. Pure conversion, no credits, nothing saved. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('from-quiz')
  fromQuiz(@Body() body: any) {
    return { success: true, data: { questions: quizToPractice(body?.quiz) } };
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get(':idOrSlug')
  get(@Req() req: any, @Param('idOrSlug') idOrSlug: string) {
    return this.practice.get(idOrSlug, req.user?.userId ?? null);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':idOrSlug/submit')
  submit(@Req() req: any, @Param('idOrSlug') idOrSlug: string, @Body() body: any) {
    return this.practice.submit(idOrSlug, req.user?.userId ?? null, body?.answers);
  }
}
