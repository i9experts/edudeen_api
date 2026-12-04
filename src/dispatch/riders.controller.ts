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
import { DispatchService } from './dispatch.service';
import { dispatchScope } from './dispatch.controller';
import { RidersService, type RiderActor } from './riders.service';
import { PickupSettlementsService } from './pickup-settlements.service';

const actorOf = (req: any): RiderActor => ({
  id: String(req.user.userId),
  isOwner: !req.staffPermissions,
  perms: (req.staffPermissions as Set<string> | undefined) ?? null,
  ip: req.ip,
  userAgent: req.headers?.['user-agent'],
});

/**
 * Pickup assignment on the Dispatch board: suggest riders, assign a rider or book a courier, unassign. Same scope
 * as the board's write actions (dispatch.manage everywhere, stores.operate on assigned stores), or riders.manage.
 */
@ApiTags('Admin — Dispatch board')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/dispatch')
export class DispatchAssignController {
  constructor(
    private readonly dispatch: DispatchService,
    private readonly riders: RidersService,
    private readonly settlements: PickupSettlementsService,
  ) {}

  private async writable(req: any, jobId: string) {
    const perms: Set<string> | undefined = req.staffPermissions;
    if (perms?.has('riders.manage') && !perms.has('dispatch.manage'))
      return this.dispatch.adminJob(jobId, null);
    const scope = dispatchScope(req);
    if (!scope.canManageAll && scope.all)
      throw new ForbiddenException(
        'Your role can view the Dispatch board but not assign pickups.',
      );
    return this.dispatch.adminJob(
      jobId,
      scope.canManageAll ? null : scope.adminId,
    );
  }

  @Get(':jobId/riders')
  async suggest(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
  ) {
    const job = await this.writable(req, jobId);
    return { success: true, data: await this.riders.suggestions(job) };
  }

  @Post(':jobId/assign')
  async assign(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const job = await this.writable(req, jobId);
    const actor = actorOf(req);
    // How the seller is paid for the goods (Phase 3) is validated first, so a refused choice (e.g. over the credit
    // limit without a reason) never leaves a half-made assignment; it is saved once the pickup is assigned.
    const plan = await this.settlements.planForAssign(
      actor,
      job,
      body ?? {},
      body?.method === 'courier' ? 'courier' : 'rider',
    );
    const data = await this.riders.assign(actor, job, body ?? {});
    const sellerPayment = await this.settlements.applyPlan(actor, jobId, plan);
    return { success: true, data: { ...(data as object), sellerPayment } };
  }

  /** Seller payment breakdown for the assign dialog: share (sale − MOU commission), default method, credit status. */
  @Get(':jobId/seller-payment')
  async sellerPayment(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
  ) {
    const job = await this.writable(req, jobId);
    return { success: true, data: await this.settlements.preview(job) };
  }

  @Post(':jobId/unassign')
  async unassign(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Body() body: { reason?: string },
  ) {
    const job = await this.writable(req, jobId);
    return {
      success: true,
      data: await this.riders.unassign(
        actorOf(req),
        job,
        String(body?.reason ?? ''),
      ),
    };
  }
}

/**
 * Riders page: profiles, today's work, cash wallets and handover approvals. Reading needs riders.manage,
 * dispatch.view/manage or accounting.view; changes check their own right in the service.
 */
@ApiTags('Admin — Riders')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/riders')
export class AdminRidersController {
  constructor(private readonly riders: RidersService) {}

  private canRead(req: any) {
    const a = actorOf(req);
    if (
      !this.riders.can(
        a,
        'riders.manage',
        'dispatch.view',
        'dispatch.manage',
        'accounting.view',
        'accounting.approve',
      )
    )
      throw new ForbiddenException('Your role does not include Riders.');
    return a;
  }

  @Get()
  async list(@Req() req: any) {
    this.canRead(req);
    return { success: true, data: await this.riders.listRiders() };
  }

  @Post()
  async create(@Req() req: any, @Body() body: Record<string, unknown>) {
    return {
      success: true,
      data: await this.riders.createRider(actorOf(req), body ?? {}),
    };
  }

