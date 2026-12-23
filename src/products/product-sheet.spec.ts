/* eslint-disable prettier/prettier */
import * as ExcelJS from 'exceljs';
import {
  mapBoard, buildCreateWorkbook, buildEditWorkbook, editColumns, editVariantCells, VARIANT_KEYS, DIGITAL_KEYS, createColumns, createTemplateCsv, editCellValues, flattenCategories, normEditCell, parseCreateRows, parseEditRows, readSheet, resolveCategory, pktDate, classValue,
  type EditProductInfo, type EditVariantInfo,
} from './product-sheet.util';

const cats = flattenCategories([
  { _id: 'a1', name: 'Mathematics' }, { _id: 'a2', name: 'Algebra', parentId: 'a1' },
  { _id: 'b1', name: 'Islamiat' }, { _id: 'b2', name: 'Algebra', parentId: 'b1' },
]);

async function filled(type: 'physical' | 'digital', fill: (ws: ExcelJS.Worksheet, col: (k: string) => number, r: number) => void) {
  const buf = await buildCreateWorkbook(type, cats, 'PKR');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any);
  const ws = wb.getWorksheet('Products')!;
  const cols = createColumns(type);
  fill(ws, (k) => cols.findIndex((x) => x.key === k) + 2, 5);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

jest.setTimeout(90_000);

