/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { isBotUserAgent } from '../analytics-visits/visit-tracking.util';
import { GrowthTrackingService } from './growth-tracking.service';
import { GrowthAnalyticsService } from './growth-analytics.service';
import { GrowthOpsService } from './growth-ops.service';

/** What the site sends: anonymous behaviour events, and which channel first brought a signed-in account. */
@ApiTags('Growth tracking')
@Controller('api/growth')
export class GrowthTrackingController {
  constructor(private readonly tracking: GrowthTrackingService) {}

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(OptionalJwtAuthGuard)
  @Post('events')
  @HttpCode(204)
  async events(@Req() req: any, @Body() body: any) {
    const ua = req.headers?.['user-agent'];
    if (isBotUserAgent(ua)) return;
    const account = req.user?.role === 'user' ? String(req.user.userId) : null;
    await this.tracking.ingest(body, ua, account);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseGuards(JwtAuthGuard)
  @Post('attribution')
  @HttpCode(204)
  async attribution(@Req() req: any, @Body() body: any) {
    const role = req.user?.role;
    // A store-locked staff session is Edudeen working as the seller: never credited to a channel.
    if (req.user?.actAs) return;
    await this.tracking.recordAcquisition(String(req.user?.userId ?? ''), role, body, req.headers?.['user-agent']);
  }
}

/** Growth Intelligence for the Edudeen team: cockpit, funnels, cohorts, economics, demand, marketing, alerts. */
@ApiTags('Admin growth')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/growth')
export class GrowthAdminController {
  constructor(private readonly analytics: GrowthAnalyticsService, private readonly ops: GrowthOpsService) {}

  @Get('cockpit') cockpit(@Query() q: any) { return this.analytics.cockpit(q); }
  @Get('funnel') funnel(@Query() q: any) { return this.analytics.funnel(q); }
  @Get('seller-funnel') sellerFunnel(@Query() q: any) { return this.analytics.sellerFunnel(q); }
  @Get('cohorts') cohorts(@Query() q: any) { return this.analytics.cohorts(q); }
  @Get('churn-risk') churn() { return this.analytics.churnRisk(); }
  @Get('economics') economics(@Query() q: any) { return this.analytics.economics(q); }
  @Get('demand') demand(@Query() q: any) { return this.analytics.demand(q); }
  @Get('marketing') marketing(@Query() q: any) { return this.analytics.marketing(q); }

  @Get('targets') targets(@Query('month') month: string) { return this.ops.getTargets(month); }
  @Put('targets') setTargets(@Req() req: any, @Body() body: any) { return this.ops.setTargets(req.user.userId, body); }

  @Post('spend') addSpend(@Req() req: any, @Body() body: any) { return this.ops.addSpend(req.user.userId, body); }
  @Delete('spend/:id') deleteSpend(@Param('id', ParseObjectIdPipe) id: string) { return this.ops.deleteSpend(id); }

  @Get('settings') settings() { return this.ops.getSettingsView(); }
  @Put('settings') updateSettings(@Body() body: any) { return this.ops.updateSettings(body); }

  @Get('alerts') alerts(@Query() q: any) { return this.ops.listAlerts(q); }
  @Post('alerts/check') checkAlerts() { return this.ops.runAlertCheck().then((r) => ({ success: true, data: r })); }
  @Post('alerts/:id/resolve') resolve(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) { return this.ops.resolveAlert(req.user.userId, id); }

  @Get('report/preview') preview() { return this.ops.previewReport(); }
  @Post('report/send') send(@Req() req: any, @Body() body: any) { return this.ops.sendReport(body?.testOnly ? String(req.user.userId) : undefined); }
}
