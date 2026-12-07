import { Body, Controller, INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import request from 'supertest';
import { cspReportBodyParser } from './csp-report.parser';

@Controller()
class EchoController {
  @Post('echo') echo(@Body() body: any) { return { got: body }; }
  @Post('api/analytics/csp-report') csp(@Body() body: any) { return { got: body }; }
}

/** Boots a real Nest app the way main.ts does (rawBody: true, parser mounted with app.use BEFORE init). */
async function boot(mount: (app: INestApplication) => void): Promise<INestApplication> {
  const mod = await Test.createTestingModule({ controllers: [EchoController] }).compile();
  const app = mod.createNestApplication({ rawBody: true });
  mount(app);
  await app.init();
  return app;
}

describe('csp-report body parser must not break the global JSON parser', () => {
  it('a normal JSON body still reaches controllers (the production incident: every JSON body arrived empty)', async () => {
    const app = await boot((a) => a.use('/api/analytics/csp-report', cspReportBodyParser()));
    const res = await request(app.getHttpServer()).post('/echo').send({ email: 'a@b.com', password: 'x', role: 'user' });
    expect(res.body.got).toEqual({ email: 'a@b.com', password: 'x', role: 'user' });
    await app.close();
  });

  it('CSP reports (application/csp-report and application/reports+json) are parsed on their own route', async () => {
    const app = await boot((a) => a.use('/api/analytics/csp-report', cspReportBodyParser()));
    const a1 = await request(app.getHttpServer()).post('/api/analytics/csp-report').set('Content-Type', 'application/csp-report').send(JSON.stringify({ 'csp-report': { 'blocked-uri': 'x' } }));
    expect(a1.body.got).toEqual({ 'csp-report': { 'blocked-uri': 'x' } });
    const a2 = await request(app.getHttpServer()).post('/api/analytics/csp-report').set('Content-Type', 'application/reports+json').send(JSON.stringify([{ body: { blockedURL: 'y' } }]));
    expect(a2.body.got).toEqual([{ body: { blockedURL: 'y' } }]);
    // plain application/json on that route is parsed by Nest's own parser
    const a3 = await request(app.getHttpServer()).post('/api/analytics/csp-report').send({ ok: 1 });
    expect(a3.body.got).toEqual({ ok: 1 });
    await app.close();
  });

  it('the mounted layer is NOT named jsonParser (that name makes Nest skip its global parser)', () => {
    expect(cspReportBodyParser().name).not.toBe('jsonParser');
    expect(json().name).toBe('jsonParser'); // documents WHY: express.json() itself has the forbidden name
  });

  it('REGRESSION PROOF: mounting express.json() directly really does break every JSON body', async () => {
    const app = await boot((a) => a.use('/api/analytics/csp-report', json({ type: ['application/csp-report'], limit: '16kb' })));
    const res = await request(app.getHttpServer()).post('/echo').send({ email: 'a@b.com' });
    expect(res.body.got).toBeUndefined(); // body lost: this is the bug the wrapper prevents
    await app.close();
  });
});
