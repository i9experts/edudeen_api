import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsMongoId, IsOptional, IsString, MaxLength } from 'class-validator';

export class BlockDto {
  @ApiProperty({ example: '665user001' })
  @IsMongoId()
  targetId: string;

  /** Optional: when omitted the server works it out from the id (seller account → 'seller', otherwise 'user'). */
  @ApiProperty({ enum: ['user', 'seller'], required: false })
  @IsOptional()
  @IsEnum(['user', 'seller'])
  targetRole?: string;

  @ApiProperty({ required: false, example: 'Spam messages' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
