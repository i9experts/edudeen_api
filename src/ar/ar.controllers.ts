/* eslint-disable prettier/prettier */
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { isBotUserAgent } from '../analytics-visits/visit-tracking.util';
import { ArService } from './ar.service';
import { AR_ASSET_LIMITS } from './ar.util';

/** AR Studio for the seller: request AR for a book, accept the quote, pay, review on the phone, see scans. */
@ApiTags('AR Studio')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@Controller('api/store/:storeId/ar')
export class ArSellerController {
  constructor(private readonly ar: ArService) {}

  @Get()
  overview(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.ar.sellerOverview(req.user.userId, storeId);
  }

  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post()
  create(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Body() body: any) {
    return this.ar.sellerCreate(req.user.userId, storeId, body);
  }

  @Get('bank-details')
  bankDetails(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.ar.sellerBankDetails(req.user.userId, storeId);
  }

  @Get(':id')
  get(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.sellerGet(req.user.userId, storeId, id);
  }

  @Get(':id/stats')
  stats(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Query('days') days?: string) {
    return this.ar.sellerStats(req.user.userId, storeId, id, days);
  }

  @Throttle({ default: { limit: 60, ttl: 3_600_000 } })
  @Post(':id/messages')
  message(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.sellerMessage(req.user.userId, storeId, id, body);
  }

  @Post(':id/accept-quote')
  accept(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.sellerAcceptQuote(req.user.userId, storeId, id);
  }

  @Post(':id/decline-quote')
  decline(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.sellerDeclineQuote(req.user.userId, storeId, id, body);
  }

  @Post(':id/cancel')
  cancel(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.sellerCancel(req.user.userId, storeId, id);
  }

  @Post(':id/approve')
  approve(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.sellerApprove(req.user.userId, storeId, id);
  }

  @Post(':id/request-changes')
  changes(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.sellerRequestChanges(req.user.userId, storeId, id, body);
  }

  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post(':id/pay/card')
  payCard(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.sellerPayByCard(req.user.userId, storeId, id, body);
  }

  @Post(':id/pay/confirm')
  payConfirm(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.sellerConfirmCard(req.user.userId, storeId, id, body);
  }

  /** Bank transfer receipt: multipart with "file", "instalment" and an optional "reference". */
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post(':id/pay/bank')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } }))
  payBank(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any, @UploadedFile() file?: Express.Multer.File) {
    return this.ar.sellerPayByBank(req.user.userId, storeId, id, body, file);
  }
}

/** AR Studio for Edudeen: the request queue, quotes, payments, the AR builder and stats (ar.view / ar.manage). */
@ApiTags('Admin AR Studio')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/ar')
export class ArAdminController {
  constructor(private readonly ar: ArService) {}

  @Get()
  list(@Query() q: any) {
    return this.ar.adminList(q);
  }

  @Get('overview')
  overview() {
    return this.ar.adminOverview();
  }

  @Post()
  create(@Req() req: any, @Body() body: any) {
    return this.ar.adminCreate(req.user.userId, body);
  }

  /** Declared before ':id' so "rate-card" is not read as a project id. */
  @Get('rate-card')
  rateCard() {
    return this.ar.getRateCard();
  }

  @Put('rate-card')
  setRateCard(@Req() req: any, @Body() body: any) {
    return this.ar.setRateCard(req.user.userId, body);
  }

  @Get(':id')
  get(@Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.adminGet(id);
  }

  @Get(':id/stats')
  stats(@Param('id', ParseObjectIdPipe) id: string, @Query('days') days?: string) {
    return this.ar.stats(id, days);
  }

  @Patch(':id')
  update(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.adminUpdate(req.user.userId, id, body);
  }

  @Post(':id/quote')
  quote(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.adminQuote(req.user.userId, id, body);
  }

  @Post(':id/messages')
  message(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.adminMessage(req.user.userId, id, body);
  }

  @Get(':id/payments/:key/proof')
  proof(@Param('id', ParseObjectIdPipe) id: string, @Param('key') key: string) {
    return this.ar.adminProofUrl(id, key);
  }

  @Post(':id/payments/:key/approve')
  approvePayment(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Param('key') key: string, @Body() body: any) {
    return this.ar.adminApprovePayment(req.user.userId, id, key, body);
  }

  @Post(':id/payments/:key/reject')
  rejectPayment(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Param('key') key: string, @Body() body: any) {
    return this.ar.adminRejectPayment(req.user.userId, id, key, body);
  }

  @Put(':id/pages')
  savePages(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.adminSavePages(req.user.userId, id, body);
  }

  @Post(':id/targets')
  targets(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.ar.adminSetTargets(req.user.userId, id, body);
  }

  @Post(':id/send-review')
  sendReview(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.adminSendForReview(req.user.userId, id);
  }

  @Post(':id/preview-token')
  previewToken(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return this.ar.adminNewPreviewToken(req.user.userId, id);
  }

  /** multipart: "file" + "kind" (image | model | video | audio | targets). */
  @Post(':id/assets')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: Math.max(...Object.values(AR_ASSET_LIMITS)), files: 1 } }))
  upload(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body('kind') kind: string, @UploadedFile() file?: Express.Multer.File) {
    return this.ar.adminUploadAsset(req.user.userId, id, kind, file);
  }
}

/** The reader's side: no login. */
@ApiTags('AR viewer')
@Controller('api/ar')
export class ArPublicController {
  constructor(private readonly ar: ArService) {}

  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('view/:code')
  view(@Param('code') code: string, @Query('preview') preview?: string) {
    return this.ar.viewerManifest(String(code).toLowerCase(), typeof preview === 'string' ? preview : undefined);
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('scan/:code')
  @HttpCode(204)
  async scan(@Req() req: any, @Param('code') code: string, @Body() body: any) {
    const ua = req.headers?.['user-agent'];
    if (isBotUserAgent(ua)) return;
    await this.ar.recordScan(String(code).toLowerCase(), body, ua);
  }
}
