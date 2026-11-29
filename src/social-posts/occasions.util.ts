import type {
  SocialGoal,
  SocialTemplate,
  SocialTone,
} from './social-posts.constants';

/**
 * Pakistani marketing calendar for "What should I post?". Islamic dates are ESTIMATES (they depend on moon
 * sighting in Pakistan and can move by a day or two); the UI says so. Fixed dates repeat every year.
 */
export interface Occasion {
  key: string;
  name: string;
  /** First day (UTC date) the occasion applies. */
  start: string;
  /** Last day (UTC date), inclusive. */
  end: string;
  islamic: boolean;
  estimated: boolean;
  goal: SocialGoal;
  tone: SocialTone;
  template: SocialTemplate;
  idea: string;
  /** Start posting this many days before `start`. */
  leadDays: number;
}

type Seed = Omit<Occasion, 'start' | 'end'> & {
  md?: [string, string];
  dates?: Record<number, [string, string]>;
};

const SEEDS: Seed[] = [
  {
    key: 'ramadan',
    name: 'Ramadan',
    islamic: true,
    estimated: true,
    goal: 'occasion',
    tone: 'islamic',
    template: 'islamic',
    leadDays: 21,
    idea: "Qur'an, Tajweed, dua books and Ramadan activity kits for children.",
    dates: {
      2026: ['2026-02-18', '2026-03-19'],
      2027: ['2027-02-08', '2027-03-09'],
      2028: ['2028-01-28', '2028-02-26'],
    },
  },
  {
    key: 'eid_ul_fitr',
    name: 'Eid ul Fitr',
    islamic: true,
    estimated: true,
    goal: 'occasion',
    tone: 'islamic',
    template: 'islamic',
    leadDays: 14,
    idea: 'Eid gifts for children: storybooks, learning toys and Islamic gift sets.',
    dates: {
      2026: ['2026-03-20', '2026-03-22'],
      2027: ['2027-03-10', '2027-03-12'],
      2028: ['2028-02-27', '2028-02-29'],
    },
  },
  {
    key: 'eid_ul_adha',
    name: 'Eid ul Adha',
    islamic: true,
    estimated: true,
    goal: 'occasion',
    tone: 'islamic',
    template: 'islamic',
    leadDays: 14,
    idea: 'Hajj and Qurbani stories for kids, Islamic gift sets.',
    dates: {
      2026: ['2026-05-27', '2026-05-29'],
      2027: ['2027-05-17', '2027-05-19'],
      2028: ['2028-05-05', '2028-05-07'],
    },
  },
  {
    key: 'rabi_ul_awwal',
    name: 'Rabi ul Awwal (Seerah month)',
    islamic: true,
    estimated: true,
    goal: 'occasion',
    tone: 'islamic',
    template: 'islamic',
    leadDays: 10,
    idea: 'Seerah books and stories of the Prophet ﷺ for every age.',
    dates: {
      2026: ['2026-08-14', '2026-09-12'],
      2027: ['2027-08-04', '2027-09-01'],
      2028: ['2028-07-23', '2028-08-21'],
    },
  },
  {
    key: 'pakistan_day',
    name: 'Pakistan Day (23 March)',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'friendly',
    template: 'premium',
    leadDays: 7,
    md: ['03-23', '03-23'],
    idea: 'Pakistan studies, history and Urdu books; national pride activity books.',
  },
  {
    key: 'independence_day',
    name: 'Independence Day (14 August)',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'friendly',
    template: 'premium',
    leadDays: 10,
    md: ['08-14', '08-14'],
    idea: 'Pakistan history, Quaid and Iqbal books, flag-colour craft kits.',
  },
  {
    key: 'iqbal_day',
    name: 'Iqbal Day (9 November)',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'premium',
    template: 'quote',
    leadDays: 7,
    md: ['11-09', '11-09'],
    idea: 'Iqbal poetry, Urdu literature and Urdu learning books.',
  },
  {
    key: 'quaid_day',
    name: 'Quaid Day (25 December)',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'premium',
    template: 'premium',
    leadDays: 7,
    md: ['12-25', '12-25'],
    idea: 'Biographies and Pakistan studies for students.',
  },
  {
    key: 'world_book_day',
    name: 'World Book Day (23 April)',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'friendly',
    template: 'tinted',
    leadDays: 7,
    md: ['04-23', '04-23'],
    idea: 'Reading challenge: bestselling storybooks and series.',
  },
  {
    key: 'literacy_day',
    name: 'International Literacy Day (8 September)',
    islamic: false,
    estimated: false,
    goal: 'educational_tip',
    tone: 'friendly',
    template: 'tinted',
    leadDays: 5,
    md: ['09-08', '09-08'],
    idea: 'Phonics, Qaida and early-reading material.',
  },
  {
    key: 'teachers_day',
    name: "World Teachers' Day (5 October)",
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'premium',
    template: 'quote',
    leadDays: 7,
    md: ['10-05', '10-05'],
    idea: 'Teacher resources, lesson plans and gifts for teachers.',
  },
  {
    key: 'back_to_school_april',
    name: 'New school year (April)',
    islamic: false,
    estimated: false,
    goal: 'back_to_school',
    tone: 'friendly',
    template: 'collage',
    leadDays: 21,
    md: ['04-01', '04-15'],
    idea: 'Textbooks, guides and stationery for the new class.',
  },
  {
    key: 'back_to_school_august',
    name: 'Back to school after summer (August)',
    islamic: false,
    estimated: false,
    goal: 'back_to_school',
    tone: 'friendly',
    template: 'collage',
    leadDays: 21,
    md: ['08-01', '08-20'],
    idea: 'Stationery, school bags and revision books.',
  },
  {
    key: 'exam_season',
    name: 'Exam season (board exams)',
    islamic: false,
    estimated: false,
    goal: 'educational_tip',
    tone: 'friendly',
    template: 'tinted',
    leadDays: 21,
    md: ['03-01', '05-31'],
    idea: 'Past papers, guides and model papers; study tips.',
  },
  {
    key: 'winter_vacation',
    name: 'Winter vacation',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'playful',
    template: 'tinted',
    leadDays: 14,
    md: ['12-20', '01-10'],
    idea: 'Holiday activity books, puzzles and STEM kits to keep kids learning.',
  },
  {
    key: 'summer_vacation',
    name: 'Summer vacation',
    islamic: false,
    estimated: false,
    goal: 'occasion',
    tone: 'playful',
    template: 'tinted',
    leadDays: 14,
    md: ['06-01', '07-31'],
    idea: "Summer reading lists, Qur'an classes and activity kits.",
  },
];

