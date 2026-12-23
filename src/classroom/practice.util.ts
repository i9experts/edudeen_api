/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';

export const PRACTICE_LIMITS = {
  maxQuestions: 30, prompt: 600, explanation: 300, choice: 200, minChoices: 2, maxChoices: 6,
  maxAccepted: 5, accepted: 100, maxPreview: 5, defaultPreview: 3, answerInput: 200,
} as const;

export type PracticeQuestionType = 'mcq' | 'short';
export interface PracticeQuestion {
  _id: string;
  type: PracticeQuestionType;
  prompt: string;
  explanation?: string;
  choices?: string[];
  answerIndex?: number;
  acceptedAnswers?: string[];
}
export interface PracticeConfig { questions: PracticeQuestion[]; previewCount: number }

export interface PublicPracticeQuestion { id: string; type: PracticeQuestionType; prompt: string; choices?: string[] }

const OID = /^[a-f0-9]{24}$/i;

function text(v: unknown, label: string, min: number, max: number): string {
  if (typeof v !== 'string') throw new BadRequestException(`${label} must be text`);
  const t = v.replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/[ \t]{2,}/g, ' ').trim();
  if (t.length < min) throw new BadRequestException(`${label} cannot be empty`);
  if (t.length > max) throw new BadRequestException(`${label} can be up to ${max} characters`);
  return t;
}

/**
 * Validates the seller's practice questions. `undefined` = not sent (leave as is); `null` / no questions = clear.
 * Question ids are kept when valid (so attempts stay meaningful across edits), otherwise generated.
 */
export function cleanPractice(input: unknown): PracticeConfig | null | undefined {
  if (input === undefined) return undefined;
  if (input === null || input === '') return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('practice must be an object');
  const raw = input as Record<string, unknown>;
  const list = raw.questions === undefined || raw.questions === null ? [] : raw.questions;
  if (!Array.isArray(list)) throw new BadRequestException('practice.questions must be a list');
  if (list.length === 0) return null;
  if (list.length > PRACTICE_LIMITS.maxQuestions) throw new BadRequestException(`Add up to ${PRACTICE_LIMITS.maxQuestions} practice questions`);

  let previewCount: number = PRACTICE_LIMITS.defaultPreview;
  if (raw.previewCount !== undefined && raw.previewCount !== null && raw.previewCount !== '') {
    const p = raw.previewCount;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > PRACTICE_LIMITS.maxPreview) {
      throw new BadRequestException(`previewCount must be a whole number from 0 to ${PRACTICE_LIMITS.maxPreview}`);
    }
    previewCount = p;
  }

  const seen = new Set<string>();
  const questions: PracticeQuestion[] = list.map((q: any, i: number) => {
    const n = i + 1;
    if (!q || typeof q !== 'object') throw new BadRequestException(`Question ${n} is not valid`);
    if (q.type !== 'mcq' && q.type !== 'short') throw new BadRequestException(`Question ${n}: type must be mcq or short`);
    let id = typeof q._id === 'string' && OID.test(q._id) ? q._id.toLowerCase() : '';
    if (!id || seen.has(id)) id = new Types.ObjectId().toString();
    seen.add(id);
    const out: PracticeQuestion = { _id: id, type: q.type, prompt: text(q.prompt, `Question ${n}`, 1, PRACTICE_LIMITS.prompt) };
    if (q.explanation !== undefined && q.explanation !== null && q.explanation !== '') {
      const e = text(q.explanation, `Question ${n} explanation`, 1, PRACTICE_LIMITS.explanation);
      if (e) out.explanation = e;
    }
    if (q.type === 'mcq') {
      if (!Array.isArray(q.choices) || q.choices.length < PRACTICE_LIMITS.minChoices || q.choices.length > PRACTICE_LIMITS.maxChoices) {
        throw new BadRequestException(`Question ${n}: give ${PRACTICE_LIMITS.minChoices} to ${PRACTICE_LIMITS.maxChoices} choices`);
      }
      const choices = q.choices.map((c: unknown, ci: number) => text(c, `Question ${n} choice ${ci + 1}`, 1, PRACTICE_LIMITS.choice));
      if (new Set(choices.map((c: string) => c.toLowerCase())).size !== choices.length) throw new BadRequestException(`Question ${n}: choices must be different from each other`);
      const ai = q.answerIndex;
      if (typeof ai !== 'number' || !Number.isInteger(ai) || ai < 0 || ai >= choices.length) throw new BadRequestException(`Question ${n}: mark the correct choice`);
      out.choices = choices;
      out.answerIndex = ai;
    } else {
      if (!Array.isArray(q.acceptedAnswers) || q.acceptedAnswers.length < 1 || q.acceptedAnswers.length > PRACTICE_LIMITS.maxAccepted) {
        throw new BadRequestException(`Question ${n}: give 1 to ${PRACTICE_LIMITS.maxAccepted} accepted answers`);
      }
      out.acceptedAnswers = q.acceptedAnswers.map((a: unknown, ai: number) => text(a, `Question ${n} answer ${ai + 1}`, 1, PRACTICE_LIMITS.accepted));
    }
    return out;
  });
  return { questions, previewCount };
}

