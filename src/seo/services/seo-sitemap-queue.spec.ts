/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- mock-heavy test */
import { SeoSitemapService } from './seo-sitemap.service';

describe('SeoSitemapService queue', () => {
  afterEach(() => jest.useRealTimers());

  it('gives each daily rebuild its own job id (a kept completed job must not block the next one)', async () => {
    const queue: any = { add: jest.fn().mockResolvedValue({}) };
    const svc = new SeoSitemapService({ repositories: {} } as any, queue);
    jest.useFakeTimers().setSystemTime(new Date('2026-12-10T04:00:00Z'));
    await svc.enqueueRegenerate();
    jest.setSystemTime(new Date('2026-12-11T04:00:00Z'));
    await svc.enqueueRegenerate();
    const [a, b] = queue.add.mock.calls.map((c: any[]) => c[2].jobId);
    expect(a).not.toBe(b);
  });

  it('rebuilds at start-up when the sitemap is more than a day old, not when it is fresh', async () => {
    const OLD = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const run = async (generatedAt: Date | null) => {
      const queue: any = { add: jest.fn().mockResolvedValue({}) };
      const model: any = { findOne: () => ({ sort: () => ({ select: () => ({ lean: () => Promise.resolve(generatedAt ? { generatedAt } : null) }) }) }) };
      await new SeoSitemapService({ repositories: { seoSitemapCacheModel: model } } as any, queue).onApplicationBootstrap();
      return queue.add.mock.calls.length;
    };
    expect(await run(new Date('2026-09-17T04:00:00Z'))).toBe(1);
    expect(await run(null)).toBe(1);
    expect(await run(new Date(Date.now() - 3600_000))).toBe(0);
    process.env.NODE_ENV = OLD;
  });
});
