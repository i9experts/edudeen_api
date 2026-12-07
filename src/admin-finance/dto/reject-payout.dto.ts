import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class RejectPayoutDto {
  @ApiProperty({ example: 'Bank details could not be verified', description: 'The seller sees this. At least 10 characters.' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MinLength(10, { message: 'Give the seller a reason of at least 10 characters.' })
  @MaxLength(500)
  reason: string;
}
