import { BadRequestException } from '@nestjs/common';
import { ANNOUNCEMENTS_PER_DAY, cleanAtSeconds, CourseEngageService, NOTES_PER_LESSON } from './course-engage.service';

function make(over: { todayCount?: number; learners?: string[]; noteCount?: number } = {}) {
  const created: any[] = [];
  const announcementModel: any = {
    countDocuments: jest.fn().mockResolvedValue(over.todayCount ?? 0),
    create: jest.fn(async (d: any) => { created.push(d); return { _id: 'a1', ...d }; }),
  };
  const noteModel: any = {
    countDocuments: jest.fn().mockResolvedValue(over.noteCount ?? 0),
    create: jest.fn(async (d: any) => ({ _id: 'n1', ...d })),
  };
  const notify = jest.fn().mockResolvedValue(undefined);
  const courses: any = {
    ownedCourseProduct: jest.fn().mockResolvedValue({ _id: 'p1', name: 'Math', slug: 'math' }),
    openLearnerCourse: jest.fn().mockResolvedValue({ _id: 'p1', name: 'Math', slug: 'math' }),
    lessonOf: jest.fn().mockResolvedValue({ _id: 'l1' }),
    learnerIds: jest.fn().mockResolvedValue(over.learners ?? ['u1', 'u2', 'seller']),
  };
  const svc = new CourseEngageService(announcementModel, noteModel, courses, { notify } as any);
  return { svc, created, notify, noteModel };
}

describe('course announcements', () => {
  it('needs a real message and respects the daily limit', async () => {
    await expect(make().svc.post('s', 'seller', 'p1', { message: 'hi' })).rejects.toThrow(BadRequestException);
    await expect(make({ todayCount: ANNOUNCEMENTS_PER_DAY }).svc.post('s', 'seller', 'p1', { message: 'Class moves to Friday' })).rejects.toThrow(/a day/);
  });

  it('notifies every learner except the teacher, strips < >, links to the player', async () => {
    const { svc, created, notify } = make();
    const r = await svc.post('s', 'seller', 'p1', { message: 'New <b>worksheet</b> added to lesson 2' });
    expect(created[0].message).toBe('New bworksheet/b added to lesson 2');
    expect(created[0].notified).toBe(2);
    await new Promise(res => setImmediate(res));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(c => c[0].recipientId).sort()).toEqual(['u1', 'u2']);
    expect(notify.mock.calls[0][0].data.link).toBe('/course/math');
    expect(r.message).toMatch(/2 learners notified/);
  });
});

describe('course notes', () => {
  it('cleanAtSeconds keeps only sane seconds', () => {
    expect(cleanAtSeconds(12.6)).toBe(13);
    expect(cleanAtSeconds(null)).toBeNull();
    expect(cleanAtSeconds(-1)).toBeNull();
    expect(cleanAtSeconds(999999)).toBeNull();
    expect(cleanAtSeconds('abc')).toBeNull();
  });

  it('saves a trimmed note with its time; refuses empty and over the per-lesson limit', async () => {
    const { svc } = make();
    const out = await svc.addNote('u1', 'math', 'l1', { text: '  remember the rule  ', atSeconds: 75 });
    expect(out.data.text).toBe('remember the rule');
    expect(out.data.atSeconds).toBe(75);
    await expect(svc.addNote('u1', 'math', 'l1', { text: '   ' })).rejects.toThrow(BadRequestException);
    await expect(make({ noteCount: NOTES_PER_LESSON }).svc.addNote('u1', 'math', 'l1', { text: 'x' })).rejects.toThrow(/up to/);
  });
});
