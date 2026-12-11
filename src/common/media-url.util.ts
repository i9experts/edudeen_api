import { BadRequestException } from '@nestjs/common';
import { posterFromVideoUrl } from '../products/product-video.util';

/** Hosts Edudeen uploads are served from (Cloudinary + optional PUBLIC_ASSET_HOSTS, comma list). */
export function allowedAssetHosts(): string[] {
  const extra = (process.env.PUBLIC_ASSET_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return ['res.cloudinary.com', ...extra];
}

const IMAGE_EXT = /\.(jpe?g|png|webp|heic|avif)$/i;
const VIDEO_EXT = /\.(mp4|mov|webm)$/i;

function parseAssetUrl(v: unknown, kind: 'image' | 'video', message: string): URL {
  if (typeof v !== 'string' || v.length > 1000) throw new BadRequestException(message);
  let u: URL;
  try { u = new URL(v.trim()); } catch { throw new BadRequestException(message); }
  const ok =
    u.protocol === 'https:' && !u.username && !u.password &&
    allowedAssetHosts().includes(u.hostname.toLowerCase()) &&
    u.pathname.includes(`/${kind}/upload/`) &&
    (kind === 'image' ? IMAGE_EXT : VIDEO_EXT).test(u.pathname);
  if (!ok) throw new BadRequestException(message);
  return u;
}

/** Uploaded image links only (https, our asset host, /image/upload/, image extension). Deduped, max `max`. */
export function cleanImageUrls(raw: unknown, max: number, what = 'photos'): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException(`${what} must be a list`);
  if (raw.length > max) throw new BadRequestException(`You can add up to ${max} ${what}`);
  const out: string[] = [];
  for (const v of raw) {
    const url = parseAssetUrl(v, 'image', `Each of the ${what} must be an image uploaded through Edudeen (JPG, PNG or WebP)`).toString();
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

export interface ReviewVideo { url: string; posterUrl: string | null }

/**
 * One uploaded video link (+ optional poster). undefined = not sent (keep stored value);
 * null / '' / object without url = remove it.
 */
export function cleanVideoUrl(raw: unknown): ReviewVideo | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('Video must be an object');
  const v = raw as Record<string, unknown>;
  if (v.url === undefined || v.url === null || v.url === '') return null;
  const url = parseAssetUrl(v.url, 'video', 'The video must be an MP4, MOV or WebM uploaded through Edudeen').toString();
  let posterUrl: string | null = null;
  if (typeof v.posterUrl === 'string' && v.posterUrl) {
    const p = new URL(parseAssetPoster(v.posterUrl));
    posterUrl = p.toString();
  } else {
    posterUrl = posterFromVideoUrl(url);
  }
  return { url, posterUrl };
}

function parseAssetPoster(v: string): string {
  let u: URL;
  try { u = new URL(v.trim()); } catch { throw new BadRequestException('Invalid video poster'); }
  const ok = v.length <= 1000 && u.protocol === 'https:' && !u.username && !u.password &&
    allowedAssetHosts().includes(u.hostname.toLowerCase()) &&
    (u.pathname.includes('/image/upload/') || u.pathname.includes('/video/upload/'));
  if (!ok) throw new BadRequestException('Invalid video poster');
  return u.toString();
}

/** Read-side tolerance: never throws, keeps only well-formed http(s) strings (legacy data may hold anything). */
export function readMediaList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && /^https?:\/\//i.test(x)) : [];
}
