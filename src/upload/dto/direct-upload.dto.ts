import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class InitPrivateUploadDto {
  @IsString() @IsNotEmpty() @MaxLength(200)
  fileName: string;

  @IsInt() @Min(1) @Max(500 * 1024 * 1024)
  fileSize: number;

  /** Only the normal digital-product flow uses direct upload; any purpose (e.g. kyc_document) stays on the proxy route. */
  @IsOptional() @IsString() @MaxLength(40)
  purpose?: string;
}

export class CompletePrivateUploadDto {
  /** `r2/private/digital-products/<uuid>-<name>` exactly as returned by init. */
  @IsString() @IsNotEmpty() @MaxLength(400)
  publicId: string;

  @IsString() @IsNotEmpty() @MaxLength(200)
  fileName: string;
}
