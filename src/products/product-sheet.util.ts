/* eslint-disable prettier/prettier */
import * as ExcelJS from 'exceljs';
import { BadRequestException } from '@nestjs/common';
import { CLASS_LEVELS } from './class-levels';
import { parseWeightKg } from './price-rules.util';
import { parseCsv } from './product-import.util';
import { bookVersionProblem } from './book-versions.util';
import { toCsv } from '../analytics/utils/csv.util';

/**
 * Excel / CSV "template" for creating many products and "edit file" for changing many existing ones.
 * Pure helpers (no database): the service passes the category list in and applies the parsed rows through the normal
 * create / edit code, so every rule of the single-product form still runs there.
 */
export const SHEET_MAX_ROWS = 500;
export const SHEET_MAX_BYTES = 5_000_000;
export type SheetType = 'physical' | 'digital';
export const isSheetType = (v: unknown): v is SheetType => v === 'physical' || v === 'digital';

type Kind = 'text' | 'long' | 'money' | 'int' | 'list' | 'yesno' | 'url' | 'urls' | 'date' | 'id' | 'info';
type ListKey = 'board' | 'category' | 'class' | 'language' | 'yesno' | 'binding' | 'bookType' | 'cardStyle' | 'parcel' | 'weightUnit' | 'license' | 'status' | 'resourceType';

export interface SheetCol {
  key: string;
  header: string;
  types: 'both' | SheetType;
  /** Required for these types (publishing / saving a draft both need it). */
  required?: SheetType[];
  width: number;
  kind: Kind;
  list?: ListKey;
  hint: string;
  example: { physical: string; digital: string };
  /** Text format ('@') so Excel does not turn ISBN / SKU into numbers or dates. */
  asText?: boolean;
  /** Older heading texts that must still be understood when reading a file. */
  alias?: string[];
}

const YES_NO = ['Yes', 'No'];
export const LANGUAGES: { value: string; label: string }[] = [
  { value: 'ur', label: 'Urdu' }, { value: 'en', label: 'English' }, { value: 'ar', label: 'Arabic' }, { value: 'mixed', label: 'Urdu + English' },
];
export const BOARDS: { value: string; label: string }[] = [
  { value: 'federal', label: 'Federal Board (FBISE)' }, { value: 'punjab', label: 'Punjab Board' }, { value: 'sindh', label: 'Sindh Board' },
  { value: 'kpk', label: 'KPK Board' }, { value: 'balochistan', label: 'Balochistan Board' }, { value: 'ajk_gb', label: 'AJK / Gilgit-Baltistan' },
  { value: 'cambridge_o', label: 'Cambridge O Level' }, { value: 'cambridge_a', label: 'Cambridge A Level' }, { value: 'igcse', label: 'IGCSE' },
  { value: 'ib', label: 'IB' }, { value: 'aku_eb', label: 'Aga Khan Board (AKU-EB)' }, { value: 'madrasa', label: 'Madrasa / Wifaq' },
];
const BOOK_TYPE_LIST = [{ value: 'original', label: 'Original' }, { value: 'translation', label: 'Translation' }, { value: 'commentary', label: 'Commentary (Sharh)' }, { value: 'summary', label: 'Summary' }];
/** Same values and labels as the Add product form (web constants/resourceTypes.ts); digital only. */
export const RESOURCE_TYPE_LIST = [
  { value: 'worksheet', label: 'Worksheet' }, { value: 'lesson', label: 'Lesson' }, { value: 'assessment', label: 'Assessment and revision' }, { value: 'activity_game', label: 'Activity, game or quiz' },
  { value: 'unit_plan', label: 'Unit of work' }, { value: 'presentation', label: 'Presentation' }, { value: 'book_ebook', label: 'Book or e-book' },
  { value: 'past_paper', label: 'Past paper' }, { value: 'notes', label: 'Notes' }, { value: 'flashcards', label: 'Flashcards' }, { value: 'printable', label: 'Printable' }, { value: 'chart_poster', label: 'Chart or poster' }, { value: 'certificate', label: 'Certificate or award' }, { value: 'planner', label: 'Planner or template' },
  { value: 'other', label: 'Other' },
];
const BINDINGS = [{ value: 'paperback', label: 'Paperback' }, { value: 'hardcover', label: 'Hardcover' }, { value: 'spiral', label: 'Spiral' }];
const CARD_STYLES = [{ value: 'book', label: 'Book cover' }, { value: 'flat', label: 'Plain photo' }];
const PARCELS = [{ value: 'standard', label: 'Standard' }, { value: 'document', label: 'Document' }, { value: 'fragile', label: 'Fragile' }, { value: 'bulky', label: 'Bulky' }];
const LICENSES = [{ value: 'personal', label: 'Personal use' }, { value: 'single_classroom', label: 'One classroom' }, { value: 'school', label: 'Whole school' }, { value: 'commercial', label: 'Commercial' }];
/** Same names and values as the Add product form (VariantOptionsField). */
export const VARIANT_PRESETS: Record<string, string[]> = {
  Size: ['A4', 'A5', 'A3', 'Small', 'Medium', 'Large', 'Pocket', 'Jumbo'],
  Color: ['Black & White', 'Full Color', 'Red', 'Blue', 'Green', 'Yellow', 'White', 'Black'],
  Format: ['Paperback', 'Hardcover', 'Spiral', 'PDF', 'EPUB', 'Audio', 'Printed + Digital'],
  Language: ['Urdu', 'English', 'Arabic', 'Urdu + English', 'Arabic + Urdu'],
};
const WEIGHT_UNITS = [{ value: 'kg', label: 'kg' }, { value: 'g', label: 'g' }];

const c = (key: string, header: string, types: SheetCol['types'], kind: Kind, width: number, hint: string, ex: [string, string], extra: Partial<SheetCol> = {}): SheetCol =>
  ({ key, header, types, kind, width, hint, example: { physical: ex[0], digital: ex[1] }, ...extra });

