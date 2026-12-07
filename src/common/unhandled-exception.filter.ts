import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { randomBytes } from 'crypto';

/**
 * Unexpected (non-HTTP) errors: logged once with a short error id and the stack, so a "500 Internal server error"
 * can be traced in the deploy logs. Signed-in admin accounts (internal staff) also get the error message and id in
 * the response, so a broken admin page can be diagnosed from the browser's Network tab. Everyone else keeps the
 * generic message. HttpExceptions (4xx and deliberate 5xx) are passed to Nest's default handling unchanged.
 */
@Catch()
export class UnhandledExceptionFilter
  extends BaseExceptionFilter
  implements ExceptionFilter
{
  private readonly logger = new Logger('Unhandled');

  catch(exception: unknown, host: ArgumentsHost) {
    if (exception instanceof HttpException || host.getType() !== 'http')
      return super.catch(exception, host);
    const http = host.switchToHttp();
    const req = http.getRequest<{
      method?: string;
      originalUrl?: string;
      url?: string;
      user?: { role?: string | null };
    }>();
    const res = http.getResponse<{
      headersSent?: boolean;
      status: (n: number) => { json: (b: unknown) => void };
    }>();
    const errorId = randomBytes(4).toString('hex');
    const err = exception as {
      message?: string;
      stack?: string;
      name?: string;
    };
    const path = (req.originalUrl ?? req.url ?? '').split('?')[0];
    this.logger.error(
      `[${errorId}] ${req.method} ${path}: ${err?.name ?? 'Error'}: ${err?.message ?? String(exception)}`,
      err?.stack,
    );
    // Optional error tracking (only when SENTRY_DSN is set; see initSentry in main.ts, which strips request data).
    try {
      (globalThis as { __edudeenSentry?: { captureException?: (e: unknown, c?: unknown) => void } }).__edudeenSentry
        ?.captureException?.(exception, { tags: { errorId, route: `${req.method} ${path}` } });
    } catch {
      // error tracking must never affect the response
    }
    if (res.headersSent) return;
    res.status(500).json({
      statusCode: 500,
      message: 'Internal server error',
      errorId,
      ...(req.user?.role === 'admin'
        ? {
            detail: `${err?.name ?? 'Error'}: ${String(err?.message ?? exception).slice(0, 500)}`,
          }
        : {}),
    });
  }
}
