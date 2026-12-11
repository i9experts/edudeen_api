import { BadRequestException } from '@nestjs/common';
import { cleanImageUrls, cleanVideoUrl, readMediaList } from './media-url.util';

const IMG = 'https://res.cloudinary.com/demo/image/upload/v1/a.jpg';
const VID = 'https://res.cloudinary.com/demo/video/upload/v1/clip.mp4';

describe('cleanImageUrls', () => {
  it('accepts uploaded images, trims and de-duplicates', () => {
    expect(cleanImageUrls([IMG, ` ${IMG} `], 4)).toEqual([IMG]);
  });
  it('treats missing as empty', () => {
    expect(cleanImageUrls(undefined, 4)).toEqual([]);
    expect(cleanImageUrls(null, 4)).toEqual([]);
  });
  it('rejects too many', () => {
    const five = [0, 1, 2, 3, 4].map((i) => `https://res.cloudinary.com/demo/image/upload/v1/a${i}.jpg`);
    expect(() => cleanImageUrls(five, 4)).toThrow(BadRequestException);
  });
  it.each([
    'http://res.cloudinary.com/demo/image/upload/v1/a.jpg',
    'https://evil.example.com/image/upload/a.jpg',
    'https://res.cloudinary.com/demo/raw/upload/v1/a.jpg',
    'https://res.cloudinary.com/demo/image/upload/v1/a.svg',
    'https://user:pw@res.cloudinary.com/demo/image/upload/v1/a.jpg',
    'javascript:alert(1)',
    'not a url',
    42,
  ])('rejects %p', (bad) => {
    expect(() => cleanImageUrls([bad as any], 4)).toThrow(BadRequestException);
  });
  it('rejects a non-list', () => {
    expect(() => cleanImageUrls('x', 4)).toThrow(BadRequestException);
  });
});

describe('cleanVideoUrl', () => {
  it('undefined = keep, null/empty = remove', () => {
    expect(cleanVideoUrl(undefined)).toBeUndefined();
    expect(cleanVideoUrl(null)).toBeNull();
    expect(cleanVideoUrl('')).toBeNull();
    expect(cleanVideoUrl({})).toBeNull();
  });
  it('accepts an uploaded video and builds a poster', () => {
    const v = cleanVideoUrl({ url: VID })!;
    expect(v.url).toBe(VID);
    expect(v.posterUrl).toContain('/video/upload/');
    expect(v.posterUrl).toContain('.jpg');
  });
  it('keeps a valid poster', () => {
    expect(cleanVideoUrl({ url: VID, posterUrl: IMG })!.posterUrl).toBe(IMG);
  });
  it.each([
    { url: IMG },
    { url: 'https://evil.example.com/video/upload/x.mp4' },
    { url: 'https://res.cloudinary.com/demo/video/upload/v1/x.exe' },
    { url: VID, posterUrl: 'https://evil.example.com/image/upload/p.jpg' },
  ])('rejects %p', (bad) => {
    expect(() => cleanVideoUrl(bad)).toThrow(BadRequestException);
  });
  it('rejects a non-object', () => {
    expect(() => cleanVideoUrl('abc')).toThrow(BadRequestException);
    expect(() => cleanVideoUrl([VID])).toThrow(BadRequestException);
  });
});

describe('readMediaList', () => {
  it('never throws on legacy data', () => {
    expect(readMediaList(undefined)).toEqual([]);
    expect(readMediaList(['https://x/y.jpg', 5, 'junk'])).toEqual(['https://x/y.jpg']);
  });
});
