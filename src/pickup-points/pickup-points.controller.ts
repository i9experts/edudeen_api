import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PickupPointsService } from './pickup-points.service';
import { CreatePickupPointDto, UpdatePickupPointDto } from './dto/pickup-point.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';

@ApiTags('Pickup points')
@Controller('api/pickup-points')
export class PickupPointsPublicController {
  constructor(private readonly service: PickupPointsService) {}

  // Public, read-only: active points with safe fields. Admins change them live, so revalidate.
  @Header('Cache-Control', 'no-cache')
  @Get('cities')
  cities() {
    return this.service.listCities();
  }

  @Header('Cache-Control', 'no-cache')
  @Get()
  list(@Query('city') city?: string, @Query('province') province?: string, @Query('courier') courier?: string) {
    return this.service.listPublic({ city, province, courier });
  }
}

// Writes mirror the shipping-zone admin routes (admin role, no extra password prompt); every change is audited.
@ApiTags('Pickup points (admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/pickup-points')
export class PickupPointsAdminController {
  constructor(private readonly service: PickupPointsService) {}

  private actor(req: any) {
    return { id: req?.user?.userId, name: req?.user?.name ?? req?.user?.email ?? null };
  }

  @Get()
  list() {
    return this.service.listAdmin();
  }

  /** Bulk add / refresh a courier's offices: body { courier?: 'tcs'|'leopards'|'postex', rows: [...] } (max 1000 rows). */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('import')
  import(@Req() req: any, @Body() body: { courier?: string; rows?: unknown }) {
    return this.service.importMany(body?.rows, typeof body?.courier === 'string' ? body.courier : undefined, this.actor(req));
  }

  @Post()
  create(@Req() req: any, @Body() dto: CreatePickupPointDto) {
    return this.service.create(dto, this.actor(req));
  }

  @Patch(':id')
  update(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() dto: UpdatePickupPointDto) {
    return this.service.update(id, dto, this.actor(req));
  }

  @Delete(':id')
  remove(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) {
    return this.service.remove(id, this.actor(req));
  }
}
