import { json } from 'express';

/**
 * Body parser for browser CSP violation reports (they arrive as `application/csp-report` or `application/reports+json`,
 * which Nest's own JSON parser ignores).
 *
 * THE FUNCTION NAME MATTERS. Nest registers its global JSON parser only when no middleware layer is named `jsonParser`
 * (express's `json()` returns a function with exactly that name). Mounting `json()` directly with `app.use(...)` made Nest
 * skip its own parser, so EVERY JSON request body in the whole API (login, register, checkout...) arrived empty. This
 * wrapper has a different name, so Nest still installs the global one. Covered by csp-report.parser.spec.ts.
 */
export function cspReportBodyParser() {
  const parse = json({ type: ['application/csp-report', 'application/reports+json'], limit: '16kb' });
  return function cspReportBodyParser(req: any, res: any, next: any) {
    return parse(req, res, next);
  };
}
