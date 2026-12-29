import { BadRequestException } from '@nestjs/common';
import { cleanBillTo, cleanInstitute } from './institute.util';

describe('cleanInstitute', () => {
  it('returns null for null / empty input (clears the profile)', () => {
    expect(cleanInstitute(null)).toBeNull();
    expect(cleanInstitute(undefined)).toBeNull();
    expect(cleanInstitute({ name: '', city: '', contactPerson: '', ntn: '' })).toBeNull();
  });

  it('trims, collapses spaces and keeps the four fields', () => {
    expect(cleanInstitute({ name: '  Noor   Academy ', city: ' Lahore ', contactPerson: 'Ms Aisha', ntn: '1234567-8' }))
      .toEqual({ name: 'Noor Academy', city: 'Lahore', contactPerson: 'Ms Aisha', ntn: '1234567-8' });
  });

  it('needs a real name once anything is given', () => {
    expect(() => cleanInstitute({ name: '', city: 'Lahore' })).toThrow(BadRequestException);
    expect(() => cleanInstitute({ name: 'A' })).toThrow(BadRequestException);
  });

  it('rejects tags, bad NTN, wrong types and too long text', () => {
    expect(() => cleanInstitute({ name: '<b>School</b>' })).toThrow(BadRequestException);
    expect(() => cleanInstitute({ name: 'School', ntn: 'ab' })).toThrow(BadRequestException);
    expect(() => cleanInstitute({ name: 'School', ntn: '12 34 56' })).toThrow(BadRequestException);
    expect(() => cleanInstitute({ name: 123 })).toThrow(BadRequestException);
    expect(() => cleanInstitute([])).toThrow(BadRequestException);
    expect(() => cleanInstitute({ name: 'x'.repeat(121) })).toThrow(BadRequestException);
  });
});

describe('cleanBillTo', () => {
  it('keeps name, ntn and city only', () => {
    expect(cleanBillTo({ name: 'Noor Academy', ntn: '1234567', city: 'Lahore', contactPerson: 'X' }))
      .toEqual({ name: 'Noor Academy', ntn: '1234567', city: 'Lahore' });
    expect(cleanBillTo(null)).toBeNull();
  });
});
