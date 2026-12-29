import { BadRequestException } from '@nestjs/common';

/** A school / institute buyer profile. All fields optional except the name; stored as-is on the buyer (User.institute). */
export interface InstituteInfo {
  name: string;
  city: string;
  contactPerson: string;
  ntn: string;
}

const NTN_RE = /^[0-9A-Za-z-]{5,20}$/;

function text(value: unknown, label: string, max: number): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new BadRequestException(`${label} must be text`);
  const v = value.replace(/\s+/g, ' ').trim();
  if (v.length > max) throw new BadRequestException(`${label} can be at most ${max} characters`);
  if (/[<>]/.test(v)) throw new BadRequestException(`${label} cannot contain < or >`);
  return v;
}

/**
 * Validates an institute object from the client.
 * null / empty name with nothing else = clear the profile (returns null).
 */
export function cleanInstitute(input: unknown): InstituteInfo | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Institute details are not valid');
  const raw = input as Record<string, unknown>;
  const name = text(raw.name, 'Institute name', 120);
  const city = text(raw.city, 'City', 60);
  const contactPerson = text(raw.contactPerson, 'Contact person', 80);
  const ntn = text(raw.ntn, 'NTN', 20);
  if (!name && !city && !contactPerson && !ntn) return null;
  if (name.length < 2) throw new BadRequestException('Institute name is required (at least 2 characters)');
  if (ntn && !NTN_RE.test(ntn)) throw new BadRequestException('NTN can have letters, numbers and dashes only (5-20 characters)');
  return { name, city, contactPerson, ntn };
}

/** Invoice "billed to": a smaller piece of the same thing, chosen per order. */
export interface BillToInfo { name: string; ntn: string; city: string }

export function cleanBillTo(input: unknown): BillToInfo | null {
  const inst = cleanInstitute(input);
  if (!inst) return null;
  return { name: inst.name, ntn: inst.ntn, city: inst.city };
}
