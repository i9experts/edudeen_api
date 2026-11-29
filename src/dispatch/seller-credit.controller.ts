/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- req.user from the JWT strategy */
import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import type { RiderActor } from './riders.service';
import { PickupSettlementsService } from './pickup-settlements.service';

const actorOf = (req: any): RiderActor => ({
  id: String(req.user.userId),
  isOwner: !req.staffPermissions,
  perms: (req.staffPermissions as Set<string> | undefined) ?? null,
  ip: req.ip,
  userAgent: req.headers?.['user-agent'],
});

/**
 * Seller credit (Dispatch Phase 3): what Edudeen owes sellers for goods picked up and paid outside the wallet —
 * per-store terms, aging, statements, "Pay seller", recoveries and approvals. Every right is checked in the service
 * (view: dispatch / managed stores / accounting; record: dispatch.manage, managed.manage or accounting.prepare;
 * approve and the auto-approve amount: accounting.approve).
 */
@ApiTags('Admin — Seller credit')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/seller-credit')
export class SellerCreditController {
  constructor(private readonly settlements: PickupSettlementsService) {}

  @Get()
  async list(@Req() req: any, @Query('q') q?: string) {
    return {
      success: true,
      data: await this.settlements.summary(actorOf(req), { q }),
    };
  }

  @Get('payments')
  async pending(@Req() req: any) {
    return {
      success: true,
      data: await this.settlements.pendingPayments(actorOf(req)),
    };
  }

  @Get('settings')
  async settings(@Req() req: any) {
    this.settlements.needView(actorOf(req));
    return {
      success: true,
      data: {
        sellerPayAutoApproveUpTo: await this.settlements.autoApproveUpTo(),
      },
    };
  }

  @Put('settings')
  async saveSettings(
    @Req() req: any,
    @Body() body: { sellerPayAutoApproveUpTo?: unknown },
  ) {
    return {
      success: true,
      data: await this.settlements.saveAutoApprove(
        actorOf(req),
        body?.sellerPayAutoApproveUpTo,
      ),
    };
  }

  @Post('payments/:paymentId/approve')
  async approve(
    @Req() req: any,
    @Param('paymentId', ParseObjectIdPipe) paymentId: string,
  ) {
    return {
      success: true,
      data: await this.settlements.decide(actorOf(req), paymentId, true),
    };
  }

  @Post('payments/:paymentId/reject')
  async reject(
    @Req() req: any,
    @Param('paymentId', ParseObjectIdPipe) paymentId: string,
    @Body() body: { reason?: string },
  ) {
    return {
      success: true,
      data: await this.settlements.decide(
        actorOf(req),
        paymentId,
        false,
        String(body?.reason ?? ''),
      ),
    };
  }

  @Get(':storeId')
  async statement(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
  ) {
    return {
      success: true,
      data: await this.settlements.statement(actorOf(req), storeId),
    };
  }

  @Put(':storeId/terms')
  async terms(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return {
      success: true,
      data: await this.settlements.saveTerms(actorOf(req), storeId, body ?? {}),
    };
  }

  @Post(':storeId/payments')
  async pay(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return {
      success: true,
      data: await this.settlements.recordPayment(
        actorOf(req),
        storeId,
        body ?? {},
      ),
    };
  }

  @Post(':storeId/recoveries')
  async recover(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return {
      success: true,
      data: await this.settlements.recordRecovery(
        actorOf(req),
        storeId,
        body ?? {},
      ),
    };
  }
}
