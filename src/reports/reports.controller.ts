/* eslint-disable prettier/prettier */
import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ReportsService } from './reports.service';
import { CreateReportDto } from './dto/create-report.dto';

@ApiTags('Reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/reports')
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  /** Report a product listing or a seller (App Store guideline 1.2). */
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post()
  create(@Req() req: any, @Body() dto: CreateReportDto) {
    return this.reportsService.create(req.user.userId, req.user.role, dto);
  }
}
