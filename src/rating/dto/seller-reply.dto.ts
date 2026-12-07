/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, IsNotEmpty, MinLength } from 'class-validator';

/** A public "Seller response" must be a real sentence, not a couple of letters. */
export const MIN_REPLY_LENGTH = 5;

export class SellerReplyDto {

  @ApiProperty()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MinLength(MIN_REPLY_LENGTH, { message: `Reply must be at least ${MIN_REPLY_LENGTH} characters.` })
  text: string;

}
