/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type CourseDocument = Course & Document;
export type CourseProgressDocument = CourseProgress & Document;

export const LESSON_TYPES = ['video', 'audio', 'pdf', 'text', 'quiz'] as const;
export type LessonType = (typeof LESSON_TYPES)[number];
/** Subtitles on a video / voice lesson: Urdu and/or English. `timed` = WebVTT cues, `text` = a plain transcript. */
export const SUBTITLE_LANGS = ['ur', 'en', 'roman_ur'] as const;
export type SubtitleLang = (typeof SUBTITLE_LANGS)[number];
export interface LessonSubtitle { lang: SubtitleLang; kind: 'timed' | 'text'; content: string }
/** Caps keep one course document well under Mongo's 16 MB limit (a 1.5 h lecture's captions are ~80 KB). */
export const SUBTITLE_LIMITS = { perTrack: 120_000, perCourse: 6_000_000 } as const;
export const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'wav', 'ogg'] as const;
export const COURSE_LIMITS = { sections: 30, lessonsPerSection: 50, quizQuestions: 30, options: 6, sectionTitle: 120, lessonTitle: 150, resourcesPerLesson: 5 } as const;
/** A file the learner can download next to a lesson (worksheet, notes...). Private upload, same access rules as the lesson. */
export interface LessonResource { url: string; name: string; size: number | null; mimeType: string | null }

export interface CertificateConfig {
  watermarkText: string | null;
  watermarkImageUrl: string | null;
  stampImageUrl: string | null;
  signatureName: string | null;
  signatureTitle: string | null;
  /** Optional drawn/uploaded signature picture (transparent PNG). */
  signatureImageUrl?: string | null;
  /** Optional logo for the certificate header; empty = the store's own logo, then Edudeen's. */
  logoImageUrl?: string | null;
  issuerName: string | null;
}

export interface CertificateDetails {
  fullName: string;
  guardianName: string | null;
  /** Optional: drives "Son of" / "Daughter of" (otherwise "Child of"). */
  gender?: 'male' | 'female' | null;
  institute: string | null;
  city: string | null;
  country: string | null;
}

/**
 * The content of a "course" product: sections of lessons (video, PDF, text or
 * a quiz). Files are private uploads streamed to buyers through short signed
 * links. One course per product.
 */
@Schema({ timestamps: true })
export class Course {
  @Prop({ type: String, required: true, unique: true })
  productId: string;

  @Prop({ type: String, required: true, index: true })
  storeId: string;

  @Prop({ type: String, required: true })
  sellerId: string;

  // Stored as plain objects — see cleanCourseInput for the exact shape.
  @Prop({ type: [Object], default: [] })
  sections: {
    _id: string;
    title: string;
    lessons: {
      _id: string;
      title: string;
      type: LessonType;
      file: { url: string; name: string; size: number | null; mimeType: string | null } | null;
      videoUrl?: string | null;
      subtitles?: LessonSubtitle[];
      resources?: LessonResource[];
      text: string;
      durationMinutes: number | null;
      isPreview: boolean;
      quiz: { passPercent: number; questions: { question: string; options: string[]; answerIndex: number }[] } | null;
    }[];
  }[];

  @Prop({ type: Boolean, default: true })
  certificateEnabled: boolean;

  @Prop({ type: [String], default: [] })
  outcomes: string[];

  @Prop({ type: Object, default: { name: '', bio: '' } })
  instructor: { name: string; bio: string };

  // null = lifetime access.
  @Prop({ type: Number, default: null })
  accessDays: number | null;

  // History of the access length: "from <date> access is <days>". A buyer's window uses the entry in force the day they bought.
  @Prop({ type: [{ _id: false, from: Date, days: { type: Number, default: null } }], default: [] })
  accessDaysLog: { from: Date; days: number | null }[];

  // Seller's watermark / stamp / signature printed on every certificate of this course.
  @Prop({ type: Object, default: null })
  certificateConfig: CertificateConfig | null;
}
export const CourseSchema = SchemaFactory.createForClass(Course);

/** One learner's progress through one course, and their certificate once finished. */
@Schema({ timestamps: true })
export class CourseProgress {
  @Prop({ type: String, required: true })
  userId: string;

  @Prop({ type: String, required: true })
  productId: string;

  @Prop({ type: [String], default: [] })
  completedLessonIds: string[];

  @Prop({ type: Object, default: {} })
  quizScores: Record<string, number>;

  // Optional: audio/video time the SERVER credited per lesson (see CoursesService.recordPlayed). Old progress has none.
  @Prop({ type: Object, default: {} })
  lessonPlayed?: Record<string, { seconds: number; durationSeconds: number | null; lastAt: Date }>;

  @Prop({ type: String, default: null })
  lastLessonId: string | null;

  @Prop({ type: Date, default: null })
  completedAt: Date | null;

  @Prop({ type: String, default: null })
  certificateCode: string | null;

  @Prop({ type: String, default: '' })
  learnerName: string;

  // What the learner typed in the "certificate details" form (printed on the certificate).
  @Prop({ type: Object, default: null })
  certificateDetails: CertificateDetails | null;
}
export const CourseProgressSchema = SchemaFactory.createForClass(CourseProgress);
CourseProgressSchema.index({ userId: 1, productId: 1 }, { unique: true });
CourseProgressSchema.index({ certificateCode: 1 }, { unique: true, partialFilterExpression: { certificateCode: { $type: 'string' } } });