/** Letter variants that look alike / are typed interchangeably in Urdu and Arabic. */
const LETTER_MAP: Record<string, string> = {
  'ي': 'ی', 'ى': 'ی', 'ې': 'ی', 'ێ': 'ی', 'ئ': 'ی',
  'ك': 'ک', 'ڪ': 'ک',
  'ة': 'ہ', 'ه': 'ہ', 'ۃ': 'ہ', 'ە': 'ہ',
  'أ': 'ا', 'إ': 'ا', 'ٱ': 'ا', 'آ': 'ا',
  'ؤ': 'و',
};

/** Lower-case, no punctuation / diacritics / tatweel, unified Arabic-Urdu letters and digits, single spaces. */
export function normalizeShort(s: unknown): string {
  if (typeof s !== 'string') return '';
  let t = s.normalize('NFKC').toLowerCase();
  t = t.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  t = Array.from(t, (c) => LETTER_MAP[c] ?? c).join('');
  t = t.replace(/\u0640/g, '').replace(/[^\p{L}\p{N}\s]/gu, '');
  return t.replace(/\s+/g, ' ').trim();
}

/** Is `given` an acceptable answer to this question? Wrong type / missing = false. */
export function gradeAnswer(q: PracticeQuestion, given: unknown): boolean {
  if (q.type === 'mcq') {
    const n = typeof given === 'number' ? given : typeof given === 'string' && /^\d{1,2}$/.test(given.trim()) ? Number(given.trim()) : NaN;
    return Number.isInteger(n) && n === q.answerIndex;
  }
  if (typeof given !== 'string') return false;
  const g = normalizeShort(given.slice(0, PRACTICE_LIMITS.answerInput));
  if (!g) return false;
  const gs = g.replace(/\s/g, '');
  return (q.acceptedAnswers ?? []).some((a) => {
    const n = normalizeShort(a);
    return !!n && (n === g || n.replace(/\s/g, '') === gs);
  });
}

export interface PracticeResult { id: string; correct: boolean; correctAnswer: string; explanation: string | null }

export function scorePractice(questions: PracticeQuestion[], answers: unknown): { correct: number; total: number; percent: number; results: PracticeResult[] } {
  const a: Record<string, unknown> = answers && typeof answers === 'object' && !Array.isArray(answers) ? (answers as Record<string, unknown>) : {};
  const results: PracticeResult[] = questions.map((q) => {
    const id = String(q._id);
    const given = Object.prototype.hasOwnProperty.call(a, id) ? a[id] : undefined;
    return {
      id,
      correct: gradeAnswer(q, given),
      correctAnswer: q.type === 'mcq' ? (q.choices?.[q.answerIndex ?? -1] ?? '') : (q.acceptedAnswers?.[0] ?? ''),
      explanation: q.explanation ?? null,
    };
  });
  const correct = results.filter((r) => r.correct).length;
  const total = questions.length;
  return { correct, total, percent: total ? Math.round((correct / total) * 100) : 0, results };
}

