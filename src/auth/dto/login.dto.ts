import { IsEmail, IsString, IsNotEmpty, IsOptional, MaxLength } from 'class-validator';
import { NormalizeEmail } from '../../common/normalize-email';

export class LoginDto {
  @NormalizeEmail()
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  password: string;

  @IsString()
  @IsNotEmpty()
  role: string;

  /** Staff accounts: 6-digit authenticator code, or a one-time recovery code. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  totp?: string;

  /** Buyer/seller on a new device: the 6-digit code e-mailed to the account (only when device codes are switched on). */
  @IsOptional()
  @IsString()
  @MaxLength(12)
  deviceCode?: string;
}