/** Column order = what the seller sees. Required ones come first. */
export const CREATE_COLS: SheetCol[] = [
  c('title', 'Title', 'both', 'text', 38, 'Product name, 15+ characters recommended, start with a capital letter. Example: Class 5 Maths Worksheets Pack.', ['(Example) Wooden abacus counting frame for kids', '(Example) Class 5 science worksheets pack'], { required: ['physical', 'digital'] }),
  c('description', 'Description', 'both', 'long', 50, 'At least 20 characters. Do not write phone numbers, WhatsApp or e-mail here (the product is held for review).', ['A sturdy wooden counting frame that helps children learn numbers and simple sums.', 'Twenty printable worksheets covering the class 5 science syllabus with an answer key.'], { required: ['physical', 'digital'] }),
  c('price', 'Price', 'both', 'money', 12, 'Number only, in your store currency. No Rs, no commas. Write 0 only if the product is free (and Free = Yes for downloads).', ['1500', '500'], { required: ['physical', 'digital'] }),
  c('compare', 'Compare-at price', 'both', 'money', 16, 'Optional. The old price shown crossed out. Must be MORE than the price.', ['1800', '']),
  c('premium', 'Premium discount %', 'both', 'money', 14, 'Optional. Discount in % (1 to 70) for Edudeen Premium members. If this product also has a sale (Compare-at price), Premium must be at least your sale % + 5 (the minimum gap set by Edudeen). Example: sale 20% -> Premium 25% or more. Empty = your store setting.', ['', '']),
  c('category', 'Category', 'both', 'list', 34, 'Pick from the drop-down (Main > Sub). The list is on the Lists sheet.', ['', ''], { required: ['physical', 'digital'], list: 'category' }),
  c('stock', 'Stock', 'physical', 'int', 10, 'Whole number of items you have (0 to 100000). Leave empty only if Unlimited stock = Yes.', ['20', ''], { required: ['physical'] }),
  c('unlimited', 'Unlimited stock', 'physical', 'yesno', 14, 'Yes = never runs out (print on demand). Default No.', ['No', ''], { list: 'yesno' }),
  c('weight', 'Weight', 'physical', 'money', 10, 'Packed weight as a number. Needed to calculate delivery. Max 50 kg.', ['600', ''], { required: ['physical'] }),
  c('weightUnit', 'Weight unit', 'physical', 'list', 11, 'kg or g (default kg).', ['g', ''], { required: ['physical'], list: 'weightUnit' }),
  c('fileName', 'File name', 'digital', 'text', 30, 'The EXACT name of the PDF / file for this product, with extension (e.g. class5-science.pdf). You will drop the files on the upload page and they are matched by this name.', ['', 'class5-science-worksheets.pdf'], { required: ['digital'] }),
  c('free', 'Free product', 'digital', 'yesno', 12, 'Yes only if you give it away free (then Price = 0). Default No.', ['', 'No'], { list: 'yesno' }),
  c('classFrom', 'Class from', 'both', 'list', 13, 'Pick from the list. Required to publish a digital product.', ['Class 1', 'Class 5'], { list: 'class' }),
  c('classTo', 'Class to', 'both', 'list', 13, 'Pick from the list. Same as "Class from" if it is for one class.', ['Class 3', 'Class 5'], { list: 'class' }),
  c('ageMin', 'Age from', 'both', 'int', 10, 'Optional. Youngest age in years (0-99).', ['5', '']),
  c('ageMax', 'Age to', 'both', 'int', 10, 'Optional. Oldest age in years (0-99).', ['9', '']),
  c('language', 'Language', 'both', 'list', 16, 'Optional. Language of the content.', ['', 'English'], { list: 'language' }),
  c('board', 'Exam board', 'both', 'list', 22, 'Optional. Pick a board from the drop-down (same list as the Add product form). For more than one board type them separated by | (example: Punjab Board | Sindh Board) and press Yes on the warning.', ['', ''], { list: 'board' }),
  c('tags', 'Tags', 'both', 'text', 24, 'Optional. Words buyers may search, separated by | (max 30).', ['maths|abacus', 'science|worksheets']),
  c('resourceType', 'Resource type', 'digital', 'list', 22, 'Optional. What kind of resource it is. Pick from the drop-down (same list as the Add product form).', ['', ''], { list: 'resourceType' }),
  c('unit', 'Chapter / unit', 'both', 'text', 22, 'Optional. The chapter or unit of the textbook it covers, up to 80 characters. Example: Unit 3: Fractions.', ['', '']),
  c('photo1', 'Photo 1 link', 'both', 'url', 18, 'Link (https://...) to the main photo. At least 1 photo is needed to publish. Upload photos first, then paste the links.', ['', '']),
  c('photo2', 'Photo 2 link', 'both', 'url', 18, 'Optional more photos (up to 6).', ['', '']),
  c('photo3', 'Photo 3 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('photo4', 'Photo 4 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('photo5', 'Photo 5 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('photo6', 'Photo 6 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('descPictures', 'Description picture links', 'both', 'urls', 20, 'Optional. Up to 6 picture links shown under the description, separated by |.', ['', '']),
  c('samplePages', 'Look-inside page links', 'both', 'urls', 20, 'Optional. Up to 6 sample page picture links, separated by | (in page order).', ['', '']),
  c('cardStyle', 'Card style', 'both', 'list', 14, 'Book cover or Plain photo. Empty = chosen for you.', ['Plain photo', 'Book cover'], { list: 'cardStyle' }),
  c('author', 'Author', 'both', 'text', 20, 'Optional (books).', ['', '']),
  c('publisher', 'Publisher', 'both', 'text', 20, 'Optional (books).', ['', '']),
  c('edition', 'Edition', 'both', 'text', 12, 'Optional (books).', ['', '']),
  c('pages', 'Pages', 'both', 'int', 8, 'Optional. Whole number, 1 or more (no upper limit).', ['', '']),
  c('binding', 'Binding', 'both', 'list', 12, 'Optional.', ['', ''], { list: 'binding' }),
  c('bookType', 'Book type', 'both', 'list', 16, 'Optional (books). Original, Translation, Commentary (Sharh) or Summary. Empty = a normal listing.', ['', ''], { list: 'bookType' }),
  c('originalTitle', 'Original book title', 'both', 'text', 24, 'Optional. Title of the ORIGINAL book (also for the original itself). Versions of one book are linked only when BOTH the original title and the original author match.', ['', '']),
  c('originalAuthor', 'Original author', 'both', 'text', 20, 'Optional. Author of the ORIGINAL book.', ['', '']),
  c('translator', 'Translator', 'both', 'text', 18, 'Optional. Who translated this version.', ['', '']),
  c('commentator', 'Commentator (Sharh by)', 'both', 'text', 20, 'Optional. Who wrote the commentary (sharh / tashreeh).', ['', '']),
  c('series', 'Series', 'both', 'text', 20, 'Optional. Must match a series from Store settings > Product series.', ['', '']),
  c('seriesOrder', 'Position in series', 'both', 'int', 12, 'Optional. Whole number 1-999.', ['', '']),
  c('parcelType', 'Parcel type', 'physical', 'list', 13, 'Standard unless fragile, a document or bulky.', ['Standard', ''], { list: 'parcel' }),
  c('dispatchDays', 'Dispatch days', 'physical', 'int', 10, 'Optional. 1-7 working days. Empty = your store setting.', ['', '']),
  c('opt1n', 'Variant name', 'physical', 'text', 11, 'Optional. Write what the choice is called: Size, Colour, Format or any word of your own (Edition, Material...). The next boxes open after you fill this.', ['Colour', ''], { alias: ['Option 1 name'] }),
  c('opt1v', 'Variant value', 'physical', 'text', 11, 'Write the choice for THIS row (for example A4 or Red). Opens after the variant name is filled.', ['Blue', ''], { alias: ['Option 1 value'] }),
  c('opt2n', 'Variant 2 name', 'physical', 'text', 11, 'Optional.', ['', ''], { alias: ['Option 2 name'] }),
  c('opt2v', 'Variant 2 value', 'physical', 'text', 11, '', ['', ''], { alias: ['Option 2 value'] }),
  c('opt3n', 'Variant 3 name', 'physical', 'text', 11, 'Optional.', ['', ''], { alias: ['Option 3 name'] }),
  c('opt3v', 'Variant 3 value', 'physical', 'text', 11, '', ['', ''], { alias: ['Option 3 value'] }),
  c('variantPhoto', 'Variant link (photo)', 'physical', 'url', 17, 'Optional. Link (https://...) of the photo of THIS variant. Opens after the variant value is filled. A product with options: put the first variant on the product row, then each extra variant on the NEXT row with the Title left EMPTY and the option values, price and stock filled.', ['', ''], { alias: ['Variant photo link'] }),
  c('downloadLimit', 'Download limit', 'digital', 'text', 12, 'Number of downloads per buyer, or "unlimited" (default).', ['', 'unlimited']),
  c('linkExpiry', 'Link expiry (days)', 'digital', 'int', 12, 'Optional. Whole days after which the download link stops working.', ['', '']),
  c('thanks', 'Thank-you message', 'digital', 'long', 28, 'Optional message buyers see with the download.', ['', '']),
  c('stamping', 'Stamp buyer name on PDF', 'digital', 'yesno', 14, 'Yes (default) puts the buyer name on every PDF page to discourage sharing.', ['', 'Yes'], { list: 'yesno' }),
  c('preview', 'Buyer preview', 'digital', 'yesno', 12, 'Yes (default) lets buyers look at the first pages.', ['', 'Yes'], { list: 'yesno' }),
  c('license', 'Licence', 'digital', 'list', 14, 'Who may use it. Default Personal use.', ['', 'Personal use'], { list: 'license' }),
];

export const EDIT_COLS: SheetCol[] = [
  c('id', 'Product ID', 'both', 'id', 26, 'DO NOT CHANGE. This tells Edudeen which product the row is.', ['', '']),
  c('type', 'Type', 'both', 'info', 10, 'Information only.', ['', '']),
  c('title', 'Title', 'both', 'text', 38, 'At least 10 characters, start with a capital letter.', ['', '']),
  c('description', 'Description', 'both', 'long', 50, 'At least 20 characters.', ['', '']),
  c('category', 'Category', 'both', 'list', 34, 'Pick from the drop-down (Main > Sub). An empty cell keeps the current category.', ['', ''], { list: 'category' }),
  c('price', 'Price', 'both', 'money', 12, 'Number only. Products with several options or courses cannot be changed here.', ['', '']),
  c('compare', 'Compare-at price', 'both', 'money', 16, 'Old price shown crossed out. Must be more than price. Empty removes it.', ['', '']),
  c('premium', 'Premium discount %', 'both', 'money', 14, 'Discount in % (1 to 70) for Edudeen Premium members. If this product has a sale (Compare-at price), Premium must be at least your sale % + 5 (minimum gap set by Edudeen). Empty removes the product-level value (your store setting applies).', ['', '']),
  c('stock', 'Stock', 'physical', 'int', 10, 'Physical products with one option only. Whole number 0-100000.', ['', '']),
  c('weight', 'Weight', 'physical', 'text', 11, 'Weight of THIS variant (or the product). Example: 0.6 kg or 600 g (max 50 kg).', ['', '']),
  c('variantId', 'Variant ID', 'physical', 'id', 26, 'DO NOT CHANGE. Tells Edudeen which variant the row is. Leave EMPTY to add a NEW variant: put the row directly under its product, copy the Product ID into column B, then fill the variant name, value, price and stock.', ['', '']),
  c('opt1n', 'Variant name', 'physical', 'text', 11, 'What the choice is called: Size, Colour, Format... All variants of one product must use the same names. Names of existing variants cannot be changed here.', ['', '']),
  c('opt1v', 'Variant value', 'physical', 'text', 11, 'The choice for THIS variant (for example A4 or Red). Each variant needs a different combination.', ['', '']),
  c('opt2n', 'Variant 2 name', 'physical', 'text', 11, 'Optional.', ['', '']),
  c('opt2v', 'Variant 2 value', 'physical', 'text', 11, '', ['', '']),
  c('opt3n', 'Variant 3 name', 'physical', 'text', 11, 'Optional.', ['', '']),
  c('opt3v', 'Variant 3 value', 'physical', 'text', 11, '', ['', '']),
  c('variantPhoto', 'Variant link (photo)', 'physical', 'url', 17, 'Link (https://...) of the photo of THIS variant. Empty removes it.', ['', '']),
  c('classFrom', 'Class from', 'both', 'list', 13, 'Pick from the list.', ['', ''], { list: 'class' }),
  c('classTo', 'Class to', 'both', 'list', 13, 'Pick from the list.', ['', ''], { list: 'class' }),
  c('ageMin', 'Age from', 'both', 'int', 10, '0-99.', ['', '']),
  c('ageMax', 'Age to', 'both', 'int', 10, '0-99.', ['', '']),
  c('language', 'Language', 'both', 'list', 16, '', ['', ''], { list: 'language' }),
  c('board', 'Exam board', 'both', 'list', 22, 'Pick a board from the drop-down. For more than one board separate them with | (example: Punjab Board | Sindh Board).', ['', ''], { list: 'board' }),
  c('tags', 'Tags', 'both', 'text', 24, 'Separate with | (max 30).', ['', '']),
  c('resourceType', 'Resource type', 'digital', 'list', 22, 'Digital downloads: pick from the drop-down. Empty clears it.', ['', ''], { list: 'resourceType' }),
  c('unit', 'Chapter / unit', 'both', 'text', 22, 'Chapter or unit the product covers, up to 80 characters. Empty clears it.', ['', '']),
  c('photo1', 'Photo 1 link', 'both', 'url', 18, 'Link (https://...) to the main photo. Empty cells keep the current photos; fill any photo cell to replace the photo list with the links in these cells.', ['', '']),
  c('photo2', 'Photo 2 link', 'both', 'url', 18, 'Optional more photos (up to 6 here).', ['', '']),
  c('photo3', 'Photo 3 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('photo4', 'Photo 4 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('photo5', 'Photo 5 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('photo6', 'Photo 6 link', 'both', 'url', 18, 'Optional.', ['', '']),
  c('descPictures', 'Description picture links', 'both', 'urls', 20, 'Up to 6 picture links shown under the description, separated by |.', ['', '']),
  c('samplePages', 'Look-inside page links', 'both', 'urls', 20, 'Up to 6 sample page picture links, separated by | (in page order).', ['', '']),
  c('cardStyle', 'Card style', 'both', 'list', 14, 'Book cover or Plain photo.', ['', ''], { list: 'cardStyle' }),
  c('series', 'Series', 'both', 'text', 20, 'A series from Store settings.', ['', '']),
  c('seriesOrder', 'Position in series', 'both', 'int', 12, '1-999.', ['', '']),
  c('author', 'Author', 'both', 'text', 20, '', ['', '']),
  c('publisher', 'Publisher', 'both', 'text', 20, '', ['', '']),
  c('edition', 'Edition', 'both', 'text', 12, '', ['', '']),
  c('pages', 'Pages', 'both', 'int', 8, 'Whole number, 1 or more (no upper limit).', ['', '']),
  c('binding', 'Binding', 'both', 'list', 12, '', ['', ''], { list: 'binding' }),
  c('bookType', 'Book type', 'both', 'list', 16, 'Original, Translation, Commentary (Sharh) or Summary. Empty clears it.', ['', ''], { list: 'bookType' }),
  c('originalTitle', 'Original book title', 'both', 'text', 24, 'Title of the ORIGINAL book. Versions link only when BOTH original title and original author match.', ['', '']),
  c('originalAuthor', 'Original author', 'both', 'text', 20, 'Author of the ORIGINAL book.', ['', '']),
  c('translator', 'Translator', 'both', 'text', 18, '', ['', '']),
  c('commentator', 'Commentator (Sharh by)', 'both', 'text', 20, '', ['', '']),
  c('parcelType', 'Parcel type', 'physical', 'list', 13, 'Standard unless fragile, a document or bulky.', ['', ''], { list: 'parcel' }),
  c('dispatchDays', 'Dispatch days', 'physical', 'int', 10, '1-7 working days. Empty = your store setting.', ['', '']),
  c('downloadLimit', 'Download limit', 'digital', 'text', 12, 'Digital downloads: how many times a buyer can download: unlimited, 1, 3 or 5.', ['', '']),
  c('linkExpiry', 'Link expiry (days)', 'digital', 'int', 12, 'Digital downloads: whole days (1-3650) after which the link stops working. Empty = never.', ['', '']),
  c('thanks', 'Thank-you message', 'digital', 'long', 28, 'Digital downloads: message buyers see with the download.', ['', '']),
  c('stamping', 'Stamp buyer name on PDF', 'digital', 'yesno', 14, 'Digital downloads: Yes puts the buyer name on every PDF page.', ['', ''], { list: 'yesno' }),
  c('preview', 'Buyer preview', 'digital', 'yesno', 12, 'Digital downloads: Yes lets buyers look at the first pages.', ['', ''], { list: 'yesno' }),
  c('license', 'Licence', 'digital', 'list', 14, 'Digital downloads with one price only: who may use it.', ['', ''], { list: 'license' }),
  c('status', 'Status', 'both', 'list', 14, 'Change Active <-> Inactive. Draft / In review products cannot be changed here.', ['', ''], { list: 'status' }),
];

const CREATE_ORDER = ['title', 'description', 'category', 'price', 'compare', 'premium', 'free', 'stock', 'unlimited', 'weight', 'weightUnit', 'fileName', 'classFrom', 'classTo', 'language', 'photo1', 'photo2', 'photo3', 'publish',
  'opt1n', 'opt1v', 'variantPhoto', 'opt2n', 'opt2v', 'opt3n', 'opt3v', 'ageMin', 'ageMax', 'tags', 'resourceType', 'unit', 'board', 'photo4', 'photo5', 'photo6', 'descPictures', 'samplePages', 'cardStyle',
  'author', 'publisher', 'edition', 'pages', 'binding', 'bookType', 'originalTitle', 'originalAuthor', 'translator', 'commentator', 'series', 'seriesOrder', 'parcelType', 'dispatchDays',
  'downloadLimit', 'linkExpiry', 'thanks', 'stamping', 'preview', 'license', 'listed'];
CREATE_COLS.sort((x, y) => { const i = CREATE_ORDER.indexOf(x.key); const j = CREATE_ORDER.indexOf(y.key); return (i < 0 ? 999 : i) - (j < 0 ? 999 : j); });

const colsFor = (cols: SheetCol[], type: SheetType) => cols.filter((x) => x.types === 'both' || x.types === type);
export const createColumns = (type: SheetType) => colsFor(CREATE_COLS, type);
export const editColumns = (type: SheetType | 'mixed') => (type === 'mixed' ? EDIT_COLS : colsFor(EDIT_COLS, type));

const normH = (s: string) => String(s ?? '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '');
const norm = (s: string) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Flattened category paths for the drop-down ("Main > Sub > Sub"), sorted; `byPath` resolves a typed value back to ids. */
export interface CatNode { _id: string; name: string; parentId?: string | null; sortOrder?: number }
export interface CategoryChoice { path: string; id: string; rootId: string; depth: number; leafName: string }
export function flattenCategories(nodes: CatNode[]): CategoryChoice[] {
  const byId = new Map(nodes.map((n) => [String(n._id), n]));
  const out: CategoryChoice[] = [];
  for (const n of nodes) {
    const chain: CatNode[] = [];
    let cur: CatNode | undefined = n;
    const seen = new Set<string>();
    while (cur && !seen.has(String(cur._id)) && chain.length < 5) { seen.add(String(cur._id)); chain.unshift(cur); cur = cur.parentId ? byId.get(String(cur.parentId)) : undefined; }
    if (cur) continue; // parent missing / too deep: skip this node
    out.push({ path: chain.map((x) => x.name.trim()).join(' > '), id: String(n._id), rootId: String(chain[0]._id), depth: chain.length, leafName: n.name.trim() });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Typed category -> ids. Accepts the full path or a leaf name that is unique. */
export function resolveCategory(text: string, choices: CategoryChoice[]): { rootId: string; subId: string | null } | { error: string } {
  const t = norm(text.replace(/\s*[>›»/]\s*/g, ' > '));
  if (!t) return { error: 'Category is required. Pick one from the drop-down.' };
  const exact = choices.find((x) => norm(x.path) === t);
  const hit = exact ?? (() => { const l = choices.filter((x) => norm(x.leafName) === t); return l.length === 1 ? l[0] : null; })();
  if (!hit) {
    const many = choices.filter((x) => norm(x.leafName) === t).length > 1;
    return { error: many ? `Category "${text}" exists in more than one place. Pick the full "Main > Sub" name from the drop-down.` : `Category "${text}" was not found. Pick one from the drop-down.` };
  }
  return { rootId: hit.rootId, subId: hit.depth > 1 ? hit.id : null };
}

const labelsOf = (l: { label: string }[]) => l.map((x) => x.label);
function listValues(key: ListKey, cats: CategoryChoice[]): string[] {
  switch (key) {
    case 'category': return cats.map((x) => x.path);
    case 'class': return CLASS_LEVELS.map((x) => x.label);
    case 'language': return labelsOf(LANGUAGES);
    case 'board': return labelsOf(BOARDS);
    case 'yesno': return YES_NO;
    case 'binding': return labelsOf(BINDINGS);
    case 'bookType': return labelsOf(BOOK_TYPE_LIST);
    case 'cardStyle': return labelsOf(CARD_STYLES);
    case 'parcel': return labelsOf(PARCELS);
    case 'weightUnit': return labelsOf(WEIGHT_UNITS);
    case 'license': return labelsOf(LICENSES);
    case 'status': return ['Active', 'Inactive'];
    case 'resourceType': return labelsOf(RESOURCE_TYPE_LIST);
  }
}

// ── Workbook building ────────────────────────────────────────────────────────────────────────────
const NAVY = 'FF0F3354'; const RED = 'FF174771'; const BLUE = 'FFDCE6F1'; const GREY = 'FF98A2B3';
const colLetter = (n: number) => { let s = ''; for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s; return s; };

function addLists(wb: ExcelJS.Workbook, cats: CategoryChoice[], keys: ListKey[], withVariants = false): Map<string, string> {
  const ws = wb.addWorksheet('Lists');
  const ref = new Map<string, string>();
  keys.forEach((k, i) => {
    const vals = listValues(k, cats);
    const col = colLetter(i + 1);
    ws.getCell(`${col}1`).value = { board: 'Exam boards', category: 'Categories', class: 'Classes', language: 'Languages', yesno: 'Yes / No', binding: 'Binding', bookType: 'Book type', cardStyle: 'Card style', parcel: 'Parcel type', weightUnit: 'Weight unit', license: 'Licence', status: 'Status', resourceType: 'Resource type' }[k];
    ws.getCell(`${col}1`).font = { bold: true };
    vals.forEach((v, r) => { ws.getCell(`${col}${r + 2}`).value = v; });
    ws.getColumn(i + 1).width = k === 'category' ? 50 : 20;
    ref.set(k, `Lists!$${col}$2:$${col}$${Math.max(2, vals.length + 1)}`);
  });
  if (withVariants) {
    const names = Object.keys(VARIANT_PRESETS);
    const nameCol = keys.length + 1;
    const NL = colLetter(nameCol);
    ws.getCell(`${NL}1`).value = 'Variant names'; ws.getCell(`${NL}1`).font = { bold: true }; ws.getColumn(nameCol).width = 18;
    names.forEach((n, i) => { ws.getCell(`${NL}${i + 2}`).value = n; });
    ref.set('variantName', `Lists!$${NL}$2:$${NL}$${names.length + 1}`);
    const firstVal = nameCol + 1; const lastVal = nameCol + names.length;
    names.forEach((n, i) => {
      const L = colLetter(firstVal + i);
      ws.getCell(`${L}1`).value = n; ws.getCell(`${L}1`).font = { bold: true }; ws.getColumn(firstVal + i).width = 18;
      VARIANT_PRESETS[n].forEach((v, r) => { ws.getCell(`${L}${r + 2}`).value = v; });
    });
    const allCol = lastVal + 1; const AL = colLetter(allCol);
    const all = [...new Set(Object.values(VARIANT_PRESETS).flat())];
    ws.getCell(`${AL}1`).value = 'All variant values'; ws.getCell(`${AL}1`).font = { bold: true }; ws.getColumn(allCol).width = 20;
    all.forEach((v, r) => { ws.getCell(`${AL}${r + 2}`).value = v; });
    ref.set('vvHead', `Lists!$${colLetter(firstVal)}$1:$${colLetter(lastVal)}$1`);
    ref.set('vvFirst', `Lists!$${colLetter(firstVal)}$2`);
    ref.set('vvAll', `Lists!$${AL}$2:$${AL}$${all.length + 1}`);
  }
  return ref;
}

function validationFor(col: SheetCol, ref: Map<string, string>): ExcelJS.DataValidation | null {
  const base = { allowBlank: true, showErrorMessage: true, showInputMessage: true, errorStyle: 'stop' as const, promptTitle: col.header, prompt: col.hint.slice(0, 250) };
  switch (col.kind) {
    case 'list': case 'yesno':
      return col.key === 'board'
        ? ({ ...base, type: 'list', formulae: [ref.get('board')!], errorStyle: 'warning', errorTitle: 'Exam board', error: 'This is not in the list. Press Yes only if you typed several boards separated by |.' } as any)
        : ({ ...base, type: 'list', formulae: [ref.get(col.list ?? 'yesno')!], errorTitle: col.header, error: `Choose a value from the drop-down list for "${col.header}".` } as any);
    case 'money':
      if (col.key === 'premium') return { ...base, type: 'decimal', operator: 'between', formulae: [1, 70], errorTitle: col.header, error: 'Premium discount must be a number from 1 to 70 (no % sign).' } as any;
      return { ...base, type: 'decimal', operator: 'greaterThanOrEqual', formulae: [0], errorTitle: col.header, error: `${col.header} must be a plain number (no Rs, no commas), 0 or more.` } as any;
    case 'int':
      if (col.key === 'pages') return { ...base, type: 'whole', operator: 'greaterThanOrEqual', formulae: [1], errorTitle: col.header, error: `${col.header} must be a whole number, 1 or more.` } as any;
      return { ...base, type: 'whole', operator: 'between', formulae: [0, 100000], errorTitle: col.header, error: `${col.header} must be a whole number.` } as any;
    case 'url': case 'urls':
      return { ...base, type: 'custom', formulae: [`ISNUMBER(SEARCH("http",{CELL}))`], errorTitle: col.header, error: 'Paste a full link that starts with https://' } as any;
    case 'text': case 'long': case 'date': case 'id': case 'info': default:
      return col.kind === 'text' || col.kind === 'long' || col.kind === 'date' ? ({ ...base, type: 'textLength', operator: 'lessThanOrEqual', formulae: [col.kind === 'long' ? 20000 : 300], errorTitle: col.header, error: 'Too long.' } as any) : null;
  }
}

function styleHeader(cell: ExcelJS.Cell, required: boolean, note: string) {
  cell.font = { bold: true, color: { argb: required ? 'FFFFFFFF' : NAVY } };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: required ? RED : BLUE } };
  cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  if (note) cell.note = { texts: [{ text: `${required ? 'REQUIRED. ' : 'Optional. '}${note}` }], margins: { insetmode: 'custom', inset: [0.1, 0.1, 0.1, 0.1] } } as any;
}

function applyColumnValidation(ws: ExcelJS.Worksheet, cols: SheetCol[], ref: Map<string, string>, firstRow: number, lastRow: number, colOffset = 0) {
  cols.forEach((col, i) => {
    const colN = i + 1 + colOffset;
    const L = colLetter(colN);
    const dv = validationFor(col, ref);
    if (col.asText) ws.getColumn(colN).numFmt = '@';
    if (!dv) return;
    addRangeValidation(ws, L, firstRow, lastRow, dv);
  });
}

/** ONE rule per column range (a rule per cell makes the file slow to open and to read back). The custom formula is relative to the first cell. */
function addRangeValidation(ws: ExcelJS.Worksheet, L: string, firstRow: number, lastRow: number, dv: ExcelJS.DataValidation) {
  const first = `${L}${firstRow}`;
  const formulae = (dv.formulae as any[]).map((f) => (typeof f === 'string' ? f.replace('{CELL}', first) : f));
  (ws as any).dataValidations.add(`${first}:${L}${lastRow}`, { ...dv, formulae });
}

// ── Sheet layout (shared by the create template and the edit file) ────────────────────────────────
const HEAD_ROW = 4;
export const DATA_START = 5;
const dataEnd = () => DATA_START + SHEET_MAX_ROWS - 1;
const WHITE = 'FFFFFFFF'; const INK = 'FF1D2939'; const LINE = 'FFD0D5DD';
const BAND = ['FFE4EBF3', 'FFEEF2F7'];

/** Light "example" text in the first row. It is replaced as soon as the seller types, and is ignored on upload if left untouched. */
export const PLACEHOLDERS: Record<string, { physical: string; digital: string }> = {
  title: { physical: 'Example: Wooden abacus counting frame for kids', digital: 'Example: Class 5 Science Worksheets Pack' },
  description: { physical: 'Example: A sturdy wooden counting frame that helps children learn numbers and simple sums.', digital: 'Example: Twenty printable worksheets covering the class 5 science syllabus, with an answer key.' },
  category: { physical: 'Choose from the list', digital: 'Choose from the list' },
  classFrom: { physical: 'Choose class', digital: 'Choose class' },
  classTo: { physical: 'Choose class', digital: 'Choose class' },
  tags: { physical: 'Example: maths | abacus | counting', digital: 'Example: science | worksheets | class 5' },
  fileName: { physical: '', digital: 'Example: class5-science.pdf' },
  photo1: { physical: 'Example: https://your-picture-link.jpg', digital: 'Example: https://your-picture-link.jpg' },
};
const placeholderOf = (key: string, type: SheetType) => PLACEHOLDERS[key]?.[type] ?? '';

const GROUP_OF: Record<string, string> = {
  title: 'PRODUCT', description: 'PRODUCT', category: 'PRODUCT', price: 'PRICE', compare: 'PRICE', premium: 'PRICE', free: 'PRICE',
  stock: 'STOCK & WEIGHT', unlimited: 'STOCK & WEIGHT', weight: 'STOCK & WEIGHT', weightUnit: 'STOCK & WEIGHT', fileName: 'PRODUCT FILE',
  classFrom: 'WHO IT IS FOR', classTo: 'WHO IT IS FOR', language: 'WHO IT IS FOR', photo1: 'PHOTOS', photo2: 'PHOTOS', photo3: 'PHOTOS', publish: 'PUBLISH',
  opt1n: 'VARIANTS (SIZE, COLOUR...)', opt1v: 'VARIANTS (SIZE, COLOUR...)', opt2n: 'VARIANTS (SIZE, COLOUR...)', opt2v: 'VARIANTS (SIZE, COLOUR...)', opt3n: 'VARIANTS (SIZE, COLOUR...)', opt3v: 'VARIANTS (SIZE, COLOUR...)', variantPhoto: 'VARIANTS (SIZE, COLOUR...)',
  id: 'YOUR PRODUCT', type: 'YOUR PRODUCT', status: 'VISIBILITY',
};

/** Title banner, instruction line, coloured group band, header row, thin borders, frozen panes, product numbers, filters. */
function layoutProductsSheet(ws: ExcelJS.Worksheet, o: { title: string; tip: string; cols: SheetCol[]; type: SheetType | null; numbered: 'title' | 'id'; lastRow?: number }) {
  const { cols } = o;
  const lastCol = cols.length + 1;
  ws.columns = [{ width: 7 }, ...cols.map((x) => ({ width: x.width }))];
  // banner
  for (let k = 1; k <= Math.min(lastCol, 30); k++) ws.getCell(1, k).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
  ws.mergeCells(1, 1, 1, 6);
  const t = ws.getCell(1, 1); t.value = o.title; t.font = { bold: true, size: 16, color: { argb: WHITE } }; t.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 34;
  for (let k = 1; k <= Math.min(lastCol, 30); k++) ws.getCell(2, k).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
  ws.mergeCells(2, 1, 2, 12);
  const tip = ws.getCell(2, 1); tip.value = o.tip; tip.font = { size: 10.5, color: { argb: 'FF475467' } }; tip.alignment = { vertical: 'middle', wrapText: true, indent: 1 };
  ws.getRow(2).height = 48;
  // group band (row 3) over runs of the same group
  let start = 2; let bandIx = 0;
  const groups = cols.map((x) => GROUP_OF[x.key] ?? 'MORE DETAILS (OPTIONAL)');
  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && i > 0 && groups[i] === groups[i - 1]) continue;
    if (i > 0) {
      const from = start; const to = i + 1; // columns are offset by 1 (No.)
      if (to > from) ws.mergeCells(3, from, 3, to);
      const cell = ws.getCell(3, from); cell.value = groups[i - 1];
      cell.font = { bold: true, size: 9, color: { argb: NAVY } }; cell.alignment = { horizontal: 'center', vertical: 'middle' };
      for (let k = from; k <= to; k++) ws.getCell(3, k).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BAND[bandIx % BAND.length] } };
      bandIx++;
      start = i + 2;
    }
  }
  ws.getRow(3).height = 20;
  // header row
  ws.getRow(HEAD_ROW).height = 46;
  const noH = ws.getCell(HEAD_ROW, 1); noH.value = 'No.'; noH.font = { bold: true, color: { argb: 'FF475467' } }; noH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAECF0' } }; noH.alignment = { vertical: 'middle', horizontal: 'center' };
  noH.note = { texts: [{ text: 'Product number. It fills itself in when you write a title. A row with an empty title is another variant of the product above.' }] } as any;
  cols.forEach((x, i) => {
    const req = !!(o.type && x.required?.includes(o.type));
    const cell = ws.getCell(HEAD_ROW, i + 2);
    cell.value = x.header + (req ? ' *' : '');
    styleHeader(cell, req, x.hint);
    if (o.type === null && (x.key === 'id' || x.key === 'type')) { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAECF0' } }; cell.font = { bold: true, color: { argb: 'FF475467' } }; }
  });
  // body: thin borders, vertical centre, text format for text-like columns
  const end = o.lastRow ?? dataEnd();
  for (let k = 1; k <= lastCol; k++) {
    const col = ws.getColumn(k);
    col.border = { top: { style: 'thin', color: { argb: LINE } }, left: { style: 'thin', color: { argb: LINE } }, bottom: { style: 'thin', color: { argb: LINE } }, right: { style: 'thin', color: { argb: LINE } } };
    col.alignment = { vertical: 'middle', horizontal: k === 1 ? 'center' : 'left' };
    const def = cols[k - 2];
    if (def && (def.asText || def.kind === 'text' || def.kind === 'long' || def.kind === 'url' || def.kind === 'urls' || def.kind === 'date' || def.kind === 'id' || def.kind === 'info')) col.numFmt = '@';
  }
  // product numbers
  const keyCol = colLetter(cols.findIndex((x) => x.key === (o.numbered === 'id' ? 'id' : 'title')) + 2);
  const lastL = colLetter(lastCol);
  for (let r = DATA_START; r <= end; r++) {
    const f = o.numbered === 'id'
      ? `IF(${keyCol}${r}<>"",ROW()-${HEAD_ROW},"")`
      : `IF(${keyCol}${r}<>"",COUNTA(${keyCol}$${DATA_START}:${keyCol}${r}),IF(COUNTA(C${r}:${lastL}${r})>0,"↳",""))`;
    const cell = ws.getCell(r, 1); cell.value = { formula: f, result: '' } as any; cell.font = { color: { argb: 'FF98A2B3' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF9FAFB' } };
  }
  ws.views = [{ state: 'frozen', xSplit: 2, ySplit: HEAD_ROW, topLeftCell: `C${DATA_START}`, activeCell: `B${DATA_START}` }];
  ws.autoFilter = { from: { row: HEAD_ROW, column: 1 }, to: { row: HEAD_ROW, column: lastCol } };
}

/** Light grey italic example text in the first row; turns into normal dark text as soon as the cell holds something else. */
function addPlaceholders(ws: ExcelJS.Worksheet, cols: SheetCol[], type: SheetType) {
  let priority = 1;
  cols.forEach((x, i) => {
    const text = placeholderOf(x.key, type);
    if (!text) return;
    const L = colLetter(i + 2);
    const cell = ws.getCell(`${L}${DATA_START}`);
    cell.value = text; cell.font = { italic: true, color: { argb: 'FF98A2B3' } };
    ws.addConditionalFormatting({ ref: `${L}${DATA_START}`, rules: [{ type: 'expression', priority: priority++, formulae: [`${L}${DATA_START}<>"${text}"`], style: { font: { italic: false, color: { argb: INK } } } as any }] });
  });
}

const STEPS: [string, string][] = [
  ['Fill the Products sheet', 'One product per row, starting at row 5. Dark blue headings (with *) are required, light ones are optional. The light grey example in row 5 disappears when you type over it.'],
  ['Use the drop-downs', 'Category, Class, Language, Yes/No and more have a small arrow in the cell. Pick from it. If you type something that is not allowed, Excel stops you and tells you why.'],
  ['Click a heading or a cell to read help', 'Every heading has a red corner note, and a yellow tip shows when you select a cell.'],
  ['Photos need links', 'Excel cannot hold picture files. Upload your photos first (Add product > Photos, or any image site) and paste the https:// link in Photo 1 link, Photo 2 link...'],
  ['Digital products: write the file name', 'Write the exact name of the PDF (example: class5-science.pdf). On the Bulk upload page press "Upload filled template", then drop all your PDFs together: each one goes to the row with the same name.'],
  ['Upload and publish', 'Save the file (keep .xlsx or save as CSV UTF-8) and upload it on Bulk upload > Upload filled template. Check every row, fix anything shown in red, then press Publish (or Save all as drafts).'],
];
const MISTAKES = [
  'Price with Rs, a comma or text (write 1500, not Rs 1,500).',
  'Category typed by hand: pick it from the drop-down so the name matches exactly.',
  'Class from is after Class to.',
  'Phone numbers, WhatsApp or e-mail inside the title or description (the product is held for review).',
  'Two variants with the same option values, or different option names on different rows of the same product.',
  'Digital: File name does not match the PDF you drop (spelling, extension).',
];
const NOT_IN_TEMPLATE = 'Not in this template (add later on the product, or use the bulk offers bar): platform sales, product video, extra download files, classroom / school licence prices, category-specific details, free sample file.';

function instructionSheet(wb: ExcelJS.Workbook, o: { heading: string; currency?: string | null; cols: SheetCol[]; type: SheetType | null; variantsExample: boolean; steps?: [string, string][] }) {
  const ins = wb.addWorksheet('How to fill', { properties: { tabColor: { argb: NAVY } }, views: [{ showGridLines: false }] });
  ins.getColumn(1).width = 6; ins.getColumn(2).width = 34; ins.getColumn(3).width = 12; ins.getColumn(4).width = 70; ins.getColumn(5).width = 42;
  for (let k = 1; k <= 5; k++) ins.getCell(1, k).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
  ins.mergeCells('A1:E1'); const h = ins.getCell('A1'); h.value = o.heading; h.font = { bold: true, size: 16, color: { argb: WHITE } }; h.alignment = { vertical: 'middle', indent: 1 }; ins.getRow(1).height = 34;
  ins.mergeCells('A2:E2'); const s = ins.getCell('A2'); s.value = `Prices are in your store currency${o.currency ? ` (${o.currency})` : ''}. Up to ${SHEET_MAX_ROWS} products per file.`; s.font = { color: { argb: INK } }; s.alignment = { indent: 1, vertical: 'middle' }; ins.getRow(2).height = 22;
  let r = 4;
  const section = (text: string) => { ins.mergeCells(r, 1, r, 5); const c = ins.getCell(r, 1); c.value = text; c.font = { bold: true, size: 12, color: { argb: NAVY } }; c.border = { bottom: { style: 'medium', color: { argb: NAVY } } }; ins.getRow(r).height = 22; r++; };

  section('How it works');
  const steps: [string, string][] = o.steps ?? STEPS;
  steps.forEach(([title, body], i) => {
    const n = ins.getCell(r, 1); n.value = i + 1; n.font = { bold: true, color: { argb: WHITE } }; n.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: RED } }; n.alignment = { horizontal: 'center', vertical: 'middle' };
    const t = ins.getCell(r, 2); t.value = title; t.font = { bold: true }; t.alignment = { vertical: 'middle', wrapText: true };
    ins.mergeCells(r, 3, r, 5); const b = ins.getCell(r, 3); b.value = body; b.alignment = { wrapText: true, vertical: 'middle' };
    ins.getRow(r).height = 44; r++;
  });

  r++;
  // colour legend
  const lg = ins.getCell(r, 2); lg.value = 'Required column'; lg.font = { bold: true, color: { argb: WHITE } }; lg.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: RED } }; lg.alignment = { horizontal: 'center' };
  const lg2 = ins.getCell(r, 3); lg2.value = 'Optional'; lg2.font = { bold: true, color: { argb: NAVY } }; lg2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } }; lg2.alignment = { horizontal: 'center' };
  r += 2;
  if (o.variantsExample) {
    section('Products with options (size, colour...)');
    ins.mergeCells(r, 1, r, 5); const v = ins.getCell(r, 1); v.value = 'Write the first variant on the product row. Write each extra variant on the NEXT row, leave Title empty and fill only the option values, price, stock and (optional) Variant photo link. The No. column shows an arrow for these rows.'; v.alignment = { wrapText: true, vertical: 'top' }; ins.getRow(r).height = 34; r++;
    const head = ['No.', 'Title', 'Price', 'Stock', 'Option 1 name / value'];
    head.forEach((x, i) => { const c = ins.getCell(r, i + 1); c.value = x; c.font = { bold: true, color: { argb: NAVY } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } }; });
    r++;
    [['1', 'Islamic Qaida for kids', '400', '10', 'Size / A4'], ['↳', '', '600', '5', 'Size / A5'], ['↳', '', '800', '2', 'Size / A3'], ['2', 'Wooden abacus for kids', '900', '3', '(no options)']].forEach((row) => { row.forEach((x, i) => { const c = ins.getCell(r, i + 1); c.value = x; c.border = { bottom: { style: 'thin', color: { argb: LINE } } }; }); r++; });
    r++;
  }
  section('Common mistakes');
  MISTAKES.forEach((m) => { ins.mergeCells(r, 1, r, 5); const c = ins.getCell(r, 1); c.value = `•  ${m}`; c.alignment = { indent: 1, wrapText: true }; r++; });
  r++;
  if (o.type) { ins.mergeCells(r, 1, r, 5); const c = ins.getCell(r, 1); c.value = NOT_IN_TEMPLATE; c.font = { italic: true, color: { argb: 'FF667085' } }; c.alignment = { wrapText: true, vertical: 'top', indent: 1 }; ins.getRow(r).height = 48; r += 2; }
  section('What to write in each column');
  ['', 'Column', 'Required?', 'What to write', 'Example'].forEach((x, i) => { const c = ins.getCell(r, i + 1); c.value = x; c.font = { bold: true, color: { argb: WHITE } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; });
  r++;
  o.cols.forEach((x) => {
    const req = !!(o.type && x.required?.includes(o.type));
    ins.getCell(r, 2).value = x.header; ins.getCell(r, 2).font = { bold: true };
    ins.getCell(r, 3).value = req ? 'Required' : 'Optional'; ins.getCell(r, 3).font = { bold: true, color: { argb: req ? NAVY : 'FF667085' } };
    ins.getCell(r, 4).value = x.hint; ins.getCell(r, 4).alignment = { wrapText: true, vertical: 'top' };
    const ex = o.type ? (placeholderOf(x.key, o.type) || x.example[o.type]) : '';
    ins.getCell(r, 5).value = ex; ins.getCell(r, 5).font = { italic: true, color: { argb: 'FF667085' } }; ins.getCell(r, 5).alignment = { wrapText: true, vertical: 'top' };
    for (let k = 1; k <= 5; k++) ins.getCell(r, k).border = { bottom: { style: 'thin', color: { argb: LINE } } };
    r++;
  });
  return ins;
}

