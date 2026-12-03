/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Header, HttpCode, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminReauthGuard, RequireReauth } from '../admin-reauth/admin-reauth.guard';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { AlertSettingsService } from './alert-settings.service';
import { AlertOutboxService } from './alert-outbox.service';
import { EmailAlertsPublicService } from './email-alerts-public.service';
import { DigestService } from './digest.service';

/** Admin -> Email alerts: switches, limits and the send queue. Staff rights: marketing.view / marketing.manage. */
@ApiTags('Admin Email Alerts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
@Roles('admin')
@Controller('api/admin/email-alerts')
export class AdminEmailAlertsController {
  constructor(
    private readonly settings: AlertSettingsService,
    private readonly outbox: AlertOutboxService,
    private readonly activityLog: ActivityLogService,
    private readonly digest: DigestService,
  ) {}

  /** What this week's digest would look like right now. Sends nothing. */
  @Get('digest-preview')
  async digestPreview() { return { success: true, data: await this.digest.preview() }; }

  @Get('overview')
  async overview() {
    const [settings, stats] = await Promise.all([this.settings.get(true), this.outbox.stats()]);
    return { success: true, data: { settings, stats } };
  }

  @RequireReauth()
  @Put('config')
  async update(@Req() req: any, @Body() body: Record<string, unknown>) {
    const before = await this.settings.get(true);
    const after = await this.settings.update(body ?? {});
    // Awaited audit entry: turning mail on/off or changing the daily limit is a visible, attributable action.
    await this.activityLog.log({
      category: 'settings',
      action: 'email_alerts_updated',
      description: 'Email alert settings changed',
      actorId: req.user?.userId ?? null,
      actorName: req.user?.name ?? req.user?.email ?? null,
      actorRole: 'admin',
      metadata: { before, after },
    } as any);
    return { success: true, data: { settings: after } };
  }
}

/** Public one-click unsubscribe from alert e-mails (token is signed; see unsubscribe-token.util.ts). */
@ApiTags('Email alerts (public)')
@Controller('api/alerts')
export class PublicEmailAlertsController {
  constructor(private readonly publicService: EmailAlertsPublicService) {}

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('unsubscribe/:token')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  unsubscribeGet(@Param('token') token: string) { return this.publicService.unsubscribe(token); }

  /** RFC 8058 one-click: mail apps POST to the same link. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('unsubscribe/:token')
  @HttpCode(200)
  @Header('Content-Type', 'text/html; charset=utf-8')
  unsubscribePost(@Param('token') token: string) { return this.publicService.unsubscribe(token); }
}
