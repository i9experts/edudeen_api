/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards, UseInterceptors, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { AdminOrdersService } from './admin-orders.service';
import { AdminCreateOrderService } from './admin-create-order.service';
import { AdminOrdersQueryDto } from './dto/admin-orders-query.dto';
import { CreateManualOrderDto, ManualOrderProductsQueryDto } from './dto/manual-order.dto';
import { AdminOrderActionsService, type Actor } from './admin-order-actions.service';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import {
  AdminRefundDto, AdminReturnRequestDto, BulkHoldDto, BulkReleaseDto, CodConfirmationDto, EditAddressDto, FailedDeliveryDto, FlagDto,
  GoodwillDto, HoldDto, RefundPreviewDto, ReleaseHoldDto, RemoveFlagDto, ReopenDto, RescheduleDeliveryDto, ReturnToSenderDto, TrackingDto,
} from './dto/order-actions.dto';

const actorOf = (req: any): Actor => ({ id: String(req.user?.userId ?? req.user?.id ?? ''), ip: req.ip, userAgent: req.headers?.['user-agent'] });

@ApiTags('Admin Orders')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/admin/orders')
export class AdminOrdersController {
  constructor(
    private readonly adminOrdersService: AdminOrdersService,
    private readonly adminCreateOrderService: AdminCreateOrderService,
    private readonly actions: AdminOrderActionsService,
  ) {}

  // Declared before ':id' so it is never swallowed as an order id.
  @Get('manual/products')
  searchManualOrderProducts(@Query() query: ManualOrderProductsQueryDto) {
    return this.adminCreateOrderService.searchProducts(query.q);
  }

  @Post('manual')
  createManualOrder(@Req() req: any, @Body() dto: CreateManualOrderDto) {
    return this.adminCreateOrderService.create(req.user.userId, dto);
  }

  // Bulk routes are static paths, declared before ':id'.
  @Post('bulk/hold')
  bulkHold(@Req() req: any, @Body() dto: BulkHoldDto) { return this.actions.bulk('hold', actorOf(req), dto); }

  @Post('bulk/release')
  bulkRelease(@Req() req: any, @Body() dto: BulkReleaseDto) { return this.actions.bulk('release', actorOf(req), dto); }

  // Static path, declared before ':id'.
  @Get('exception-counts')
  exceptionCounts() { return this.adminOrdersService.exceptionCounts(); }

  @Get()
  list(@Query() query: AdminOrdersQueryDto) {
    return this.adminOrdersService.list(query);
  }

  @Get(':id')
  async detail(@Param('id', ParseObjectIdPipe) id: string) {
    const res: any = await this.adminOrdersService.detail(id);
    res.data.codRisk = await this.actions.codRisk(res.data);
    return res;
  }

  @Get(':id/timeline')
  timeline(@Param('id', ParseObjectIdPipe) id: string) { return this.actions.timeline(id); }

  // Refunds & goodwill (orders.refund; staff need a second person's approval — see staff/approvals.ts)
  @Post(':id/refund-preview')
  refundPreview(@Param('id', ParseObjectIdPipe) id: string, @Body() dto: RefundPreviewDto) { return this.actions.refundPreview(id, dto); }

  @Post(':id/refund')
  @UseInterceptors(IdempotencyInterceptor)
  refund(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: AdminRefundDto) { return this.actions.refund(id, actorOf(req), dto); }

  @Post(':id/goodwill')
  @UseInterceptors(IdempotencyInterceptor)
  goodwill(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: GoodwillDto) { return this.actions.goodwill(id, actorOf(req), dto); }

  // Hold & verify
  @Post(':id/hold')
  hold(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: HoldDto) { return this.actions.hold(id, actorOf(req), dto); }

  @Post(':id/release')
  release(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: ReleaseHoldDto) { return this.actions.release(id, actorOf(req), dto); }

  @Post(':id/flags')
  addFlag(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: FlagDto) { return this.actions.addFlag(id, actorOf(req), dto); }

  @Delete(':id/flags/:kind')
  removeFlag(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Param() p: RemoveFlagDto) { return this.actions.removeFlag(id, actorOf(req), p.kind); }

  @Post(':id/cod-confirmations')
  codConfirmation(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: CodConfirmationDto) { return this.actions.codConfirmation(id, actorOf(req), dto); }

  // Edit & contact
  @Put(':id/shipping-address')
  editAddress(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: EditAddressDto) { return this.actions.editAddress(id, actorOf(req), dto as any); }

  @Post(':id/resend-confirmation')
  resendConfirmation(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) { return this.actions.resendEmail(id, actorOf(req)); }

  @Post(':id/return-request')
  startReturn(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: AdminReturnRequestDto) { return this.actions.startReturn(id, actorOf(req), dto); }

  // Delivery problems
  @Post(':id/failed-delivery')
  failedDelivery(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: FailedDeliveryDto) { return this.actions.failedDelivery(id, actorOf(req), dto); }

  @Post(':id/reschedule-delivery')
  reschedule(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: RescheduleDeliveryDto) { return this.actions.reschedule(id, actorOf(req), dto); }

  @Post(':id/return-to-sender')
  @UseInterceptors(IdempotencyInterceptor)
  returnToSender(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: ReturnToSenderDto) { return this.actions.returnToSender(id, actorOf(req), dto); }

  @Post(':id/reopen')
  reopen(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: ReopenDto) { return this.actions.reopen(id, actorOf(req), dto); }

  @Patch(':id/tracking')
  editTracking(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: TrackingDto) { return this.actions.editTracking(id, actorOf(req), dto); }
}
