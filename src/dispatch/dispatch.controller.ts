/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- req.user from the JWT strategy, raw job documents */
import {
  Body,
  Controller,
  ForbiddenException,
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
import {
  DispatchService,
  type BoardQuery,
  type DispatchActor,
} from './dispatch.service';
import { PickupSettlementsService } from './pickup-settlements.service';

const sellerActor = (req: any): DispatchActor => ({
  // A store team member acts under the owner's token; record the member themselves.
  id: String(
    req.user.actAs === 'collaborator' && req.user.memberId
      ? req.user.memberId
      : req.user.userId,
  ),
  role: req.user.actAs === 'collaborator' ? 'collaborator' : 'seller',
  ip: req.ip,
  userAgent: req.headers?.['user-agent'],
});

/**
 * Seller side of dispatch: the store's open orders to accept, ready times and "ready for pickup".
 * Under /api/orders so store team members need their existing `orders.manage` right and admin
 * manage-as-seller sessions work (and are audited) like every other order action.
 */
@ApiTags('Orders — dispatch (seller)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@Controller('api/orders/dispatch')
export class SellerDispatchController {
  constructor(
    private readonly dispatch: DispatchService,
    private readonly settlements: PickupSettlementsService,
  ) {}

  /** Orders Edudeen paid (or owes) for at pickup instead of through the wallet, and what is still owed. */
  @Get(':storeId/settlements')
  async settlementsForStore(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
  ) {
    await this.dispatch.assertStore(String(req.user.userId), storeId);
    return {
      success: true,
      data: await this.settlements.sellerView(storeId),
    };
  }

  @Get(':storeId')
  async list(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
  ) {
    return {
      success: true,
      data: await this.dispatch.listForStore(String(req.user.userId), storeId),
    };
  }

  @Post(':storeId/:jobId/acknowledge')
  async acknowledge(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { preset?: string; readyBy?: string | null },
  ) {
    return {
      success: true,
      data: await this.dispatch.acknowledgeForStore(
        sellerActor(req),
        String(req.user.userId),
        storeId,
        jobId,
        body ?? {},
      ),
    };
  }

  @Post(':storeId/:jobId/ready-time')
  async readyTime(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { preset?: string; readyBy?: string | null; reason?: string },
  ) {
    return {
      success: true,
      data: await this.dispatch.updateReadyByForStore(
        sellerActor(req),
        String(req.user.userId),
        storeId,
        jobId,
        body ?? {},
      ),
    };
  }

  @Post(':storeId/:jobId/ready')
  async ready(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
  ) {
    return {
      success: true,
      data: await this.dispatch.markReadyForStore(
        sellerActor(req),
        String(req.user.userId),
        storeId,
        jobId,
      ),
    };
  }

  @Post(':storeId/:jobId/cannot-fulfil')
  async cannotFulfil(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { reason?: string; note?: string },
  ) {
    return {
      success: true,
      data: await this.dispatch.cannotFulfilForStore(
        sellerActor(req),
        String(req.user.userId),
        storeId,
        jobId,
        body ?? {},
      ),
    };
  }
}

/**
 * Who sees the Dispatch board: the owner and staff with dispatch.view / dispatch.manage see every store; staff who
 * only run assigned stores (stores.operate) see those. Anyone else gets 403. The staff middleware lets every staff
 * member reach this route (permissions.ts) and the rules are applied here.
 */
export function dispatchScope(req: any): {
  all: boolean;
  adminId: string | null;
  canManageAll: boolean;
} {
  const perms: Set<string> | undefined = req.staffPermissions;
  if (!perms) return { all: true, adminId: null, canManageAll: true }; // owner
  if (perms.has('dispatch.manage'))
    return { all: true, adminId: null, canManageAll: true };
  if (perms.has('dispatch.view'))
    return { all: true, adminId: null, canManageAll: false };
  if (perms.has('stores.operate'))
    return {
      all: false,
      adminId: String(req.user.userId),
      canManageAll: false,
    };
  throw new ForbiddenException(
    'Your role does not include the Dispatch board.',
  );
}

@ApiTags('Admin — Dispatch board')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/dispatch')
export class AdminDispatchController {
  constructor(private readonly dispatch: DispatchService) {}

  private actor(req: any): DispatchActor {
    return {
      id: String(req.user.userId),
      role: 'admin',
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    };
  }

  /** A job the caller may change: everyone with dispatch.manage, or an operator on their assigned store. */
  private async writable(req: any, jobId: string) {
    const scope = dispatchScope(req);
    if (!scope.canManageAll && scope.all)
      throw new ForbiddenException(
        'Your role can view the Dispatch board but not change orders.',
      );
    return this.dispatch.adminJob(
      jobId,
      scope.canManageAll ? null : scope.adminId,
    );
  }

  @Get()
  async board(@Req() req: any, @Query() q: BoardQuery) {
    const scope = dispatchScope(req);
    return {
      success: true,
      data: {
        ...(await this.dispatch.board(
          q ?? {},
          scope.all ? null : scope.adminId,
        )),
        canManage: scope.canManageAll || !scope.all,
      },
    };
  }

  @Get('settings')
  async settings(@Req() req: any) {
    dispatchScope(req);
    return { success: true, data: await this.dispatch.settings() };
  }

  @Put('settings')
  async saveSettings(@Req() req: any, @Body() body: Record<string, unknown>) {
    if (!dispatchScope(req).canManageAll)
      throw new ForbiddenException(
        'Only the owner or staff with dispatch.manage can change alert times.',
      );
    return {
      success: true,
      data: await this.dispatch.saveSettings(this.actor(req), body ?? {}),
    };
  }

  @Post(':jobId/acknowledge')
  async acknowledge(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { preset?: string; readyBy?: string | null },
  ) {
    const job = await this.writable(req, jobId);
    return {
      success: true,
      data: await this.dispatch.acknowledge(this.actor(req), job, body ?? {}),
    };
  }

  @Post(':jobId/ready-time')
  async readyTime(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { preset?: string; readyBy?: string | null; reason?: string },
  ) {
    const job = await this.writable(req, jobId);
    return {
      success: true,
      data: await this.dispatch.updateReadyBy(this.actor(req), job, body ?? {}),
    };
  }

  @Post(':jobId/ready')
  async ready(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
  ) {
    const job = await this.writable(req, jobId);
    return {
      success: true,
      data: await this.dispatch.markReady(this.actor(req), job),
    };
  }

  @Post(':jobId/cannot-fulfil')
  async cannotFulfil(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { reason?: string; note?: string },
  ) {
    const job = await this.writable(req, jobId);
    return {
      success: true,
      data: await this.dispatch.cannotFulfil(this.actor(req), job, body ?? {}),
    };
  }
}