/** Each variant box looks locked (grey) and refuses typing until the box before it is filled: name -> value -> photo link, then the next variant name. */
function lockVariantChain(ws: ExcelJS.Worksheet, cols: SheetCol[], ref: Map<string, string>) {
  const chain: [string, string][] = [['opt1v', 'opt1n'], ['variantPhoto', 'opt1v'], ['opt2n', 'opt1v'], ['opt2v', 'opt2n'], ['opt3n', 'opt2v'], ['opt3v', 'opt3n']];
  const L = (key: string) => colLetter(cols.findIndex((x) => x.key === key) + 2);
  const range = (key: string) => `${L(key)}${DATA_START}:${L(key)}${dataEnd()}`;
  const base = (col: SheetCol) => ({ allowBlank: true, showErrorMessage: true, showInputMessage: true, promptTitle: col.header.slice(0, 32), prompt: col.hint.slice(0, 250), errorTitle: col.header.slice(0, 32) });
  let priority = 500;
  // Drop-downs like the Add product form: variant names, and the values that belong to the chosen name (any word can still be typed after the warning).
  for (const nk of ['opt1n', 'opt2n', 'opt3n']) {
    if (cols.findIndex((x) => x.key === nk) < 0) continue;
    (ws as any).dataValidations.add(range(nk), { ...base(cols.find((x) => x.key === nk)!), type: 'list', formulae: [ref.get('variantName')!], errorStyle: 'warning', error: 'This is not in the list. Press Yes to use your own word (for example Edition).' });
  }
  for (const [vk, nk] of [['opt1v', 'opt1n'], ['opt2v', 'opt2n'], ['opt3v', 'opt3n']]) {
    if (cols.findIndex((x) => x.key === vk) < 0) continue;
    const name = `${L(nk)}${DATA_START}`; const head = ref.get('vvHead')!; const first = ref.get('vvFirst')!; const all = ref.get('vvAll')!;
    const f = `IFERROR(OFFSET(${first},0,MATCH(${name},${head},0)-1,COUNTA(OFFSET(${first},0,MATCH(${name},${head},0)-1,20,1)),1),${all})`;
    (ws as any).dataValidations.add(range(vk), { ...base(cols.find((x) => x.key === vk)!), type: 'list', formulae: [f], errorStyle: 'warning', error: 'This is not in the list. Press Yes to use your own word (for example Pink).' });
  }
  for (const [key, prev] of chain) {
    const idx = cols.findIndex((x) => x.key === key); if (idx < 0 || cols.findIndex((x) => x.key === prev) < 0) continue;
    const col = cols[idx]; const prevCol = cols.find((x) => x.key === prev)!;
    const me = L(key); const pv = L(prev);
    const first = `${me}${DATA_START}`; const prevFirst = `${pv}${DATA_START}`;
    // looks locked until the box before it is filled
    ws.addConditionalFormatting({ ref: range(key), rules: [{ type: 'expression', priority: priority++, formulae: [`LEN(${prevFirst})=0`], style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9ECF1' }, bgColor: { argb: 'FFE9ECF1' } }, font: { color: { argb: 'FFB4BBC6' } } } as any }] });
    if (col.kind === 'url') {
      (ws as any).dataValidations.add(range(key), {
        type: 'custom', allowBlank: true, showErrorMessage: true, showInputMessage: true, errorStyle: 'stop', formulae: [`AND(LEN(${prevFirst})>0,ISNUMBER(SEARCH("http",${first})))`],
        promptTitle: col.header.slice(0, 32), prompt: col.hint.slice(0, 250), errorTitle: col.header.slice(0, 32),
        error: `Fill "${prevCol.header}" first, then paste a full link that starts with https://`,
      });
    }
  }
}
const MAX_OPTION_LEN = 40;

export async function buildCreateWorkbook(type: SheetType, cats: CategoryChoice[], currency: string | null | undefined): Promise<Buffer> {
  const cols = createColumns(type);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Edudeen';
  const ws = wb.addWorksheet('Products', { properties: { tabColor: { argb: 'FF2F6AA8' } } });
  const listKeys: ListKey[] = ['category', 'board', 'class', 'language', 'yesno', 'binding', 'bookType', 'cardStyle', 'parcel', 'weightUnit', 'license', 'resourceType'];
  layoutProductsSheet(ws, {
    title: `EDUDEEN  |  Add ${type === 'physical' ? 'physical' : 'digital'} products`,
    tip: `Write one product per row, starting at row ${DATA_START}. Dark blue headings (with *) are required, light ones are optional. Pick Category, Class and other drop-down fields from the small arrow. Extra optional columns (book details, more photos, delivery size...) are on the right. The light grey example in row ${DATA_START} disappears when you start typing. ${type === 'physical' ? 'Variants (size, colour): pick the Variant name from the drop-down, then the next box opens (Variant value, Variant link, then more variants). Each extra variant goes on the next row with the Title left empty.' : 'Write the exact PDF file name, then drop your PDFs on the upload page.'}`,
    cols, type, numbered: 'title',
  });
  const ref = addLists(wb, cats, listKeys, type === 'physical');
  applyColumnValidation(ws, cols, ref, DATA_START, dataEnd(), 1);
  if (type === 'physical') lockVariantChain(ws, cols, ref);
  addPlaceholders(ws, cols, type);
  instructionSheet(wb, { heading: `How to fill the ${type === 'physical' ? 'physical' : 'digital'} products template`, currency, cols, type, variantsExample: type === 'physical' });
  wb.views = [{ x: 0, y: 0, width: 14000, height: 9000, firstSheet: 0, activeTab: 0, visibility: 'visible' }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function createTemplateCsv(type: SheetType): string {
  const cols = createColumns(type);
  // A CSV cannot hold colours or drop-downs, so it carries the same guide rows as plain text: title, tip, group labels, headings (with * = required), grey example row.
  const blank = (first: string) => ['', ...cols.map(() => '')].map((_, i) => (i === 0 ? first : ''));
  const tip = `Write one product per row below the headings. Headings with * are required. Do not change the headings. The "Example:" texts are ignored if you leave them. Pick Category / Class / Language values exactly as in the Excel template's Lists sheet.${type === 'physical' ? ' Extra variants of a product: next row, Title empty, fill the option values, price and stock.' : ' Write the exact PDF file name, then drop the PDFs on the upload page.'}`;
  const groupRow = ['', ...cols.map((x) => GROUP_OF[x.key] ?? 'MORE DETAILS (OPTIONAL)')];
  const heads = ['No.', ...cols.map((x) => x.header + (x.required?.includes(type) ? ' *' : ''))];
  return toCsv(blank(`EDUDEEN | Add ${type} products`), [blank(tip), groupRow, heads, ['1', ...cols.map((x) => placeholderOf(x.key, type))]]);
}

// ── Reading a workbook / CSV into plain rows ──────────────────────────────────────────────────────
function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(12)));
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (v instanceof Date) { const p = (n: number) => String(n).padStart(2, '0'); return `${v.getUTCFullYear()}-${p(v.getUTCMonth() + 1)}-${p(v.getUTCDate())} ${p(v.getUTCHours())}:${p(v.getUTCMinutes())}`; }
  const o: any = v;
  if (o.richText) return o.richText.map((t: any) => t.text).join('').trim();
  if (o.result !== undefined && o.result !== null) return cellText(o.result);
  if (o.text !== undefined) return String(o.text).trim();
  if (o.hyperlink) return String(o.hyperlink).trim();
  return '';
}

export interface RawSheet { headers: string[]; rows: { sheetRow: number; cells: Record<string, string> }[] }

/** Read the sheet named Products (or the first sheet) of an .xlsx, or a CSV. The heading row is found automatically (the template has a banner above it); cells are keyed by the normalised header and sheetRow is the real row number. */
export async function readSheet(buffer: Buffer, wanted: SheetCol[]): Promise<RawSheet> {
  if (!buffer?.length) throw new BadRequestException('The file is empty.');
  if (buffer.length > SHEET_MAX_BYTES) throw new BadRequestException('The file is too large (limit 5 MB).');
  const keyOf = new Map(wanted.flatMap((x) => [x.header, ...(x.alias ?? [])].map((h) => [normH(h), x.key] as [string, string])));
  let table: { n: number; cells: string[] }[] = [];
  const isZip = buffer.subarray(0, 2).toString('latin1') === 'PK';
  if (isZip) {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buffer as any); } catch { throw new BadRequestException('Could not open this Excel file. Save it again as .xlsx and upload.'); }
    const ws = wb.getWorksheet('Products') ?? wb.worksheets[0];
    if (!ws) throw new BadRequestException('The file has no sheet.');
    const max = Math.min(ws.rowCount, DATA_START + SHEET_MAX_ROWS + 6000);
    for (let r = 1; r <= max; r++) {
      const row = ws.getRow(r);
      const cells: string[] = [];
      for (let k = 1; k <= ws.columnCount; k++) cells.push(cellText(row.getCell(k).value));
      if (cells.some((x) => x !== '')) table.push({ n: r, cells });
    }
  } else {
    if (buffer.includes(0)) throw new BadRequestException('This does not look like an Excel or CSV file.');
    table = parseCsv(buffer.toString('utf8')).map((cells, i) => ({ n: i + 1, cells }));
  }
  const mapOf = (cells: string[]) => cells.map((h) => keyOf.get(normH(h.replace(/\*/g, ''))) ?? '');
  // The heading row = the row among the first 25 with the most DIFFERENT known headings (the banner / group band above it can repeat a word).
  let hIdx = -1; let best = 2;
  table.slice(0, 25).forEach((r, i) => { const n = new Set(mapOf(r.cells).filter(Boolean)).size; if (n > best) { best = n; hIdx = i; } });
  if (hIdx < 0) throw new BadRequestException('Could not find the heading row (Title, Description, Price ...). Use the template you downloaded and keep its headings.');
  const heads = mapOf(table[hIdx].cells);
  const rows = table.slice(hIdx + 1).map((r) => {
    const cells: Record<string, string> = {};
    heads.forEach((k, idx) => { if (k) cells[k] = (r.cells[idx] ?? '').toString().trim(); });
    return { sheetRow: r.n, cells };
  }).filter((r) => Object.values(r.cells).some((v) => v !== ''));
  if (!rows.length) throw new BadRequestException('The file has the headings but no product rows yet.');
  return { headers: heads.filter(Boolean), rows };
}
// ── Cell parsing helpers ─────────────────────────────────────────────────────────────────────────
const defuse = (s: string) => s.replace(/^[=+\-@\t\r]+/, (m) => (/^[+\-]\d/.test(s) ? m : '')).trim();
const moneyText = (s: string) => s.replace(/(rs\.?|pkr|usd|\$|,)/gi, '').trim();
export const yesNo = (s: string, dflt: boolean): boolean | 'bad' => { const t = s.trim().toLowerCase(); if (!t) return dflt; if (/^(yes|y|true|1|haan|han)$/.test(t)) return true; if (/^(no|n|false|0|nahi|nahin)$/.test(t)) return false; return 'bad'; };
const mapLabel = (s: string, list: { value: string; label: string }[]) => { const t = norm(s); return list.find((x) => norm(x.label) === t || x.value === t)?.value; };
const lev = (a: string, b: string) => { const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]); for (let j = 1; j <= b.length; j++) d[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length]; };
const BOARD_ALIASES: Record<string, string> = { fbise: 'federal', federalboard: 'federal', punjabboard: 'punjab', sindhboard: 'sindh', kpkboard: 'kpk', balochistanboard: 'balochistan', ajk: 'ajk_gb', gb: 'ajk_gb', olevel: 'cambridge_o', cambridgeolevel: 'cambridge_o', cambridgeo: 'cambridge_o', alevel: 'cambridge_a', cambridgealevel: 'cambridge_a', cambridgea: 'cambridge_a', cambridge: 'cambridge_o', akueb: 'aku_eb', agakhan: 'aku_eb', wifaq: 'madrasa', madrasah: 'madrasa', wifaqulmadaris: 'madrasa' };
/** Exam board from a typed name: exact label / value, common short names, or a close typo ("Cambrige O level"). */
export function mapBoard(raw: string): string | null {
  const n = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!n) return null;
  const direct = BOARDS.find((b) => b.value.replace(/_/g, '') === n || b.label.toLowerCase().replace(/[^a-z0-9]+/g, '') === n);
  if (direct) return direct.value;
  if (BOARD_ALIASES[n]) return BOARD_ALIASES[n];
  const cands: [string, string][] = [...BOARDS.map((b) => [b.label.toLowerCase().replace(/[^a-z0-9]+/g, ''), b.value] as [string, string]), ...Object.entries(BOARD_ALIASES)];
  let best: { id: string; d: number } | null = null;
  for (const [k, id] of cands) { if (Math.abs(k.length - n.length) > 3) continue; const d = lev(n, k); if (d <= Math.max(1, Math.floor(k.length / 6)) && (!best || d < best.d)) best = { id, d }; }
  return best ? best.id : null;
}
export function classValue(s: string): string | null | 'bad' {
  const t = norm(s); if (!t) return null;
  const hit = CLASS_LEVELS.find((x) => norm(x.label) === t || x.value === t.replace(/\s+/g, '-'));
  if (hit) return hit.value;
  if (/^\d{1,2}$/.test(t)) { const v = `class-${t}`; return CLASS_LEVELS.some((x) => x.value === v) ? v : 'bad'; }
  return 'bad';
}
const httpUrl = (s: string) => { try { const u = new URL(s); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null; } catch { return null; } };
export function pktDate(s: string): string | null | 'bad' {
  const t = s.trim(); if (!t) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(t);
  if (!m) return 'bad';
  const [, y, mo, d, h = '09', mi = '00'] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59) return 'bad';
  return `${y}-${mo}-${d}T${h.padStart(2, '0')}:${mi}`;
}

