/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Param, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { BankPaymentsService } from './bank-payments.service';

/** Seller: pay a platform plan or an AI credit pack by bank transfer. */
@ApiTags('Bank transfer payments')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@Controller('api/store/:storeId/bank-payments')
export class BankPaymentsSellerController {
  constructor(private readonly svc: BankPaymentsService) {}

  @Get()
  overview(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.svc.sellerOverview(req.user.userId, storeId);
  }

  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post()
  create(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Body() body: any) {
    return this.svc.sellerCreate(req.user.userId, storeId, body);
  }

  @Post(':id/cancel')
  cancel(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string) {
    return this.svc.sellerCancel(req.user.userId, storeId, id);
  }

  /** multipart: "file" (receipt image or PDF) + optional "transactionReference". */
  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @Post(':id/proof')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } }))
  proof(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any, @UploadedFile() file?: Express.Multer.File) {
    return this.svc.sellerSubmitProof(req.user.userId, storeId, id, body, file);
  }
}

/** Edudeen team: check, confirm, reject and reverse sellers' bank transfers (payments.view / payments.approve). */
@ApiTags('Admin bank transfer payments')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/bank-payments')
export class BankPaymentsAdminController {
  constructor(private readonly svc: BankPaymentsService) {}

  @Get('summary')
  summary() {
    return this.svc.adminSummary();
  }

  @Get()
  list(@Query() q: any) {
    return this.svc.adminList(q);
  }

  @Get(':id/proof')
  proof(@Param('id', ParseObjectIdPipe) id: string) {
    return this.svc.adminProofUrl(id);
  }

  @Post(':id/confirm')
  confirm(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return this.svc.adminConfirm(req.user.userId, id);
  }

  @Post(':id/reject')
  reject(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body('reason') reason: string) {
    return this.svc.adminReject(req.user.userId, id, reason);
  }

  @Post(':id/reverse')
  reverse(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body('reason') reason: string) {
    return this.svc.adminReverse(req.user.userId, id, reason);
  }
}
