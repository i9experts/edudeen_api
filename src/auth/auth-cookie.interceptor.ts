import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { HEADER_REMEMBER, isCookieMode, setSessionCookies } from './cookie-auth.util';

/**
 * Only for requests that sent `X-Auth-Mode: cookie` (the web app): when a response carries a fresh session
 * (`data.token` or `token` = { accessToken, refreshToken }) the tokens go into HttpOnly cookies and are REMOVED from the
 * JSON body, so page JavaScript never sees them. Every other client gets the response untouched.
 */
@Injectable()
export class AuthCookieInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest();
    if (!isCookieMode(req)) return next.handle();
    const res = http.getResponse();
    const remember = String(req.headers?.[HEADER_REMEMBER] ?? '1') !== '0';

    const strip = (holder: any): boolean => {
      const t = holder?.token;
      if (!t || typeof t.accessToken !== 'string' || typeof t.refreshToken !== 'string') return false;
      setSessionCookies(res, { accessToken: t.accessToken, refreshToken: t.refreshToken }, remember);
      holder.token = { accessToken: null, refreshToken: null };
      holder.sessionMode = 'cookie';
      return true;
    };

    return next.handle().pipe(
      map((body) => {
        if (!body || typeof body !== 'object') return body;
        // Clone the layers we change so cached/shared objects in services are never mutated.
        const copy: any = { ...body };
        if (copy.data && typeof copy.data === 'object') {
          const data = { ...copy.data };
          if (strip(data)) return { ...copy, data };
        }
        return strip(copy) ? copy : body;
      }),
    );
  }
}
