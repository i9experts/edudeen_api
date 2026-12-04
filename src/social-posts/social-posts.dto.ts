import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsMongoId,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  LIMITS,
  SOCIAL_FORMATS,
  SOCIAL_GOAL_KEYS,
  SOCIAL_LANGUAGE_KEYS,
  SOCIAL_PLATFORMS,
  SOCIAL_STATUSES,
  SOCIAL_SUBJECT_TYPES,
  SOCIAL_TEMPLATES,
  SOCIAL_TONE_KEYS,
} from './social-posts.constants';

export class SocialSubjectDto {
  @IsIn(SOCIAL_SUBJECT_TYPES as unknown as string[]) type: string;
  @IsArray()
  @ArrayMaxSize(LIMITS.maxProducts)
  @IsMongoId({ each: true })
  ids: string[];
}

export class GenerateSocialPostDto {
  @ValidateNested() @Type(() => SocialSubjectDto) subject: SocialSubjectDto;
  @IsIn(SOCIAL_GOAL_KEYS) goal: string;
  @IsIn(SOCIAL_TONE_KEYS) tone: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @IsIn(SOCIAL_PLATFORMS as unknown as string[], { each: true })
  platforms: string[];
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(LIMITS.maxLanguages)
  @IsIn(SOCIAL_LANGUAGE_KEYS, { each: true })
  languages: string[];
  @IsOptional() @IsBoolean() includePrice?: boolean;
  @IsOptional() @IsBoolean() includeCta?: boolean;
  @IsOptional() @IsString() @MaxLength(80) occasion?: string;
  @IsOptional() @IsString() @MaxLength(300) customNote?: string;
}

export class SocialContentDto {
  @IsIn(SOCIAL_LANGUAGE_KEYS) lang: string;
  @IsOptional() @IsString() @MaxLength(LIMITS.headline) headline?: string;
  @IsOptional() @IsString() @MaxLength(LIMITS.subline) subline?: string;
  @IsOptional()
  @IsString()
  @MaxLength(LIMITS.captionFacebook + 300)
  captionFacebook?: string;
  @IsOptional()
  @IsString()
  @MaxLength(LIMITS.captionInstagram)
  captionInstagram?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(LIMITS.hashtagLength + 1, { each: true })
  hashtags?: string[];
  @IsOptional() @IsString() @MaxLength(LIMITS.cta) cta?: string;
  @IsOptional() @IsString() @MaxLength(LIMITS.altText) altText?: string;
}

export class SocialDesignDto {
  @IsIn(SOCIAL_TEMPLATES as unknown as string[]) template: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SOCIAL_FORMATS.length)
  @IsIn(SOCIAL_FORMATS as unknown as string[], { each: true })
  formats?: string[];
  @IsOptional() @IsObject() options?: Record<string, unknown>;
}

export class SaveSocialPostDto {
  @IsOptional() @IsString() @MaxLength(120) title?: string;
  @IsOptional()
  @ValidateNested()
  @Type(() => SocialSubjectDto)
  subject?: SocialSubjectDto;
  @IsOptional() @IsIn(SOCIAL_GOAL_KEYS) goal?: string;
  @IsOptional() @IsIn(SOCIAL_TONE_KEYS) tone?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @IsIn(SOCIAL_PLATFORMS as unknown as string[], { each: true })
  platforms?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(LIMITS.maxLanguages)
  @ValidateNested({ each: true })
  @Type(() => SocialContentDto)
  content?: SocialContentDto[];
  @IsOptional()
  @ValidateNested()
  @Type(() => SocialDesignDto)
  design?: SocialDesignDto;
  @IsOptional() @IsIn(['draft', 'ready'] as const) status?: string;
}

export class MarkPostedDto {
  @IsIn(SOCIAL_PLATFORMS as unknown as string[]) platform: string;
  @IsOptional()
  @IsUrl({ require_protocol: true, protocols: ['https', 'http'] })
  url?: string;
  @IsOptional() @IsString() postedAt?: string;
}

export class SocialListQueryDto {
  @IsOptional() @IsIn(SOCIAL_STATUSES as unknown as string[]) status?: string;
  @IsOptional() @IsString() @MaxLength(80) q?: string;
  @IsOptional() @IsString() page?: string;
}