export interface SheetRow {
  sheetRow: number;
  title: string;
  errors: string[];
  warnings: string[];
  /** Fields in the same shape as the web bulk-upload row (merged over a blank row there). */
  row: Record<string, any>;
}

/** Create template -> rows. Only checks what the sheet itself can get wrong; the web row validation applies every product rule. */
export function parseCreateRows(raw: RawSheet, type: SheetType, cats: CategoryChoice[]): { rows: SheetRow[]; truncated: boolean } {
  const cols = createColumns(type);
  const need = cols.filter((x) => x.required?.includes(type)).map((x) => x.key);
  const missing = need.filter((k) => !raw.headers.includes(k));
  if (missing.length) {
    const names = missing.map((k) => cols.find((x) => x.key === k)!.header);
    throw new BadRequestException(`Missing column${names.length > 1 ? 's' : ''}: ${names.join(', ')}. ${type === 'digital' && missing.includes('weight') ? '' : 'Make sure you picked the right product type and used the downloaded template.'}`);
  }
  // Rows are products. For physical products, a row with an EMPTY Title that follows a product row is another variant of that product (Shopify style).
  const live: typeof raw.rows = []; const extras = new Map<number, typeof raw.rows>();
  let head: (typeof raw.rows)[number] | null = null; let inExample = false; let lastRowNo = -10;
  // The light grey example text of the template is ignored when the seller left it untouched.
  const rawRows = raw.rows
    .map((r) => { const cells = { ...r.cells }; for (const x of cols) { const ph = placeholderOf(x.key, type); if (ph && (cells[x.key] ?? '').trim() === ph) cells[x.key] = ''; } return { ...r, cells }; })
    .filter((r) => Object.values(r.cells).some((v) => v !== ''));
  for (const r of rawRows) {
    const title = (r.cells.title ?? '').trim();
    if (/^\(example\)/i.test(title)) { inExample = true; head = null; lastRowNo = r.sheetRow; continue; }
    const directlyBelow = r.sheetRow === lastRowNo + 1;
    if (!title && type === 'physical' && directlyBelow && (head || inExample)) { if (head) (extras.get(head.sheetRow) ?? extras.set(head.sheetRow, []).get(head.sheetRow)!).push(r); lastRowNo = r.sheetRow; continue; }
    inExample = false; head = r; lastRowNo = r.sheetRow; live.push(r);
  }
  if (live.length === 0) throw new BadRequestException('No products found. Fill at least one product below the headings (the light grey example is ignored).');
  const truncated = live.length > SHEET_MAX_ROWS;
  const seenFile = new Map<string, number>();
  const rows = live.slice(0, SHEET_MAX_ROWS).map((r) => {
    const cell = (k: string) => (r.cells[k] ?? '');
    const errors: string[] = []; const warnings: string[] = [];
    const text = (k: string) => { const v = cell(k); const d = defuse(v); if (d !== v.trim()) warnings.push(`${cols.find((x) => x.key === k)?.header}: leading = + - @ removed`); return d; };
    const num = (k: string, label: string) => { const v = moneyText(cell(k)); if (v && !/^\d+(\.\d+)?$/.test(v)) { errors.push(`${label} must be a plain number (found "${cell(k)}")`); return ''; } return v; };
    const int = (k: string, label: string) => { const v = cell(k).trim(); if (v && !/^\d+$/.test(v)) { errors.push(`${label} must be a whole number (found "${v}")`); return ''; } return v; };
    const yn = (k: string, label: string, d: boolean) => { const v = yesNo(cell(k), d); if (v === 'bad') { errors.push(`${label} must be Yes or No`); return d; } return v; };
    const out: Record<string, any> = {};

    out.title = text('title'); out.description = text('description');
    if (!out.title) errors.push('Title is missing. If this row is a variant it must be directly under its product row (no empty row in between); otherwise add a title or clear the row.');
    out.price = num('price', 'Price'); out.compareAt = num('compare', 'Compare-at price');
    out.premiumPct = num('premium', 'Premium discount %');
    if (out.premiumPct && (Number(out.premiumPct) < 1 || Number(out.premiumPct) > 70)) { errors.push('Premium discount % must be from 1 to 70'); out.premiumPct = ''; }
    const cat = resolveCategory(cell('category'), cats);
    if ('error' in cat) errors.push(cat.error); else { out.categoryId = cat.rootId; out.subCategoryId = cat.subId ?? ''; }
    const cf = classValue(cell('classFrom')); const ct = classValue(cell('classTo'));
    if (cf === 'bad') errors.push(`Class from "${cell('classFrom')}" is not in the list`); else out.classFrom = cf ?? '';
    if (ct === 'bad') errors.push(`Class to "${cell('classTo')}" is not in the list`); else out.classTo = ct ?? '';
    out.ageMin = int('ageMin', 'Age from'); out.ageMax = int('ageMax', 'Age to');
    if (cell('language')) { const l = mapLabel(cell('language'), LANGUAGES); if (!l) errors.push(`Language "${cell('language')}" is not in the list`); else out.language = l; }
    if (cell('board')) {
      const vals = cell('board').split(/[|;,]/).map((x) => x.trim()).filter(Boolean);
      const mapped = vals.map((v) => ({ v, id: mapBoard(v) }));
      const bad = mapped.filter((m) => !m.id);
      if (bad.length) warnings.push(`Exam board not recognised and left out: ${bad.map((b) => b.v).join(', ')}. Pick it from the drop-down or add it on the product.`);
      out.curricula = [...new Set(mapped.filter((m) => m.id).map((m) => m.id!))];
    }
    if (type === 'digital' && cell('resourceType')) { const rt = mapLabel(cell('resourceType'), RESOURCE_TYPE_LIST); if (!rt) errors.push('Resource type is not in the list. Pick it from the drop-down.'); else out.resourceType = rt; }
    out.unit = text('unit');
    if (String(out.unit ?? '').length > 80) errors.push('Chapter / unit can be at most 80 characters');
    out.tags = cell('tags').split(/[|;]/).map((t) => t.trim()).filter(Boolean).slice(0, 30);
    if (cell('tags').split(/[|;]/).filter((t) => t.trim()).length > 30) errors.push('At most 30 tags');
    const photos: string[] = [];
    for (let i = 1; i <= 6; i++) { const v = cell(`photo${i}`); if (!v) continue; const u = httpUrl(v); if (!u) errors.push(`Photo ${i} link is not a valid https:// link`); else photos.push(u); }
    out.images = photos;
    const urlList = (k: string, label: string) => { const l = cell(k).split('|').map((x) => x.trim()).filter(Boolean); const good = l.map(httpUrl).filter(Boolean) as string[]; if (good.length !== l.length) errors.push(`${label}: every entry must be a full https:// link`); if (good.length > 6) errors.push(`${label}: at most 6 links`); return good.slice(0, 6); };
    out.descriptionImages = urlList('descPictures', 'Description picture links');
    out.samplePages = urlList('samplePages', 'Look-inside page links');
    if (cell('cardStyle')) { const s = mapLabel(cell('cardStyle'), CARD_STYLES); if (!s) errors.push('Card style must be Book cover or Plain photo'); else out.coverStyle = s; }
    out.author = text('author'); out.publisher = text('publisher'); out.edition = text('edition');
    out.pages = int('pages', 'Pages'); out.isbn = cell('isbn').replace(/[\s-]/g, '');
    if (cell('binding')) { const b = mapLabel(cell('binding'), BINDINGS); if (!b) errors.push('Binding must be Paperback, Hardcover or Spiral'); else out.binding = b; }
    out.series = text('series'); out.seriesOrder = int('seriesOrder', 'Position in series');
    if (cell('bookType')) { const b = mapLabel(cell('bookType'), BOOK_TYPE_LIST); if (!b) errors.push('Book type must be Original, Translation, Commentary (Sharh) or Summary'); else out.bookType = b; }
    out.originalTitle = text('originalTitle'); out.originalAuthor = text('originalAuthor'); out.translator = text('translator'); out.commentator = text('commentator');
    { const bp = bookVersionProblem({ bookType: out.bookType, originalTitle: out.originalTitle, originalAuthor: out.originalAuthor, translator: out.translator, commentator: out.commentator }); if (bp) errors.push(bp); }
    for (const [k, label, max] of [['originalTitle', 'Original book title', 150], ['originalAuthor', 'Original author', 120], ['translator', 'Translator', 120], ['commentator', 'Commentator', 120]] as const) {
      if (String(out[k] ?? '').length > max) errors.push(`${label} can be at most ${max} characters`);
    }
    const pub = yn('publish', 'Publish now', true);
    out.sheetPublish = pub;
    const gl = pktDate(cell('goLive')); if (gl === 'bad') errors.push('Go-live date must look like 2026-12-20 09:00'); else out.scheduledAt = gl ?? '';
    out.listed = yn('listed', 'Show on Edudeen marketplace', true);

    if (type === 'physical') {
      out.stock = int('stock', 'Stock');
      out.unlimitedStock = yn('unlimited', 'Unlimited stock', false);
      out.weight = num('weight', 'Weight');
      const wu = cell('weightUnit') ? mapLabel(cell('weightUnit'), WEIGHT_UNITS) : 'kg';
      if (!wu) errors.push('Weight unit must be kg or g'); else out.weightUnit = wu;
      out.sku = text('sku');
      const pt = cell('parcelType') ? mapLabel(cell('parcelType'), PARCELS) : 'standard';
      if (!pt) errors.push('Parcel type must be Standard, Document, Fragile or Bulky'); else out.parcelType = pt;
      out.pkgL = num('pkgL', 'Packed length'); out.pkgW = num('pkgW', 'Packed width'); out.pkgH = num('pkgH', 'Packed height');
      out.dispatchDays = int('dispatchDays', 'Dispatch days');
      const options: { name: string; value: string }[] = [];
      for (const i of [1, 2, 3]) { const n = text(`opt${i}n`); const v = text(`opt${i}v`); if (n && v) options.push({ name: n, value: v }); else if (n || v) errors.push(`Variant ${i}: fill both the name and the value`); }
      out.options = options;
      const more = extras.get(r.sheetRow) ?? [];
      if (more.length || cell('variantPhoto')) {
        const toVariant = (c: Record<string, string>, label: string) => {
          const g = (k: string) => c[k] ?? '';
          const vErr = (m: string) => errors.push(`${label}: ${m}`);
          const pr = moneyText(g('price')); if (pr && !/^\d+(\.\d+)?$/.test(pr)) vErr('Price must be a plain number');
          const cm = moneyText(g('compare')); if (cm && !/^\d+(\.\d+)?$/.test(cm)) vErr('Compare-at price must be a plain number');
          const st = g('stock').trim(); if (st && !/^\d+$/.test(st)) vErr('Stock must be a whole number');
          const un = yesNo(g('unlimited'), false); if (un === 'bad') vErr('Unlimited stock must be Yes or No');
          const opts: { name: string; value: string }[] = [];
          for (const i of [1, 2, 3]) { const n = defuse(g(`opt${i}n`)); const v = defuse(g(`opt${i}v`)); if (n && v) opts.push({ name: n, value: v }); else if (n || v) vErr(`Variant ${i}: fill both the name and the value`); }
          const ph = g('variantPhoto').trim(); const pu = ph ? httpUrl(ph) : null; if (ph && !pu) vErr('Variant photo link is not a valid https:// link');
          return { price: pr, compareAt: cm, stock: st, unlimitedStock: un === true, sku: defuse(g('sku')), options: opts, images: pu ? [pu] : [] };
        };
        const rowsFor = [r, ...more];
        const list = rowsFor.map((x, i) => toVariant(x.cells, i === 0 ? 'Variant 1 (the product row)' : `Variant row ${x.sheetRow}`));
        const at = (i: number) => (i === 0 ? 'Product row' : `Row ${rowsFor[i].sheetRow}`);
        list.forEach((v, i) => {
          if (!v.options.length) errors.push(`${at(i)}: variants need at least one option (name and value)`);
          if (!v.price) errors.push(`${at(i)}: price is required for every variant`);
          if (!v.unlimitedStock && v.stock === '') errors.push(`${at(i)}: stock is required for every variant`);
        });
        const nameSets = new Set(list.map((v) => v.options.map((o) => o.name.toLowerCase()).sort().join('|')));
        if (nameSets.size > 1) errors.push('Every variant of one product must use the same option names (for example Size and Colour on every row).');
        const keys = list.map((v) => v.options.map((o) => `${o.name.toLowerCase()}=${o.value.toLowerCase()}`).join('|'));
        if (new Set(keys).size !== keys.length) errors.push('Two variants have the same option values. Each variant needs a different combination.');
        if (list.length > 60) errors.push('At most 60 variants per product.');
        out.variants = list;
      }
    } else {
      out.fileName = text('fileName');
      if (out.fileName) { const k = out.fileName.toLowerCase(); const first = seenFile.get(k); if (first) warnings.push(`Same file name as row ${first}`); else seenFile.set(k, r.sheetRow); }
      const free = yn('free', 'Free product', false); out.free = free;
      const dl = cell('downloadLimit').trim().toLowerCase();
      out.downloadLimit = !dl || dl === 'unlimited' ? 'unlimited' : /^\d+$/.test(dl) ? dl : 'unlimited';
      if (dl && dl !== 'unlimited' && !/^\d+$/.test(dl)) errors.push('Download limit must be a number or "unlimited"');
      out.linkExpiryDays = int('linkExpiry', 'Link expiry (days)');
      out.buyerMessage = text('thanks');
      out.pdfStamping = yn('stamping', 'Stamp buyer name on PDF', true);
      out.previewEnabled = yn('preview', 'Buyer preview', true);
      const lic = cell('license') ? mapLabel(cell('license'), LICENSES) : 'personal';
      if (!lic) errors.push('Licence must be one of the list values'); else out.licenseType = lic;
    }
    return { sheetRow: r.sheetRow, title: String(out.title ?? ''), errors, warnings, row: out } as SheetRow;
  });
  return { rows, truncated };
}

