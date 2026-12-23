/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type CourseAnnouncementDocument = CourseAnnouncement & Document;
export type CourseNoteDocument = CourseNote & Document;

/** A message the teacher posts to everyone enrolled in a course ("Live Q&A moved to Friday", "New worksheet added"). */
@Schema({ timestamps: true })
export class CourseAnnouncement {
  @Prop({ type: String, required: true, index: true })
  productId: string;

  @Prop({ type: String, required: true })
  storeId: string;

  @Prop({ type: String, required: true })
  sellerId: string;

  @Prop({ type: String, required: true })
  message: string;

  // How many learners were notified when it was posted (information for the teacher).
  @Prop({ type: Number, default: 0 })
  notified: number;
}
export const CourseAnnouncementSchema = SchemaFactory.createForClass(CourseAnnouncement);
CourseAnnouncementSchema.index({ productId: 1, createdAt: -1 });

/** A learner's private note on a lesson. `atSeconds` pins it to a moment of a video / voice lesson (a bookmark). */
@Schema({ timestamps: true })
export class CourseNote {
  @Prop({ type: String, required: true })
  userId: string;

  @Prop({ type: String, required: true })
  productId: string;

  @Prop({ type: String, required: true })
  lessonId: string;

  @Prop({ type: String, required: true })
  text: string;

  @Prop({ type: Number, default: null })
  atSeconds: number | null;
}
export const CourseNoteSchema = SchemaFactory.createForClass(CourseNote);
CourseNoteSchema.index({ userId: 1, productId: 1, lessonId: 1, createdAt: 1 });
