import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  COD_OUTCOMES,
  FLAG_KINDS,
  MANUAL_REFUND_METHODS,
} from '../order-actions.util';

export class RefundLineDto {
  @IsMongoId() itemId: string;
  /** Units to refund; omit for the whole remaining line. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  quantity?: number;
}

export class AdminRefundDto {
  @IsMongoId() sellerOrderId: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => RefundLineDto)
  lines: RefundLineDto[];
  @IsString() @MinLength(5) @MaxLength(500) reason: string;
  @IsOptional() @IsBoolean() restock?: boolean;
  @IsOptional()
  @IsIn(MANUAL_REFUND_METHODS as unknown as string[])
  manualMethod?: string;
  @IsOptional() @IsString() @MaxLength(120) manualReference?: string;
}

export class RefundPreviewDto {
  @IsMongoId() sellerOrderId: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => RefundLineDto)
  lines: RefundLineDto[];
}

export class GoodwillDto {
  @IsIn(['percentage', 'fixed']) discountType: 'percentage' | 'fixed';
  @Type(() => Number) @IsNumber() @Min(0.01) @Max(1_000_000) value: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(7)
  @Max(180)
  expiresInDays?: number;
  @IsString() @MinLength(5) @MaxLength(300) reason: string;
}

export class HoldDto {
  @IsString() @MinLength(5) @MaxLength(300) reason: string;
  /** Shown to the sellers of the order (optional); the reason stays internal. */
  @IsOptional() @IsString() @MaxLength(300) sellerNote?: string;
}

export class ReleaseHoldDto {
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class BulkHoldDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsMongoId({ each: true })
  ids: string[];
  @IsString() @MinLength(5) @MaxLength(300) reason: string;
  @IsOptional() @IsString() @MaxLength(300) sellerNote?: string;
}

export class BulkReleaseDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsMongoId({ each: true })
  ids: string[];
}

export class FlagDto {
  @IsIn(FLAG_KINDS as unknown as string[]) kind: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class RemoveFlagDto {
  @IsIn(FLAG_KINDS as unknown as string[]) kind: string;
}

export class CodConfirmationDto {
  @IsIn(COD_OUTCOMES as unknown as string[]) outcome: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class EditAddressDto {
  @IsOptional() @IsString() @MaxLength(80) recipientName?: string;
  @IsOptional() @IsString() @MaxLength(24) phoneNumber?: string;
  @IsOptional() @IsString() @MaxLength(160) addressLine1?: string;
  @IsOptional() @IsString() @MaxLength(160) addressLine2?: string;
  @IsOptional() @IsString() @MaxLength(60) city?: string;
  @IsOptional() @IsString() @MaxLength(60) state?: string;
  @IsOptional() @IsString() @MaxLength(16) zipCode?: string;
  @IsOptional() @IsString() @MaxLength(3) country?: string;
  @IsString() @MinLength(5) @MaxLength(300) reason: string;
}

export class FailedDeliveryDto {
  @IsMongoId() sellerOrderId: string;
  @IsString() @MinLength(3) @MaxLength(200) reason: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsBoolean() notifyBuyer?: boolean;
}

export class RescheduleDeliveryDto {
  @IsMongoId() sellerOrderId: string;
  @IsISO8601() date: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsBoolean() notifyBuyer?: boolean;
}

export class ReturnToSenderDto {
  @IsMongoId() sellerOrderId: string;
  @IsString() @MinLength(5) @MaxLength(300) reason: string;
  @IsOptional() @IsBoolean() restock?: boolean;
  /** Paid by cash / bank transfer: how the buyer is paid back. */
  @IsOptional()
  @IsIn(MANUAL_REFUND_METHODS as unknown as string[])
  manualMethod?: string;
  @IsOptional() @IsString() @MaxLength(120) manualReference?: string;
}

export class ReopenDto {
  @IsString() @MinLength(5) @MaxLength(300) reason: string;
}

export class TrackingDto {
  @IsMongoId() sellerOrderId: string;
  @IsString() @MinLength(1) @MaxLength(60) carrier: string;
  @IsOptional() @IsString() @MaxLength(60) trackingNumber?: string;
  @IsOptional() @IsString() @MaxLength(500) trackingUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class AdminReturnRequestDto {
  @IsMongoId() sellerOrderId: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsMongoId({ each: true })
  itemIds: string[];
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

export class ResendEmailDto {
  @IsIn(['confirmation']) kind: 'confirmation';
}