// ── Edit file ─────────────────────────────────────────────────────────────────────────────────────
export interface EditProductInfo {
  id: string; type: SheetType; deliveryFormat?: string | null; name: string; description: string; status: string;
  price: number | null; compareAt: number | null; stock: number | null; stockEditable: boolean; priceEditable: boolean;
  classFrom: string | null; classTo: string | null; ageMin: number | null; ageMax: number | null; language: string | null;
  resourceType?: string | null; unit?: string | null;
  tags: string[]; series: string | null; seriesOrder: number | null; author: string | null; publisher: string | null;
  /** Added so the edit file has every field of the Add form (all optional: older callers/specs may omit them). */
  premiumPercent?: number | null;
  categoryPath?: string; curricula?: string[]; images?: string[]; descriptionImages?: string[]; samplePages?: string[];
  coverStyle?: string | null; edition?: string | null; pages?: number | null; binding?: string | null;
  bookType?: string | null; originalTitle?: string | null; originalAuthor?: string | null; translator?: string | null; commentator?: string | null;
  parcelType?: string | null; dispatchDays?: number | null; weight?: string | null; weightEditable?: boolean;
  /** Physical products: every live variant, default first. The product row shows the first one. */
  variants?: EditVariantInfo[];
  /** Digital downloads (not courses): the download settings. */
  digital?: { downloadLimit: string; linkExpiryDays: number | null; buyerMessage: string | null; pdfStamping: boolean; preview: boolean; license: string; editLicense: boolean } | null;
}
export interface EditVariantInfo {
  id: string; price: number; compareAt: number | null; stock: number | null; unlimited: boolean; weight: string | null;
  options: { name: string; value: string }[]; image: string | null; images?: string[];
}

