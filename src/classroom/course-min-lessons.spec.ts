import { COURSE_MIN_LESSONS, courseMinLessonsError } from './course.util';

describe('course publish minimum', () => {
  it('needs 5 lessons to go live from draft / rejected / archived', () => {
    expect(COURSE_MIN_LESSONS).toBe(5);
    for (const cur of ['draft', 'rejected', 'archived', 'inactive', null, undefined]) {
      expect(courseMinLessonsError(4, 'active', cur)).toBe('A course needs at least 5 lessons before it can be published. You have 4.');
      expect(courseMinLessonsError(0, 'pending_review', cur)).toMatch(/You have 0\./);
      expect(courseMinLessonsError(2, 'scheduled', cur)).toMatch(/at least 5/);
      expect(courseMinLessonsError(5, 'active', cur)).toBeNull();
    }
  });

  it('never blocks a draft save or an already live / in-review course', () => {
    expect(courseMinLessonsError(1, 'draft', 'draft')).toBeNull();
    expect(courseMinLessonsError(1, 'archived', 'active')).toBeNull();
    expect(courseMinLessonsError(1, null, 'draft')).toBeNull();
    for (const cur of ['active', 'scheduled', 'pending_review']) expect(courseMinLessonsError(1, 'active', cur)).toBeNull();
  });
});
