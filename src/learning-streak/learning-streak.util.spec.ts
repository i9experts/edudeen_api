/* eslint-disable prettier/prettier */
import { cleanGoal, currentStreak, dayKey, longestStreak, milestonesReached, nextMilestone, shiftDay, staleDayKeys, summarize, weekView } from './learning-streak.util';

describe('learning streak rules', () => {
  it('uses Pakistan time for the day', () => {
    expect(dayKey(new Date('2027-01-01T19:30:00Z'))).toBe('2027-01-02'); // 00:30 on the 2nd in Karachi
    expect(dayKey(new Date('2027-01-01T18:59:00Z'))).toBe('2027-01-01');
  });

  it('shifts days across month and year ends', () => {
    expect(shiftDay('2027-01-01', 1)).toBe('2026-12-31');
    expect(shiftDay('2027-03-01', 1)).toBe('2027-02-28');
    expect(shiftDay('2027-01-01', -1)).toBe('2027-01-02');
  });

  it('counts consecutive days ending today', () => {
    expect(currentStreak({ '2027-01-03': 1, '2027-01-02': 2, '2027-01-01': 1 }, '2027-01-03')).toBe(3);
  });

  it('keeps the streak alive until midnight when nothing is done yet today', () => {
    const days = { '2027-01-02': 1, '2027-01-01': 1 };
    expect(currentStreak(days, '2027-01-03')).toBe(2);
    expect(currentStreak(days, '2027-01-04')).toBe(0); // a whole day missed
  });

  it('a gap ends the run', () => {
    expect(currentStreak({ '2027-01-03': 1, '2027-01-01': 1 }, '2027-01-03')).toBe(1);
    expect(currentStreak({}, '2027-01-03')).toBe(0);
    expect(currentStreak(null, '2027-01-03')).toBe(0);
  });

  it('finds the longest run', () => {
    expect(longestStreak({ '2027-01-01': 1, '2027-01-02': 1, '2027-01-03': 1, '2027-01-10': 1, '2027-01-11': 1 })).toBe(3);
    expect(longestStreak({ '2027-01-01': 0 })).toBe(0);
  });

  it('milestones', () => {
    expect(milestonesReached(8)).toEqual([3, 7]);
    expect(nextMilestone(7)).toBe(14);
    expect(nextMilestone(400)).toBeNull();
  });

  it('week view has 7 days ending today with goal flags', () => {
    const w = weekView({ '2027-01-03': 3, '2027-01-02': 1 }, '2027-01-03', 2);
    expect(w).toHaveLength(7);
    expect(w[6]).toEqual({ day: '2027-01-03', count: 3, goalMet: true });
    expect(w[5]).toEqual({ day: '2027-01-02', count: 1, goalMet: false });
    expect(w[0].day).toBe('2026-12-28');
  });

  it('goal must be a whole number 1 to 10', () => {
    expect(cleanGoal(3)).toBe(3);
    expect(cleanGoal('5')).toBe(5);
    for (const bad of [0, 11, 2.5, '', 'x', null, undefined, NaN]) expect(cleanGoal(bad)).toBeNull();
  });

  it('drops days older than the keep window', () => {
    expect(staleDayKeys({ '2026-01-01': 1, '2027-01-01': 1 }, '2027-01-02')).toEqual(['2026-01-01']);
  });

  it('summary: at risk, goal met, best kept after old days were dropped', () => {
    const s = summarize({ '2027-01-02': 1 }, 2, 9, '2027-01-03');
    expect(s).toMatchObject({ current: 1, best: 9, atRisk: true, activeToday: false, goalMet: false, nextMilestone: 3, badges: [3, 7] });
    const t = summarize({ '2027-01-03': 2, '2027-01-02': 1 }, 2, 0, '2027-01-03');
    expect(t).toMatchObject({ current: 2, best: 2, goalMet: true, atRisk: false });
  });
});
