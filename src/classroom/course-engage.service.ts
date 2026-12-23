/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { CoursesService } from './courses.service';
import { CourseAnnouncement, CourseAnnouncementDocument, CourseNote, CourseNoteDocument } from './schemas/course-engage.schema';

export const ANNOUNCEMENTS_PER_DAY = 3;
export const ANNOUNCEMENT_NOTIFY_CAP = 2000;
export const NOTES_PER_LESSON = 100;
export const NOTES_PER_COURSE = 500;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[<>]/g, '').trim().slice(0, max) : '');

/** Seconds into a video / voice lesson, or null. Anything not a sane number of seconds is dropped. */
export function cleanAtSeconds(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 86_400 ? Math.round(n) : null;
}

/** Teacher announcements to enrolled learners + learners' private lesson notes. Access rules live in CoursesService. */
@Injectable()
export class CourseEngageService {
  constructor(
    @InjectModel(CourseAnnouncement.name) private readonly announcementModel: Model<CourseAnnouncementDocument>,
    @InjectModel(CourseNote.name) private readonly noteModel: Model<CourseNoteDocument>,
    private readonly courses: CoursesService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  // ── Announcements ──────────────────────────────────────────────────────────

  async listForLearner(userId: string, idOrSlug: string) {
    const product = await this.courses.openLearnerCourse(userId, idOrSlug);
    const rows = await this.announcementModel.find({ productId: String(product._id) }).sort({ createdAt: -1 }).limit(20).lean();
    return { success: true, data: rows.map(a => ({ _id: a._id, message: a.message, createdAt: (a as any).createdAt })) };
  }

  async listForSeller(storeId: string, sellerId: string, productId: string) {
    await this.courses.ownedCourseProduct(storeId, sellerId, productId);
    const rows = await this.announcementModel.find({ productId }).sort({ createdAt: -1 }).limit(50).lean();
    return { success: true, data: rows.map(a => ({ _id: a._id, message: a.message, notified: a.notified, createdAt: (a as any).createdAt })) };
  }

  async post(storeId: string, sellerId: string, productId: string, body: any) {
    const product: any = await this.courses.ownedCourseProduct(storeId, sellerId, productId);
    const message = str(body?.message, 1000);
    if (message.length < 5) throw new BadRequestException('Write the announcement first (at least a short sentence)');
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    if (await this.announcementModel.countDocuments({ productId, createdAt: { $gte: since } }) >= ANNOUNCEMENTS_PER_DAY) {
      throw new BadRequestException(`You can post ${ANNOUNCEMENTS_PER_DAY} announcements a day for one course. Please try again tomorrow.`);
    }
    const learners = (await this.courses.learnerIds(productId)).filter(id => id !== sellerId);
    const doc = await this.announcementModel.create({ productId, storeId, sellerId, message, notified: Math.min(learners.length, ANNOUNCEMENT_NOTIFY_CAP) });
    // Fire-and-forget in small batches: posting must not wait for hundreds of notifications.
    void this.notifyLearners(learners.slice(0, ANNOUNCEMENT_NOTIFY_CAP), product, message);
    return { success: true, message: learners.length ? `Announcement posted - ${Math.min(learners.length, ANNOUNCEMENT_NOTIFY_CAP)} learners notified` : 'Announcement posted', data: { _id: doc._id } };
  }

  private async notifyLearners(ids: string[], product: any, message: string) {
    if (!this.notifications) return;
    for (let i = 0; i < ids.length; i += 20) {
      await Promise.all(ids.slice(i, i + 20).map(id => this.notifications!.notify({
        recipientId: id, recipientRole: 'user', type: NOTIFICATION_TYPES.COURSE_ANNOUNCEMENT,
        title: `New announcement in "${product.name}"`, body: message.slice(0, 140),
        data: { productId: String(product._id), link: `/course/${product.slug}` },
      }).catch(() => undefined)));
    }
  }

  async remove(storeId: string, sellerId: string, productId: string, id: string) {
    await this.courses.ownedCourseProduct(storeId, sellerId, productId);
    if (!isValidObjectId(id)) throw new NotFoundException('Announcement not found');
    const res = await this.announcementModel.deleteOne({ _id: id, productId });
    if (!res.deletedCount) throw new NotFoundException('Announcement not found');
    return { success: true, message: 'Announcement deleted' };
  }

  // ── Notes ──────────────────────────────────────────────────────────────────

  async listNotes(userId: string, idOrSlug: string, lessonId: string) {
    const product = await this.courses.openLearnerCourse(userId, idOrSlug);
    const productId = String(product._id);
    await this.courses.lessonOf(productId, lessonId);
    const rows = await this.noteModel.find({ userId, productId, lessonId }).sort({ createdAt: 1 }).limit(NOTES_PER_LESSON).lean();
    return { success: true, data: rows.map(n => ({ _id: n._id, text: n.text, atSeconds: n.atSeconds, createdAt: (n as any).createdAt })) };
  }

  async addNote(userId: string, idOrSlug: string, lessonId: string, body: any) {
    const product = await this.courses.openLearnerCourse(userId, idOrSlug);
    const productId = String(product._id);
    await this.courses.lessonOf(productId, lessonId);
    const text = str(body?.text, 1000);
    if (!text) throw new BadRequestException('Write your note first');
    if (await this.noteModel.countDocuments({ userId, productId, lessonId }) >= NOTES_PER_LESSON) throw new BadRequestException(`You can keep up to ${NOTES_PER_LESSON} notes on one lesson. Delete an old one first.`);
    if (await this.noteModel.countDocuments({ userId, productId }) >= NOTES_PER_COURSE) throw new BadRequestException(`You can keep up to ${NOTES_PER_COURSE} notes in one course. Delete old ones first.`);
    const doc = await this.noteModel.create({ userId, productId, lessonId, text, atSeconds: cleanAtSeconds(body?.atSeconds) });
    return { success: true, data: { _id: doc._id, text: doc.text, atSeconds: doc.atSeconds, createdAt: (doc as any).createdAt } };
  }

  async deleteNote(userId: string, idOrSlug: string, noteId: string) {
    const product = await this.courses.openLearnerCourse(userId, idOrSlug);
    if (!isValidObjectId(noteId)) throw new NotFoundException('Note not found');
    const res = await this.noteModel.deleteOne({ _id: noteId, userId, productId: String(product._id) });
    if (!res.deletedCount) throw new NotFoundException('Note not found');
    return { success: true, message: 'Note deleted' };
  }
}
