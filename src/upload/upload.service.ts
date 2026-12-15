/* eslint-disable prettier/prettier */
import { Injectable, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary } from 'cloudinary';
import * as streamifier from 'streamifier';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import {
  PREVIEW_PDF_PAGE_COUNT,
  PREVIEW_CLIP_SECONDS,
  PREVIEW_IMAGE_MAX_WIDTH,
  PREVIEW_WATERMARK_TEXT,
  PREVIEW_URL_TTL_SECONDS,
  PREVIEW_SOURCE_FOLDER,
} from '../products/constants/preview.constants';
import { assertFileContent } from '../common/file-signature.util';
import { randomUUID } from 'crypto';
import { R2Config, R2_ID_PREFIX, isR2Id, presignR2Url, stripStorageId } from './r2.util';

// Public uploads are served inline from Cloudinary, so anything that a
// browser would execute or render as active content (SVG, HTML, JS) is
// excluded. Private (sold) files are only ever delivered as attachments with
// `nosniff`, so the list is wider — the formats teachers actually sell.
const PUBLIC_UPLOAD_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic',
  'mp4', 'webm', 'mov', 'mp3', 'm4a', 'wav',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv',
]);
const PRIVATE_UPLOAD_EXTENSIONS = new Set([
  ...PUBLIC_UPLOAD_EXTENSIONS,
  'epub', 'zip', 'svg', 'odt', 'ods', 'odp', 'rtf', 'key', 'pages', 'numbers', 'ogg',
]);
const PUBLIC_MIME_PREFIXES = ['image/', 'video/', 'audio/'];
const BLOCKED_MIME = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml', 'application/javascript', 'text/javascript']);

function assertUploadAllowed(file: Express.Multer.File, kind: 'public' | 'private'): void {
  const ext = (file.originalname?.split('.').pop() ?? '').toLowerCase();
  const allowedExt = kind === 'public' ? PUBLIC_UPLOAD_EXTENSIONS : PRIVATE_UPLOAD_EXTENSIONS;
  if (!ext || !allowedExt.has(ext)) {
    throw new BadRequestException(`File type ".${ext || '?'}" is not allowed`);
  }
  const mime = (file.mimetype ?? '').toLowerCase();
  if (kind === 'public') {
    if (BLOCKED_MIME.has(mime)) throw new BadRequestException('This file type is not allowed');
    const mimeOk =
      PUBLIC_MIME_PREFIXES.some((p) => mime.startsWith(p)) ||
      mime === 'application/pdf' ||
      mime === 'text/plain' ||
      mime === 'text/csv' ||
      mime === 'application/msword' ||
      mime === 'application/vnd.ms-excel' ||
      mime === 'application/vnd.ms-powerpoint' ||
      mime.startsWith('application/vnd.openxmlformats-officedocument.') ||
      mime === 'application/octet-stream'; // some clients send this for office files; extension already checked
    if (!mimeOk) throw new BadRequestException('This file type is not allowed');
  } else if (mime === 'text/html' || mime.includes('javascript') || mime === 'application/x-msdownload') {
    throw new BadRequestException('This file type is not allowed');
  }
}

@Injectable()
export class UploadService {
  constructor(private readonly configService: ConfigService) {
    cloudinary.config({
      cloud_name: this.configService.get<string>('CLOUDINARY_CLOUD_NAME'),
      api_key: this.configService.get<string>('CLOUDINARY_API_KEY'),
      api_secret: this.configService.get<string>('CLOUDINARY_API_SECRET'),
    });
  }

