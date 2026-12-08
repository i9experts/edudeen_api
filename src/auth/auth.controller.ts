/* eslint-disable prettier/prettier */
import { ForgotPasswordBodyDto, ResendOtpDto, ResetPasswordBodyDto, VerifyOtpBodyDto } from './dto/otp-flows.dto';
import { Body, Controller, Post, Req, Res, Get, Patch, UnauthorizedException } from '@nestjs/common';
import { COOKIE_REFRESH, clearSessionCookies } from './cookie-auth.util';
import { Throttle } from '@nestjs/throttler';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { cleanDeviceId } from './devices.util';
import { LogoutDto } from './dto/logout.dto';
import { RegisterDto } from './dto/register.dto';
import { SocialLoginDto } from './dto/social-login.dto';
import { AuthUpdateProfileDto } from './dto/update-profile.dto';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator'
import { RolesGuard } from '../auth/guards/roles.guard'; ;





@Controller('api/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // ✅ Signup
  // Rate-limited (per IP) same as every other public account-creation-shaped
  // endpoint in this codebase (contact/newsletter) — previously relied only
  // on the 100/min global default, which does nothing against a scripted
  // burst of registration/OTP attempts.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('register')
  async signup( @Body() RegisterDto: RegisterDto) {
    return this.authService.signup(RegisterDto);
  }

  // ✅ Login — tighter than the 100/min global default specifically to slow
  // down password-guessing against one account from one IP.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  async login(@Req() req: any, @Body() loginDto: LoginDto) {
    return this.authService.login(loginDto, req.ip, req.headers['user-agent'], cleanDeviceId(req.headers['x-device-id']));
  }

  // ✅ Social login (Google / Facebook / Apple) — resolves to buyer or seller per dto.role (default 'user')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('social-login')
  async socialLogin(@Req() req: any, @Body() socialLoginDto: SocialLoginDto) {
    return this.authService.socialLogin(socialLoginDto, req.ip, req.headers['user-agent'], cleanDeviceId(req.headers['x-device-id']));
  }

  // Exchanges a refresh token (typ: 'refresh') for a fresh access/refresh pair.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('refresh')
  async refresh(@Req() req: any, @Body() dto: RefreshTokenDto) {
    // Body token (Bearer clients) first, else the HttpOnly cookie (web in cookie mode).
    const refreshToken = dto?.refreshToken || req.cookies?.[COOKIE_REFRESH];
    if (!refreshToken) throw new UnauthorizedException('Refresh token missing');
    return this.authService.refresh(refreshToken, req.ip, req.headers['user-agent'], cleanDeviceId(req.headers['x-device-id']));
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('resend-otp')
  async resendOtp(@Body() body: ResendOtpDto) {
    return this.authService.resendOtp(body.email, body.role);
  }

  // A 6-digit OTP is only 1,000,000 combinations — without a tight per-IP
  // limit here, that's brute-forceable well within the OTP's expiry window.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('verifyOtp')
  async verifyOtp(@Req() req: any, @Body() body: VerifyOtpBodyDto) {
    return this.authService.verifyOtp(body.email, body.role, body.otp, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      deviceId: cleanDeviceId(req.headers['x-device-id']),
    });
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('forgot-password')
  async forgotPassword(@Body() body: ForgotPasswordBodyDto) {
    return this.authService.forgotPassword(body.email, body.role);
  }

  // Same OTP-brute-force reasoning as verifyOtp above — reset-password also
  // takes a raw `otp` guess.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('reset-password')
  async resetPassword(@Body() body: ResetPasswordBodyDto) {
    return this.authService.resetPassword(body.email, body.role, body.otp, body.newPassword);
  }

  // Buyer → seller on the same email (the "Sell on Edudeen" flow).
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('user')
  @Post('become-seller')
  async becomeSeller(@Req() req: any) {
    return this.authService.becomeSeller(req.user.userId);
  }

  // Seller → the buyer account on the same email (only if it exists).
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('switch-to-buyer')
  async switchToBuyer(@Req() req: any) {
    return this.authService.switchToBuyer(req.user.userId);
  }

  // Seller → opens a buyer account on the same email (if none exists yet) and signs into it.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('seller')
  @Post('create-buyer-account')
  async createBuyerAccount(@Req() req: any) {
    return this.authService.switchToBuyer(req.user.userId, true);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseGuards(JwtAuthGuard)
  @Post('logout')
  async logout(@Req() req: any, @Res({ passthrough: true }) res: any, @Body() dto: LogoutDto) {
    const token = req.headers.authorization?.split(' ')[1]; // a cookie session was bridged into this header
    const out = await this.authService.logout(token, dto?.refreshToken || req.cookies?.[COOKIE_REFRESH]);
    clearSessionCookies(res); // harmless for Bearer clients (nothing to clear)
    return out;
  }

  @UseGuards(JwtAuthGuard)
  @Get('getprofile')
  async getProfile(@Req() req: any) {
    const { userId, role } = req.user;
    return this.authService.getProfile(userId, role);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('edit-profile')
  async editProfile(@Req() req: any, @Body() updateProfileDto: AuthUpdateProfileDto) {
    const { userId, role } = req.user;
    return this.authService.editProfile(userId, role, updateProfileDto);
  }
}