  @Get('wallet/entries')
  async entries(
    @Req() req: any,
    @Query() q: { riderId?: string; status?: string; type?: string },
  ) {
    this.canRead(req);
    return { success: true, data: await this.riders.listEntries(q ?? {}) };
  }

  @Post('wallet/handover')
  async handover(@Req() req: any, @Body() body: Record<string, unknown>) {
    return {
      success: true,
      data: await this.riders.prepareHandover(actorOf(req), body ?? {}),
    };
  }

  @Post('wallet/adjustment')
  async adjustment(@Req() req: any, @Body() body: Record<string, unknown>) {
    return {
      success: true,
      data: await this.riders.prepareAdjustment(actorOf(req), body ?? {}),
    };
  }

  @Post('wallet/:entryId/approve')
  async approve(
    @Req() req: any,
    @Param('entryId', ParseObjectIdPipe) entryId: string,
  ) {
    return {
      success: true,
      data: await this.riders.decide(actorOf(req), entryId, true),
    };
  }

  @Post('wallet/:entryId/reject')
  async reject(
    @Req() req: any,
    @Param('entryId', ParseObjectIdPipe) entryId: string,
    @Body() body: { reason?: string },
  ) {
    return {
      success: true,
      data: await this.riders.decide(
        actorOf(req),
        entryId,
        false,
        String(body?.reason ?? ''),
      ),
    };
  }

  @Get(':adminId')
  async detail(
    @Req() req: any,
    @Param('adminId', ParseObjectIdPipe) adminId: string,
  ) {
    this.canRead(req);
    return { success: true, data: await this.riders.riderDetail(adminId) };
  }

  @Put(':adminId')
  async update(
    @Req() req: any,
    @Param('adminId', ParseObjectIdPipe) adminId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return {
      success: true,
      data: await this.riders.updateRider(actorOf(req), adminId, body ?? {}),
    };
  }
}

/**
 * The Rider app (/rider on the web): the signed-in rider's own jobs, steps and cash wallet. The staff middleware
 * requires rider.app on this prefix; the owner may open it too but has no rider profile unless one is created.
 */
@ApiTags('Rider app')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/rider')
export class RiderAppController {
  constructor(
    private readonly riders: RidersService,
    private readonly settlements: PickupSettlementsService,
  ) {}

  @Get('me')
  async me(@Req() req: any) {
    return {
      success: true,
      data: await this.riders.me(String(req.user.userId)),
    };
  }

  @Put('availability')
  async availability(@Req() req: any, @Body() body: { availability?: string }) {
    return {
      success: true,
      data: await this.riders.setAvailability(
        String(req.user.userId),
        String(body?.availability ?? ''),
      ),
    };
  }

  @Get('jobs')
  async jobs(@Req() req: any, @Query('scope') scope?: string) {
    return {
      success: true,
      data: await this.riders.myJobs(
        String(req.user.userId),
        String(scope ?? 'open'),
      ),
    };
  }

  @Get('jobs/:jobId')
  async job(@Req() req: any, @Param('jobId', ParseObjectIdPipe) jobId: string) {
    return {
      success: true,
      data: await this.riders.myJob(String(req.user.userId), jobId),
    };
  }

  @Post('jobs/:jobId/:action')
  async step(
    @Req() req: any,
    @Param('jobId', ParseObjectIdPipe) jobId: string,
    @Param('action') action: string,
    @Body() body: Record<string, unknown>,
  ) {
    const riderId = String(req.user.userId);
    // Cash by rider: the pickup needs the rider's "I paid the seller" confirmation (checked before the step).
    const sellerCash =
      action === 'pickup'
        ? await this.settlements.beforeRiderPickup(riderId, jobId, body ?? {})
        : null;
    const data = await this.riders.step(
      riderId,
      jobId,
      String(action),
      body ?? {},
      { ip: req.ip, userAgent: req.headers?.['user-agent'] },
    );
    if (action === 'pickup')
      await this.settlements.afterRiderPickup(riderId, jobId, sellerCash);
    return { success: true, data };
  }

  @Get('wallet')
  async wallet(@Req() req: any) {
    return {
      success: true,
      data: await this.riders.myWallet(String(req.user.userId)),
    };
  }
}
