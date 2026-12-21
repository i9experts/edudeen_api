/* eslint-disable prettier/prettier */
import { Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { GuidesService } from './guides.service';
import { guideKindOf } from './guide.util';

/** Public guide pages (/guides, /guides/:slug) and the "Read our guide" box on class pages. */
@ApiTags('Guides')
@SkipThrottle()
@Controller('api/guides')
export class GuidesPublicController {
  constructor(private readonly svc: GuidesService) {}

  /** ?kind=post lists blog posts (/blog); default = guides (/guides). */
  @Get()
  async list(@Query('kind') kind?: string) {
    return { success: true, data: await this.svc.publicList(guideKindOf(kind)) };
  }

  @Get('for-browse')
  async forBrowse(@Query('class') cls: string, @Query('subject') subject?: string) {
    return { success: true, data: await this.svc.forBrowse(String(cls ?? ''), subject ? String(subject) : null) };
  }

  @Get(':slug')
  async get(@Param('slug') slug: string, @Query('kind') kind?: string) {
    const g = await this.svc.publicGet(slug, { kind: guideKindOf(kind) });
    if (!g) throw new NotFoundException(guideKindOf(kind) === 'post' ? 'Post not found' : 'Guide not found');
    return { success: true, data: g };
  }
}

/** Edudeen team: write, AI-draft, preview and publish guides (staff rule: seo.view / seo.manage). */
@ApiTags('Admin guides')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@Controller('api/admin/seo/guides')
export class GuidesAdminController {
  constructor(private readonly svc: GuidesService) {}

  @Get()
  list() {
    return this.svc.adminList();
  }

  @Post()
  create(@Req() req: any, @Body() body: any) {
    return this.svc.create(req.user.userId, body);
  }

  @Post('starters')
  starters(@Req() req: any) {
    return this.svc.addStarters(req.user.userId);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.svc.adminGet(id);
  }

  /** The page exactly as visitors will see it, drafts included. */
  @Get(':id/preview')
  async preview(@Param('id') id: string) {
    const g = (await this.svc.adminGet(id)).data.guide;
    return { success: true, data: await this.svc.publicGet(g.slug, { includeDrafts: true }) };
  }

  @Patch(':id')
  update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.svc.update(id, req.user.userId, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }

  @Post(':id/ai-draft')
  aiDraft(@Req() req: any, @Param('id') id: string) {
    return this.svc.aiDraft(id, req.user.userId);
  }

  @Post(':id/publish')
  publish(@Req() req: any, @Param('id') id: string) {
    return this.svc.publish(id, req.user.userId);
  }

  @Post(':id/unpublish')
  unpublish(@Req() req: any, @Param('id') id: string) {
    return this.svc.unpublish(id, req.user.userId);
  }
}
