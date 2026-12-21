/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/** Open roles at Edudeen (public /careers). Pure helpers: validation of what an admin types. */

export const JOB_TYPES = ['full_time', 'part_time', 'contract', 'internship'] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const CAREER_LIMITS = { title: 100, department: 60, location: 80, description: 8000, requirements: 4000, email: 120, maxOpen: 40 };

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').replace(/[<>]/g, '').trim().slice(0, n) : '');

export function slugifyJob(v: unknown): string {
  return str(v, 120).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

export interface JobFields {
  slug?: string; title?: string; department?: string; location?: string; type?: JobType; remote?: boolean;
  description?: string; requirements?: string; applyEmail?: string; status?: 'open' | 'closed';
}

/** Cleans an admin payload; only the fields that were sent come back (partial updates). Throws 400 on bad values. */
export function normaliseJob(b: Record<string, unknown>): JobFields {
  const out: JobFields = {};
  if (b.title !== undefined) {
    out.title = str(b.title, CAREER_LIMITS.title);
    if (out.title.length < 3) throw new BadRequestException('Give the role a title of at least 3 characters');
  }
  if (b.slug !== undefined) {
    out.slug = slugifyJob(b.slug);
    if (!out.slug) throw new BadRequestException('The web address cannot be empty');
  }
  if (b.department !== undefined) out.department = str(b.department, CAREER_LIMITS.department);
  if (b.location !== undefined) out.location = str(b.location, CAREER_LIMITS.location);
  if (b.type !== undefined) {
    if (!JOB_TYPES.includes(b.type as JobType)) throw new BadRequestException('Job type must be full_time, part_time, contract or internship');
    out.type = b.type as JobType;
  }
  if (b.remote !== undefined) out.remote = b.remote === true;
  if (b.description !== undefined) out.description = str(b.description, CAREER_LIMITS.description);
  if (b.requirements !== undefined) out.requirements = str(b.requirements, CAREER_LIMITS.requirements);
  if (b.applyEmail !== undefined) {
    const e = str(b.applyEmail, CAREER_LIMITS.email).toLowerCase();
    if (e && !EMAIL_RE.test(e)) throw new BadRequestException('Enter a valid e-mail address for applications');
    out.applyEmail = e;
  }
  if (b.status !== undefined) {
    if (b.status !== 'open' && b.status !== 'closed') throw new BadRequestException('Status must be open or closed');
    out.status = b.status;
  }
  return out;
}

/** What an open role still needs before candidates can apply (empty = ready). */
export function openProblems(j: { title?: string; description?: string; applyEmail?: string }, fallbackEmail: string): string[] {
  const p: string[] = [];
  if (!j.title) p.push('Add a title');
  if (!j.description || j.description.length < 80) p.push('Describe the role in at least 80 characters');
  if (!(j.applyEmail || fallbackEmail)) p.push('Add an e-mail address for applications');
  return p;
}
