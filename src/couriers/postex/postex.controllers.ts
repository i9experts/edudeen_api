/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../../common/parse-object-id.pipe';
import { PostexService } from './postex.service';
import { PostexSettingsService } from './postex-settings.service';

const sendPdf = (res: Response, f: { pdf: Buffer; name: string }, inline = true) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${f.name.replace(/[^\w.-]/g, '')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(f.pdf);
};

/** Seller (and store team, orders.manage): airway bill and retry/return after a failed PostEx attempt. */
@ApiTags('PostEx')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@Controller('api/couriers/postex')
export class PostexSellerController {
  constructor(private readonly svc: PostexService, private readonly settings: PostexSettingsService) {}

  /** Where sellers bring PostEx parcels (the Edudeen warehouse). */
  @Get('drop-off')
  async dropOff() {
    const s = await this.settings.get();
    return { success: true, data: { configured: s.configured && !!s.pickupAddressCode, address: s.pickupAddress, city: s.pickupCity } };
  }

  @Get('airway-bill')
  async airwayBill(@Req() req: any, @Query('storeId') storeId: string, @Query('orderId') orderId: string, @Res() res: Response) {
    sendPdf(res, await this.svc.sellerAirwayBill(req.user.userId, String(storeId ?? ''), String(orderId ?? '')));
  }

  /** body: { storeId, orderId, advice: 'retry' | 'return', remarks } */
  @Post('advice')
  advice(@Req() req: any, @Body() body: any) {
    return this.svc.advice({ id: req.user.userId, role: 'seller' }, { orderId: String(body?.orderId ?? ''), storeId: String(body?.storeId ?? '') }, body?.advice, body?.remarks);
  }
}

/** Edudeen team: PostEx setup, parcels, printing and COD payouts. */
@ApiTags('Admin PostEx')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/postex')
export class PostexAdminController {
  constructor(private readonly svc: PostexService, private readonly settings: PostexSettingsService) {}

  @Get('settings')
  async get() {
    const s = await this.settings.get();
    return { success: true, data: { ...s, cities: undefined, cityCount: s.cities.length } };
  }

  @Post('settings/test')
  test() {
    return this.settings.testConnection();
  }

  @Get('settings/addresses')
  addresses() {
    return this.settings.addresses();
  }

  /** body: { addressCode } */
  @Put('settings/warehouse')
  setWarehouse(@Req() req: any, @Body('addressCode') code: unknown) {
    return this.settings.setWarehouse(req.user.userId, code);
  }

  /** Registers the warehouse with PostEx. body: { address, cityName, contactPersonName, phone1, phone2 } */
  @Post('settings/warehouse')
  createWarehouse(@Req() req: any, @Body() body: any) {
    return this.settings.createWarehouse(req.user.userId, body);
  }

  @Get('cities')
  async cities(@Query('refresh') refresh?: string) {
    return { success: true, data: refresh === '1' ? await this.settings.refreshCities() : await this.settings.cities() };
  }

  @Get('parcels')
  parcels(@Query('view') view?: string, @Query('days') days?: string, @Query('q') q?: string) {
    return this.svc.parcels({ view, days: Number(days) || undefined, search: q });
  }

  /** Reads PostEx statuses now (otherwise hourly). */
  @Post('sync')
  async sync() {
    const [tracking, cancelled] = [await this.svc.syncTracking(), await this.svc.cancelForCancelledOrders()];
    return { success: true, data: { ...tracking, cancelled } };
  }

  /** body: { trackingNumbers: string[] } (at most 10) */
  @Post('airway-bills')
  async airwayBills(@Body('trackingNumbers') tns: unknown, @Res() res: Response) {
    sendPdf(res, await this.svc.adminAirwayBills(tns));
  }

  /** body: { trackingNumbers: string[] } — the parcels handed to the PostEx rider. */
  @Post('load-sheet')
  async loadSheet(@Body('trackingNumbers') tns: unknown, @Res() res: Response) {
    sendPdf(res, await this.svc.adminLoadSheet(tns));
  }

  /** body: { sellerOrderId, advice: 'retry' | 'return', remarks } */
  @Post('orders/:orderId/advice')
  advice(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string, @Body() body: any) {
    return this.svc.advice({ id: req.user.userId, role: 'admin' }, { orderId, sellerOrderId: String(body?.sellerOrderId ?? '') }, body?.advice, body?.remarks);
  }

  /** body: { sellerOrderId } — cancels a booking made by mistake so the package can be booked again. */
  @Post('orders/:orderId/cancel-booking')
  cancelBooking(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string, @Body('sellerOrderId') soId: unknown) {
    return this.svc.adminCancelBooking(req.user.userId, orderId, typeof soId === 'string' ? soId : '');
  }

  @Get('payouts')
  payouts(@Query('days') days?: string) {
    return this.svc.payouts({ days: Number(days) || undefined });
  }

  /** Asks PostEx about payouts now (otherwise daily). */
  @Post('payouts/check')
  async checkPayouts() {
    return { success: true, data: await this.svc.checkPayouts() };
  }
}
