/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { TrustService } from './trust.service';
import { TrustAdvanceService } from './trust-advance.service';

const me = (req: any) => ({ id: String(req.user?.userId), name: req.user?.name ?? req.user?.email ?? undefined });

/** Buyer: confirm the delivery phone with a code before a risky cash-on-delivery order. */
@ApiTags('Trust')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('user')
@Controller('api/trust/cod-otp')
export class TrustBuyerController {
  constructor(private readonly trust: TrustService) {}

  @Post('send')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  send(@Req() req: any, @Body() body: any) {
    return this.trust.sendCodOtp(req.user.userId, String(body?.checkoutId ?? ''), body?.lang);
  }

  @Post('verify')
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  verify(@Req() req: any, @Body() body: any) {
    return this.trust.verifyCodOtp(req.user.userId, String(body?.checkoutId ?? ''), body?.otp);
  }
}

/** Buyer: pay the advance on a risky cash-on-delivery order (card, JazzCash / Easypaisa, or bank transfer receipt). */
@ApiTags('Trust')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('user')
@Controller('api/trust/advance')
export class TrustAdvanceBuyerController {
  constructor(private readonly advance: TrustAdvanceService) {}

  @Get(':orderId')
  get(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string) {
    return this.advance.buyerGet(req.user.userId, orderId);
  }

  @Post(':orderId/card')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  card(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string) {
    return this.advance.payByCard(req.user.userId, orderId);
  }

  @Post(':orderId/card/confirm')
  confirm(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string, @Body() body: any) {
    return this.advance.confirmCard(req.user.userId, orderId, String(body?.sessionId ?? ''));
  }

  @Post(':orderId/pk/:provider')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  hosted(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string, @Param('provider') provider: string) {
    return this.advance.startHosted(req.user.userId, orderId, provider);
  }

  @Post(':orderId/bank')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }))
  bank(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string, @Body() body: any, @UploadedFile() file: Express.Multer.File) {
    return this.advance.submitProof(req.user.userId, orderId, body, file);
  }
}

/** Seller: the store's own cash-on-delivery rules. */
@ApiTags('Trust')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@Controller('api/store/:storeId/cod-rules')
export class TrustSellerController {
  constructor(private readonly trust: TrustService) {}

  @Get()
  async get(@Req() req: any, @Param('storeId') storeId: string) {
    return { success: true, data: await this.trust.getStoreRules(req.user.userId, storeId) };
  }

  @Put()
  async set(@Req() req: any, @Param('storeId') storeId: string, @Body() body: any) {
    return { success: true, data: await this.trust.setStoreRules(req.user.userId, storeId, body) };
  }
}

/** Edudeen team: Trust & Safety (trust.view to read, trust.manage to act). */
@ApiTags('Admin Trust & Safety')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/trust')
export class TrustAdminController {
  constructor(private readonly trust: TrustService, private readonly advance: TrustAdvanceService) {}

  @Get('dashboard')
  async dashboard(@Query('days') days?: string) {
    return { success: true, data: await this.trust.dashboard(days) };
  }

  @Get('cases')
  async cases(@Query() q: any) {
    return { success: true, data: await this.trust.listCases(q) };
  }

  @Get('cases/:id')
  async getCase(@Param('id', ParseObjectIdPipe) id: string) {
    return { success: true, data: await this.trust.getCase(id) };
  }

  @Post('cases/:id/notes')
  async note(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.trust.addNote(me(req), id, body) };
  }

  @Post('cases/:id/approve')
  async approve(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.trust.approveCase(me(req), id, body) };
  }

  @Post('cases/:id/reject')
  async reject(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.trust.rejectCase(me(req), id, body) };
  }

  @Get('buyers')
  async buyers(@Query('search') search?: string) {
    return { success: true, data: await this.trust.searchBuyers(search ?? '') };
  }

  @Get('buyers/:userId')
  async buyer(@Param('userId', ParseObjectIdPipe) userId: string) {
    return { success: true, data: await this.trust.buyerProfile(userId) };
  }

  @Put('buyers/:userId/status')
  async buyerStatus(@Req() req: any, @Param('userId', ParseObjectIdPipe) userId: string, @Body() body: any) {
    return { success: true, data: await this.trust.setBuyerStatus(me(req), userId, body) };
  }

  @Get('blocklist')
  async blocks(@Query() q: any) {
    return { success: true, data: await this.trust.listBlocks(q) };
  }

  @Post('blocklist')
  async addBlock(@Req() req: any, @Body() body: any) {
    return { success: true, data: await this.trust.addBlock(me(req), body) };
  }

  @Delete('blocklist/:id')
  async removeBlock(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return { success: true, data: await this.trust.removeBlock(me(req), id) };
  }

  @Get('advances/refunds-due')
  async refundsDue() {
    return { success: true, data: await this.advance.refundsDue() };
  }

  @Get('advances/:id/proof')
  async proof(@Param('id', ParseObjectIdPipe) id: string) {
    return { success: true, data: await this.advance.adminProofUrl(id) };
  }

  @Post('advances/:id/confirm')
  async confirmAdvance(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.advance.adminConfirm(me(req), id, body) };
  }

  @Post('advances/:id/reject-proof')
  async rejectProof(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.advance.adminRejectProof(me(req), id, body) };
  }

  @Post('advances/:id/waive')
  async waive(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.advance.adminWaive(me(req), id, body) };
  }

  @Post('advances/:id/refunded')
  async refunded(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return { success: true, data: await this.advance.adminMarkRefunded(me(req), id, body) };
  }

  @Post('backfill')
  async backfill(@Req() req: any) {
    return { success: true, data: await this.trust.backfillIncidents(me(req)) };
  }

  @Get('settings')
  async settings() {
    return { success: true, data: await this.trust.getSettings() };
  }

  @Put('settings')
  async saveSettings(@Req() req: any, @Body() body: any) {
    return { success: true, data: await this.trust.updateSettings(me(req), body) };
  }
}
