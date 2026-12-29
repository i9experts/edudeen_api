import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { RefundRequestService } from './refund-request.service';
import { CreateRefundRequestDto, RejectRefundRequestDto, AdminRefundQueryDto, FollowUpDto } from './dto/refund-request.dto';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';

@ApiTags('Refund Requests')
@ApiBearerAuth()
@Controller('api/refund-request')
export class RefundRequestController {
  constructor(private readonly refundRequestService: RefundRequestService) {}

  // Buyer or seller — role comes straight from the JWT, matching this
  // codebase's existing convention (e.g. UsersService.changePassword).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller', 'admin')
  @UseInterceptors(IdempotencyInterceptor)
  @UsePipes(new ValidationPipe({ transform: true }))
  @Post()
  async create(@Req() req: any, @Body() dto: CreateRefundRequestDto) {
    return this.refundRequestService.createRequest(req.user.userId, req.user.role, dto);
  }

  // Buyer: every refund request I made (shown next to item returns on Account -> Returns & refunds).
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Get('mine')
  async listMine(@Req() req: any) {
    return this.refundRequestService.listMine(req.user.userId);
  }

  // Buyer: downloaded files on this order that may be refunded because a file problem was reported.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Get('order/:orderId/file-problem')
  async fileProblemOptions(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string) {
    return this.refundRequestService.fileProblemOptions(req.user.userId, orderId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user', 'seller', 'admin')
  @Get('order/:orderId')
  async listForOrder(@Req() req: any, @Param('orderId', ParseObjectIdPipe) orderId: string) {
    return this.refundRequestService.listForOrder(req.user.userId, req.user.role, orderId);
  }

  // The admin Refunds queue's list — every status unless `status` narrows it,
  // filterable by store/date/search.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @UsePipes(new ValidationPipe({ transform: true }))
  @Get('admin')
  async listForAdmin(@Query() query: AdminRefundQueryDto) {
    return this.refundRequestService.listForAdmin(query);
  }

  // Seller's own refund requests, across just their store — ownership
  // verified inside the service.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Get('seller/:storeId')
  async listForSeller(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.refundRequestService.listForSeller(req.user.userId, storeId, Number(page) || 1, Number(limit) || 20);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @UseInterceptors(IdempotencyInterceptor)
  @Patch(':id/approve')
  async approve(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return this.refundRequestService.approve(req.user.userId, req.user.role, id);
  }

  // Tracking-only step after approval (item received back / replacement sent). No money.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @UsePipes(new ValidationPipe({ transform: true }))
  @Patch(':id/follow-up')
  async followUp(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: FollowUpDto) {
    return this.refundRequestService.followUp(req.user.userId, req.user.role, id, dto.step, dto.note);
  }

  // The buyer records the carrier + tracking number of the parcel they sent back after approval. Record only.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post(':id/return-shipment')
  async returnShipment(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) {
    return this.refundRequestService.sendReturnBack(req.user.userId, id, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller', 'admin')
  @UsePipes(new ValidationPipe({ transform: true }))
  @Patch(':id/reject')
  async reject(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: RejectRefundRequestDto) {
    return this.refundRequestService.reject(req.user.userId, req.user.role, id, dto.notes);
  }
}
