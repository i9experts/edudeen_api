/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsNumber, Min, Max, IsOptional, IsBoolean, IsArray, IsIn, IsObject, MaxLength, ArrayMaxSize } from 'class-validator';

export class AddReviewDto {

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  productId: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  productVariantId?: string;

  @ApiProperty({ required: false, description: 'Order this review is tied to — enables the "Verified Purchase" badge' })
  @IsOptional()
  @IsString()
  orderId?: string;

  @ApiProperty({ required: false, minimum: 1, maximum: 5 })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(5)
  rating?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  isAnonymous?: boolean;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  @ArrayMaxSize(4)
  media?: string[];

  @ApiProperty({ required: false, description: 'One short review video {url, posterUrl?} uploaded through /api/upload/review-video' })
  @IsOptional()
  @IsObject()
  video?: { url?: string; posterUrl?: string } | null;

  @ApiProperty({ required: false, enum: ['home', 'classroom', 'school'] })
  @IsOptional()
  @IsIn(['home', 'classroom', 'school'])
  usedFor?: 'home' | 'classroom' | 'school';

}
