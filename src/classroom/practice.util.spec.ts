/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { cleanPractice, gradeAnswer, normalizeShort, publicPractice, publicPracticeSummary, quizToPractice, scorePractice, PracticeQuestion } from './practice.util';

const mcq = (over: any = {}) => ({ type: 'mcq', prompt: 'Capital of Pakistan?', choices: ['Lahore', 'Islamabad', 'Karachi'], answerIndex: 1, ...over });
const short = (over: any = {}) => ({ type: 'short', prompt: 'Largest planet?', acceptedAnswers: ['Jupiter'], ...over });

describe('cleanPractice', () => {
  it('passes undefined through and clears on null / empty', () => {
    expect(cleanPractice(undefined)).toBeUndefined();
    expect(cleanPractice(null)).toBeNull();
    expect(cleanPractice({ questions: [] })).toBeNull();
  });

  it('keeps valid ids, generates missing ones, default preview 3', () => {
    const id = 'a'.repeat(24);
    const out = cleanPractice({ questions: [mcq({ _id: id }), short()] })!;
    expect(out.previewCount).toBe(3);
    expect(out.questions[0]._id).toBe(id);
    expect(out.questions[1]._id).toMatch(/^[a-f0-9]{24}$/);
  });

  it('strips html tags from prompts', () => {
    const out = cleanPractice({ questions: [mcq({ prompt: 'What <b>is</b> <script>x</script>2+2?' })] })!;
    expect(out.questions[0].prompt).not.toMatch(/[<>]/);
  });

  it.each([
    ['too many questions', { questions: Array.from({ length: 31 }, () => short()) }],
    ['bad preview', { questions: [short()], previewCount: 6 }],
    ['fractional preview', { questions: [short()], previewCount: 1.5 }],
    ['unknown type', { questions: [{ ...short(), type: 'essay' }] }],
    ['empty prompt', { questions: [short({ prompt: '  ' })] }],
    ['long prompt', { questions: [short({ prompt: 'x'.repeat(601) })] }],
    ['one choice', { questions: [mcq({ choices: ['A'] })] }],
    ['seven choices', { questions: [mcq({ choices: ['1', '2', '3', '4', '5', '6', '7'] })] }],
    ['duplicate choices', { questions: [mcq({ choices: ['Yes', 'yes'], answerIndex: 0 })] }],
    ['answer out of range', { questions: [mcq({ answerIndex: 3 })] }],
    ['answer missing', { questions: [mcq({ answerIndex: undefined })] }],
    ['no accepted answers', { questions: [short({ acceptedAnswers: [] })] }],
    ['six accepted answers', { questions: [short({ acceptedAnswers: ['a', 'b', 'c', 'd', 'e', 'f'] })] }],
    ['long explanation', { questions: [short({ explanation: 'x'.repeat(301) })] }],
  ])('rejects %s', (_n, input) => {
    expect(() => cleanPractice(input)).toThrow(BadRequestException);
  });
});

describe('publicPractice', () => {
  const cfg = cleanPractice({ questions: [mcq({ explanation: 'Because.' }), short(), short({ prompt: 'Q3' }), short({ prompt: 'Q4' })], previewCount: 2 })!;
  it('never contains answers or explanations', () => {
    const json = JSON.stringify(publicPractice(cfg, { full: true }));
    expect(json).not.toMatch(/answerIndex|acceptedAnswers|explanation|Because|Jupiter/);
    expect(JSON.stringify(publicPractice(cfg, { full: false }))).not.toMatch(/answerIndex|acceptedAnswers|explanation/);
  });
  it('preview = first previewCount, full = all', () => {
    expect(publicPractice(cfg, { full: false })).toHaveLength(2);
    expect(publicPractice(cfg, { full: true })).toHaveLength(4);
  });
  it('summary only has counts', () => {
    expect(publicPracticeSummary(cfg)).toEqual({ count: 4, previewCount: 2 });
    expect(publicPracticeSummary(null)).toBeNull();
    expect(publicPracticeSummary({ questions: [], previewCount: 3 })).toBeNull();
  });
});