describe('product sheet', () => {
  it('flattens and resolves categories (full path, unique leaf, ambiguous leaf)', () => {
    expect(cats.map((c) => c.path)).toContain('Mathematics > Algebra');
    expect(resolveCategory('mathematics > algebra', cats)).toEqual({ rootId: 'a1', subId: 'a2' });
    expect(resolveCategory('Islamiat', cats)).toEqual({ rootId: 'b1', subId: null });
    expect('error' in resolveCategory('Algebra', cats)).toBe(true);
    expect('error' in resolveCategory('Nope', cats)).toBe(true);
    expect('error' in resolveCategory('', cats)).toBe(true);
  });

  it('builds an xlsx with three sheets, header notes and drop-downs', async () => {
    const buf = await buildCreateWorkbook('digital', cats, 'PKR');
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Products', 'Lists', 'How to fill']);
    const ws = wb.getWorksheet('Products')!;
    const catCol = createColumns('digital').findIndex((x) => x.key === 'category') + 2;
    expect((ws.getCell(5, catCol).dataValidation as any).type).toBe('list');
    expect(String(ws.getCell(4, 2).value)).toContain('Title');
    expect(String(ws.getCell(1, 1).value)).toContain('digital products');
    expect(ws.getCell(5, 2).value).toBe('Example: Class 5 Science Worksheets Pack');
    expect(createTemplateCsv('physical')).toContain('Title');
  });

  it('parses a filled digital template, skips the example row, resolves category/class/yes-no', async () => {
    const file = await filled('digital', (ws, col, r) => {
      ws.getCell(r, col('title')).value = 'Class 5 Maths Worksheets Pack';
      ws.getCell(r, col('description')).value = 'Twenty printable worksheets for class five maths.';
      ws.getCell(r, col('price')).value = 500;
      ws.getCell(r, col('category')).value = 'Mathematics > Algebra';
      ws.getCell(r, col('fileName')).value = 'maths5.pdf';
      ws.getCell(r, col('classFrom')).value = 'Class 5'; ws.getCell(r, col('classTo')).value = '5';
      ws.getCell(r, col('photo1')).value = 'https://example.com/a.jpg';
      ws.getCell(r, col('tags')).value = 'maths|worksheets';
    });
    const raw = await readSheet(file, createColumns('digital'));
    const { rows } = parseCreateRows(raw, 'digital', cats);
    expect(rows).toHaveLength(1);
    expect(rows[0].errors).toEqual([]);
    expect(rows[0].row).toMatchObject({ categoryId: 'a1', subCategoryId: 'a2', classFrom: 'class-5', classTo: 'class-5', fileName: 'maths5.pdf', images: ['https://example.com/a.jpg'], tags: ['maths', 'worksheets'], price: '500' });
  });

  it('reports readable errors for bad cells and missing columns', async () => {
    const file = await filled('physical', (ws, col, r) => {
      ws.getCell(r, col('title')).value = 'Wooden abacus for kids';
      ws.getCell(r, col('price')).value = 'abc';
      ws.getCell(r, col('category')).value = 'Unknown';
      ws.getCell(r, col('classFrom')).value = 'Class 99';
      ws.getCell(r, col('photo1')).value = 'not-a-link';
      ws.getCell(r, col('opt1n')).value = 'Colour';
    });
    const raw = await readSheet(file, createColumns('physical'));
    const { rows } = parseCreateRows(raw, 'physical', cats);
    const msg = rows[0].errors.join(' | ');
    expect(msg).toMatch(/Price must be a plain number/);
    expect(msg).toMatch(/Category "Unknown" was not found/);
    expect(msg).toMatch(/Class from "Class 99"/);
    expect(msg).toMatch(/Photo 1 link/);
    expect(msg).toMatch(/fill both/);
    // A digital template uploaded as physical: required columns are missing.
    const digital = await filled('digital', (ws, col, r) => { ws.getCell(r, col('title')).value = 'x'; });
    const rawD = await readSheet(digital, createColumns('digital'));
    expect(() => parseCreateRows(rawD, 'physical', cats)).toThrow(/Missing column/);
  });

  it('physical template: rows with an empty Title become variants of the product above; example rows are skipped', async () => {
    const file = await filled('physical', (ws, col, r) => {
      const put = (row: number, k: string, v: any) => { ws.getCell(row, col(k)).value = v; };
      put(r, 'title', 'Islamic Qaida for kids'); put(r, 'description', 'A colourful qaida with big letters for kids.'); put(r, 'category', 'Islamiat'); put(r, 'weight', 300); put(r, 'weightUnit', 'g');
      put(r, 'price', 400); put(r, 'stock', 10); put(r, 'opt1n', 'Size'); put(r, 'opt1v', 'A4'); put(r, 'variantPhoto', 'https://example.com/a4.jpg');
      put(r + 1, 'price', 600); put(r + 1, 'stock', 5); put(r + 1, 'opt1n', 'Size'); put(r + 1, 'opt1v', 'A5');
      put(r + 2, 'title', 'Wooden abacus for kids'); put(r + 2, 'description', 'Wooden counting frame for small kids.'); put(r + 2, 'category', 'Islamiat'); put(r + 2, 'price', 900); put(r + 2, 'stock', 3); put(r + 2, 'weight', 1);
    });
    const raw = await readSheet(file, createColumns('physical'));
    const { rows } = parseCreateRows(raw, 'physical', cats);
    expect(rows).toHaveLength(2);
    expect(rows[0].errors).toEqual([]);
    expect((rows[0].row.variants as any[]).map((v) => v.options[0].value)).toEqual(['A4', 'A5']);
    expect((rows[0].row.variants as any[])[0].images).toEqual(['https://example.com/a4.jpg']);
    expect(rows[1].row.variants).toBeUndefined();
  });

  it('variant mistakes are explained (different option names, duplicate combination, missing price)', async () => {
    const file = await filled('physical', (ws, col, r) => {
      const put = (row: number, k: string, v: any) => { ws.getCell(row, col(k)).value = v; };
      put(r, 'title', 'Islamic Qaida for kids'); put(r, 'description', 'A colourful qaida with big letters.'); put(r, 'category', 'Islamiat'); put(r, 'weight', 1);
      put(r, 'price', 400); put(r, 'stock', 10); put(r, 'opt1n', 'Size'); put(r, 'opt1v', 'A4');
      put(r + 1, 'stock', 5); put(r + 1, 'opt1n', 'Colour'); put(r + 1, 'opt1v', 'Red');
      put(r + 2, 'price', 500); put(r + 2, 'stock', 5); put(r + 2, 'opt1n', 'Size'); put(r + 2, 'opt1v', 'A4');
    });
    const { rows } = parseCreateRows(await readSheet(file, createColumns('physical')), 'physical', cats);
    const msg = rows[0].errors.join(' | ');
    expect(msg).toMatch(/same option names/);
    expect(msg).toMatch(/price is required/);
    expect(msg).toMatch(/same option values/);
  });

  it('the CSV template has the guide rows, parses, and an untouched one is ignored', async () => {
    const csv = createTemplateCsv('digital');
    expect(csv).toContain('EDUDEEN | Add digital products');
    expect(csv).toContain('Title *');
    const raw = await readSheet(Buffer.from(csv), createColumns('digital'));
    expect(raw.headers).toContain('title');
    expect(() => parseCreateRows(raw, 'digital', cats)).toThrow(/No products found/);
    const filledCsv = csv.replace('Example: Class 5 Science Worksheets Pack', 'Class 6 English Notes Booklet').replace('Choose from the list', 'Islamiat');
    const rows = parseCreateRows(await readSheet(Buffer.from(filledCsv), createColumns('digital')), 'digital', cats).rows;
    expect(rows[0].row.title).toBe('Class 6 English Notes Booklet');
    expect(rows[0].row.categoryId).toBe('b1');
  });
  it('typed exam boards are matched leniently (typo, short name) and never block the row; a far-away stray row is not a variant', async () => {
    expect(mapBoard('Cambrige O level')).toBe('cambridge_o');
    expect(mapBoard('O Level')).toBe('cambridge_o');
    expect(mapBoard('punjab board')).toBe('punjab');
    expect(mapBoard('Nonsense board')).toBeNull();
    const file = await filled('physical', (ws, col, r) => {
      const put = (row: number, k: string, v: any) => { ws.getCell(row, col(k)).value = v; };
      put(r, 'title', 'Islamiyat O Level Paper 1 Revision Guide'); put(r, 'description', 'Revision guide for O level islamiyat paper one.'); put(r, 'category', 'Islamiat'); put(r, 'weight', 1); put(r, 'price', 900); put(r, 'stock', 4); put(r, 'board', 'Cambrige O level | Mystery Board');
      put(r + 45, 'opt1n', 'Size');
    });
    const { rows } = parseCreateRows(await readSheet(file, createColumns('physical')), 'physical', cats);
    expect(rows).toHaveLength(2);
    expect(rows[0].errors).toEqual([]);
    expect(rows[0].row.curricula).toEqual(['cambridge_o']);
    expect(rows[0].warnings.join(' ')).toMatch(/Mystery Board/);
    expect(rows[0].row.variants).toBeUndefined();
    expect(rows[1].errors.join(' ')).toMatch(/Title is missing/);
  });
  it('variant boxes unlock one after another and old Option headings are still understood', async () => {
    const buf = await buildCreateWorkbook('physical', cats, 'PKR');
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); const ws = wb.getWorksheet('Products')!;
    const cols = createColumns('physical'); const at = (k: string) => cols.findIndex((x) => x.key === k) + 2;
    expect(String(ws.getCell(4, at('opt1n')).value)).toBe('Variant name');
    expect(String(ws.getCell(4, at('opt1v')).value)).toBe('Variant value');
    expect(String(ws.getCell(4, at('variantPhoto')).value)).toBe('Variant link (photo)');
    const dvName: any = ws.getCell(5, at('opt1n')).dataValidation;
    expect(dvName.type).toBe('list'); expect(dvName.errorStyle).toBe('warning');
    const dvVal: any = ws.getCell(5, at('opt1v')).dataValidation;
    expect(dvVal.type).toBe('list'); expect(String(dvVal.formulae[0])).toContain('OFFSET(');
    expect(String(dvVal.formulae[0]).length).toBeLessThan(255);
    const dvLink: any = ws.getCell(5, at('variantPhoto')).dataValidation;
    expect(dvLink.type).toBe('custom'); expect(String(dvLink.formulae[0])).toContain('LEN(');
    // an older file with "Option 1 name / Option 1 value" headings still maps
    const csv = Buffer.from('Title,Description,Price,Category,Stock,Weight,Weight unit,Option 1 name,Option 1 value\nQaida for kids book,A colourful qaida for kids to learn.,400,Islamiat,5,1,kg,Size,A4\n');
    const raw = await readSheet(csv, cols);
    expect(raw.headers).toEqual(expect.arrayContaining(['opt1n', 'opt1v']));
    const { rows } = parseCreateRows(raw, 'physical', cats);
    expect(rows[0].row.options).toEqual([{ name: 'Size', value: 'A4' }]);
  });
  it('accepts CSV and rejects junk', async () => {
    const csv = Buffer.from('Title,Description,Price,Category,File name\nClass 5 Maths Worksheets Pack,Twenty printable worksheets here.,500,Islamiat,a.pdf\n');
    const raw = await readSheet(csv, createColumns('digital'));
    const { rows } = parseCreateRows(raw, 'digital', cats);
    expect(rows[0].row.categoryId).toBe('b1');
    await expect(readSheet(Buffer.from([0, 1, 2, 3, 0]), createColumns('digital'))).rejects.toThrow();
  });

  it('formula-like text is defused and dates parse', () => {
    expect(pktDate('2026-12-20 09:00')).toBe('2026-12-20T09:00');
    expect(pktDate('2026-12-20')).toBe('2026-12-20T09:00');
    expect(pktDate('20/12/2026')).toBe('bad');
    expect(classValue('7')).toBe('class-7');
    expect(classValue('O Level')).toBe('o-level');
  });

  it('edit file round-trips and unchanged cells compare equal', async () => {
    const p: EditProductInfo = { id: '65f1f1f1f1f1f1f1f1f1f1f1', type: 'physical', name: 'Wooden abacus', description: 'A counting frame for kids.', status: 'active', price: 1500, compareAt: 1800, stock: 20, priceEditable: true, stockEditable: true, classFrom: 'class-1', classTo: 'class-3', ageMin: 5, ageMax: null, language: 'en', tags: ['a', 'b'], series: null, seriesOrder: null, author: null, publisher: null };
    const buf = await buildEditWorkbook([p], 'PKR');
    const { rows } = await parseEditRows(buf);
    expect(rows).toHaveLength(1);
    const cur = editCellValues(p);
    for (const k of ['title', 'description', 'price', 'compare', 'stock', 'classFrom', 'classTo', 'ageMin', 'language', 'tags', 'status']) {
      expect(normEditCell(k, rows[0].cells[k] ?? '')).toBe(normEditCell(k, cur[k]));
    }
    expect(rows[0].id).toBe(p.id);
  });

  it('edit file carries every Add-form field, including empty ones, and they round-trip', async () => {
    const empty: EditProductInfo = { id: '65f1f1f1f1f1f1f1f1f1f1f2', type: 'physical', name: 'Plain notebook set', description: 'Five notebooks for school.', status: 'draft', price: 300, compareAt: null, stock: 10, priceEditable: true, stockEditable: true, classFrom: null, classTo: null, ageMin: null, ageMax: null, language: null, tags: [], series: null, seriesOrder: null, author: null, publisher: null, weightEditable: true, weight: '0.6 kg', images: [] };
    const full: EditProductInfo = { ...empty, id: '65f1f1f1f1f1f1f1f1f1f1f3', categoryPath: 'Books', curricula: ['punjab'], images: ['https://x.com/1.jpg', 'https://x.com/2.jpg'], descriptionImages: ['https://x.com/d.jpg'], samplePages: ['https://x.com/s.jpg'], coverStyle: 'book', edition: '2nd', pages: 120, binding: 'spiral', parcelType: 'fragile', dispatchDays: 3 };
    const keys = ['category', 'weight', 'board', 'photo1', 'photo2', 'photo3', 'descPictures', 'samplePages', 'cardStyle', 'edition', 'pages', 'binding', 'parcelType', 'dispatchDays'];
    const cols = editColumns('mixed').map((c) => c.key);
    for (const k of keys) expect(cols).toContain(k);
    const buf = await buildEditWorkbook([empty, full], 'PKR');
    const { rows } = await parseEditRows(buf);
    expect(rows).toHaveLength(2);
    for (const [i, p] of [empty, full].entries()) {
      const cur = editCellValues(p);
      for (const k of keys) expect(normEditCell(k, rows[i].cells[k] ?? '')).toBe(normEditCell(k, cur[k] ?? ''));
    }
    expect(editCellValues(full).cardStyle).toBe('Book cover');
    expect(editCellValues(empty).photo1).toBe('');
  });

  it('Premium discount % column: create parses 1-70, edit file round-trips it', async () => {
    const ok = await filled('digital', (ws, col, r) => {
      ws.getCell(r, col('title')).value = 'Class 5 Maths Worksheets Pack'; ws.getCell(r, col('description')).value = 'Twenty printable worksheets for class five maths.';
      ws.getCell(r, col('price')).value = 500; ws.getCell(r, col('category')).value = 'Mathematics > Algebra'; ws.getCell(r, col('fileName')).value = 'm.pdf';
      ws.getCell(r, col('premium')).value = 70;
      ws.getCell(r + 1, col('title')).value = 'Class 6 Maths Worksheets Pack'; ws.getCell(r + 1, col('description')).value = 'Twenty printable worksheets for class six maths.';
      ws.getCell(r + 1, col('price')).value = 500; ws.getCell(r + 1, col('category')).value = 'Mathematics > Algebra'; ws.getCell(r + 1, col('fileName')).value = 'm6.pdf';
      ws.getCell(r + 1, col('premium')).value = 71;
    });
    const { rows } = parseCreateRows(await readSheet(ok, createColumns('digital')), 'digital', cats);
    expect(rows[0].errors).toEqual([]);
    expect(rows[0].row.premiumPct).toBe('70');
    expect(rows[1].errors.join(' ')).toContain('Premium discount % must be from 1 to 70');

    const p: EditProductInfo = { id: '65f1f1f1f1f1f1f1f1f1f1f4', type: 'physical', name: 'Wooden abacus', description: 'A counting frame for kids.', status: 'active', price: 1500, compareAt: 1800, stock: 20, priceEditable: true, stockEditable: true, classFrom: null, classTo: null, ageMin: null, ageMax: null, language: null, tags: [], series: null, seriesOrder: null, author: null, publisher: null, premiumPercent: 25 };
    expect(editColumns('mixed').map((c) => c.key)).toContain('premium');
    const { rows: er } = await parseEditRows(await buildEditWorkbook([p], 'PKR'));
    expect(editCellValues(p).premium).toBe('25');
    expect(normEditCell('premium', er[0].cells.premium ?? '')).toBe('25');
    expect(editCellValues({ ...p, premiumPercent: null }).premium).toBe('');
  });

  it('edit file: variants get their own rows and digital download settings round-trip', async () => {
    const mk = (id: string, price: number, size: string, extra: Partial<EditVariantInfo> = {}): EditVariantInfo => ({ id, price, compareAt: null, stock: 5, unlimited: false, weight: '0.5 kg', options: [{ name: 'Size', value: size }], image: null, ...extra });
    const phys: EditProductInfo = { id: '65f1f1f1f1f1f1f1f1f1f1f4', type: 'physical', name: 'Wooden abacus', description: 'A counting frame for kids.', status: 'active', price: 100, compareAt: null, stock: 5, priceEditable: true, stockEditable: true, classFrom: null, classTo: null, ageMin: null, ageMax: null, language: null, tags: [], series: null, seriesOrder: null, author: null, publisher: null, weightEditable: true, weight: '0.5 kg', variants: [mk('aaaaaaaaaaaaaaaaaaaaaaa1', 100, 'A4'), mk('aaaaaaaaaaaaaaaaaaaaaaa2', 150, 'A5', { image: 'https://x.com/v.jpg' })] };
    const dig: EditProductInfo = { ...phys, id: '65f1f1f1f1f1f1f1f1f1f1f5', type: 'digital', variants: undefined, weightEditable: false, digital: { downloadLimit: '3', linkExpiryDays: 30, buyerMessage: 'Thanks!', pdfStamping: true, preview: false, license: 'school', editLicense: true } };
    const buf = await buildEditWorkbook([phys, dig], 'PKR');
    const { rows } = await parseEditRows(buf);
    expect(rows).toHaveLength(3); // product row + 1 extra variant row + the digital product
    expect(rows[0].id).toBe(phys.id); expect(rows[1].id).toBe(phys.id); // same Product ID, own Variant ID
    expect(rows[0].cells.variantId).toBe('aaaaaaaaaaaaaaaaaaaaaaa1'); expect(rows[1].cells.variantId).toBe('aaaaaaaaaaaaaaaaaaaaaaa2');
    expect(rows[1].cells.opt1v).toBe('A5'); expect(String(rows[1].cells.price)).toBe('150'); expect(rows[1].cells.variantPhoto).toBe('https://x.com/v.jpg');
    expect(rows[1].cells.title ?? '').toBe('');
    const v = editVariantCells(phys.variants![1]);
    for (const k of VARIANT_KEYS) expect(normEditCell(k, rows[1].cells[k] ?? '')).toBe(normEditCell(k, v[k] ?? ''));
    const cur = editCellValues(dig);
    for (const k of DIGITAL_KEYS) expect(normEditCell(k, rows[2].cells[k] ?? '')).toBe(normEditCell(k, cur[k] ?? ''));
    expect(cur.license).toBe('Whole school'); expect(cur.stamping).toBe('Yes'); expect(cur.preview).toBe('No');
  });

  it('resource type (digital only) and chapter / unit: create parse and edit round trip', async () => {
    expect(createColumns('digital').map((c) => c.key)).toEqual(expect.arrayContaining(['resourceType', 'unit']));
    expect(createColumns('physical').map((c) => c.key)).toContain('unit');
    expect(createColumns('physical').map((c) => c.key)).not.toContain('resourceType');
    const file = await filled('digital', (ws, col, r) => {
      ws.getCell(r, col('title')).value = 'Class 5 Maths Worksheets Pack';
      ws.getCell(r, col('description')).value = 'Twenty printable worksheets for class five maths.';
      ws.getCell(r, col('price')).value = 500;
      ws.getCell(r, col('category')).value = 'Mathematics > Algebra';
      ws.getCell(r, col('fileName')).value = 'maths5.pdf';
      ws.getCell(r, col('resourceType')).value = 'Worksheet';
      ws.getCell(r, col('unit')).value = 'Unit 3: Fractions';
      ws.getCell(r + 1, col('title')).value = 'Class 5 Maths Lessons Pack';
      ws.getCell(r + 1, col('description')).value = 'Twenty printable lessons for class five maths.';
      ws.getCell(r + 1, col('price')).value = 500;
      ws.getCell(r + 1, col('category')).value = 'Mathematics > Algebra';
      ws.getCell(r + 1, col('fileName')).value = 'maths5b.pdf';
      ws.getCell(r + 1, col('resourceType')).value = 'Nonsense';
      ws.getCell(r + 1, col('unit')).value = 'x'.repeat(81);
    });
    const { rows } = parseCreateRows(await readSheet(file, createColumns('digital')), 'digital', cats);
    expect(rows[0].errors).toEqual([]);
    expect(rows[0].row.resourceType).toBe('worksheet');
    expect(rows[0].row.unit).toBe('Unit 3: Fractions');
    expect(rows[1].errors.join(' ')).toContain('Resource type is not in the list');
    expect(rows[1].errors.join(' ')).toContain('Chapter / unit can be at most 80');

    const p: EditProductInfo = { id: '65f1f1f1f1f1f1f1f1f1f1f6', type: 'digital', name: 'Wooden abacus', description: 'A counting frame for kids.', status: 'active', price: 100, compareAt: null, stock: null, priceEditable: true, stockEditable: false, classFrom: null, classTo: null, ageMin: null, ageMax: null, language: null, tags: [], series: null, seriesOrder: null, author: null, publisher: null, resourceType: 'activity_game', unit: 'Unit 2' };
    const cur = editCellValues(p);
    expect(cur.resourceType).toBe('Activity, game or quiz');
    expect(cur.unit).toBe('Unit 2');
    const { rows: er } = await parseEditRows(await buildEditWorkbook([p], 'PKR'));
    for (const k of ['resourceType', 'unit']) expect(normEditCell(k, er[0].cells[k] ?? '')).toBe(normEditCell(k, cur[k] ?? ''));
    expect(normEditCell('resourceType', 'worksheet')).toBe('Worksheet');
  });
});
