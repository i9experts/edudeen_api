/* eslint-disable prettier/prettier */
import { Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminReauthGuard, RequireReauth } from '../admin-reauth/admin-reauth.guard';
import { NewsletterAdminService } from './newsletter-admin.service';

/**
 * Admin newsletter list + CSV export. Staff rules live in staff/permissions.ts: the list needs marketing.view,
 * the CSV needs its own `newsletter.export` right (a GET download of e-mail addresses).
 */
@ApiTags('Admin Newsletter')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
@Roles('admin')
@Controller('api/admin/newsletter')
export class NewsletterAdminController {
  constructor(private readonly service: NewsletterAdminService) {}

  @Get('subscribers')
  list(@Query() q: any) { return this.service.list(q); }

  @RequireReauth()
  @Get('export')
  async export(@Req() req: any, @Query() q: any, @Res() res: Response) {
    const csv = await this.service.exportCsv(q, { id: req.user?.userId, name: req.user?.name ?? req.user?.email ?? null });
    res.header('Content-Type', 'text/csv; charset=utf-8');
    res.header('Content-Disposition', 'attachment; filename="newsletter-subscribers.csv"');
    res.header('Cache-Control', 'no-store');
    res.send(csv);
  }
}