describe('normalizeShort / gradeAnswer', () => {
  it('ignores case, punctuation, extra spaces', () => {
    expect(normalizeShort('  The   Sun! ')).toBe('the sun');
  });
  it('unifies Arabic / Urdu letter variants and diacritics', () => {
    expect(normalizeShort('كتاب')).toBe(normalizeShort('کتاب'));
    expect(normalizeShort('پاکستاني')).toBe(normalizeShort('پاکستانی'));
    expect(normalizeShort('مدرسة')).toBe(normalizeShort('مدرسہ'));
    expect(normalizeShort('قُرآن')).toBe(normalizeShort('قرآن'));
    expect(normalizeShort('اللـــه')).toBe(normalizeShort('الله'));
    expect(normalizeShort('٣٤')).toBe('34');
  });
  it('grades short answers incl. ignoring spaces', () => {
    const q = cleanPractice({ questions: [short({ acceptedAnswers: ['Sun flower', 'سورج مکھی'] })] })!.questions[0];
    expect(gradeAnswer(q, 'sunflower')).toBe(true);
    expect(gradeAnswer(q, ' SUN  flower. ')).toBe(true);
    expect(gradeAnswer(q, 'سورج مكهي'.replace('مكهي', 'مکھی'))).toBe(true);
    expect(gradeAnswer(q, 'moon')).toBe(false);
    expect(gradeAnswer(q, '')).toBe(false);
    expect(gradeAnswer(q, 5)).toBe(false);
  });
  it('grades mcq by index (number or numeric string)', () => {
    const q = cleanPractice({ questions: [mcq()] })!.questions[0];
    expect(gradeAnswer(q, 1)).toBe(true);
    expect(gradeAnswer(q, '1')).toBe(true);
    expect(gradeAnswer(q, 0)).toBe(false);
    expect(gradeAnswer(q, 'Islamabad')).toBe(false);
    expect(gradeAnswer(q, undefined)).toBe(false);
  });
});

describe('scorePractice', () => {
  const cfg = cleanPractice({ questions: [mcq({ explanation: 'E1' }), short()] })!;
  const [a, b] = cfg.questions as PracticeQuestion[];
  it('scores, returns correct answers and explanations', () => {
    const r = scorePractice(cfg.questions, { [a._id]: 1, [b._id]: 'saturn' });
    expect(r).toMatchObject({ correct: 1, total: 2, percent: 50 });
    expect(r.results[0]).toMatchObject({ correct: true, correctAnswer: 'Islamabad', explanation: 'E1' });
    expect(r.results[1]).toMatchObject({ correct: false, correctAnswer: 'Jupiter', explanation: null });
  });
  it('missing / junk answers count wrong; empty list = 0%', () => {
    expect(scorePractice(cfg.questions, null).correct).toBe(0);
    expect(scorePractice([], {}).percent).toBe(0);
  });
});

describe('quizToPractice', () => {
  const quiz = { title: 'T', sections: [{ questions: [
    { type: 'multiple_choice', prompt: 'Q1', choices: ['A', 'B', 'C'], answer: 'b', explanation: 'x' },
    { type: 'multiple_choice', prompt: 'bad', choices: ['A', 'B'], answer: 'Z' },
    { type: 'true_false', prompt: 'Q2', answer: 'True' },
    { type: 'true_false', prompt: 'Q3', answer: 'maybe' },
    { type: 'short_answer', prompt: 'Q4', answer: 'Model' },
    { type: 'short_answer', prompt: 'Q5', answer: '' },
    { type: 'open_ended', prompt: 'Q6', answer: 'x' },
  ] }] };
  it('converts usable questions and skips the rest', () => {
    const out = quizToPractice(quiz);
    expect(out.map((q) => q.type)).toEqual(['mcq', 'mcq', 'short']);
    expect(out[0].answerIndex).toBe(1);
    expect(out[1]).toMatchObject({ choices: ['True', 'False'], answerIndex: 0 });
    expect(out[2].acceptedAnswers).toEqual(['Model']);
    // the converted result passes the validator
    expect(cleanPractice({ questions: out })!.questions).toHaveLength(3);
  });
  it('caps at 30 and tolerates garbage', () => {
    const many = { sections: [{ questions: Array.from({ length: 40 }, (_, i) => ({ type: 'short_answer', prompt: `P${i}`, answer: 'a' })) }] };
    expect(quizToPractice(many)).toHaveLength(30);
    expect(quizToPractice(null)).toEqual([]);
  });
});