const variantCells = (v: EditVariantInfo | undefined): Record<string, string> => {
  const o = v?.options ?? [];
  return {
    variantId: v?.id ?? '', opt1n: o[0]?.name ?? '', opt1v: o[0]?.value ?? '', opt2n: o[1]?.name ?? '', opt2v: o[1]?.value ?? '', opt3n: o[2]?.name ?? '', opt3v: o[2]?.value ?? '',
    variantPhoto: v?.image ?? '',
    price: v ? String(v.price) : '', compare: v?.compareAt ? String(v.compareAt) : '', stock: v && !v.unlimited && v.stock != null ? String(v.stock) : '', weight: v?.weight ?? '',
  };
};
/** The cells of one variant (used for a variant row, and to compare an edited variant with its live values). */
export const editVariantCells = (v: EditVariantInfo) => variantCells(v);
export const VARIANT_KEYS = ['price', 'compare', 'stock', 'weight', 'opt1n', 'opt1v', 'opt2n', 'opt2v', 'opt3n', 'opt3v', 'variantPhoto'];
export const DIGITAL_KEYS = ['downloadLimit', 'linkExpiry', 'thanks', 'stamping', 'preview', 'license'];

export const statusLabel = (s: string) => (s === 'active' || s === 'scheduled' ? 'Active' : s === 'inactive' ? 'Inactive' : s === 'pending_review' ? 'In review' : s === 'rejected' ? 'Needs changes' : 'Draft');
const classLabelOf = (v: string | null) => CLASS_LEVELS.find((x) => x.value === v)?.label ?? '';
const langLabelOf = (v: string | null) => LANGUAGES.find((x) => x.value === v)?.label ?? '';
const boardLabelOf = (v: string) => BOARDS.find((x) => x.value === v)?.label ?? v;
const labelIn = (list: { value: string; label: string }[], v: string | null | undefined) => list.find((x) => x.value === v)?.label ?? '';
/** Photo cells: the first 6 images, one per cell. */
const photoCells = (imgs: string[] | undefined) => { const o: Record<string, string> = {}; for (let i = 1; i <= 6; i++) o[`photo${i}`] = imgs?.[i - 1] ?? ''; return o; };

