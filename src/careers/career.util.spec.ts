import { normaliseJob, openProblems, slugifyJob } from './career.util';
import { normaliseGuide, publishProblems } from '../guides/guide.util';

describe('career util', () => {
  it('slugifies titles', () => expect(slugifyJob('Senior Teacher & Trainer!')).toBe('senior-teacher-and-trainer'));
  it('rejects bad type, short title, bad e-mail, bad status', () => {
    expect(() => normaliseJob({ title: 'ab' })).toThrow();
    expect(() => normaliseJob({ type: 'forever' })).toThrow();
    expect(() => normaliseJob({ applyEmail: 'nope' })).toThrow();
    expect(() => normaliseJob({ status: 'x' })).toThrow();
  });
  it('strips tags and keeps only sent fields', () => {
    const r = normaliseJob({ title: 'Content <b>Editor</b>', applyEmail: 'HR@Edudeen.com' });
    expect(r.title).toBe('Content bEditor/b');
    expect(r.applyEmail).toBe('hr@edudeen.com');
    expect(r.location).toBeUndefined();
  });
  it('open needs description', () => {
    expect(openProblems({ title: 'x', description: 'short' }, 'a@b.co').length).toBe(1);
    expect(openProblems({ title: 'x', description: 'd'.repeat(90) }, 'a@b.co')).toEqual([]);
  });
});

describe('blog post rules', () => {
  it('cover image must be a Cloudinary https url', () => {
    expect(() => normaliseGuide({ coverImage: 'http://evil.com/a.jpg' } as any)).toThrow();
    expect(normaliseGuide({ coverImage: '' } as any).coverImage).toBe('');
  });
  it('post publish needs excerpt, section, 150 words', () => {
    expect(publishProblems({ kind: 'post', slug: 's', title: 't' }).length).toBeGreaterThan(0);
    const words = Array(160).fill('word').join(' ');
    expect(publishProblems({ kind: 'post', slug: 's', title: 'Title', excerpt: 'e'.repeat(50), sections: [{ heading: 'H', body: words }] as any })).toEqual([]);
  });
});
