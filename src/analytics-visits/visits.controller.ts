/* eslint-disable prettier/prettier */
import { Body, Controller, Get, HttpCode, Logger, Post, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AnalyticsQueryDto } from '../analytics/dto/analytics-query.dto';
import { VisitsService } from './visits.service';

/** Public page-view beacon. Always answers 204: a tracking problem must never show up on the page. */
@ApiTags('Visit tracking')
@Controller('api/analytics')
export class VisitsBeaconController {
  constructor(private readonly visits: VisitsService) {}

  // 60/min/IP is plenty for real page views (one beacon per page) and keeps Redis flooding cheap to refuse.
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @HttpCode(204)
  @Post('view')
  async view(@Req() req: any, @Body() body: any): Promise<void> {
    const b = body && typeof body === 'object' ? body : {};
    await this.visits.record({
      ip: String(req.ip ?? ''),
      ua: String(req.headers?.['user-agent'] ?? ''),
      type: b.type,
      id: b.id,
      source: b.source,
      term: b.term,
      row: b.row,
    });
  }
}

/** Browser Content-Security-Policy violation reports (the web app sends CSP in Report-Only mode first).
 *  Public by nature, so: tight throttle, tiny body, only 3 short fields are logged, always 204. */
@ApiTags('Security reports')
@Controller('api/analytics')
export class CspReportController {
  private readonly logger = new Logger('CSP');

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(204)
  @Post('csp-report')
  report(@Body() body: any): void {
    try {
      const r = body?.['csp-report'] ?? (Array.isArray(body) ? body[0]?.body : body) ?? {};
      const clip = (v: unknown) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
      this.logger.warn(
        `violation directive=${clip(r['violated-directive'] ?? r.effectiveDirective)} blocked=${clip(r['blocked-uri'] ?? r.blockedURL)} page=${clip(r['document-uri'] ?? r.documentURL)}`,
      );
    } catch {
      // a bad report must never become an error
    }
  }
}

@ApiTags('Seller Analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/seller/analytics')
export class VisitsStatsController {
  constructor(private readonly visits: VisitsService) {}

  @Get('visits')
  getVisits(@Req() req: any, @Query() query: AnalyticsQueryDto) {
    return this.visits.getStats(req.user.userId, query.storeId, query);
  }

  /** Customize Store insights card: ?storeId=&days=7|30 */
  @Get('page-insights')
  getPageInsights(@Req() req: any, @Query('storeId') storeId?: string, @Query('days') days?: string) {
    return this.visits.getPageInsights(req.user.userId, storeId, days);
  }
}

/** Platform-wide — every store, not just one seller's. Mounted under
 *  api/admin/analytics so it's covered by the existing analytics.view
 *  staff permission (see staff/permissions.ts RULES) with no new entry needed. */
@ApiTags('Admin Analytics')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/admin/analytics')
export class VisitsAdminController {
  constructor(private readonly visits: VisitsService) {}

  @Get('visits')
  getAdminVisits(@Query() query: AnalyticsQueryDto) {
    return this.visits.getAdminStats(query);
  }
}