/** The questions a caller may see: all (full) or the first `previewCount` (preview). */
export function accessibleQuestions(practice: PracticeConfig | null | undefined, full: boolean): PracticeQuestion[] {
  const qs = practice?.questions ?? [];
  if (full) return qs;
  const n = Math.max(0, Math.min(PRACTICE_LIMITS.maxPreview, Number(practice?.previewCount ?? PRACTICE_LIMITS.defaultPreview)));
  return qs.slice(0, n);
}

/** Questions as the buyer sees them: no answers, accepted answers or explanations. */
export function publicPractice(practice: PracticeConfig | null | undefined, opts: { full: boolean }): PublicPracticeQuestion[] {
  return accessibleQuestions(practice, opts.full).map((q) => ({
    id: String(q._id), type: q.type, prompt: q.prompt,
    ...(q.type === 'mcq' ? { choices: [...(q.choices ?? [])] } : {}),
  }));
}

/** What product listings may show: only the counts. Null when there are no questions. */
export function publicPracticeSummary(practice: unknown): { count: number; previewCount: number } | null {
  const p = practice as PracticeConfig | null | undefined;
  const count = Array.isArray(p?.questions) ? p!.questions.length : 0;
  if (!count) return null;
  return { count, previewCount: Math.min(count, Math.max(0, Number(p?.previewCount ?? PRACTICE_LIMITS.defaultPreview))) };
}

/** AI Studio quiz shape -> practice questions (usable ones only, max 30). Not validated: pass the result to cleanPractice on save. */
export function quizToPractice(quiz: unknown): PracticeQuestion[] {
  const out: PracticeQuestion[] = [];
  const sections: any[] = Array.isArray((quiz as any)?.sections) ? (quiz as any).sections : [];
  const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
  for (const s of sections) {
    for (const q of Array.isArray(s?.questions) ? s.questions : []) {
      if (out.length >= PRACTICE_LIMITS.maxQuestions) return out;
      const prompt = clip(q?.prompt, PRACTICE_LIMITS.prompt);
      const answer = clip(q?.answer, PRACTICE_LIMITS.accepted * 6);
      if (!prompt) continue;
      const explanation = clip(q?.explanation, PRACTICE_LIMITS.explanation);
      const base = { _id: new Types.ObjectId().toString(), prompt, ...(explanation ? { explanation } : {}) };
      if (q?.type === 'multiple_choice') {
        const choices = (Array.isArray(q.choices) ? q.choices : []).map((c: unknown) => clip(c, PRACTICE_LIMITS.choice)).filter(Boolean).slice(0, PRACTICE_LIMITS.maxChoices);
        if (choices.length < 2 || new Set(choices.map((c: string) => c.toLowerCase())).size !== choices.length) continue;
        let idx = choices.indexOf(answer);
        if (idx < 0) idx = choices.findIndex((c: string) => c.toLowerCase() === answer.toLowerCase());
        if (idx < 0) continue;
        out.push({ ...base, type: 'mcq', choices, answerIndex: idx });
      } else if (q?.type === 'true_false') {
        const a = answer.toLowerCase();
        if (a !== 'true' && a !== 'false') continue;
        out.push({ ...base, type: 'mcq', choices: ['True', 'False'], answerIndex: a === 'true' ? 0 : 1 });
      } else if (q?.type === 'short_answer') {
        const a = answer.slice(0, PRACTICE_LIMITS.accepted);
        if (!a) continue;
        out.push({ ...base, type: 'short', acceptedAnswers: [a] });
      }
    }
  }
  return out;
}
