import { createHash } from 'node:crypto';
import { zstdCompressSync, constants as zc } from 'node:zlib';
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import { AppError, Errors } from '../../core/errors/app-error';
import { assertPublicHttpsUrl } from '../../core/http/safe-url';
import { MAX_SOURCE_BYTES } from './images.schemas';

// One image at a time per core is plenty for an API process; sharp's own pool would otherwise
// take every core for a single upload and starve request handling.
sharp.concurrency(1);

/** Formats sharp may decode. SVG/PDF/etc. are refused (they can reference other files). */
const INPUT_FORMATS = new Set(['png', 'jpeg', 'webp', 'gif', 'avif', 'tiff']);
/** Stop decompression bombs before they allocate: 40 megapixels is a 6000x6000+ photo. */
const MAX_INPUT_PIXELS = 40_000_000;

export interface ProcessedImage {
  width: number;
  height: number;
  rgbaZstd: Buffer;
  previewPng: Buffer;
  contentHash: string;
}

export const imageError = {
  unreadable: () => new AppError('IMAGE_UNREADABLE', 400, 'That file is not an image we can read (PNG, JPEG, WebP, GIF, AVIF).'),
  tooLarge: () => new AppError('IMAGE_TOO_LARGE', 413, `The image is larger than ${MAX_SOURCE_BYTES / 1024 / 1024} MB.`),
  fetchFailed: (why: string) => new AppError('IMAGE_FETCH_FAILED', 400, `Could not download the image: ${why}.`),
};

/** Decode base64, with or without a `data:image/...;base64,` prefix. */
export function decodeBase64(data: string): Buffer {
  const raw = data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(raw)) throw Errors.validation('data must be base64.');
  const buf = Buffer.from(raw, 'base64');
  if (buf.length === 0) throw imageError.unreadable();
  if (buf.length > MAX_SOURCE_BYTES) throw imageError.tooLarge();
  return buf;
}

/**
 * Download a picture from a public https URL (a Discord attachment, typically). Redirects are
 * refused rather than followed: a redirect could point anywhere, after the address check.
 */
export async function fetchSource(url: string, timeoutMs = 10_000): Promise<Buffer> {
  await assertPublicHttpsUrl(url);
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'image/*' } });
  } catch (err) {
    throw imageError.fetchFailed((err as Error).name === 'TimeoutError' ? 'timed out' : 'connection failed');
  }
  if (res.status >= 300 && res.status < 400) throw imageError.fetchFailed('the link redirects; send the final file URL');
  if (!res.ok) throw imageError.fetchFailed(`the server answered ${res.status}`);
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_SOURCE_BYTES) throw imageError.tooLarge();
  if (!res.body) throw imageError.fetchFailed('empty response');

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_SOURCE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw imageError.tooLarge();
    }
    chunks.push(Buffer.from(value));
  }
  if (total === 0) throw imageError.fetchFailed('empty response');
  return Buffer.concat(chunks, total);
}

/**
 * Shrink to fit `maxSize` (never enlarged), honour EXIF rotation, flatten to RGBA8 and compress.
 * Animated GIFs keep their first frame.
 */
export async function processImage(source: Buffer, maxSize: number): Promise<ProcessedImage> {
  let meta: Metadata;
  try {
    meta = await sharp(source, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  } catch {
    throw imageError.unreadable();
  }
  if (!meta.format || !INPUT_FORMATS.has(meta.format)) throw imageError.unreadable();

  let raw: { data: Buffer; info: OutputInfo };
  try {
    raw = await sharp(source, { limitInputPixels: MAX_INPUT_PIXELS, animated: false })
      .rotate()
      .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw imageError.unreadable();
  }
  const { width, height, channels } = raw.info;
  if (channels !== 4) throw imageError.unreadable();

  const previewPng = await sharp(raw.data, { raw: { width, height, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer();
  const rgbaZstd = zstdCompressSync(raw.data, { params: { [zc.ZSTD_c_compressionLevel]: 9 } });
  const contentHash = createHash('sha256').update(raw.data).digest('hex');
  return { width, height, rgbaZstd, previewPng, contentHash };
}
