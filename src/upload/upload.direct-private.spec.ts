import { BadRequestException } from '@nestjs/common';
import { UploadService } from './upload.service';

const R2_ENV: Record<string, string> = {
  R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret', R2_BUCKET: 'bucket',
  R2_ENDPOINT: 'https://s3.example.com', R2_REGION: 'us-west-004',
};
const svc = (env: Record<string, string> = R2_ENV) => new UploadService({ get: (k: string) => env[k] } as any);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const HTML = Buffer.from('<html><script>alert(1)</script></html>');

describe('UploadService direct private upload', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  describe('initDirectPrivateUpload', () => {
    it('returns null when object storage is not configured (web falls back to the normal route)', () => {
      expect(svc({}).initDirectPrivateUpload('a.pdf', 1000)).toBeNull();
    });

    it('returns a signed PUT url and an r2/ id under the digital-products folder', () => {
      const out = svc().initDirectPrivateUpload('My Book (1).pdf', 5_000_000)!;
      expect(out.publicId).toBe('r2/' + out.key);
      expect(out.key.startsWith('private/digital-products/')).toBe(true);
      expect(out.key).toMatch(/My_Book__1_\.pdf$/); // unsafe characters removed
      expect(out.uploadUrl).toContain('X-Amz-Signature=');
      expect(out.uploadUrl).toContain('X-Amz-Expires=900');
    });

    it.each([
      ['a type that is not allowed', 'virus.exe', 1000],
      ['no extension', 'noext', 1000],
      ['an empty file', 'a.pdf', 0],
      ['a fractional size', 'a.pdf', 10.5],
      ['a file over 500 MB', 'a.pdf', 500 * 1024 * 1024 + 1],
    ])('refuses %s', (_n, name, size) => {
      expect(() => svc().initDirectPrivateUpload(name as string, size as number)).toThrow(BadRequestException);
    });
  });

  describe('completeDirectPrivateUpload', () => {
    const KEY = 'private/digital-products/abc-book.pdf';
    const mockStorage = (opts: { headStatus?: number; size?: string; body?: Buffer }) => {
      const calls: string[] = [];
      global.fetch = jest.fn(async (url: any, init: any = {}) => {
        const method = init.method ?? 'GET';
        calls.push(method);
        if (method === 'HEAD') {
          return new Response(null, { status: opts.headStatus ?? 200, headers: { 'content-length': opts.size ?? '1000' } });
        }
        if (method === 'DELETE') return new Response(null, { status: 204 });
        return new Response(new Uint8Array(opts.body ?? PDF), { status: 206 });
      }) as any;
      return calls;
    };

    it('accepts a real PDF and reports its size, type and resource type', async () => {
      mockStorage({ size: '123456', body: PDF });
      const out = await svc().completeDirectPrivateUpload(KEY, 'book.pdf');
      expect(out).toMatchObject({ fileName: 'book.pdf', fileSize: 123456, mimeType: 'application/pdf' });
      expect(typeof out.resourceType).toBe('string');
    });

    it('deletes and refuses an object whose content does not match its extension (HTML behind .pdf)', async () => {
      const calls = mockStorage({ body: HTML });
      await expect(svc().completeDirectPrivateUpload(KEY, 'book.pdf')).rejects.toBeInstanceOf(BadRequestException);
      expect(calls).toContain('DELETE');
    });

    it('refuses when the object was never uploaded', async () => {
      const calls = mockStorage({ headStatus: 404 });
      await expect(svc().completeDirectPrivateUpload(KEY, 'book.pdf')).rejects.toThrow('not found');
      expect(calls).not.toContain('DELETE');
    });

    it('deletes and refuses an empty or oversized object', async () => {
      let calls = mockStorage({ size: '0' });
      await expect(svc().completeDirectPrivateUpload(KEY, 'book.pdf')).rejects.toThrow('empty');
      expect(calls).toContain('DELETE');
      calls = mockStorage({ size: String(500 * 1024 * 1024 + 1) });
      await expect(svc().completeDirectPrivateUpload(KEY, 'book.pdf')).rejects.toThrow('too large');
      expect(calls).toContain('DELETE');
    });

    it('refuses when storage is not configured', async () => {
      await expect(svc({}).completeDirectPrivateUpload(KEY, 'book.pdf')).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
