import { Transform } from 'class-transformer';

/** The ONE rule for account e-mails: trimmed + lower-case, so "John@X.com" and "john@x.com" are the same person. */
export const normalizeEmail = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : v);

/** DTO decorator: normalises the e-mail BEFORE validation/use (the global ValidationPipe runs with `transform: true`). */
export const NormalizeEmail = () => Transform(({ value }) => normalizeEmail(value));
