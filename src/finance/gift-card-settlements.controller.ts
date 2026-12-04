/* eslint-disable prettier/prettier */
import { BadRequestException, Body, Controller, Get, Post, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsMongoId, IsOptional, Matches } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { BOOKS_START } from '../accounting/accounting.constants';
import { FinanceService } from './finance.service';

export class ApplyGiftCardSettlementsDto {
  /** Only these stores; omit to credit every listed package. */
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsMongoId({ each: true })
  storeIds?: string[];

  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'since must be YYYY-MM-DD' })
  since?: string;
}

const parseSince = (v?: string) => {
  const d = new Date(`${v || BOOKS_START}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new BadRequestException('since must be a valid YYYY-MM-DD date');
  return d;
};

/**
 * Accounting > Gift card settlements: completed packages paid with a PAID store gift card whose gift card part was
 * never credited to the seller (orders from before automatic crediting, or a credit that failed). Reading needs
 * accounting.view; crediting needs accounting.approve (staff/permissions.ts). The owner can do both.
 */
@ApiTags('Admin — Accounting settlements')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/admin/accounting/gift-card-settlements')
export class GiftCardSettlementsController {
  constructor(private readonly finance: FinanceService) {}

  @Get()
  async list(@Query('since') since?: string) {
    if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new BadRequestException('since must be YYYY-MM-DD');
    return { success: true, data: { since: (since || BOOKS_START), ...(await this.finance.giftCardSettlementCandidates({ since: parseSince(since) })) } };
  }

  @Post()
  async apply(@Req() req: any, @Body() dto: ApplyGiftCardSettlementsDto) {
    const data = await this.finance.applyGiftCardSettlements({
      since: parseSince(dto.since), storeIds: dto.storeIds ?? null,
      actorId: String(req.user.userId), ip: req.ip, userAgent: req.headers?.['user-agent'],
    });
    return { success: true, data };
  }
}
