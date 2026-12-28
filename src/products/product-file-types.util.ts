import { PRODUCT_LANGUAGES } from '../common/edu-filters.const';

/** Resource types (what the product is) and file-type groups (what the buyer downloads). Pure helpers, no DB. */
export const RESOURCE_TYPES = ['worksheet', 'lesson', 'assessment', 'activity_game', 'unit_plan', 'presentation', 'book_ebook', 'past_paper', 'notes', 'flashcards', 'printable', 'chart_poster', 'certificate', 'planner', 'other'] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

export const FILE_TYPE_GROUPS = ['pdf', 'word', 'powerpoint', 'excel', 'image', 'zip', 'audio', 'video', 'other'] as const;
export type FileTypeGroup = (typeof FILE_TYPE_GROUPS)[number];

const EXT_GROUPS: Record<Exclude<FileTypeGroup, 'other'>, string[]> = {
  pdf: ['pdf'],
  word: ['doc', 'docx', 'rtf', 'odt'],
  powerpoint: ['ppt', 'pptx', 'pps', 'ppsx', 'odp'],
  excel: ['xls', 'xlsx', 'csv', 'ods'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp'],
  zip: ['zip', 'rar', '7z'],
  audio: ['mp3', 'm4a', 'wav', 'ogg', 'aac'],
  video: ['mp4', 'mov', 'webm', 'mkv', 'avi'],
};

/** Group of one file extension (without the dot, any case). Unknown / empty = 'other'. */
export function fileTypeOfExt(ext: string): FileTypeGroup {
  const e = String(ext ?? '').trim().toLowerCase().replace(/^\./, '');
  for (const [g, list] of Object.entries(EXT_GROUPS)) if (list.includes(e)) return g as FileTypeGroup;
  return 'other';
}

/** Group of a file name ("Unit 3.docx" -> word). */
export function fileTypeOfName(name: string): FileTypeGroup {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(name ?? ''));
  return m ? fileTypeOfExt(m[1]) : 'other';
}

/** ?resourceType=a,b -> only known values (unknown ignored, same as other browse filters), max 8, de-duplicated. */
export function parseResourceTypes(raw: unknown): ResourceType[] {
  if (typeof raw !== 'string') return [];
  const out = new Set<ResourceType>();
  for (const s of raw.split(',').map((x) => x.trim())) if ((RESOURCE_TYPES as readonly string[]).includes(s)) out.add(s as ResourceType);
  return [...out];
}

/** ?fileType=a,b -> only known groups. */
export function parseFileTypes(raw: unknown): FileTypeGroup[] {
  if (typeof raw !== 'string') return [];
  const out = new Set<FileTypeGroup>();
  for (const s of raw.split(',').map((x) => x.trim())) if ((FILE_TYPE_GROUPS as readonly string[]).includes(s)) out.add(s as FileTypeGroup);
  return [...out];
}

/** ?language=ur,en -> only known languages (unknown ignored), de-duplicated. */
export function parseLanguages(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const out = new Set<string>();
  for (const s of raw.split(',').map((x) => x.trim())) if ((PRODUCT_LANGUAGES as readonly string[]).includes(s)) out.add(s);
  return [...out];
}

/** ?unit=... -> trimmed text (max 60 chars, control characters removed) or undefined. Matched as an escaped, case-insensitive "contains". */
export function parseUnitFilter(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.replace(/[\u0000-\u001f]/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 60);
  return t || undefined;
}

export function unitClause(unit: string | undefined): Record<string, unknown> | null {
  if (!unit) return null;
  return { unit: { $regex: unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } };
}

/**
 * Mongo clause matching a product whose digital file NAMES have an extension in one of the groups.
 * Reads the existing `digital.files[].name` (no derived field, so old products work and nothing needs a backfill).
 * 'other' = a file whose extension is in no named group (or has none).
 */
export function fileTypesClause(groups: FileTypeGroup[]): Record<string, unknown> | null {
  if (!groups.length) return null;
  const named = Object.values(EXT_GROUPS).flat();
  const parts: Record<string, unknown>[] = [];
  const exts = groups.filter((g) => g !== 'other').flatMap((g) => EXT_GROUPS[g as Exclude<FileTypeGroup, 'other'>]);
  if (exts.length) parts.push({ 'digital.files.name': { $regex: `\\.(${exts.join('|')})$`, $options: 'i' } });
  if (groups.includes('other')) {
    parts.push({ 'digital.files': { $elemMatch: { name: { $not: { $regex: `\\.(${named.join('|')})$`, $options: 'i' } } } } });
  }
  return parts.length === 1 ? parts[0] : { $or: parts };
}

export interface FilterCounts {
  resourceType: Record<string, number>;
  fileType: Record<string, number>;
  language: Record<string, number>;
  /** Number of products the counts were computed from (capped). */
  sampled: number;
}

/** Counts per option from light product rows. A product counts once per file group it has (not once per file). */
export function countFilterOptions(rows: Array<{ resourceType?: string | null; language?: string | null; digital?: { files?: Array<{ name?: string }> } | null }>): FilterCounts {
  const out: FilterCounts = { resourceType: {}, fileType: {}, language: {}, sampled: rows.length };
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  for (const r of rows) {
    if (r.resourceType && (RESOURCE_TYPES as readonly string[]).includes(r.resourceType)) bump(out.resourceType, r.resourceType);
    if (r.language && (PRODUCT_LANGUAGES as readonly string[]).includes(r.language)) bump(out.language, r.language);
    const groups = new Set<string>();
    for (const f of r.digital?.files ?? []) groups.add(fileTypeOfName(f?.name ?? ''));
    for (const g of groups) bump(out.fileType, g);
  }
  return out;
}
