import { BadRequestException } from '@nestjs/common';
import { ImageSearchBudgetService, budgetMonthKey, isOverBudget } from './image-search-budget.service';

function make(opts: { spentUsd: number; limit?: number; autoOff?: boolean; alreadyTripped?: boolean; owners?: string[] }) {
  const month = budgetMonthKey();
  const calls = { updates: [] as any[], claims: [] as any[], mails: [] as string[], alerts: [] as any[], invalidated: 0 };
  const cfg = { aiConfig: { imageSearchBudget: { monthlyLimitUsd: opts.limit, autoOff: opts.autoOff, autoOffMonth: opts.alreadyTripped ? month : undefined } } };
  const db: any = { repositories: {
    platformConfigModel: {
      findOne: () => ({ select: () => ({ lean: async () => cfg }) }),
      // trip(): the conditional write is the claim; it returns null when the month was already tripped
      findOneAndUpdate: async (filter: any, update: any) => {
        if (filter && filter['aiConfig.imageSearchBudget.autoOffMonth']) { calls.claims.push(update); return opts.alreadyTripped ? null : { _id: 'cfg' }; }
        calls.updates.push(update); return { _id: 'cfg' };
      },
    },
    aiGenerationModel: { aggregate: async () => [{ usd: opts.spentUsd, searches: 7 }] },
    adminModel: { find: () => ({ select: () => ({ lean: async () => (opts.owners ?? ['owner@x.test']).map((email) => ({ email })) }) }) },
  } };
  const flags: any = { invalidate: () => { calls.invalidated++; }, isEnabled: async () => true };
  const activity: any = { log: async (e: any) => { calls.alerts.push(e); } };
  const email: any = { sendMail: async (to: string) => { calls.mails.push(to); } };
  return { svc: new ImageSearchBudgetService(db, flags, activity, email), calls };
}

describe('isOverBudget', () => {
  it('trips at the limit, not before; autoOff false never trips', () => {
    expect(isOverBudget(1.99, { monthlyLimitUsd: 2, autoOff: true })).toBe(false);
    expect(isOverBudget(2, { monthlyLimitUsd: 2, autoOff: true })).toBe(true);
    expect(isOverBudget(50, { monthlyLimitUsd: 2, autoOff: false })).toBe(false);
  });
});

describe('ImageSearchBudgetService', () => {
  it('defaults to a $2 monthly limit with auto-off on', async () => {
    const { svc } = make({ spentUsd: 0 });
    const s = await svc.settings();
    expect(s.monthlyLimitUsd).toBe(2);
    expect(s.autoOff).toBe(true);
  });

  it('under the limit: nothing is switched off and nobody is e-mailed', async () => {
    const { svc, calls } = make({ spentUsd: 1.2 });
    await svc.afterCall();
    expect(calls.claims).toHaveLength(0);
    expect(calls.mails).toHaveLength(0);
    expect(await svc.isOver()).toBe(false);
  });

  it('at the limit: switches ONLY image_search off, logs a security-style alert and e-mails the owner', async () => {
    const { svc, calls } = make({ spentUsd: 2.0004 });
    await svc.afterCall();
    expect(calls.claims).toHaveLength(1);
    const set = calls.claims[0].$set;
    expect(set['aiConfig.featureFlags.image_search']).toBe(false);
    expect(Object.keys(set).some((k) => k.endsWith('featureFlags.__all'))).toBe(false);
    expect(calls.alerts[0]).toMatchObject({ action: 'image_search_budget_reached', isSecurityAlert: true });
    expect(calls.mails).toEqual(['owner@x.test']);
    expect(await svc.isOver()).toBe(true);
  });

  it('alerts once per month: a second call after the guard tripped sends nothing more', async () => {
    const { svc, calls } = make({ spentUsd: 3, alreadyTripped: true });
    await svc.afterCall();
    expect(calls.alerts).toHaveLength(0);
    expect(calls.mails).toHaveLength(0);
  });

  it('refuses to turn the feature on while the limit is still reached, accepts it once the limit is raised', async () => {
    const { svc, calls } = make({ spentUsd: 2.5 });
    await expect(svc.update({ enable: true })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.assertCanEnable()).rejects.toBeInstanceOf(BadRequestException);
    await svc.update({ monthlyLimitUsd: 5, enable: true });
    const u = calls.updates.at(-1);
    expect(u.$set['aiConfig.featureFlags.image_search']).toBe(true);
    expect(u.$set['aiConfig.imageSearchBudget.monthlyLimitUsd']).toBe(5);
    expect(u.$unset).toBeDefined(); // lets the guard trip again at the new limit
  });

  it('with auto-off disabled the admin may turn it on regardless of spend', async () => {
    const { svc, calls } = make({ spentUsd: 9, autoOff: false });
    await svc.update({ enable: true });
    expect(calls.updates.at(-1).$set['aiConfig.featureFlags.image_search']).toBe(true);
  });

  it('status reports spend, searches, percent and whether the limit is reached', async () => {
    const { svc } = make({ spentUsd: 1, limit: 2 });
    const st = await svc.status();
    expect(st).toMatchObject({ spentUsd: 1, searches: 7, limitUsd: 2, percent: 50, reached: false, enabled: true });
  });
});
