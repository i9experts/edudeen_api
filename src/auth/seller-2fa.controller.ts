import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { Roles } from './decorators/roles.decorator';
import { Seller2faService } from './seller-2fa.service';

class SetupDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  password?: string;
}

class EnableDto {
  @IsString()
  @MinLength(6)
  @MaxLength(12)
  code: string;
}

class DisableDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  password?: string;

  @IsString()
  @MinLength(6)
  @MaxLength(12)
  code: string;
}

/** Authenticator-app two-step sign-in for sellers. Store team members / admin "manage as seller" sessions can never reach
 *  these writes (the act-as / member middlewares refuse writes under /api/auth). */
@Controller('api/auth/2fa')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('seller')
export class Seller2faController {
  constructor(private readonly twoFactor: Seller2faService) {}

  @Get('status')
  status(@Req() req: any) {
    return this.twoFactor.status(req.user.userId);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('setup')
  setup(@Req() req: any, @Body() dto: SetupDto) {
    return this.twoFactor.setup(req.user.userId, dto.password);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('enable')
  enable(@Req() req: any, @Body() dto: EnableDto) {
    return this.twoFactor.enable(req.user.userId, dto.code);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('disable')
  disable(@Req() req: any, @Body() dto: DisableDto) {
    return this.twoFactor.disable(req.user.userId, dto.password, dto.code);
  }
}
