/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsMongoId, IsOptional, IsString, MaxLength } from 'class-validator';

export const REPORT_TARGET_TYPES = ['listing', 'seller'] as const;
export const REPORT_REASONS = ['spam', 'harassment', 'inappropriate_content', 'fraud', 'prohibited_item', 'other'] as const;

export class CreateReportDto {
  @ApiProperty({ enum: REPORT_TARGET_TYPES, description: "'listing' = product id, 'seller' = seller id (or a store id)" })
  @IsIn(REPORT_TARGET_TYPES as unknown as string[])
  targetType: 'listing' | 'seller';

  @ApiProperty({ example: '665f0c0ffee0c0ffee0c0f01' })
  @IsMongoId()
  targetId: string;

  @ApiProperty({ enum: REPORT_REASONS })
  @IsIn(REPORT_REASONS as unknown as string[])
  reason: string;

  @ApiProperty({ required: false, maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