  // ── PUBLIC upload ──
  // `options` lets a caller that needs Cloudinary-side resize/optimization (e.g.
  // promotional creatives, which used to go through a separate CloudinaryStorage
  // multer path just for this) opt in without changing the default behavior for
  // every other existing caller of this method.
  async uploadFile(
    file: Express.Multer.File,
    options?: { folder?: string; maxDimension?: number },
  ): Promise<{ url: string; publicId: string; resourceType: string; width?: number; height?: number }> {
    assertUploadAllowed(file, 'public');
    // Judge by the bytes, not the declared type: images/PDFs must really be that, no markup behind a safe extension.
    const sniffedMime = assertFileContent(file);
    if (sniffedMime) file.mimetype = sniffedMime;
    const resourceType = this.getResourceType(file.mimetype);
    const folder = options?.folder ?? (resourceType === 'raw' ? 'uploads/documents' : `uploads/${resourceType}s`);
    const transformation =
      options?.maxDimension && resourceType === 'image'
        ? [{ width: options.maxDimension, height: options.maxDimension, crop: 'limit' }, { quality: 'auto' }, { fetch_format: 'auto' }]
        : undefined;

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: resourceType as any,
          type: 'upload',
          ...(transformation ? { transformation } : {}),
        },
        (error, result) => {
          if (error || !result) return reject(new BadRequestException(error?.message || 'Upload failed'));
          resolve({
            url: result.secure_url,
            publicId: result.public_id,
            resourceType,
            width: result.width,
            height: result.height,
          });
        },
      );
      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });
  }

  // ── PRIVATE upload (digital products, and other sensitive files e.g. KYC
  // documents — `folder` defaults to the original digital-products path so
  // every existing caller is unaffected) ──
  /** R2 settings from env; null (=> Cloudinary for private files) until all four are set. */
  private r2Config(): R2Config | null {
    const accountId = this.configService.get<string>('R2_ACCOUNT_ID');
    const accessKeyId = this.configService.get<string>('R2_ACCESS_KEY_ID');
    const secretAccessKey = this.configService.get<string>('R2_SECRET_ACCESS_KEY');
    const bucket = this.configService.get<string>('R2_BUCKET');
    if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
    return { accountId, accessKeyId, secretAccessKey, bucket, endpoint: this.configService.get<string>('R2_ENDPOINT') || undefined, region: this.configService.get<string>('R2_REGION') || undefined };
  }

  async uploadPrivateFile(
    file: Express.Multer.File,
    folder: string = 'private/digital-products',
  ): Promise<{ publicId: string; resourceType: string; fileName: string; fileSize: number; mimeType: string }> {
    assertUploadAllowed(file, 'private');
    assertFileContent(file, { allowMarkup: file.originalname?.toLowerCase().endsWith('.svg') });
    const mimeType = this.getMimeTypeFromExtension(file.originalname) || file.mimetype;
    const resourceType = this.getResourceType(mimeType);
    const r2 = this.r2Config();
    if (r2) {
      // Sold files live on R2 (no 10 MB raw cap). Stored id = `r2/<key>`; every reader dispatches on that prefix.
      const safeName = (file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
      const key = `${folder}/${randomUUID()}-${safeName}`;
      let res: Response;
      try {
        res = await fetch(presignR2Url(r2, 'PUT', key, 900), { method: 'PUT', body: file.buffer as any });
      } catch (e: any) {
        console.error('R2 upload failed:', e?.message, e?.cause?.message ?? '');
        throw new BadRequestException('Private upload failed (could not reach file storage - check R2_ENDPOINT)');
      }
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 600);
        console.error('R2 upload rejected:', res.status, body);
        const code = /<Code>([^<]{1,60})<\/Code>/i.exec(body)?.[1] ?? /"code"\s*:\s*"([^"]{1,60})"/i.exec(body)?.[1];
        throw new BadRequestException(`Private upload failed (storage ${res.status}${code ? ` ${code}` : ''} - check R2_BUCKET, keys and R2_REGION)`);
      }
      return { publicId: R2_ID_PREFIX + key, resourceType, fileName: file.originalname, fileSize: file.size, mimeType };
    }
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: resourceType as any,
          type: 'private',
        },
        (error, result) => {
          if (error || !result) return reject(new BadRequestException(error?.message || 'Private upload failed'));
          resolve({
            publicId: result.public_id,
            resourceType,
            fileName: file.originalname,
            fileSize: file.size,
            mimeType,
          });
        },
      );
      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });
  }

  /** Largest sold file accepted (same cap as the API proxy route). */
  static readonly PRIVATE_MAX_BYTES = 500 * 1024 * 1024;
  static readonly DIRECT_FOLDER = 'private/digital-products';
  /** How many leading bytes are read back to check the file really is what its extension says. */
  private static readonly SNIFF_BYTES = 4096;

  /**
   * Direct browser -> storage upload for BIG sold files: the browser PUTs to a short-lived presigned URL, so the file
   * never passes through the API's memory. Returns null when object storage is not configured (the caller then uses the
   * normal /private-file route). The extension/size are checked here; the CONTENT is checked after the upload in
   * completeDirectPrivateUpload (a presigned PUT cannot be inspected before it happens).
   */
  initDirectPrivateUpload(fileName: string, fileSize: number): { key: string; uploadUrl: string; publicId: string; expiresInSeconds: number } | null {
    const r2 = this.r2Config();
    if (!r2) return null;
    if (!Number.isInteger(fileSize) || fileSize <= 0) throw new BadRequestException('Invalid file size');
    if (fileSize > UploadService.PRIVATE_MAX_BYTES) throw new BadRequestException('File is too large (max 500 MB)');
    assertUploadAllowed({ originalname: fileName, mimetype: '', size: fileSize } as Express.Multer.File, 'private');
    const safeName = (fileName || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
    const key = `${UploadService.DIRECT_FOLDER}/${randomUUID()}-${safeName}`;
    const expiresInSeconds = 900;
    return { key, uploadUrl: presignR2Url(r2, 'PUT', key, expiresInSeconds), publicId: R2_ID_PREFIX + key, expiresInSeconds };
  }

  /**
   * After the browser finished its PUT: confirms the object exists, is within the size cap, and that its first bytes
   * match its extension (no HTML/script behind a safe name). A bad object is DELETED before the error is thrown.
   */
  async completeDirectPrivateUpload(key: string, fileName: string): Promise<{ resourceType: string; fileName: string; fileSize: number; mimeType: string }> {
    const r2 = this.r2Config();
    if (!r2) throw new BadRequestException('File storage is not configured');
    const reject = async (message: string): Promise<never> => {
      await fetch(presignR2Url(r2, 'DELETE', key, 300), { method: 'DELETE' }).catch(() => undefined);
      throw new BadRequestException(message);
    };
    const head = await fetch(presignR2Url(r2, 'HEAD', key, 300), { method: 'HEAD' }).catch(() => null);
    if (!head || !head.ok) throw new BadRequestException('The uploaded file was not found in storage - please upload again');
    const size = Number(head.headers.get('content-length') ?? 0);
    if (!(size > 0)) return reject('The uploaded file is empty');
    if (size > UploadService.PRIVATE_MAX_BYTES) return reject('File is too large (max 500 MB)');

    const res = await fetch(presignR2Url(r2, 'GET', key, 300), { headers: { Range: `bytes=0-${UploadService.SNIFF_BYTES - 1}` } }).catch(() => null);
    if (!res || !(res.ok || res.status === 206)) throw new BadRequestException('Could not verify the uploaded file - please upload again');
    const buffer = Buffer.from(await res.arrayBuffer()).subarray(0, UploadService.SNIFF_BYTES);
    try {
      assertFileContent({ originalname: fileName, buffer }, { allowMarkup: fileName?.toLowerCase().endsWith('.svg') });
    } catch (e: any) {
      return reject(e?.message || 'This file type is not allowed');
    }
    const mimeType = this.getMimeTypeFromExtension(fileName) || 'application/octet-stream';
    return { resourceType: this.getResourceType(mimeType), fileName, fileSize: size, mimeType };
  }

  /**
   * Deletes one private object from storage (R2 when the id is `r2/...`, else Cloudinary `type: private`).
   * "Already gone" counts as deleted. Throws when storage refuses, so the caller can keep its record.
   */
  async deletePrivateFile(publicId: string, resourceType: string = 'raw'): Promise<void> {
    if (isR2Id(publicId)) {
      const r2 = this.r2Config();
      if (!r2) throw new BadRequestException('File storage is not configured');
      const res = await fetch(presignR2Url(r2, 'DELETE', stripStorageId(publicId), 300), { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw new Error(`storage delete failed (${res.status})`);
      return;
    }
    const out: any = await cloudinary.uploader.destroy(publicId, { type: 'private', resource_type: resourceType as any, invalidate: true });
    if (out?.result !== 'ok' && out?.result !== 'not found') throw new Error(`storage delete failed (${String(out?.result)})`);
  }

  // ── SIGNED URL generate ──
  // WARNING: the `expires_at` option does NOT expire this URL. Cloudinary only enforces `expires_at` on its
  // download-API URLs (`utils.private_download_url`) and on token-authenticated delivery; for a plain signed
  // `cloudinary.url()` the signature covers only the path, so the link is valid for as long as the asset exists
  // (verified: the URL is byte-identical with and without `expires_at`). Never treat the `expirySeconds`
  // argument as a security control — hand these URLs only to already-authorised callers, or stream the file
  // through the API instead (as the digital-download flow does).
  generateSignedUrl(publicId: string, resourceType: string = 'raw', expirySeconds: number = 3600, fileName?: string, inline = false): string {
    const expiresAt = Math.floor(Date.now() / 1000) + expirySeconds;
    const safeFileName = fileName
      ? fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
      : undefined;
    if (isR2Id(publicId)) {
      const r2 = this.r2Config();
      if (!r2) throw new BadRequestException('File storage is not configured');
      // Unlike Cloudinary's plain signed URL this one really expires (SigV4 X-Amz-Expires).
      const disp = inline ? 'inline' : safeFileName ? `attachment; filename="${safeFileName}"` : 'attachment';
      return presignR2Url(r2, 'GET', stripStorageId(publicId), expirySeconds, { 'response-content-disposition': disp });
    }
    return cloudinary.url(publicId, {
      sign_url: true,
      secure: true,
      type: 'private',
      resource_type: resourceType as any,
      expires_at: expiresAt,
      ...(inline ? {} : { flags: safeFileName ? `attachment:${safeFileName}` : 'attachment' }),
    });
  }

  // ── Private buffer download from Cloudinary (generic) ──
  async downloadPrivateFileBuffer(publicId: string, resourceType: string = 'raw'): Promise<Buffer> {
    const signedUrl = this.generateSignedUrl(publicId, resourceType, 300); // 5 min — sirf download ke liye
    const response = await fetch(signedUrl);
    if (!response.ok) throw new BadRequestException('Failed to download file from storage');
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  // ── PDF buffer download from Cloudinary (private) ──
  async downloadPrivatePdfBuffer(publicId: string): Promise<Buffer> {
    return this.downloadPrivateFileBuffer(publicId, 'raw');
  }

  // ── PDF Stamping ──
  async stampPdf(publicId: string, userEmail: string, orderNumber: string, buyerName?: string): Promise<Buffer> {
    const pdfBuffer = await this.downloadPrivatePdfBuffer(publicId);

    let pdfDoc: PDFDocument;
    try {
      pdfDoc = await PDFDocument.load(pdfBuffer);
    } catch {
      // Password-protected / damaged PDFs cannot be stamped: refuse clearly instead of a 500.
      throw new BadRequestException(
        'This PDF is password-protected or damaged, so it cannot be personalised. Ask the seller to upload an unprotected copy.',
      );
    }
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const pages = pdfDoc.getPages();

    // Standard fonts only draw Latin text; strip anything else so drawText cannot throw on e.g. Urdu names.
    const latin = (s: string) => s.replace(/[^\x20-\x7E]/g, '').trim();
    const who = latin(buyerName ?? '');
    const email = latin(userEmail) || 'buyer';
    const date = new Date().toISOString().slice(0, 10);
    const licensee = who ? `${who} (${email})` : email;
    const stampText = `Licensed to: ${licensee} | Order: ${orderNumber} | ${date}`;
    const markText = who || email;

    for (const page of pages) {
      const { width, height } = page.getSize();
      const grey = rgb(0.35, 0.35, 0.35);

      // footer and header stamps: name, e-mail, order number, date
      page.drawText(stampText, { x: 20, y: 15, size: 8, font, color: grey, opacity: 0.8 });
      page.drawText(stampText, { x: 20, y: height - 22, size: 8, font, color: grey, opacity: 0.8 });

      // tilted watermarks: centre + upper + lower, so a crop or one covered spot is not enough
      const size = Math.max(18, Math.min(34, Math.floor(width / Math.max(8, markText.length * 0.6))));
      const textWidth = font.widthOfTextAtSize(markText, size);
      for (const frac of [0.25, 0.5, 0.75]) {
        page.drawText(markText, {
          x: width / 2 - textWidth / 3,
          y: height * frac - textWidth / 3,
          size,
          font,
          color: rgb(0.45, 0.45, 0.45),
          opacity: 0.22,
          rotate: { type: 'degrees' as any, angle: 45 },
        });
      }
    }

    const stampedBytes = await pdfDoc.save();
    return Buffer.from(stampedBytes);
  }

  // ── Preview: signed, transformation-scoped URLs (never the original file) ──
  private signedTransformUrl(
    publicId: string,
    resourceType: string,
    transformation: any[],
    expirySeconds: number,
    extra: Record<string, any> = {},
  ): string {
    const expiresAt = Math.floor(Date.now() / 1000) + expirySeconds;
    return cloudinary.url(publicId, {
      resource_type: resourceType as any,
      type: 'private',
      sign_url: true,
      secure: true,
      expires_at: expiresAt,
      transformation,
      ...extra,
    });
  }

  private previewWatermarkOverlay(fontSize: number) {
    return {
      overlay: {
        font_family: 'Arial',
        font_size: fontSize,
        font_weight: 'bold',
        text: PREVIEW_WATERMARK_TEXT,
      },
      gravity: 'center',
      color: '#FFFFFF',
      opacity: 40,
    };
  }

  // ── Preview: lazily create a transform-capable shadow copy for raw-stored pdf/audio ──
  // Cloudinary can only rasterize PDF pages / trim clips on 'image'/'video' resource
  // types, but pdf/audio digital-product files are stored as 'raw' (see getResourceType
  // below — intentionally left unchanged so the paid download path never regresses).
  async ensurePreviewSourceAsset(
    publicId: string,
    originalResourceType: string,
    targetResourceType: 'image' | 'video',
  ): Promise<string> {
    if (originalResourceType === targetResourceType) return publicId;
    let buffer = await this.downloadPrivateFileBuffer(publicId, originalResourceType);
    // Cloudinary (free) takes <= 10 MB images. Previews only show the first pages, so a big PDF is cut down to those.
    if (targetResourceType === 'image' && buffer.length > 9 * 1024 * 1024) {
      try {
        const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
        const out = await PDFDocument.create();
        const idx = Array.from({ length: Math.min(PREVIEW_PDF_PAGE_COUNT, src.getPageCount()) }, (_, i) => i);
        (await out.copyPages(src, idx)).forEach((p) => out.addPage(p));
        buffer = Buffer.from(await out.save());
      } catch {
        throw new BadRequestException('Could not prepare the preview from this file. Please upload a smaller free sample.');
      }
    }
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { folder: PREVIEW_SOURCE_FOLDER, resource_type: targetResourceType, type: 'private' },
        (error, result) => {
          if (error || !result) return reject(new BadRequestException(error?.message || 'Preview source preparation failed'));
          resolve(result.public_id);
        },
      );
      streamifier.createReadStream(buffer).pipe(uploadStream);
    });
  }

  generatePreviewImageUrl(publicId: string, expirySeconds: number = PREVIEW_URL_TTL_SECONDS): string {
    return this.signedTransformUrl(
      publicId,
      'image',
      [{ width: PREVIEW_IMAGE_MAX_WIDTH, crop: 'limit' }, this.previewWatermarkOverlay(48)],
      expirySeconds,
      { format: 'jpg' },
    );
  }

  generatePreviewPdfPageUrls(
    publicId: string,
    pageCount: number = PREVIEW_PDF_PAGE_COUNT,
    expirySeconds: number = PREVIEW_URL_TTL_SECONDS,
  ): string[] {
    return Array.from({ length: pageCount }, (_, i) =>
      this.signedTransformUrl(
        publicId,
        'image',
        [{ page: i + 1 }, { width: PREVIEW_IMAGE_MAX_WIDTH, crop: 'limit' }, this.previewWatermarkOverlay(48)],
        expirySeconds,
        { format: 'jpg' },
      ),
    );
  }

  generatePreviewVideoUrl(publicId: string, clipSeconds: number = PREVIEW_CLIP_SECONDS, expirySeconds: number = PREVIEW_URL_TTL_SECONDS): string {
    return this.signedTransformUrl(
      publicId,
      'video',
      [
        { start_offset: 0, end_offset: clipSeconds },
        { overlay: { font_family: 'Arial', font_size: 32, font_weight: 'bold', text: PREVIEW_WATERMARK_TEXT }, gravity: 'south_east', x: 20, y: 20, color: '#FFFFFF', opacity: 60 },
      ],
      expirySeconds,
    );
  }

  generatePreviewAudioUrl(publicId: string, clipSeconds: number = PREVIEW_CLIP_SECONDS, expirySeconds: number = PREVIEW_URL_TTL_SECONDS): string {
    // Cloudinary stores/transforms audio under resource_type 'video' — no separate 'audio' type.
    return this.signedTransformUrl(publicId, 'video', [{ start_offset: 0, end_offset: clipSeconds }], expirySeconds);
  }

  private getResourceType(mimetype: string): string {
    if (mimetype.startsWith('image/')) return 'image';
    if (mimetype.startsWith('video/')) return 'video';
    return 'raw';
  }

  resolveMimeType(fileName: string, fallback: string): string {
    return this.getMimeTypeFromExtension(fileName) ?? fallback;
  }

  private getMimeTypeFromExtension(fileName: string): string | null {
    const ext = fileName.split('.').pop()?.toLowerCase();
    const map: Record<string, string> = {
      pdf: 'application/pdf',
      epub: 'application/epub+zip',
      zip: 'application/zip',
      mp3: 'audio/mpeg',
      m4a: 'audio/mp4',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
      mp4: 'video/mp4',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      txt: 'text/plain',
      csv: 'text/csv',
    };
    return ext ? (map[ext] ?? null) : null;
  }
}