/** The text a product shows in each editable cell (also used to detect which cells the seller changed). */
export function editCellValues(p: EditProductInfo): Record<string, string> {
  const n = (v: number | null | undefined) => (v == null ? '' : String(v));
  return {
    id: p.id, type: p.type === 'physical' ? 'Physical' : p.deliveryFormat === 'course' ? 'Course' : 'Digital',
    title: p.name, description: p.description ?? '',
    price: p.priceEditable ? n(p.price) : '', compare: p.priceEditable ? n(p.compareAt) : '', stock: p.stockEditable ? n(p.stock) : '',
    ...(p.type === 'physical' && p.variants?.length ? variantCells(p.variants[0]) : { variantId: '', opt1n: '', opt1v: '', opt2n: '', opt2v: '', opt3n: '', opt3v: '', variantPhoto: '' }),
    downloadLimit: p.digital?.downloadLimit ?? '', linkExpiry: n(p.digital?.linkExpiryDays), thanks: p.digital?.buyerMessage ?? '',
    stamping: p.digital ? (p.digital.pdfStamping ? 'Yes' : 'No') : '', preview: p.digital ? (p.digital.preview ? 'Yes' : 'No') : '', license: p.digital ? labelIn(LICENSES, p.digital.license) : '',
    classFrom: classLabelOf(p.classFrom), classTo: classLabelOf(p.classTo), ageMin: n(p.ageMin), ageMax: n(p.ageMax),
    resourceType: labelIn(RESOURCE_TYPE_LIST, p.resourceType), unit: p.unit ?? '',
    language: langLabelOf(p.language), tags: (p.tags ?? []).join('|'), series: p.series ?? '', seriesOrder: n(p.seriesOrder),
    author: p.author ?? '', publisher: p.publisher ?? '', status: statusLabel(p.status),
    premium: n(p.premiumPercent), category: p.categoryPath ?? '', weight: p.weightEditable ? (p.weight ?? '') : '',
    board: (p.curricula ?? []).map(boardLabelOf).join('|'),
    ...photoCells(p.images),
    descPictures: (p.descriptionImages ?? []).join('|'), samplePages: (p.samplePages ?? []).join('|'),
    cardStyle: labelIn(CARD_STYLES, p.coverStyle), edition: p.edition ?? '', pages: n(p.pages), binding: labelIn(BINDINGS, p.binding),
    bookType: labelIn(BOOK_TYPE_LIST, p.bookType), originalTitle: p.originalTitle ?? '', originalAuthor: p.originalAuthor ?? '', translator: p.translator ?? '', commentator: p.commentator ?? '',
    parcelType: p.type === 'physical' ? labelIn(PARCELS, p.parcelType ?? 'standard') : '', dispatchDays: p.type === 'physical' ? n(p.dispatchDays) : '',
  };
}

