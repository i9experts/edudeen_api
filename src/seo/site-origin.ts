/**
 * The public web address Google should index. The site is served at www.edudeen.com (edudeen.com redirects there),
 * so canonicals, sitemaps, structured data and robots.txt must all use www, or every URL we hand Google is a redirect.
 */
export const SITE_ORIGIN = (
  process.env.SITE_ORIGIN || 'https://www.edudeen.com'
).replace(/\/+$/, '');
