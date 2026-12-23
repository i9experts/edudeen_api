/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { CoursesService } from './courses.service';
import { AlertOutboxService } from '../email-alerts/alert-outbox.service';
import { AlertSettingsService } from '../email-alerts/alert-settings.service';
import { alertEmailHtml } from '../email-alerts/alert-email.template';
import { listUnsubscribeHeaders, unsubscribeUrl } from '../email-alerts/unsubscribe-token.util';
import { DatabaseService } from '../database/databaseservice';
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
    @Optional() private readonly outbox?: AlertOutboxService,
    @Optional() private readonly alertSettings?: AlertSettingsService,
    @Optional() private readonly db?: DatabaseService,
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
    const targets = learners.slice(0, ANNOUNCEMENT_NOTIFY_CAP);
    void this.notifyLearners(targets, product, message);
    void this.emailLearners(targets, product, message, String(doc._id)).catch(() => undefined);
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

  /**
   * One e-mail per learner through the alert outbox (daily budget, retries, opt-out re-check, unsubscribe header).
   * Paused with the admin "buyer alerts" switch. Best effort: never throws into posting.
   */
  private async emailLearners(ids: string[], product: any, message: string, announcementId: string) {
    if (!this.outbox || !this.db || !ids.length) return;
    try {
      if (this.alertSettings && !(await this.alertSettings.get(true)).buyerSearchAlerts) return;
      const r = this.db.repositories;
      const subject = `New announcement in "${product.name}"`;
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500).filter(isValidObjectId);
        if (!part.length) continue;
        const users: any[] = await r.userModel.find({ _id: { $in: part }, isVerified: true, isDelete: { $ne: true }, status: { $nin: ['deleted', 'suspended'] }, email: { $exists: true, $ne: '' } }).select('email').lean();
        const prefs: any[] = await r.notificationPreferenceModel.find({ userId: { $in: part } }).select('userId prefs.emailAlerts emailEnabled').lean();
        const off = new Set(prefs.filter(p => p.prefs?.emailAlerts === false || p.emailEnabled === false).map(p => String(p.userId)));
        for (const u of users) {
          const userId = String(u._id);
          if (off.has(userId)) continue;
          const url = unsubscribeUrl(userId, 'user');
          const html = alertEmailHtml({
            preheader: message.slice(0, 90),
            title: subject,
            intro: message,
            cta: { label: 'Open the course', path: `/course/${encodeURIComponent(product.slug)}` },
            campaign: 'course_announcement',
            unsubscribeUrl: url,
            reason: 'You are getting this e-mail because you are enrolled in this course on Edudeen and the teacher posted an announcement.',
          });
          await this.outbox.enqueue({ kind: 'course_announcement', to: String(u.email), userId, role: 'user', subject, html, headers: listUnsubscribeHeaders(url), dedupeKey: `ca:${announcementId}:${userId}` });
        }
      }
    } catch { /* e-mail is optional; the in-app notice is the guaranteed channel */ }
  }

  /** All of the learner's notes in this course, in lesson order (for the "download my notes" file). */
  async listAllNotes(userId: string, idOrSlug: string) {
    const product = await this.courses.openLearnerCourse(userId, idOrSlug);
    const productId = String(product._id);
    const [rows, outline] = await Promise.all([
      this.noteModel.find({ userId, productId }).sort({ createdAt: 1 }).limit(NOTES_PER_COURSE).lean(),
      this.courses.lessonOutline(productId),
    ]);
    const pos = new Map(outline.map(l => [l.lessonId, l]));
    const data = rows.map(n => {
      const l = pos.get(String(n.lessonId));
      return { _id: n._id, lessonId: n.lessonId, lessonTitle: l?.title ?? 'Lesson', sectionOrder: l?.sectionOrder ?? 9999, lessonOrder: l?.lessonOrder ?? 9999, text: n.text, atSeconds: n.atSeconds, createdAt: (n as any).createdAt };
    }).sort((a, b) => a.sectionOrder - b.sectionOrder || a.lessonOrder - b.lessonOrder || (a.atSeconds ?? 0) - (b.atSeconds ?? 0) || +new Date(a.createdAt) - +new Date(b.createdAt));
    return { success: true, data: { courseName: product.name, courseSlug: product.slug, notes: data } };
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
