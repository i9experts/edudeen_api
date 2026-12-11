/* eslint-disable prettier/prettier */
import type { GuidePicks } from './guide.util';

export interface GuideStarter {
  slug: string; title: string; targetKeyword: string; keywords: string[]; topic: string; picks: GuidePicks;
}

const picks = (categorySlugs: string[], classFrom: string | null = null, classTo: string | null = null, keywords: string[] = []): GuidePicks =>
  ({ categorySlugs, classFrom, classTo, keywords, limit: 12 });

/**
 * The first batch of guides (created as drafts by "Add starter guides"). Topics follow what Edudeen stocks most and
 * what Pakistani parents search; the team reviews every draft before publishing.
 */
export const GUIDE_STARTERS: GuideStarter[] = [
  {
    slug: 'noorani-qaida-and-quran-for-kids', title: 'Noorani Qaida and Quran for kids: how to start and which books to buy',
    targetKeyword: 'noorani qaida for kids', keywords: ['noorani qaida', 'bachon ka qaida', 'quran for kids', 'nazra quran', 'qaida for beginners', 'tajweed for kids'],
    topic: 'Help a parent start a child (age 4-8) on Noorani Qaida, move to Nazra Quran and basic Tajweed at home: right age, daily routine, how long each stage takes, what to look for in a qaida (colour-coded letters, large print, makharij), when to get a teacher or online class.',
    picks: picks(['noorani-qaida', 'quran-reading-nazra', 'quran-and-tajweed', 'tajweed-rules', 'hifz-and-revision']),
  },
  {
    slug: 'islamic-studies-books-by-class', title: 'Islamic Studies books for every class (Nursery to Class 8)',
    targetKeyword: 'islamic studies books for kids', keywords: ['islamiat books', 'islamic studies class 1', 'islamiyat for primary', 'deeniyat books', 'islamic studies worksheets'],
    topic: 'Guide parents and schools choosing Islamic Studies / Islamiat books class by class: what each stage covers (kalimas, wudu, salah, prophets, akhlaq, seerah), Single National Curriculum notes, how to pick between textbook series and worksheets, using them at home.',
    picks: picks(['islamic-studies', 'islamic-studies-worksheets', 'islamic-books', 'akhlaq-and-adab', 'aqeedah-beliefs'], 'nursery', 'class-8'),
  },
  {
    slug: 'hadith-and-seerah-books-for-children', title: 'Hadith and Seerah books for children: a parent\'s guide',
    targetKeyword: 'seerah books for kids', keywords: ['hadith books for kids', 'seerat un nabi for children', 'stories of the prophets for kids', 'prophet muhammad pbuh books for children'],
    topic: 'Help parents introduce the life of the Prophet (PBUH), short Ahadith and stories of the prophets to children by age: storybooks vs. workbooks, memorising short Ahadith, discussing them at home, choosing authentic and age-appropriate books.',
    picks: picks(['hadith', 'seerah-of-the-prophet', 'stories-of-the-prophets']),
  },
  {
    slug: 'namaz-and-duas-books-for-kids', title: 'Namaz and duas for kids: books and a simple plan to teach salah',
    targetKeyword: 'namaz for kids', keywords: ['namaz ka tarika for kids', 'masnoon duain for kids', 'daily duas for children', 'salah book for kids', 'wudu for kids'],
    topic: 'A practical plan for parents to teach wudu, salah and daily masnoon duas to children aged 5-10: which duas first, how to make it a habit, charts and activity books, gentle encouragement.',
    picks: picks(['fiqh-and-salah', 'daily-duas-and-sunnah', 'dua-and-azkar', 'tarbiyyah']),
  },
  {
    slug: 'urdu-books-and-qawaid-by-class', title: 'Urdu books and Urdu grammar (qawaid) by class',
    targetKeyword: 'urdu grammar for kids', keywords: ['urdu qawaid', 'urdu books for class 1', 'urdu worksheets', 'urdu qaida', 'urdu reading for kids'],
    topic: 'Help parents strengthen a child\'s Urdu from the alphabet (huroof-e-tahajji) to qawaid and composition, class by class: reading practice, writing (khushkhati), grammar topics per class, worksheets, reading Urdu stories at home.',
    picks: picks(['urdu-language', 'urdu-grammar-qawaid', 'urdu-qaida-and-alphabet', 'urdu-worksheets'], 'nursery', 'class-8'),
  },
  {
    slug: 'english-grammar-and-phonics-for-primary', title: 'English grammar and phonics for primary classes',
    targetKeyword: 'english grammar books for kids', keywords: ['phonics for kids', 'english grammar class 3', 'phonics book', 'english reading for beginners', 'spoken english for kids'],
    topic: 'A guide for parents of Nursery to Class 5 children in Pakistan: phonics first, then reading and grammar; what each class should cover, how to practise at home when English is not the home language, choosing phonics books and grammar workbooks.',
    picks: picks(['english-grammar', 'phonics-and-early-reading', 'english-language', 'vocabulary-and-spelling', 'reading-comprehension'], 'nursery', 'class-5'),
  },
  {
    slug: 'arabic-for-kids', title: 'Arabic for kids: alphabet, Quranic Arabic and first words',
    targetKeyword: 'arabic for kids', keywords: ['arabic alphabet for kids', 'quranic arabic for beginners', 'arabic books for children', 'learn arabic for kids'],
    topic: 'Help parents start children on Arabic: alphabet and reading, Quranic Arabic vocabulary, simple grammar later; how it differs from Qaida, suitable ages, books vs. classes, practising at home.',
    picks: picks(['arabic-for-kids', 'arabic-alphabet-and-reading', 'quranic-arabic', 'arabic-vocabulary', 'arabic-language']),
  },
  {
    slug: 'nursery-and-kg-starter-list', title: 'Nursery and KG starter list: books and activities for 3 to 6 year olds',
    targetKeyword: 'books for nursery class', keywords: ['kg books', 'prep class books', 'activity books for 3 year olds', 'alphabet and numbers books', 'montessori activities at home'],
    topic: 'A starter list for parents of Nursery, Prep and KG children: alphabets and numbers, pre-writing and fine motor, colouring, rhymes and stories, early Islamic learning; how much to do per day, play-based learning.',
    picks: picks(['early-learning', 'alphabets-and-numbers', 'fine-motor-and-pre-writing', 'colouring-and-activity-books', 'rhymes-and-story-time', 'montessori-and-play-based'], 'nursery', 'kg'),
  },
  {
    slug: 'maths-workbooks-by-class', title: 'Maths workbooks by class: what to practise from KG to Class 8',
    targetKeyword: 'maths workbook for kids', keywords: ['math worksheets class 3', 'mental math for kids', 'maths books for primary', 'tables practice', 'word problems for kids'],
    topic: 'Help parents choose maths practice books class by class: counting and number sense, tables, mental maths, word problems, fractions and geometry; how to practise 15 minutes a day, when a child needs extra help.',
    picks: picks(['mathematics', 'arithmetic', 'mental-math', 'word-problems', 'early-numeracy', 'geometry'], 'kg', 'class-8'),
  },
  {
    slug: 'story-books-by-age', title: 'Story books for children by age (English, Urdu and Islamic stories)',
    targetKeyword: 'story books for kids', keywords: ['urdu story books for kids', 'islamic story books', 'bedtime stories books', 'reading books for class 2'],
    topic: 'Help parents build a reading habit with the right story books by age (3-12): picture books, early readers, chapter books, Urdu kahaniyan, Islamic stories; reading together, building a small home library.',
    picks: picks(['children-s-story-books', 'stories-and-poetry', 'stories-of-the-prophets', 'rhymes-and-story-time']),
  },
  {
    slug: 'ramadan-activity-books-for-kids', title: 'Ramadan for kids: activity books, duas and a 30-day plan',
    targetKeyword: 'ramadan activities for kids', keywords: ['ramadan activity book', 'ramadan for kids', 'roza for kids', 'eid activities for kids', 'ramadan duas for children'],
    topic: 'Prepare children for Ramadan (expected around February 2027): explaining fasting by age, a simple 30-day activity and good-deeds plan, duas to learn, Quran goals, Eid crafts, activity books. Practical and gentle.',
    picks: picks(['ramadan-and-eid', 'daily-duas-and-sunnah', 'colouring-and-activity-books', 'islamic-educational-toys']),
  },
  {
    slug: 'back-to-school-list-by-class', title: 'Back-to-school list by class for the new school year',
    targetKeyword: 'school supplies list', keywords: ['back to school list pakistan', 'stationery list for class 1', 'school books list', 'notebooks and copies for school'],
    topic: 'A checklist for parents before the new school year (April in most of Pakistan): books, notebooks and copies, stationery, bags and lunch boxes per stage (pre-school, primary, middle); saving money, labelling, what schools usually ask for.',
    picks: picks(['stationery-and-school-supplies', 'notebooks-and-copies', 'pens-pencils-and-markers', 'school-bags-and-lunch-boxes', 'textbooks-and-books']),
  },
];
