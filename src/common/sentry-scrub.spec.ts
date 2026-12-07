import { keepBreadcrumb, scrubSentryEvent } from './sentry-scrub';

describe('sentry scrubbing', () => {
  it('removes bodies, cookies, headers, query strings and user data but keeps the error itself', () => {
    const out: any = scrubSentryEvent({
      message: 'boom',
      exception: { values: [{ type: 'TypeError', value: 'x is undefined' }] },
      user: { id: '1', email: 'a@b.com', ip_address: '1.2.3.4' },
      request: {
        url: 'https://api.edudeen.com/api/auth/reset-password?token=SECRET',
        method: 'POST',
        data: { password: 'hunter2' },
        cookies: { edu_at: 'JWT' },
        headers: { authorization: 'Bearer JWT' },
        query_string: 'token=SECRET',
      },
    });
    expect(out.message).toBe('boom');
    expect(out.exception.values[0].value).toBe('x is undefined');
    expect(out.request.method).toBe('POST');
    expect(out.request.url).toBe('https://api.edudeen.com/api/auth/reset-password');
    expect(JSON.stringify(out)).not.toMatch(/hunter2|SECRET|JWT|a@b\.com|1\.2\.3\.4/);
    expect(out.user).toBeUndefined();
  });

  it('handles events without a request', () => {
    expect(scrubSentryEvent({ message: 'm' })).toEqual({ message: 'm' });
  });

  it('drops http and console breadcrumbs, keeps the rest', () => {
    expect(keepBreadcrumb({ category: 'http' })).toBeNull();
    expect(keepBreadcrumb({ category: 'console' })).toBeNull();
    expect(keepBreadcrumb({ category: 'navigation' })).toEqual({ category: 'navigation' });
  });
});
