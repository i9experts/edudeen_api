import {
  Controller,
  Get,
  Put,
  Patch,
  Post,
  Param,
  Query,
  Body,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { AdminReauthGuard, RequireReauth } from '../admin-reauth/admin-reauth.guard';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { OrdersService } from './orders.service';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';

/** RFC 6266 / 5987 filename: an ASCII fallback plus a UTF-8 encoded name,
 *  so quotes, CR/LF or non-Latin (e.g. Urdu/Arabic) file names can neither
 *  break nor inject response headers. */
function contentDisposition(fileName: string): string {
  const name = String(fileName || 'download');
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

@Controller('api/orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('my-orders')
  async getOrdersByUserId(@Req() req: any, @Query() query: any) {
    const { userId } = req.user;
    return this.ordersService.getOrdersByUserId(userId, query);
  }

  // Every digital resource the buyer owns (My Library).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('my-library')
  async getMyLibrary(@Req() req: any) {
    return this.ordersService.getMyLibrary(req.user.userId);
  }

  // Every Order (digital + physical) a checkout produced — same shape as my-orders. Static prefix, declared before the catch-all `:orderId` route.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('by-checkout/:checkoutId')
  async getOrdersByCheckout(@Req() req: any, @Param('checkoutId', ParseObjectIdPipe) checkoutId: string) {
    const { userId } = req.user;
    return this.ordersService.getOrdersByCheckout(userId, checkoutId);
  }

  // signed URLs (non-stamped) + stamped stream URLs list
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('download-url')
  async getDownloadUrls(
    @Req() req: any,
    @Query('orderId') orderId: string,
    @Query('productId') productId: string,
  ) {
    const { userId } = req.user;
    return this.ordersService.getDownloadUrls(userId, orderId, productId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
  @RequireReauth()
  @Roles('seller', 'admin')
  @Put('mark-paid/:orderId')
  async markPaid(@Req() req: any, @Param('orderId') orderId: string, @Body() body: any) {
    const { userId, role } = req.user;
    // storeId = which package's cash was collected (required for a multi-seller COD order).
    const storeId = typeof body?.storeId === 'string' && body.storeId ? body.storeId : undefined;
    return this.ordersService.markPaid(orderId, { userId, role }, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Put('update-status')
  async updateSellerOrderStatus(@Req() req: any, @Body() body: any) {
    const { userId, role } = req.user;
    return this.ordersService.updateSellerOrderStatus(
      userId,
      body,
      req.ip,
      req.headers['user-agent'],
      role,
    );
  }

  // Static path — must be declared before `seller-orders/:storeId` below, otherwise
  // that param route would swallow this literal segment as `storeId: 'my'`.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Get('seller-orders/my')
  async getMySellerOrders(@Req() req: any, @Query() query: any) {
    const { userId } = req.user;
    return this.ordersService.getSellerOrders(userId, null, query);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Get('seller-free-claims/:storeId')
  async getSellerFreeClaims(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query() query: any,
  ) {
    return this.ordersService.getSellerFreeClaims(req.user.userId, storeId, query);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Get('seller-orders/:storeId')
  async getSellerOrders(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query() query: any,
  ) {
    const { userId } = req.user;
    return this.ordersService.getSellerOrders(userId, storeId, query);
  }

  // Print data for up to 50 orders (?ids=a,b). Static `print` segment, declared before `:orderId`.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Get('seller-orders/:storeId/print')
  async getSellerOrdersForPrint(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query('ids') ids: string,
  ) {
    return this.ordersService.getSellerOrdersForPrint(req.user.userId, storeId, ids);
  }

  // Sales report CSV (same filters as the list). Static `export` segment, declared before `:orderId`.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Get('seller-orders/:storeId/export')
  async exportSellerOrders(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query() query: any,
    @Res() res: Response,
  ) {
    const csv = await this.ordersService.exportSellerOrdersCsv(req.user.userId, storeId, query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition('orders.csv'));
    res.send('﻿' + csv);
  }

  // Seller's view of a single order (only their store's part of it).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Get('seller-orders/:storeId/:orderId')
  async getSellerOrderDetail(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
  ) {
    const { userId } = req.user;
    return this.ordersService.getSellerOrderDetail(userId, storeId, orderId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('cancel/:orderId')
  async cancelOrder(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    const { userId } = req.user;
    return this.ordersService.cancelOrder(userId, orderId, body);
  }

  /** Seller (own store's items, body.storeId) or admin cancels items that have not shipped. Refund path is shared with the buyer cancel. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Post('seller-cancel/:orderId')
  async sellerCancelOrder(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    const { userId, role } = req.user;
    return this.ordersService.cancelOrder(userId, orderId, body, { role: role === 'admin' ? 'admin' : 'seller' });
  }

  /** One merged list of item returns + item refund requests, open first by respond-by (read-only). */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('seller-returns-all/:storeId')
  async getSellerReturnsAll(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query() query: any,
  ) {
    return this.ordersService.getSellerReturnsAll(req.user.userId, storeId, query);
  }

  /** Drawer detail of one return / refund request (own store only). requestId: return = "<orderId>:<itemId>". */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('seller-returns-all/:storeId/:source/:requestId')
  async getSellerReturnDetail(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('source') source: string,
    @Param('requestId') requestId: string,
  ) {
    return this.ordersService.getSellerReturnDetail(req.user.userId, storeId, source, requestId);
  }

  /** Tracking-only step after a return is approved (item received back / replacement sent). No money. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Patch('return-follow-up/:orderId')
  async returnFollowUp(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.returnFollowUp(req.user.userId, orderId, body);
  }

  /** Buyer sets (or clears with null) the school / institute shown as "Billed to" on the invoice. Display only. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Put('bill-to/:orderId')
  async setBillTo(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.setBillTo(req.user.userId, orderId, body?.billTo);
  }

  /** Buyer confirms a delivered package arrived (body.storeId when the order has several stores). Record only. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 20, ttl: 600_000 } })
  @Post('confirm-received/:orderId')
  async confirmReceived(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.confirmReceived(req.user.userId, orderId, body);
  }

  /** Buyer reports a package marked delivered as not received (body: storeId?, reason). Record + notify only. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('not-received/:orderId')
  async reportNotReceived(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.reportNotReceived(req.user.userId, orderId, body);
  }

  /** Buyer records the carrier + tracking number of the parcel they sent back (approved item return). Record only. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('return-shipment/:orderId')
  async sendReturnBack(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.sendReturnBack(req.user.userId, orderId, body);
  }

  /** Seller reports their own delivery attempt failed (body: storeId, reason, note?). Record + notify only. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 20, ttl: 600_000 } })
  @Post('delivery-failed/:orderId')
  async sellerDeliveryFailed(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.sellerDeliveryFailed(req.user.userId, orderId, body);
  }

  /** Parcel reached the pickup point (seller: own package + storeId; admin: any). Buyer gets the collection code. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('pickup-ready/:orderId')
  async markPickupReady(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.markPickupReady({ userId: req.user.userId, role: req.user.role }, orderId, body);
  }

  /** The Edudeen team checks the buyer's 6-digit code at the point (body: code, storeId?). Admin only. */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('pickup-collected/:orderId')
  async collectPickup(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.collectPickup(req.user.userId, orderId, body);
  }

  /** Seller records that an uncollected parcel came back (only after the deadline). */
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Throttle({ default: { limit: 20, ttl: 600_000 } })
  @Post('pickup-returned/:orderId')
  async pickupReturned(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    return this.ordersService.pickupReturned(req.user.userId, orderId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('return-request/:orderId')
  async returnRequest(
    @Req() req: any,
    @Param('orderId', ParseObjectIdPipe) orderId: string,
    @Body() body: any,
  ) {
    const { userId } = req.user;
    return this.ordersService.returnRequest(userId, orderId, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @Put('return-action/:orderId')
  async returnAction(
    @Req() req: any,
    @Param('orderId') orderId: string,
    @Body() body: any,
  ) {
    const { userId: sellerId } = req.user;
    return this.ordersService.returnAction(
      sellerId,
      orderId,
      body,
      req.ip,
      req.headers['user-agent'],
    );
  }

  // Lost link? Re-send the "your download is ready" email (My Library link) to the buyer's own account email.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Throttle({ default: { limit: 5, ttl: 600_000 } })
  @Post('resend-download-link')
  async resendDownloadLink(@Req() req: any, @Body() body: { orderId?: string; productId?: string }) {
    return this.ordersService.resendDownloadLink(req.user.userId, String(body?.orderId ?? ''), String(body?.productId ?? ''));
  }

  // Step 1: JWT se download link lo (10 min valid)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('get-download-link')
  async getDownloadLink(
    @Req() req: any,
    @Query('orderId') orderId: string,
    @Query('productId') productId: string,
    @Query('fileIndex') fileIndex: string,
  ) {
    const { userId } = req.user;
    const index = parseInt(fileIndex) || 0;
    return this.ordersService.getDownloadLink(
      userId,
      orderId,
      productId,
      index,
    );
  }

  // Step 2: yeh URL browser mein paste karo — seedha download (no auth header)
  @Get('download-file')
  async downloadFile(@Res() res: Response, @Query('token') token: string) {
    const { stream, fileName, mimeType, contentLength } =
      await this.ordersService.downloadByToken(token);
    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': contentDisposition(fileName),
      'X-Content-Type-Options': 'nosniff',
      ...(contentLength ? { 'Content-Length': String(contentLength) } : {}),
    });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  // Download every file of a purchased product as one streamed zip (JWT header; same access rules as single files).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Get('download-zip/:orderId/:productId')
  async downloadZip(
    @Req() req: any,
    @Res() res: Response,
    @Param('orderId') orderId: string,
    @Param('productId') productId: string,
  ) {
    const { archive, fileName } = await this.ordersService.downloadZip(req.user.userId, orderId, productId);
    this.pipeZip(res, archive, fileName);
  }

  // Browser-direct variant for <a href>: step 1 (JWT) issues a 10-minute token, step 2 redeems it.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('download-zip-link/:orderId/:productId')
  async getZipLink(@Req() req: any, @Param('orderId') orderId: string, @Param('productId') productId: string) {
    return this.ordersService.getZipLink(req.user.userId, orderId, productId);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Get('download-zip-file')
  async downloadZipFile(@Res() res: Response, @Query('token') token: string) {
    const { archive, fileName } = await this.ordersService.downloadZipByToken(token);
    this.pipeZip(res, archive, fileName);
  }

  private pipeZip(res: Response, archive: NodeJS.ReadableStream & { destroy(e?: Error): any }, fileName: string) {
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': contentDisposition(fileName),
      'X-Content-Type-Options': 'nosniff',
    });
    archive.on('error', () => res.destroy());
    res.on('close', () => archive.destroy());
    archive.pipe(res);
  }
  // stamped PDF via token — browser direct download (no JWT header)
  @Get('stream-pdf-token')
  async streamPdfByToken(@Res() res: Response, @Query('token') token: string) {
    const { buffer, fileName } =
      await this.ordersService.streamStampedPdfByToken(token);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(fileName),
      'Content-Length': buffer.length,
    });
    res.end(buffer);
  }

  // stamped PDF stream — browser direct download
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get('stream-pdf')
  async streamPdf(
    @Req() req: any,
    @Res() res: Response,
    @Query('orderId') orderId: string,
    @Query('productId') productId: string,
    @Query('fileIndex') fileIndex: string,
  ) {
    const { userId } = req.user;
    const index = parseInt(fileIndex) || 0;

    const { buffer, fileName } = await this.ordersService.streamStampedPdf(
      userId,
      orderId,
      productId,
      index,
    );

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(fileName),
      'Content-Length': buffer.length,
    });

    res.end(buffer);
  }

  // must be last — catches any GET /:orderId after all static routes
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller')
  @Get(':orderId')
  async getOrderById(@Req() req: any, @Param('orderId') orderId: string) {
    const { userId } = req.user;
    return this.ordersService.getOrderById(userId, orderId);
  }
}
