/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { LearningStreakService } from './learning-streak.service';

/** Tiny in-memory stand-in for the model: only the update shapes the service uses. */
function fakeModel() {
  const docs = new Map<string, any>();
  const apply = (d: any, update: any) => {
    for (const [k, v] of Object.entries(update.$inc ?? {})) { const day = k.replace('days.', ''); d.days[day] = (d.days[day] ?? 0) + (v as number); }
    for (const [k, v] of Object.entries(update.$set ?? {})) d[k] = v;
    for (const k of Object.keys(update.$unset ?? {})) delete d.days[k.replace('days.', '')];
  };
  const fresh = (userId: string) => ({ userId, dailyGoal: 1, days: {} as Record<string, number>, bestStreak: 0 });
  return {
    docs,
    findOneAndUpdate: jest.fn((f: any, update: any) => {
      const d = docs.get(f.userId) ?? fresh(f.userId);
      docs.set(f.userId, d);
      apply(d, update);
      return { lean: async () => JSON.parse(JSON.stringify(d)) };
    }),
    updateOne: jest.fn(async (f: any, update: any) => {
      const d = docs.get(f.userId) ?? fresh(f.userId);
      docs.set(f.userId, d);
      apply(d, update);
    }),
    findOne: jest.fn((f: any) => ({ lean: async () => (docs.has(f.userId) ? JSON.parse(JSON.stringify(docs.get(f.userId))) : null) })),
  };
}

const at = (iso: string) => new Date(iso);

describe('LearningStreakService', () => {
  it('builds a streak over consecutive days and keeps the best', async () => {
    const m = fakeModel();
    const svc = new LearningStreakService(m as any);
    await svc.record('u1', 'practice', at('2027-01-01T06:00:00Z'));
    await svc.record('u1', 'lesson', at('2027-01-02T06:00:00Z'));
    await svc.record('u1', 'lesson', at('2027-01-02T09:00:00Z'));
    await svc.record('u1', 'practice', at('2027-01-03T06:00:00Z'));
    const { data } = await svc.get('u1', at('2027-01-03T12:00:00Z'));
    expect(data).toMatchObject({ current: 3, best: 3, todayCount: 1, goalMet: true, badges: [3] });
    // A missed day resets the current streak but the best stays.
    const later = await svc.get('u1', at('2027-01-06T12:00:00Z'));
    expect(later.data).toMatchObject({ current: 0, best: 3 });
  });

  it('a learner with no activity gets an empty streak', async () => {
    const svc = new LearningStreakService(fakeModel() as any);
    expect((await svc.get('nobody', at('2027-01-03T12:00:00Z'))).data).toMatchObject({ current: 0, best: 0, dailyGoal: 1, todayCount: 0, atRisk: false });
  });

  it('record never throws and ignores a missing user', async () => {
    const m = fakeModel();
    m.findOneAndUpdate.mockImplementation(() => { throw new Error('db down'); });
    const svc = new LearningStreakService(m as any);
    await expect(svc.record('u1', 'practice')).resolves.toBeUndefined();
    await expect(svc.record(null, 'practice')).resolves.toBeUndefined();
  });

  it('goal is validated and saved', async () => {
    const m = fakeModel();
    const svc = new LearningStreakService(m as any);
    expect((await svc.setGoal('u1', 3, at('2027-01-03T12:00:00Z'))).data.dailyGoal).toBe(3);
    await expect(svc.setGoal('u1', 0)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.setGoal('u1', 'lots')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('old days are dropped but the best streak is kept', async () => {
    const m = fakeModel();
    m.docs.set('u1', { userId: 'u1', dailyGoal: 1, bestStreak: 5, days: { '2026-01-01': 1 } });
    const svc = new LearningStreakService(m as any);
    await svc.record('u1', 'lesson', at('2027-01-03T06:00:00Z'));
    expect(m.docs.get('u1').days['2026-01-01']).toBeUndefined();
    expect(m.docs.get('u1').bestStreak).toBe(5);
  });
});