export async function buildEditWorkbook(products: EditProductInfo[], currency: string | null | undefined, cats: CategoryChoice[] = []): Promise<Buffer> {
  const cols = editColumns('mixed');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Edudeen';
  const ws = wb.addWorksheet('Products', { properties: { tabColor: { argb: 'FF2F6AA8' } } });
  const last = Math.max(DATA_START + SHEET_MAX_ROWS - 1, DATA_START + products.length - 1);
  layoutProductsSheet(ws, {
    title: 'EDUDEEN  |  Edit your products',
    tip: `Change what you need, save, and upload the file again on Bulk upload > Edit your existing products in Excel${currency ? ` (prices in ${currency})` : ''}. Do not change the grey columns (Product ID, Type). Only the cells you change are updated, and you see a preview before anything is saved.`,
    cols, type: null, numbered: 'id', lastRow: last,
  });
  const ref = addLists(wb, cats, ['category', 'board', 'class', 'language', 'binding', 'bookType', 'cardStyle', 'parcel', 'status', 'yesno', 'license', 'resourceType']);
  const readOnly = new Set(['id', 'type', 'variantId']);
  const grey = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF2F4F7' } };
  let rowNo = DATA_START;
  const writeRow = (vals: Record<string, string>, p: EditProductInfo, v: EditVariantInfo | null) => {
    const row = ws.getRow(rowNo++);
    cols.forEach((x, i) => {
      const cell = row.getCell(i + 2);
      const val = vals[x.key] ?? '';
      cell.value = x.asText || x.kind === 'text' || x.kind === 'long' || x.kind === 'id' || x.kind === 'info' || x.kind === 'list' ? val : (val !== '' && /^\d+(\.\d+)?$/.test(val) ? Number(val) : val);
      if (readOnly.has(x.key)) { cell.font = { color: { argb: GREY } }; cell.fill = grey; }
      if ((x.key === 'price' || x.key === 'compare') && !p.priceEditable) cell.fill = grey;
      if (x.key === 'stock' && (v ? v.unlimited : !p.stockEditable)) cell.fill = grey;
      if (x.key === 'weight' && !p.weightEditable) cell.fill = grey;
      if (x.key === 'premium' && (v ? v !== (p.variants?.[0] ?? null) : false)) cell.fill = grey; // variant rows: Premium belongs to the product row
      if (['parcelType', 'dispatchDays'].includes(x.key) && p.type !== 'physical') cell.fill = grey;
      if (['opt1n', 'opt1v', 'opt2n', 'opt2v', 'opt3n', 'opt3v', 'variantPhoto'].includes(x.key) && p.type !== 'physical') cell.fill = grey;
      if (DIGITAL_KEYS.includes(x.key) && !p.digital) cell.fill = grey;
      if (x.key === 'resourceType' && p.type !== 'digital') cell.fill = grey;
      if (x.key === 'license' && p.digital && !p.digital.editLicense) cell.fill = grey;
    });
  };
  for (const p of products) {
    writeRow(editCellValues(p), p, p.variants?.[0] ?? null);
    // Physical products with more than one variant: one extra row per variant (same Product ID, own Variant ID).
    for (const v of (p.variants ?? []).slice(1)) {
      writeRow({ id: p.id, type: editCellValues(p).type, ...editVariantCells(v) }, p, v);
    }
  }
  const lastData = Math.max(DATA_START, rowNo - 1);
  cols.forEach((x, i) => {
    const dv = validationFor(x, ref);
    if (!dv || readOnly.has(x.key)) return;
    addRangeValidation(ws, colLetter(i + 2), DATA_START, lastData, dv);
  });
  instructionSheet(wb, {
    heading: 'How to edit your products in Excel', currency, cols: cols.filter((x) => !['id', 'type'].includes(x.key)), type: null, variantsExample: false,
    steps: [
      ['Change what you need', 'Edit the white cells: price, stock, title, class... Only the cells you change are updated.'],
      ['Do not change grey columns', 'Product ID and Type tell Edudeen which product a row is. Do not delete, move or retype them. Deleting a row does NOT delete the product.'],
      ['Variants (size, colour...)', 'A product with several variants has one row per variant under it (same Product ID, its own Variant ID). Change a variant\'s price, stock, weight, value or photo on its row. To ADD a variant, insert a row directly under the product, copy the Product ID, leave Variant ID empty, and fill the variant name, value, price and stock (the names must match the other variants; a product whose first variant has no name yet needs its name and value filled first). Variants cannot be deleted here.'],
      ['Download settings', 'Digital downloads have Download limit (unlimited, 1, 3 or 5), Link expiry, Thank-you message, PDF stamping and Buyer preview. Courses and grey cells cannot be changed here.'],
      ['Grey cells', 'Grey means that cell cannot be changed here (unlimited stock, courses, or not that product type).'],
      ['Status', 'Write Active or Inactive to show or hide a product. Draft and In review products cannot be changed here.'],
      ['Upload and check', 'Upload the file on Bulk upload. You see a preview of every change (and the reason for any problem) before anything is saved.'],
    ],
  });
  wb.views = [{ x: 0, y: 0, width: 14000, height: 9000, firstSheet: 0, activeTab: 0, visibility: 'visible' }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}
export function editExportCsv(products: EditProductInfo[]): string {
  const cols = editColumns('mixed');
  const rows: string[][] = [];
  for (const p of products) {
    const v = editCellValues(p); rows.push(cols.map((x) => v[x.key] ?? ''));
    for (const vr of (p.variants ?? []).slice(1)) { const w: Record<string, string> = { id: p.id, type: v.type, ...editVariantCells(vr) }; rows.push(cols.map((x) => w[x.key] ?? '')); }
  }
  return toCsv(cols.map((x) => x.header), rows);
}

export interface EditChange { field: string; label: string; from: string; to: string }
export interface EditRowParsed { sheetRow: number; id: string; errors: string[]; /** raw submitted text per key */ cells: Record<string, string> }

export async function parseEditRows(buffer: Buffer): Promise<{ rows: EditRowParsed[]; truncated: boolean }> {
  const cols = editColumns('mixed');
  const raw = await readSheet(buffer, cols);
  if (!raw.headers.includes('id')) throw new BadRequestException('This file has no "Product ID" column. Download your products file again and edit that one.');
  const rows = raw.rows.slice(0, 6000).map((r) => ({ sheetRow: r.sheetRow, id: (r.cells.id ?? '').trim(), errors: [] as string[], cells: r.cells }));
  return { rows, truncated: raw.rows.length > 6000 };
}

/** Normalise a submitted cell to the same text editCellValues would produce, so unchanged cells compare equal. */
export function normEditCell(key: string, v: string): string {
  const t = (v ?? '').trim();
  if (['price', 'compare', 'premium'].includes(key)) { const m = moneyText(t); return /^\d+(\.\d+)?$/.test(m) ? String(Number(m)) : m; }
  if (['stock', 'ageMin', 'ageMax', 'seriesOrder'].includes(key)) return /^\d+(\.0+)?$/.test(t) ? String(Number(t)) : t;
  if (key === 'tags') return t.split(/[|;]/).map((x) => x.trim()).filter(Boolean).join('|');
  if (['classFrom', 'classTo'].includes(key)) { const c2 = classValue(t); return c2 && c2 !== 'bad' ? classLabelOf(c2) : t; }
  if (key === 'language') { const l = mapLabel(t, LANGUAGES); return l ? langLabelOf(l) : t; }
  if (key === 'status') return /^active$/i.test(t) ? 'Active' : /^inactive$/i.test(t) ? 'Inactive' : t;
  if (key === 'pages' || key === 'dispatchDays') return /^\d+(\.0+)?$/.test(t) ? String(Number(t)) : t;
  if (key === 'board') return t.split(/[|;,]/).map((x) => x.trim()).filter(Boolean).map((x) => { const id = mapBoard(x); return id ? boardLabelOf(id) : x; }).join('|');
  if (key === 'cardStyle') { const s = mapLabel(t, CARD_STYLES); return s ? labelIn(CARD_STYLES, s) : t; }
  if (key === 'binding') { const s = mapLabel(t, BINDINGS); return s ? labelIn(BINDINGS, s) : t; }
  if (key === 'resourceType') { const s = mapLabel(t, RESOURCE_TYPE_LIST); return s ? labelIn(RESOURCE_TYPE_LIST, s) : t; }
  if (key === 'bookType') { const s = mapLabel(t, BOOK_TYPE_LIST); return s ? labelIn(BOOK_TYPE_LIST, s) : t; }
  if (key === 'parcelType') { const s = mapLabel(t, PARCELS); return s ? labelIn(PARCELS, s) : t; }
  if (key === 'weight') { const kg = parseWeightKg(t); return kg === null ? t : `${kg} kg`; }
  if (key === 'descPictures' || key === 'samplePages') return t.split('|').map((x) => x.trim()).filter(Boolean).join('|');
  if (key === 'category') return t.replace(/\s*[>›»/]\s*/g, ' > ');
  if (key === 'stamping' || key === 'preview') { const y = yesNo(t, false); return t === '' ? '' : y === 'bad' ? t : y ? 'Yes' : 'No'; }
  if (key === 'downloadLimit') return t.toLowerCase();
  if (key === 'linkExpiry') return /^\d+(\.0+)?$/.test(t) ? String(Number(t)) : t;
  if (key === 'license') { const s = mapLabel(t, LICENSES); return s ? labelIn(LICENSES, s) : t; }
  return t;
}
/** Label text -> stored value for the edit file's drop-down columns (null = not in the list). */
export const EDIT_ENUM_VALUE = (key: 'cardStyle' | 'binding' | 'parcelType' | 'bookType' | 'resourceType', label: string): string | null =>
  mapLabel(label, key === 'resourceType' ? RESOURCE_TYPE_LIST : key === 'cardStyle' ? CARD_STYLES : key === 'binding' ? BINDINGS : key === 'bookType' ? BOOK_TYPE_LIST : PARCELS) ?? null;
export const EDIT_HTTP_URL = httpUrl;
export const EDIT_LICENSE_VALUE = (label: string): string | null => mapLabel(label, LICENSES) ?? null;
export const EDIT_YESNO = yesNo;
export const EDIT_MONEY = moneyText;
export const EDIT_LANGUAGE_VALUE =(label: string) => mapLabel(label, LANGUAGES) ?? null;
export const EDIT_CLASS_VALUE = classValue;
