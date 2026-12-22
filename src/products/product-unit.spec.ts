import { cleanLearningMeta } from './product-input.util';

describe('cleanLearningMeta: chapter / unit', () => {
  it('leaves unit alone when not sent', () => {
    expect(cleanLearningMeta({}).unit).toBeUndefined();
  });
  it('trims and strips tags', () => {
    expect(cleanLearningMeta({ unit: '  Unit 3: <b>Fractions</b> ' }).unit).toBe('Unit 3: Fractions');
  });
  it('clears with empty string or null', () => {
    expect(cleanLearningMeta({ unit: '' }).unit).toBeNull();
    expect(cleanLearningMeta({ unit: null }).unit).toBeNull();
  });
  it('refuses text over 80 characters and non-text', () => {
    expect(() => cleanLearningMeta({ unit: 'x'.repeat(81) })).toThrow();
    expect(() => cleanLearningMeta({ unit: 5 })).toThrow();
  });
});
