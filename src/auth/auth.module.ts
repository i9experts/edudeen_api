/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { MongooseModule } from '@nestjs/mongoose';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './strategies/jwt.strategy';
import { OtpModule } from 'src/otp/otp.module';

import { User, UserSchema } from '../users/schemas/user.schema';
import { RedisModule } from 'src/redis/redis.module';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuthCookieInterceptor } from './auth-cookie.interceptor';
import { DevicesService } from './devices.service';
import { Seller2faService } from './seller-2fa.service';
import { PasswordConfirmService } from './password-confirm.service';
import { Seller2faController } from './seller-2fa.controller';

@Module({
  imports: [
   
    ConfigModule,
     OtpModule,
    RedisModule,
    PassportModule,

  
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET'),
        signOptions: { expiresIn: '7d' },
      }),
    }),


    MongooseModule.forFeature([{ name: User.name, schema: UserSchema }]),
  ],
  controllers: [AuthController, Seller2faController],
  providers: [
    AuthService,
    DevicesService,
    Seller2faService,
    PasswordConfirmService,
    JwtStrategy,
    JwtAuthGuard,
    // Global: for requests with `X-Auth-Mode: cookie` it moves session tokens from the JSON body into HttpOnly cookies.
    { provide: APP_INTERCEPTOR, useClass: AuthCookieInterceptor },
  ],
  exports: [AuthService, DevicesService, PasswordConfirmService, JwtAuthGuard],
})
export class AuthModule {}
