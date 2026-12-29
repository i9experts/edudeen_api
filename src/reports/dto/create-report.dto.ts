/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsMongoId, IsOptional, IsString, MaxLength } from 'class-validator';

export const REPORT_TARGET_TYPES = ['listing', 'seller'] as const;
export const REPORT_REASONS = ['spam', 'harassment', 'inappropriate_content', 'fraud', 'prohibited_item', 'other'] as const;

/** Reasons for the buyer "Report this resource" button on a product page (stored as-is in Report.reason). */
export const PRODUCT_REPORT_REASONS = ['copyright', 'wrong_content', 'offensive', 'spam', 'other'] as const;

export class ProductReportDto {
  @ApiProperty({ enum: PRODUCT_REPORT_REASONS })
  @IsIn(PRODUCT_REPORT_REASONS as unknown as string[])
  reason: string;

  @ApiProperty({ minLength: 10, maxLength: 500, description: 'Plain text. HTML tags are stripped, 10-500 characters remain.' })
  @IsString()
  @MaxLength(1000)
  note: string;
}

/** "Report a file problem" from My Library. All start with `file_` so they stay apart from product-page reports. */
export const FILE_REPORT_REASONS = ['file_wont_open', 'file_wrong_content', 'file_missing_pages', 'file_other'] as const;

export class FileReportDto {
  @ApiProperty({ enum: FILE_REPORT_REASONS })
  @IsIn(FILE_REPORT_REASONS as unknown as string[])
  reason: string;

  @ApiProperty({ minLength: 10, maxLength: 500 })
  @IsString()
  @MaxLength(1000)
  note: string;
}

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
