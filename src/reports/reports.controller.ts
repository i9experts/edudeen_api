/* eslint-disable prettier/prettier */
import { Body, Controller, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { ReportsService } from './reports.service';
import { CreateReportDto, FileReportDto, ProductReportDto } from './dto/create-report.dto';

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

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('api/products')
export class ProductReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  /** Buyer "Report this resource" button on the product page. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @Post(':id/report')
  report(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: ProductReportDto) {
    return this.reportsService.createProductReport(req.user.userId, id, dto);
  }

  /** My Library "Report a file problem" (owner of the download only). */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @Post(':id/file-problem')
  fileProblem(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: FileReportDto) {
    return this.reportsService.createFileReport(req.user.userId, id, dto);
  }
}
