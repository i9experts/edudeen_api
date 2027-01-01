/* eslint-disable prettier/prettier */
// Pure rules for the learning streak (no Nest/Mongo) so they are easy to unit-test.

/** Streak days follow Pakistan time (UTC+5): a late-night lesson counts for the learner's own day. */
export const DAY_OFFSET_MIN = 5 * 60;
export const DAILY_GOAL_MIN = 1;
export const DAILY_GOAL_MAX = 10;
export const DAILY_GOAL_DEFAULT = 1;
export const STREAK_MILESTONES = [3, 7, 14, 30, 60, 100, 365];
/** Activity older than this is dropped from the stored map. */
export const KEEP_DAYS = 120;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 'YYYY-MM-DD' of the learner's local day. */
export function dayKey(d: Date, offsetMin = DAY_OFFSET_MIN): string {
  return new Date(d.getTime() + offsetMin * 60_000).toISOString().slice(0, 10);
}

/** The day key `n` days before (or after, when negative) the given key. */
export function shiftDay(key: string, n: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);
}

export function cleanGoal(raw: unknown): number | null {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < DAILY_GOAL_MIN || n > DAILY_GOAL_MAX) return null;
  return n;
}

/**
 * Consecutive active days ending today. A day with no activity yet today does not break the streak
 * (the learner still has until midnight), so it counts back from yesterday in that case.
 */
export function currentStreak(days: Record<string, number> | null | undefined, today: string): number {
  const d = days ?? {};
  let cursor = (d[today] ?? 0) > 0 ? today : shiftDay(today, 1);
  let n = 0;
  while ((d[cursor] ?? 0) > 0) {
    n++;
    cursor = shiftDay(cursor, 1);
  }
  return n;
}

/** Longest run of consecutive active days in the stored window. */
export function longestStreak(days: Record<string, number> | null | undefined): number {
  const keys = Object.keys(days ?? {}).filter(k => (days![k] ?? 0) > 0).sort();
  let best = 0, run = 0, prev: string | null = null;
  for (const k of keys) {
    run = prev && shiftDay(k, 1) === prev ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return best;
}

export function milestonesReached(best: number): number[] {
  return STREAK_MILESTONES.filter(m => best >= m);
}

export function nextMilestone(current: number): number | null {
  return STREAK_MILESTONES.find(m => m > current) ?? null;
}

export interface WeekDay { day: string; count: number; goalMet: boolean }

/** Last 7 days, oldest first, ending today. */
export function weekView(days: Record<string, number> | null | undefined, today: string, goal: number): WeekDay[] {
  const d = days ?? {};
  return Array.from({ length: 7 }, (_, i) => {
    const day = shiftDay(today, 6 - i);
    const count = d[day] ?? 0;
    return { day, count, goalMet: count >= goal };
  });
}

/** Keys of the stored map that are past the keep window. */
export function staleDayKeys(days: Record<string, number> | null | undefined, today: string): string[] {
  const oldest = shiftDay(today, KEEP_DAYS);
  return Object.keys(days ?? {}).filter(k => k < oldest);
}

export interface StreakSummary {
  current: number;
  best: number;
  dailyGoal: number;
  todayCount: number;
  goalMet: boolean;
  activeToday: boolean;
  /** A streak is running but nothing is done yet today. */
  atRisk: boolean;
  nextMilestone: number | null;
  badges: number[];
  week: WeekDay[];
}

export function summarize(days: Record<string, number> | null | undefined, goal: number, storedBest: number, today: string): StreakSummary {
  const current = currentStreak(days, today);
  const best = Math.max(storedBest, current, longestStreak(days));
  const todayCount = (days ?? {})[today] ?? 0;
  return {
    current, best, dailyGoal: goal, todayCount,
    goalMet: todayCount >= goal,
    activeToday: todayCount > 0,
    atRisk: current > 0 && todayCount === 0,
    nextMilestone: nextMilestone(current),
    badges: milestonesReached(best),
    week: weekView(days, today, goal),
  };
}
