/** Languages the post builder writes in. `script` drives the web fonts/RTL; `nativeReview` adds a "check before posting" note. */
export const SOCIAL_LANGUAGES = {
  en: {
    label: 'English',
    native: 'English',
    script: 'latin',
    rtl: false,
    nativeReview: false,
  },
  ur: {
    label: 'Urdu',
    native: 'اردو',
    script: 'arabic',
    rtl: true,
    nativeReview: false,
  },
  roman_ur: {
    label: 'Roman Urdu',
    native: 'Roman Urdu',
    script: 'latin',
    rtl: false,
    nativeReview: false,
  },
  pa: {
    label: 'Punjabi (Shahmukhi)',
    native: 'پنجابی',
    script: 'arabic',
    rtl: true,
    nativeReview: true,
  },
  ps: {
    label: 'Pashto',
    native: 'پښتو',
    script: 'arabic',
    rtl: true,
    nativeReview: true,
  },
  sd: {
    label: 'Sindhi',
    native: 'سنڌي',
    script: 'arabic',
    rtl: true,
    nativeReview: true,
  },
  bal: {
    label: 'Balochi',
    native: 'بلوچی',
    script: 'arabic',
    rtl: true,
    nativeReview: true,
  },
} as const;
export type SocialLanguage = keyof typeof SOCIAL_LANGUAGES;
export const SOCIAL_LANGUAGE_KEYS = Object.keys(
  SOCIAL_LANGUAGES,
) as SocialLanguage[];

/** How each language must be written — given to the model verbatim. */
export const LANGUAGE_RULES: Record<SocialLanguage, string> = {
  en: 'Write in clear, natural English for a Pakistani and international audience.',
  ur: 'Write in Urdu using Urdu (Nastaliq) script with correct Urdu orthography (e.g. ے، ی، ہ، ں). No Roman letters except brand names, prices and hashtags that are English words.',
  roman_ur:
    'Write in Roman Urdu: Urdu language written in Latin letters the way Pakistanis type on social media (e.g. "Naye books aa gayi hain"). Never use Arabic script.',
  pa: 'Write in Punjabi using Shahmukhi (Perso-Arabic) script as used in Pakistani Punjab. Do not use Gurmukhi. Keep it simple and widely understood.',
  ps: 'Write in Pashto using Pashto script with its own letters (ټ، ډ، ړ، ښ، ږ، ګ، ځ، څ، ۍ، ې، ئ) and standard Pakistani (Peshawar) spelling.',
  sd: 'Write in Sindhi using Sindhi (Perso-Arabic) script with its own letters (ٻ، ڀ، ٽ، ٺ، ڄ، ڃ، ڇ، ڊ، ڌ، ڍ، ڙ، ڪ، ڳ، ڱ، ڻ). Use standard Sindhi spelling.',
  bal: 'Write in Balochi using Arabic script as commonly written in Pakistani Balochistan. Keep sentences short and simple.',
};

export const SOCIAL_SUBJECT_TYPES = [
  'product',
  'sale',
  'store',
  'category',
  'academy',
  'brand',
] as const;
export type SocialSubjectType = (typeof SOCIAL_SUBJECT_TYPES)[number];

export const SOCIAL_GOALS = {
  new_arrival: 'New arrival',
  sale: 'Sale / discount',
  bestseller: 'Bestseller',
  back_to_school: 'Back to school',
  occasion: 'Occasion (Ramadan, Eid, 14 August, winter...)',
  testimonial: 'Customer love / testimonial',
  educational_tip: 'Educational tip',
  giveaway: 'Giveaway',
  brand: 'About Edudeen / the store',
} as const;
export type SocialGoal = keyof typeof SOCIAL_GOALS;
export const SOCIAL_GOAL_KEYS = Object.keys(SOCIAL_GOALS) as SocialGoal[];

export const SOCIAL_TONES = {
  friendly: 'Warm and friendly',
  premium: 'Premium and elegant',
  urgent: 'Energetic (only real deadlines)',
  islamic: 'Respectful, Islamic values',
  playful: 'Playful, for kids and parents',
} as const;
export type SocialTone = keyof typeof SOCIAL_TONES;
export const SOCIAL_TONE_KEYS = Object.keys(SOCIAL_TONES) as SocialTone[];

export const SOCIAL_PLATFORMS = ['facebook', 'instagram'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

/** Image sizes the web renders (kept here so saved posts validate the same list). */
export const SOCIAL_FORMATS = [
  'ig_square',
  'ig_portrait',
  'story',
  'fb_feed',
  'fb_square',
] as const;
export type SocialFormat = (typeof SOCIAL_FORMATS)[number];

export const SOCIAL_TEMPLATES = [
  'premium',
  'tinted',
  'sale',
  'islamic',
  'collage',
  'quote',
  'minimal',
] as const;
export type SocialTemplate = (typeof SOCIAL_TEMPLATES)[number];

export const SOCIAL_STATUSES = ['draft', 'ready', 'posted'] as const;
export type SocialStatus = (typeof SOCIAL_STATUSES)[number];

/** Limits enforced on AI output and on saved edits. */
export const LIMITS = {
  headline: 60,
  subline: 120,
  captionFacebook: 2000,
  captionInstagram: 2200,
  cta: 40,
  altText: 300,
  hashtagsInstagram: 15,
  hashtagsFacebook: 5,
  hashtagLength: 40,
  maxProducts: 4,
  maxLanguages: 7,
};

export const MAX_SOCIAL_POSTS_PER_OWNER = 2000;
