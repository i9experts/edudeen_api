import { IsIn, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';
import { Transform } from 'class-transformer';
import { PICKUP_FEE_MAX_PKR, PICKUP_POINT_STATUSES } from '../schemas/pickup-point.schema';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

// Shared optional courier fields (a plain object so both DTOs below stay in step).
const COURIERS = ['tcs', 'leopards', 'postex'];

export class CreatePickupPointDto {
  @IsOptional() @IsIn(COURIERS)
  courier?: 'tcs' | 'leopards' | 'postex' | null;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(40)
  externalCode?: string;

  @IsOptional() @IsNumber() @Min(-90) @Max(90)
  lat?: number | null;

  @IsOptional() @IsNumber() @Min(-180) @Max(180)
  lng?: number | null;

  @Transform(trim) @IsString() @Length(2, 80)
  name: string;

  @Transform(trim) @IsString() @Length(2, 60)
  city: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(60)
  province?: string;

  @Transform(trim) @IsString() @Length(5, 200)
  address: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(30)
  phone?: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(120)
  hours?: string;

  // Whole rupees, 0 = free.
  @IsOptional() @IsNumber({ maxDecimalPlaces: 0 }) @Min(0) @Max(PICKUP_FEE_MAX_PKR)
  fee?: number;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(300)
  notes?: string;

  @IsOptional() @IsIn(PICKUP_POINT_STATUSES as unknown as string[])
  status?: 'active' | 'inactive';
}

export class UpdatePickupPointDto {
  @IsOptional() @IsIn(COURIERS)
  courier?: 'tcs' | 'leopards' | 'postex' | null;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(40)
  externalCode?: string;

  @IsOptional() @IsNumber() @Min(-90) @Max(90)
  lat?: number | null;

  @IsOptional() @IsNumber() @Min(-180) @Max(180)
  lng?: number | null;

  @IsOptional() @Transform(trim) @IsString() @Length(2, 80)
  name?: string;

  @IsOptional() @Transform(trim) @IsString() @Length(2, 60)
  city?: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(60)
  province?: string;

  @IsOptional() @Transform(trim) @IsString() @Length(5, 200)
  address?: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(30)
  phone?: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(120)
  hours?: string;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 0 }) @Min(0) @Max(PICKUP_FEE_MAX_PKR)
  fee?: number;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(300)
  notes?: string;

  @IsOptional() @IsIn(PICKUP_POINT_STATUSES as unknown as string[])
  status?: 'active' | 'inactive';
}
