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
