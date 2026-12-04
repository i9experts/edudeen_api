import { BadRequestException } from '@nestjs/common';
import { UnhandledExceptionFilter } from './unhandled-exception.filter';

const hostFor = (user: unknown) => {
  const out: { status?: number; body?: any } = {};
  const res = {
    headersSent: false,
    status: (n: number) => ({
      json: (b: unknown) => {
        out.status = n;
        out.body = b;
      },
    }),
  };
  const host: any = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({ method: 'GET', originalUrl: '/api/x?y=1', user }),
      getResponse: () => res,
    }),
  };
  return { host, out };
};

describe('UnhandledExceptionFilter', () => {
  const filter = new UnhandledExceptionFilter({} as any);
  beforeEach(() =>
    jest
      .spyOn((filter as any).logger, 'error')
      .mockImplementation(() => undefined),
  );

  it('shows the error message to admin accounts, with an id', () => {
    const { host, out } = hostFor({ role: 'admin' });
    filter.catch(new TypeError('x.find is not a function'), host);
    expect(out.status).toBe(500);
    expect(out.body.detail).toBe('TypeError: x.find is not a function');
    expect(out.body.errorId).toMatch(/^[a-f0-9]{8}$/);
  });

  it('keeps the generic message for buyers, sellers and anonymous requests', () => {
    for (const user of [undefined, { role: 'user' }, { role: 'seller' }]) {
      const { host, out } = hostFor(user);
      filter.catch(new Error('secret internals'), host);
      expect(out.body).toEqual({
        statusCode: 500,
        message: 'Internal server error',
        errorId: expect.any(String),
      });
    }
  });

  it('leaves HTTP exceptions to Nest', () => {
    const spy = jest
      .spyOn(Object.getPrototypeOf(UnhandledExceptionFilter.prototype), 'catch')
      .mockImplementation(() => undefined);
    const { host } = hostFor({ role: 'admin' });
    filter.catch(new BadRequestException('nope'), host);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
