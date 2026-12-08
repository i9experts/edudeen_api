import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Body for payout-method actions that carry no other data (set default, delete): the seller's password. */
export class ConfirmPasswordDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  password?: string;
}
