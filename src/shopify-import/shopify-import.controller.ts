/* eslint-disable prettier/prettier */
import { BadRequestException, Body, Controller, Get, Param, Post, Query, Req, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { ShopifyImportService } from './shopify-import.service';
import { SHOPIFY_CSV_MAX_BYTES } from './shopify-csv';

/** Moving a store from Shopify: connect, import (API or CSV), changeover sync, and the imported contacts / orders. */
@ApiTags('Shopify import')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@Controller('api/store/:storeId/shopify')
export class ShopifyImportController {
  constructor(private readonly svc: ShopifyImportService) {}

  @Get()
  status(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.svc.status(req.user.userId, storeId);
  }

  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post('connect')
  connect(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Body() body: any) {
    return this.svc.connect(req.user.userId, storeId, {
      shop: body?.shop, clientId: body?.clientId, clientSecret: body?.clientSecret, accessToken: body?.accessToken,
    });
  }

  @Post('disconnect')
  disconnect(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.svc.disconnect(req.user.userId, storeId);
  }

  @Post('stop-sync')
  stopSync(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.svc.stopSync(req.user.userId, storeId);
  }

  /** body: { entities: ['products','customers','orders'], kind?: 'full' | 'sync', includeArchived?: boolean } */
  @Throttle({ default: { limit: 30, ttl: 3_600_000 } })
  @Post('import')
  importApi(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Body() body: any) {
    return this.svc.startApiImport(req.user.userId, storeId, {
      entities: body?.entities, kind: body?.kind === 'sync' ? 'sync' : 'full', includeArchived: body?.includeArchived === true,
    });
  }

  /** Shopify's own export files (field "files", up to 3) + the currency the Shopify prices are in. */
  @Throttle({ default: { limit: 20, ttl: 3_600_000 } })
  @Post('import-csv')
  @UseInterceptors(FilesInterceptor('files', 3, { storage: memoryStorage(), limits: { fileSize: SHOPIFY_CSV_MAX_BYTES, files: 3 } }))
  importCsv(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Body() body: any, @UploadedFiles() files?: { buffer: Buffer; originalname?: string }[]) {
    if (!files?.length) throw new BadRequestException('Choose your Shopify export file(s)');
    return this.svc.startCsvImport(req.user.userId, storeId, files, body?.currency);
  }

  @Get('jobs/:jobId')
  job(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('jobId') jobId: string) {
    return this.svc.getJob(req.user.userId, storeId, jobId);
  }

  @Post('jobs/:jobId/cancel')
  cancel(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Param('jobId') jobId: string) {
    return this.svc.cancelJob(req.user.userId, storeId, jobId);
  }

  @Get('contacts')
  contacts(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Query() query: any) {
    return this.svc.listContacts(req.user.userId, storeId, query);
  }

  @Get('orders')
  orders(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string, @Query() query: any) {
    return this.svc.listImportedOrders(req.user.userId, storeId, query);
  }

  @Get('orders/summary')
  summary(@Req() req: any, @Param('storeId', ParseObjectIdPipe) storeId: string) {
    return this.svc.importedSummary(req.user.userId, storeId);
  }
}