const dayMs = 86_400_000;
const toDate = (s: string) => new Date(`${s}T00:00:00Z`);

/** Every occasion instance for the given years. */
export function occasionsFor(years: number[]): Occasion[] {
  const out: Occasion[] = [];
  for (const s of SEEDS) {
    for (const y of years) {
      let start: string | null = null;
      let end: string | null = null;
      if (s.dates?.[y]) [start, end] = s.dates[y];
      else if (s.md) {
        start = `${y}-${s.md[0]}`;
        // Ranges like 20 Dec – 10 Jan run into the next year.
        end = s.md[1] < s.md[0] ? `${y + 1}-${s.md[1]}` : `${y}-${s.md[1]}`;
      }
      if (!start || !end) continue;
      out.push({
        key: s.key,
        name: s.name,
        islamic: s.islamic,
        estimated: s.estimated,
        goal: s.goal,
        tone: s.tone,
        template: s.template,
        idea: s.idea,
        leadDays: s.leadDays,
        start,
        end,
      });
    }
  }
  return out;
}

export interface UpcomingOccasion extends Occasion {
  daysUntil: number;
  active: boolean;
}

/** Occasions starting within `withinDays` (counting each one's lead time) or running now, soonest first. */
export function upcomingOccasions(
  now: Date,
  withinDays = 30,
): UpcomingOccasion[] {
  const y = now.getUTCFullYear();
  const today = toDate(now.toISOString().slice(0, 10));
  return occasionsFor([y - 1, y, y + 1])
    .map((o) => {
      const start = toDate(o.start);
      const end = toDate(o.end);
      const daysUntil = Math.round((start.getTime() - today.getTime()) / dayMs);
      const active = today >= start && today <= end;
      return { ...o, daysUntil, active };
    })
    .filter(
      (o) =>
        o.active ||
        (o.daysUntil >= 0 && o.daysUntil <= Math.max(withinDays, o.leadDays)),
    )
    .filter((o, i, arr) => arr.findIndex((x) => x.key === o.key) === i)
    .sort((a, b) =>
      a.active === b.active ? a.daysUntil - b.daysUntil : a.active ? -1 : 1,
    );
}

/** General guidance, not measured from the store's own audience. */
export const POSTING_TIMES = {
  note: 'General guidance for Pakistani audiences, not measured from your own followers. Check your Facebook/Instagram insights and adjust.',
  slots: [
    { days: 'Every day', time: '1:00–3:00 pm', why: 'Lunch break scrolling' },
    {
      days: 'Every day',
      time: '8:30–11:00 pm',
      why: 'Peak evening time after dinner',
    },
    { days: 'Friday', time: 'After 3:00 pm', why: "After Jumu'ah prayers" },
    {
      days: 'Ramadan',
      time: '10:00 pm – 1:00 am and after Sehri',
      why: 'Activity shifts late in Ramadan',
    },
  ],
};

export const WEEKLY_MIX = [
  {
    day: 'Monday',
    goal: 'educational_tip',
    idea: 'A useful learning tip with a related product',
  },
  { day: 'Tuesday', goal: 'new_arrival', idea: 'New arrivals' },
  {
    day: 'Wednesday',
    goal: 'bestseller',
    idea: 'Bestseller or most-loved product',
  },
  {
    day: 'Thursday',
    goal: 'testimonial',
    idea: 'A buyer review (only real reviews)',
  },
  {
    day: 'Friday',
    goal: 'occasion',
    idea: 'Islamic learning post, respectful tone',
  },
  { day: 'Saturday', goal: 'sale', idea: 'Running sale or bundle' },
  { day: 'Sunday', goal: 'brand', idea: 'Behind the scenes / about the store' },
] as const;
