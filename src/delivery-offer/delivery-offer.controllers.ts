/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { DeliveryOfferService } from './delivery-offer.service';

/** Public: is the free delivery offer on, where, and from what order value (badges, "add PKR X more"). */
@ApiTags('Free delivery offer')
@Controller('api/delivery-offer')
export class DeliveryOfferPublicController {
  constructor(private readonly svc: DeliveryOfferService) {}

  @Get()
  info() {
    return this.svc.publicInfo();
  }
}

/** Buyer: the checkout popup (see the offer, take it or not). */
@ApiTags('Free delivery offer')
@UseGuards(JwtAuthGuard)
@Controller('api/checkout/:checkoutId/delivery-offer')
export class DeliveryOfferCheckoutController {
  constructor(private readonly svc: DeliveryOfferService) {}

  @Get()
  view(@Req() req: any, @Param('checkoutId', ParseObjectIdPipe) checkoutId: string) {
    return this.svc.viewFor(req.user.userId, checkoutId);
  }

  /** body: { choice: 'advance' | 'online' | null } */
  @Post()
  choose(@Req() req: any, @Param('checkoutId', ParseObjectIdPipe) checkoutId: string, @Body('choice') choice: unknown) {
    return this.svc.setChoice(req.user.userId, checkoutId, choice);
  }
}

/** Edudeen team: offer settings and what it costs. */
@ApiTags('Admin free delivery offer')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/delivery-offer')
export class DeliveryOfferAdminController {
  constructor(private readonly svc: DeliveryOfferService) {}

  @Get()
  async get(@Query('days') days?: string) {
    const [settings, report] = await Promise.all([this.svc.getSettings(), this.svc.report(Number(days) || 30)]);
    return { success: true, data: { settings, report: report.data } };
  }

  @Put()
  save(@Req() req: any, @Body() body: any) {
    return this.svc.setSettings(req.user.userId, body);
  }
}
