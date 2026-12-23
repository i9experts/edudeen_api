import { BadRequestException } from '@nestjs/common';
import { cleanCourseInput, cleanResources } from './course.util';

describe('lesson resources', () => {
  it('no list = none; non-list or >5 = 400', () => {
    const refs: { url: string; name: string }[] = [];
    expect(cleanResources(undefined, 'L', refs)).toEqual([]);
    expect(() => cleanResources('x', 'L', refs)).toThrow(BadRequestException);
    const six = Array.from({ length: 6 }, (_, i) => ({ url: `private/a${i}`, name: `f${i}.pdf` }));
    expect(() => cleanResources(six, 'L', refs)).toThrow(BadRequestException);
  });

  it('keeps url + name, drops duplicates, reports every file for the ownership check', () => {
    const refs: { url: string; name: string }[] = [];
    const out = cleanResources([{ url: 'private/a', name: 'Worksheet.pdf' }, { url: 'private/a', name: 'dup.pdf' }, { url: 'private/b' }], 'L', refs);
    expect(out.map(r => r.name)).toEqual(['Worksheet.pdf', 'File']);
    expect(refs.map(r => r.url)).toEqual(['private/a', 'private/b']);
    expect(() => cleanResources([{ name: 'x' }], 'L', refs)).toThrow(BadRequestException);
  });

  it('works on any lesson type through cleanCourseInput', () => {
    const out = cleanCourseInput({
      sections: [{ title: 'S', lessons: [{ title: 'Read', type: 'text', text: 'hello', resources: [{ url: 'private/w', name: 'w.pdf' }] }] }],
    });
    expect(out.sections[0].lessons[0].resources).toHaveLength(1);
    expect(out.fileRefs).toEqual([{ url: 'private/w', name: 'w.pdf' }]);
  });
});
