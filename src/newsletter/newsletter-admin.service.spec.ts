/* eslint-disable prettier/prettier */
import { NewsletterAdminService } from './newsletter-admin.service';

function chain(rows: any[]) {
  const c: any = { sort: () => c, skip: () => c, limit: () => c, lean: async () => rows };
  return c;
}

function make(rows: any[], logged = true) {
  const model: any = {
    find: jest.fn(() => chain(rows)),
    countDocuments: jest.fn(async () => rows.length),
    distinct: jest.fn(async () => ['footer', 'home']),
  };
  const activityLog: any = { logExport: jest.fn(async () => logged) };
  return { svc: new NewsletterAdminService(model, activityLog), model, activityLog };
}

describe('NewsletterAdminService', () => {
  it('builds filters from status / source / search / dates', () => {
    const { svc } = make([]);
    expect(svc.buildFilter({ status: 'active' })).toEqual({ isActive: true });
    expect(svc.buildFilter({ status: 'unsubscribed' })).toEqual({ isActive: false });
    expect(svc.buildFilter({ status: 'weird' })).toEqual({});
    const f = svc.buildFilter({ source: 'footer', search: 'a.b@x.com', from: '2026-01-01', to: '2026-01-31' });
    expect(f.source).toBe('footer');
    expect(f.email.$regex).toBe('a\\.b@x\\.com'); // regex characters are escaped
    expect(f.createdAt.$gte).toBeInstanceOf(Date);
    expect(f.createdAt.$lte.getHours()).toBe(23);
  });

  it('lists rows without the unsubscribe token and with stats', async () => {
    const { svc } = make([{ _id: 'a1', email: 'x@y.com', isActive: true, source: 'home', createdAt: new Date('2026-01-01') }]);
    const r = await svc.list({ page: '1', limit: '25' });
    expect(r.data.items[0]).toEqual(expect.objectContaining({ id: 'a1', email: 'x@y.com', isActive: true, source: 'home' }));
    expect(JSON.stringify(r)).not.toContain('unsubscribeToken');
    expect(r.data.stats.total).toBe(2); // 1 active + 1 unsubscribed (mock count)
    expect(r.data.sources).toEqual(['footer', 'home']);
  });

  it('exports CSV (formula-safe) and audits it first', async () => {
    const { svc, activityLog } = make([{ email: '=cmd@evil.com', isActive: false, source: 'footer', createdAt: new Date('2026-01-01') }]);
    const csv = await svc.exportCsv({}, { id: 'adm1', name: 'Admin' });
    expect(csv).toContain("'=cmd@evil.com");
    expect(csv).toContain('unsubscribed');
    expect(activityLog.logExport).toHaveBeenCalledWith(expect.objectContaining({ kind: 'newsletter subscribers', rowCount: 1 }));
  });

  it('refuses the export when the audit entry cannot be written', async () => {
    const { svc } = make([{ email: 'a@b.com', isActive: true }], false);
    await expect(svc.exportCsv({})).rejects.toThrow(/audit/);
  });
});
