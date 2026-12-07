import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsJWT, IsOptional } from 'class-validator';

/** Optional body of POST /api/auth/logout: sending the refresh token lets the server revoke it too. */
export class LogoutDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsJWT()
  refreshToken?: string;
}
