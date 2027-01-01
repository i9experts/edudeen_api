/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type LearningStreakDocument = LearningStreak & Document;

/** One learner's study activity: how many practice runs / lessons they finished on each day (last ~120 days). */
@Schema({ timestamps: true, collection: 'learning_streaks' })
export class LearningStreak {
  @Prop({ type: String, required: true, unique: true })
  userId: string;

  /** Practice runs or finished lessons wanted per day. */
  @Prop({ type: Number, default: 1 })
  dailyGoal: number;

  /** 'YYYY-MM-DD' (Pakistan time) -> number of activities that day. */
  @Prop({ type: Object, default: {} })
  days: Record<string, number>;

  /** Longest streak so far (kept after old days are dropped). */
  @Prop({ type: Number, default: 0 })
  bestStreak: number;
}

export const LearningStreakSchema = SchemaFactory.createForClass(LearningStreak);
