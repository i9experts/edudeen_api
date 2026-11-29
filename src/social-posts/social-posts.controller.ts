import {
  Body,
  Controller,
  Delete,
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
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { SocialPostsService, type SocialScope } from './social-posts.service';
import {
  GenerateSocialPostDto,
  MarkPostedDto,
  SaveSocialPostDto,
  SocialListQueryDto,
} from './social-posts.dto';

const pipe = new ValidationPipe({ whitelist: true, transform: true });

/** Edudeen's own pages (admin Marketing). Reads need marketing.view, writes marketing.manage (staff/permissions.ts). */
@ApiTags('Social posts (admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@UsePipes(pipe)
@Controller('api/admin/marketing/social-posts')
export class AdminSocialPostsController {
  constructor(private readonly svc: SocialPostsService) {}
  private scope(req: any): SocialScope {
    return { kind: 'platform', adminId: String(req.user.userId) };
  }

  @Get('suggestions') suggestions(@Req() req: any) {
    return this.svc.suggestions(this.scope(req));
  }
  @Get('subjects') subjects(
    @Req() req: any,
    @Query('type') type: string,
    @Query('q') q?: string,
  ) {
    return this.svc.subjects(this.scope(req), type, q);
  }

  @Post('generate')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @UseInterceptors(IdempotencyInterceptor)
  generate(@Req() req: any, @Body() dto: GenerateSocialPostDto) {
    return this.svc.generate(this.scope(req), dto);
  }

  @Get() list(@Req() req: any, @Query() q: SocialListQueryDto) {
    return this.svc.list(this.scope(req), q);
  }
  @Post() create(@Req() req: any, @Body() dto: SaveSocialPostDto) {
    return this.svc.create(this.scope(req), dto);
  }
  @Get(':id') get(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return this.svc.get(this.scope(req), id);
  }
  @Patch(':id') update(
    @Req() req: any,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: SaveSocialPostDto,
  ) {
    return this.svc.update(this.scope(req), id, dto);
  }
  @Post(':id/refresh-facts') refresh(
    @Req() req: any,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.refreshFacts(this.scope(req), id);
  }
  @Post(':id/duplicate') duplicate(
    @Req() req: any,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.duplicate(this.scope(req), id);
  }
  @Post(':id/posted') posted(
    @Req() req: any,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: MarkPostedDto,
  ) {
    return this.svc.markPosted(this.scope(req), id, dto);
  }
  @Delete(':id') remove(
    @Req() req: any,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.remove(this.scope(req), id);
  }
}

/**
 * One store's posts (seller Marketing). Ownership is checked on every call; store team members need the
 * marketing.manage store permission (store-team/permissions.ts, /api/marketing prefix) and AI text is paid with
 * the store's AI credits, once per language.
 */
@ApiTags('Social posts (seller)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
@UsePipes(pipe)
@Controller('api/marketing/:storeId/social-posts')
export class SellerSocialPostsController {
  constructor(private readonly svc: SocialPostsService) {}
  private scope(req: any, storeId: string): SocialScope {
    return { kind: 'store', storeId, sellerId: String(req.user.userId) };
  }

  @Get('suggestions') suggestions(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
  ) {
    return this.svc.suggestions(this.scope(req, storeId));
  }
  @Get('subjects') subjects(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query('type') type: string,
    @Query('q') q?: string,
  ) {
    return this.svc.subjects(this.scope(req, storeId), type, q);
  }

  @Post('generate')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @UseInterceptors(IdempotencyInterceptor)
  generate(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Body() dto: GenerateSocialPostDto,
  ) {
    return this.svc.generate(this.scope(req, storeId), dto);
  }

  @Get() list(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Query() q: SocialListQueryDto,
  ) {
    return this.svc.list(this.scope(req, storeId), q);
  }
  @Post() create(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Body() dto: SaveSocialPostDto,
  ) {
    return this.svc.create(this.scope(req, storeId), dto);
  }
  @Get(':id') get(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.get(this.scope(req, storeId), id);
  }
  @Patch(':id') update(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: SaveSocialPostDto,
  ) {
    return this.svc.update(this.scope(req, storeId), id, dto);
  }
  @Post(':id/refresh-facts') refresh(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.refreshFacts(this.scope(req, storeId), id);
  }
  @Post(':id/duplicate') duplicate(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.duplicate(this.scope(req, storeId), id);
  }
  @Post(':id/posted') posted(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() dto: MarkPostedDto,
  ) {
    return this.svc.markPosted(this.scope(req, storeId), id, dto);
  }
  @Delete(':id') remove(
    @Req() req: any,
    @Param('storeId', ParseObjectIdPipe) storeId: string,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.svc.remove(this.scope(req, storeId), id);
  }
}
