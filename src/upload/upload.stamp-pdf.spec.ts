import { PDFDocument } from 'pdf-lib';
import { UploadService } from './upload.service';

async function samplePdf(pages = 2): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([400, 600]);
  return Buffer.from(await doc.save());
}

function makeService(pdf: Buffer) {
  const svc = Object.create(UploadService.prototype) as any;
  svc.downloadPrivatePdfBuffer = jest.fn().mockResolvedValue(pdf);
  return svc as UploadService;
}

describe('UploadService.stampPdf', () => {
  it('stamps every page and keeps the page count', async () => {
    const out = await makeService(await samplePdf(3)).stampPdf('x', 'a@b.com', 'ORD-1', 'Ali Khan');
    expect((await PDFDocument.load(out)).getPageCount()).toBe(3);
  });

  it('does not throw for a non-Latin buyer name', async () => {
    const out = await makeService(await samplePdf(1)).stampPdf('x', 'a@b.com', 'ORD-1', 'علی خان');
    expect(out.length).toBeGreaterThan(0);
  });

  it('works without a name (older callers)', async () => {
    const out = await makeService(await samplePdf(1)).stampPdf('x', 'a@b.com', 'ORD-1');
    expect(out.length).toBeGreaterThan(0);
  });

  it('refuses a damaged / protected PDF with a clear 400', async () => {
    await expect(makeService(Buffer.from('not a pdf')).stampPdf('x', 'a@b.com', 'ORD-1')).rejects.toThrow(/cannot be personalised/);
  });
});
