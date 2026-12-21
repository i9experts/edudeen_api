/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminReauthGuard } from '../admin-reauth/admin-reauth.guard';
import { ParseObjectIdPipe } from '../common/parse-object-id.pipe';
import { CareersService } from './careers.service';

/** Public: open roles only. */
@ApiTags('Careers')
@SkipThrottle()
@Controller('api/careers')
export class CareersPublicController {
  constructor(private readonly svc: CareersService) {}

  @Header('Cache-Control', 'no-cache')
  @Get()
  list() { return this.svc.publicList(); }

  @Header('Cache-Control', 'no-cache')
  @Get(':slug')
  get(@Param('slug') slug: string) { return this.svc.publicGet(slug); }
}

/** Edudeen team: add, edit, open/close and delete roles (staff rule: content.view / content.manage). */
@ApiTags('Admin careers')
@Controller('api/admin/careers')
export class CareersAdminController {
  constructor(private readonly svc: CareersService) {}

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @Get()
  list() { return this.svc.adminList(); }

  @UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @Post()
  create(@Req() req: any, @Body() body: any) { return this.svc.create(req.user.userId, body); }

  @UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @Patch(':id')
  update(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string, @Body() body: any) { return this.svc.update(req.user.userId, id, body); }

  @UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @Post(':id/open')
  open(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) { return this.svc.setStatus(req.user.userId, id, 'open'); }

  @UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @Post(':id/close')
  close(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) { return this.svc.setStatus(req.user.userId, id, 'closed'); }

  @UseGuards(JwtAuthGuard, RolesGuard, AdminReauthGuard)
  @Roles('admin')
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Req() req: any, @Param('id', ParseObjectIdPipe) id: string) { return this.svc.remove(req.user.userId, id); }
}