describe('match and order questions', () => {
  const match = (over: any = {}) => ({ type: 'match', prompt: 'Match country to capital', pairs: [{ left: 'Pakistan', right: 'Islamabad' }, { left: 'India', right: 'Delhi' }, { left: 'Iran', right: 'Tehran' }], explanation: 'Geography.', ...over });
  const order = (over: any = {}) => ({ type: 'order', prompt: 'Order the steps', items: ['First', 'Second', 'Third', 'Fourth'], ...over });

  it('cleans and strips tags', () => {
    const out = cleanPractice({ questions: [match({ pairs: [{ left: '<b>A</b>', right: 'x' }, { left: 'B', right: 'y' }] }), order()] })!;
    expect(out.questions[0].pairs![0].left).toBe('A');
    expect(out.questions[1].items).toEqual(['First', 'Second', 'Third', 'Fourth']);
  });

  it.each([
    ['one pair', { questions: [match({ pairs: [{ left: 'A', right: 'B' }] })] }],
    ['seven pairs', { questions: [match({ pairs: Array.from({ length: 7 }, (_, i) => ({ left: `l${i}`, right: `r${i}` })) })] }],
    ['empty side', { questions: [match({ pairs: [{ left: 'A', right: ' ' }, { left: 'B', right: 'y' }] })] }],
    ['duplicate lefts', { questions: [match({ pairs: [{ left: 'A', right: 'x' }, { left: 'a', right: 'y' }] })] }],
    ['duplicate rights', { questions: [match({ pairs: [{ left: 'A', right: 'x' }, { left: 'B', right: 'X' }] })] }],
    ['one item', { questions: [order({ items: ['A'] })] }],
    ['seven items', { questions: [order({ items: ['1', '2', '3', '4', '5', '6', '7'] })] }],
    ['duplicate items', { questions: [order({ items: ['A', 'a'] })] }],
  ])('rejects %s', (_n, input) => {
    expect(() => cleanPractice(input)).toThrow(BadRequestException);
  });

  it('public view contains no answer: rights/items are shuffled, no pairs, no explanation', () => {
    const cfg = cleanPractice({ questions: [match(), order()] })!;
    const pub = publicPractice(cfg, { full: true });
    const json = JSON.stringify(pub);
    expect(json).not.toContain('pairs');
    expect(json).not.toContain('Geography.');
    expect(pub[0].lefts).toEqual(['Pakistan', 'India', 'Iran']);
    expect([...pub[0].rights!].sort()).toEqual(['Delhi', 'Islamabad', 'Tehran']);
    expect(pub[0].rights).not.toEqual(['Islamabad', 'Delhi', 'Tehran']);
    expect([...pub[1].items!].sort()).toEqual(['First', 'Fourth', 'Second', 'Third']);
    expect(pub[1].items).not.toEqual(['First', 'Second', 'Third', 'Fourth']);
    // stable across calls
    expect(publicPractice(cfg, { full: true })).toEqual(pub);
  });

  it('scores all-or-nothing', () => {
    const cfg = cleanPractice({ questions: [match(), order()] })!;
    const [m, o] = cfg.questions;
    const good = scorePractice(cfg.questions, { [m._id]: ['Islamabad', 'Delhi', 'Tehran'], [o._id]: ['First', 'Second', 'Third', 'Fourth'] });
    expect(good.correct).toBe(2);
    const bad = scorePractice(cfg.questions, { [m._id]: ['Delhi', 'Islamabad', 'Tehran'], [o._id]: ['Second', 'First', 'Third', 'Fourth'] });
    expect(bad.correct).toBe(0);
    expect(bad.results[0].correctPairs).toEqual([{ left: 'Pakistan', right: 'Islamabad' }, { left: 'India', right: 'Delhi' }, { left: 'Iran', right: 'Tehran' }]);
    expect(bad.results[1].correctOrder).toEqual(['First', 'Second', 'Third', 'Fourth']);
    expect(scorePractice(cfg.questions, { [m._id]: ['Islamabad'], [o._id]: 'First' }).correct).toBe(0);
    expect(scorePractice(cfg.questions, {}).correct).toBe(0);
  });
});