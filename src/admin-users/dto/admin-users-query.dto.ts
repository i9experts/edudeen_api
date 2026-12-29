import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  MaxLength,
} from 'class-validator';

export class AdminUsersQueryDto {
  @ApiProperty({ enum: ['buyer', 'seller'], required: false })
  @IsOptional()
  @IsIn(['buyer', 'seller'])
  role?: 'buyer' | 'seller';

  @ApiProperty({ enum: ['active', 'suspended', 'pending'], required: false })
  @IsOptional()
  @IsIn(['active', 'suspended', 'pending'])
  status?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  // '1' = only buyers that saved school / institute details.
  @ApiProperty({ enum: ['1'], required: false })
  @IsOptional()
  @IsIn(['1'])
  institute?: '1';

  @ApiProperty({ required: false, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiProperty({ required: false, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
