import { BadRequestException } from '@nestjs/common';
import { fileTypeOfExt, fileTypeOfName, fileTypesClause, parseFileTypes, parseResourceTypes } from './product-file-types.util';
import { cleanLearningMeta } from './product-input.util';

describe('file types', () => {
  it('maps extensions to groups', () => {
    expect(fileTypeOfExt('PDF')).toBe('pdf');
    expect(fileTypeOfExt('.docx')).toBe('word');
    expect(fileTypeOfExt('pptx')).toBe('powerpoint');
    expect(fileTypeOfExt('xlsx')).toBe('excel');
    expect(fileTypeOfExt('png')).toBe('image');
    expect(fileTypeOfExt('zip')).toBe('zip');
    expect(fileTypeOfExt('mp3')).toBe('audio');
    expect(fileTypeOfExt('mp4')).toBe('video');
    expect(fileTypeOfExt('xyz')).toBe('other');
    expect(fileTypeOfExt('')).toBe('other');
  });
  it('maps file names', () => {
    expect(fileTypeOfName('Unit 3.final.DOCX')).toBe('word');
    expect(fileTypeOfName('README')).toBe('other');
  });
  it('parses query lists, ignoring unknown values', () => {
    expect(parseFileTypes('pdf,word,bogus')).toEqual(['pdf', 'word']);
    expect(parseFileTypes(['pdf'] as any)).toEqual([]);
    expect(parseResourceTypes('worksheet, lesson,nope,worksheet')).toEqual(['worksheet', 'lesson']);
  });
  it('builds a clause only when groups are given', () => {
    expect(fileTypesClause([])).toBeNull();
    const c = fileTypesClause(['pdf']) as any;
    expect(c['digital.files.name'].$regex).toBe('\\.(pdf)$');
    expect((fileTypesClause(['pdf', 'other']) as any).$or).toHaveLength(2);
  });
});

describe('resourceType validation', () => {
  it('accepts a known value, clears with null/empty, rejects unknown', () => {
    expect(cleanLearningMeta({ resourceType: 'worksheet' }).resourceType).toBe('worksheet');
    expect(cleanLearningMeta({ resourceType: '' }).resourceType).toBeNull();
    expect(cleanLearningMeta({ resourceType: null }).resourceType).toBeNull();
    expect(cleanLearningMeta({}).resourceType).toBeUndefined();
    expect(() => cleanLearningMeta({ resourceType: 'bogus' })).toThrow(BadRequestException);
  });
});
