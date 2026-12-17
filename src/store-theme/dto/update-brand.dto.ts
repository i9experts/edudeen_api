/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { BRAND_SCOPES, STORE_LAYOUTS } from '../store-brand.util';

/** Seller's "Theme & buttons" draft. Real validation (hex, contrast, preset list) is in cleanBrand(). */
export class UpdateBrandDto {
  @ApiProperty({ required: false, description: 'Preset id, "custom" or "default"' })
  @IsOptional() @IsString() @MaxLength(30) preset?: string;

  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(9) primary?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(9) accent?: string | null;

  @ApiProperty({ required: false, enum: STORE_LAYOUTS })
  @IsOptional() @IsIn([...STORE_LAYOUTS]) layout?: string;

  @ApiProperty({ required: false, enum: BRAND_SCOPES })
  @IsOptional() @IsIn([...BRAND_SCOPES]) scope?: string;
}
