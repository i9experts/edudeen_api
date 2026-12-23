/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';

export const PRACTICE_LIMITS = {
  maxQuestions: 30, prompt: 600, explanation: 300, choice: 200, minChoices: 2, maxChoices: 6,
  maxAccepted: 5, accepted: 100, maxPreview: 5, defaultPreview: 3, answerInput: 200,
  minPairs: 2, maxPairs: 6, pairText: 100, minItems: 2, maxItems: 6, itemText: 100,
} as const;

export type PracticeQuestionType = 'mcq' | 'short' | 'match' | 'order';
export interface PracticeQuestion {
  _id: string;
  type: PracticeQuestionType;
  prompt: string;
  explanation?: string;
  choices?: string[];
  answerIndex?: number;
  acceptedAnswers?: string[];
  /** match: left/right pairs (the stored order is the correct pairing). */
  pairs?: { left: string; right: string }[];
  /** order: the items in their CORRECT order. */
  items?: string[];
}
export interface PracticeConfig { questions: PracticeQuestion[]; previewCount: number }

export interface PublicPracticeQuestion {
  id: string; type: PracticeQuestionType; prompt: string; choices?: string[];
  /** match: lefts in order. */
  lefts?: string[];
  /** match: the rights, shuffled. */
  rights?: string[];
  /** order: the items, shuffled. */
  items?: string[];
}

/** Small stable hash -> seeded shuffle, so a question always shows the same shuffled order (no answer leak by re-asking). */
function seedOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function stableShuffle(list: string[], seedText: string): string[] {
  const a = [...list];
  let s = seedOf(seedText) || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  // Never hand out the answer order itself.
  if (a.length > 1 && a.every((v, i) => v === list[i])) a.push(a.shift() as string);
  return a;
}

const sameText = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');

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
    if (q.type !== 'mcq' && q.type !== 'short' && q.type !== 'match' && q.type !== 'order') throw new BadRequestException(`Question ${n}: type must be mcq, short, match or order`);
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
    } else if (q.type === 'match') {
      if (!Array.isArray(q.pairs) || q.pairs.length < PRACTICE_LIMITS.minPairs || q.pairs.length > PRACTICE_LIMITS.maxPairs) {
        throw new BadRequestException(`Question ${n}: give ${PRACTICE_LIMITS.minPairs} to ${PRACTICE_LIMITS.maxPairs} pairs`);
      }
      const pairs = q.pairs.map((p: any, pi: number) => {
        if (!p || typeof p !== 'object') throw new BadRequestException(`Question ${n} pair ${pi + 1} is not valid`);
        return { left: text(p.left, `Question ${n} pair ${pi + 1} left side`, 1, PRACTICE_LIMITS.pairText), right: text(p.right, `Question ${n} pair ${pi + 1} right side`, 1, PRACTICE_LIMITS.pairText) };
      });
      if (new Set(pairs.map((p: { left: string }) => p.left.toLowerCase())).size !== pairs.length) throw new BadRequestException(`Question ${n}: left sides must be different from each other`);
      if (new Set(pairs.map((p: { right: string }) => p.right.toLowerCase())).size !== pairs.length) throw new BadRequestException(`Question ${n}: right sides must be different from each other`);
      out.pairs = pairs;
    } else if (q.type === 'order') {
      if (!Array.isArray(q.items) || q.items.length < PRACTICE_LIMITS.minItems || q.items.length > PRACTICE_LIMITS.maxItems) {
        throw new BadRequestException(`Question ${n}: give ${PRACTICE_LIMITS.minItems} to ${PRACTICE_LIMITS.maxItems} items to put in order`);
      }
      const items = q.items.map((it: unknown, ii: number) => text(it, `Question ${n} item ${ii + 1}`, 1, PRACTICE_LIMITS.itemText));
      if (new Set(items.map((c: string) => c.toLowerCase())).size !== items.length) throw new BadRequestException(`Question ${n}: items must be different from each other`);
      out.items = items;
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
  if (q.type === 'match') {
    const pairs = q.pairs ?? [];
    return Array.isArray(given) && given.length === pairs.length && pairs.every((p, i) => sameText(given[i], p.right));
  }
  if (q.type === 'order') {
    const items = q.items ?? [];
    return Array.isArray(given) && given.length === items.length && items.every((it, i) => sameText(given[i], it));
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

export interface PracticeResult {
  id: string; correct: boolean; correctAnswer: string; explanation: string | null;
  /** match: the right side for each left (same order as the question's lefts). */
  correctPairs?: { left: string; right: string }[];
  /** order: the items in the correct order. */
  correctOrder?: string[];
}

function correctText(q: PracticeQuestion): string {
  if (q.type === 'mcq') return q.choices?.[q.answerIndex ?? -1] ?? '';
  if (q.type === 'match') return (q.pairs ?? []).map((p) => `${p.left} = ${p.right}`).join('; ');
  if (q.type === 'order') return (q.items ?? []).join(' > ');
  return q.acceptedAnswers?.[0] ?? '';
}

export function scorePractice(questions: PracticeQuestion[], answers: unknown): { correct: number; total: number; percent: number; results: PracticeResult[] } {
  const a: Record<string, unknown> = answers && typeof answers === 'object' && !Array.isArray(answers) ? (answers as Record<string, unknown>) : {};
  const results: PracticeResult[] = questions.map((q) => {
    const id = String(q._id);
    const given = Object.prototype.hasOwnProperty.call(a, id) ? a[id] : undefined;
    return {
      id,
      correct: gradeAnswer(q, given),
      correctAnswer: correctText(q),
      explanation: q.explanation ?? null,
      ...(q.type === 'match' ? { correctPairs: (q.pairs ?? []).map((p) => ({ left: p.left, right: p.right })) } : {}),
      ...(q.type === 'order' ? { correctOrder: [...(q.items ?? [])] } : {}),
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
    ...(q.type === 'match' ? {
      lefts: (q.pairs ?? []).map((p) => p.left),
      rights: stableShuffle((q.pairs ?? []).map((p) => p.right), `${q._id}:r`),
    } : {}),
    ...(q.type === 'order' ? { items: stableShuffle([...(q.items ?? [])], `${q._id}:o`) } : {}),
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
