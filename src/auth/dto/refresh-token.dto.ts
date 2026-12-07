import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsJWT, IsOptional } from 'class-validator';

/** Bearer clients (mobile app) send the refresh token in the body; the web in cookie mode sends none (the HttpOnly
 *  `edu_rt` cookie is used instead). When neither is present the controller answers 401. */
export class RefreshTokenDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsJWT()
  refreshToken?: string;
}
