/** What may leave the server in an error report: stack + message + route only. Request bodies, cookies, headers (Authorization),
 *  query strings (reset/download tokens) and user data are removed. Pure, so it is tested. */
export function scrubSentryEvent<T extends Record<string, any>>(event: T): T {
  const e: any = event;
  if (e.request) {
    delete e.request.data;
    delete e.request.cookies;
    delete e.request.headers;
    delete e.request.query_string;
    if (typeof e.request.url === 'string') e.request.url = e.request.url.split('?')[0];
  }
  delete e.user;
  return e;
}

/** HTTP / console breadcrumbs carry URLs of payment and storage providers and arbitrary log text: drop them. */
export function keepBreadcrumb<T extends { category?: string }>(b: T): T | null {
  return b?.category === 'http' || b?.category === 'console' ? null : b;
}
