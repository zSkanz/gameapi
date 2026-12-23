import { randomInt } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError, Errors } from '../../core/errors/app-error';
import { paginate } from '../../core/db/tx';
import { CODE_ALPHABET, CODE_LENGTH } from './images.schemas';
import type { ProcessedImage } from './images.process';

export type ImageStatus = 'pending' | 'approved' | 'rejected';

export interface ImageSettings {
  requireApproval: boolean;
  maxSize: number;
  maxImages: number;
  perUploaderPerDay: number;
  /** Seconds a code works after it is created (or approved). 0 = never expires. */
  ttlSeconds: number;
  /** A new picture from an uploader deletes their previous ones. */
  keepLatest: boolean;
}

export const DEFAULT_SETTINGS: ImageSettings = {
  requireApproval: false, maxSize: 256, maxImages: 10_000, perUploaderPerDay: 20, ttlSeconds: 3600, keepLatest: true,
};

/** Codes that are still usable (not past their expiry). */
const LIVE = '(expires_at IS NULL OR expires_at > now())';

export interface ImageInfo {
  code: string;
  status: ImageStatus;
  width: number;
  height: number;
  bytes: number; // compressed pixel bytes, what a load transfers (before base64)
  uploaderId: string | null;
  label: string | null;
  source: string | null;
  loads: number;
  lastLoadAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  /** When the code stops working; null = never. */
  expiresAt: string | null;
}

export interface CreatedImage extends ImageInfo {
  /** true when this exact picture was already stored: the existing code is returned. */
  duplicate: boolean;
  /** Codes of this uploader's earlier pictures that this one replaced (deleted). */
  replaced: string[];
}

type Row = Record<string, any>;
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

const INFO_COLS = `code, status, width, height, octet_length(rgba_zstd) AS bytes, uploader_id, label, source, loads,
  last_load_at, reviewed_by, reviewed_at, created_at, expires_at`;

const toInfo = (r: Row): ImageInfo => ({
  code: r.code,
  status: r.status,
  width: r.width,
  height: r.height,
  bytes: Number(r.bytes),
  uploaderId: r.uploader_id,
  label: r.label,
  source: r.source,
  loads: Number(r.loads),
  lastLoadAt: iso(r.last_load_at),
  reviewedBy: r.reviewed_by,
  reviewedAt: iso(r.reviewed_at),
  createdAt: iso(r.created_at)!,
  expiresAt: iso(r.expires_at),
});

export function randomCode(): string {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}

export const imageExpired = (code: string) =>
  new AppError('IMAGE_EXPIRED', 410, 'This code has expired. Send the picture again for a new code.', { details: { code } });
export const imageNotFound = (code: string) => new AppError('IMAGE_NOT_FOUND', 404, 'No image has that code.', { details: { code } });
const notApproved = (code: string, status: ImageStatus) =>
  new AppError(
    status === 'pending' ? 'IMAGE_PENDING' : 'IMAGE_REJECTED',
    403,
    status === 'pending' ? 'This image is waiting for approval.' : 'This image was rejected.',
    { details: { code, status } },
  );

const LOADS_FLUSH_MS = 2_000;
const PIXEL_CACHE_CHARS = 64 * 1024 * 1024;

/** Least recently used pictures, bounded by size (about 200 pictures of 256x256 per process). */
class PixelCache {
  private readonly map = new Map<string, { data: Promise<string | null>; size: number }>();
  private total = 0;

  get(hash: string): Promise<string | null> | undefined {
    const e = this.map.get(hash);
    if (!e) return undefined;
    this.map.delete(hash); // re-inserted last = most recently used
    this.map.set(hash, e);
    return e.data;
  }

  set(hash: string, data: Promise<string | null>): void {
    this.map.set(hash, { data, size: 0 });
  }

  /** The size is only known once read; make room for it. */
  loaded(hash: string, size: number): void {
    const e = this.map.get(hash);
    if (!e) return;
    e.size = size;
    this.total += size;
    for (const k of this.map.keys()) {
      if (this.total <= PIXEL_CACHE_CHARS) break;
      this.delete(k);
    }
  }

  delete(hash: string): void {
    const e = this.map.get(hash);
    if (!e) return;
    this.map.delete(hash);
    this.total -= e.size;
  }
}

export class ImagesRepository {
  constructor(private readonly pg: Pool) {}

  async getSettings(gameId: string): Promise<ImageSettings> {
    const r = await this.pg.query(
      `SELECT require_approval, max_size, max_images, per_uploader_per_day, ttl_seconds, keep_latest FROM image_settings WHERE game_id = $1`,
      [gameId],
    );
    const s = r.rows[0];
    if (!s) return { ...DEFAULT_SETTINGS };
    return {
      requireApproval: s.require_approval, maxSize: s.max_size, maxImages: s.max_images, perUploaderPerDay: s.per_uploader_per_day,
      ttlSeconds: s.ttl_seconds, keepLatest: s.keep_latest,
    };
  }

  async putSettings(gameId: string, patch: Partial<ImageSettings>): Promise<ImageSettings> {
    const next = { ...(await this.getSettings(gameId)), ...patch };
    await this.pg.query(
      `INSERT INTO image_settings (game_id, require_approval, max_size, max_images, per_uploader_per_day, ttl_seconds, keep_latest)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (game_id) DO UPDATE SET require_approval = EXCLUDED.require_approval, max_size = EXCLUDED.max_size,
         max_images = EXCLUDED.max_images, per_uploader_per_day = EXCLUDED.per_uploader_per_day,
         ttl_seconds = EXCLUDED.ttl_seconds, keep_latest = EXCLUDED.keep_latest, updated_at = now()`,
      [gameId, next.requireApproval, next.maxSize, next.maxImages, next.perUploaderPerDay, next.ttlSeconds, next.keepLatest],
    );
    return next;
  }

  /** Cheap checks done BEFORE the (costly) download and resize. */
  async assertQuota(gameId: string, s: ImageSettings, uploaderId: string | undefined): Promise<void> {
    const r = await this.pg.query(
      `SELECT (SELECT count(*) FROM image_code WHERE game_id = $1 AND ${LIVE}) AS total,
              (SELECT COALESCE(sum(uploads), 0) FROM image_upload_day
                WHERE game_id = $1 AND uploader_id = $2 AND day = (now() AT TIME ZONE 'utc')::date) AS today`,
      [gameId, uploaderId ?? null],
    );
    if (Number(r.rows[0].total) >= s.maxImages) {
      throw new AppError('IMAGE_QUOTA_EXCEEDED', 429, `This game already stores ${s.maxImages} images. Delete some or raise the limit.`, {
        details: { limit: s.maxImages },
      });
    }
    if (uploaderId && s.perUploaderPerDay > 0 && Number(r.rows[0].today) >= s.perUploaderPerDay) {
      throw new AppError('IMAGE_UPLOADER_LIMIT', 429, `This uploader already sent ${s.perUploaderPerDay} images today (UTC).`, {
        details: { uploaderId, limit: s.perUploaderPerDay },
      });
    }
  }

  /**
   * Store a processed picture under a fresh code. The same pixels in the same game return the
   * code they already have (duplicate: true), so a retried upload is harmless.
   */
  async create(
    gameId: string,
    img: ProcessedImage,
    meta: { status: ImageStatus; uploaderId?: string; label?: string; source: 'url' | 'upload' | 'script'; ttlSeconds?: number; keepLatest?: boolean },
  ): Promise<CreatedImage> {
    const ttl = meta.ttlSeconds && meta.ttlSeconds > 0 ? meta.ttlSeconds : null;
    // An expired copy of the same picture would block the insert (same hash): drop it first.
    await this.pg.query(`DELETE FROM image_code WHERE game_id = $1 AND content_hash = $2 AND NOT ${LIVE}`, [gameId, img.contentHash]);
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = randomCode();
      const r = await this.pg.query(
        `INSERT INTO image_code (game_id, code, status, width, height, content_hash, rgba_zstd, preview_png, uploader_id, label, source, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $12::int IS NULL THEN NULL ELSE now() + make_interval(secs => $12::int) END)
         ON CONFLICT DO NOTHING
         RETURNING ${INFO_COLS}`,
        [gameId, code, meta.status, img.width, img.height, img.contentHash, img.rgbaZstd, img.previewPng, meta.uploaderId ?? null, meta.label ?? null, meta.source, ttl],
      );
      if (r.rows[0]) {
        if (meta.uploaderId) {
          await this.pg.query(
            `INSERT INTO image_upload_day (game_id, uploader_id, uploads) VALUES ($1, $2, 1)
             ON CONFLICT (game_id, uploader_id, day) DO UPDATE SET uploads = image_upload_day.uploads + 1`,
            [gameId, meta.uploaderId],
          );
        }
        return { ...toInfo(r.rows[0]), duplicate: false, replaced: await this.dropOlder(gameId, r.rows[0].code, meta) };
      }
      // Same picture already stored: hand back its code, with a fresh expiry.
      const dup = await this.pg.query(
        `UPDATE image_code SET expires_at = CASE WHEN expires_at IS NULL OR $3::int IS NULL THEN NULL
                                                 ELSE GREATEST(expires_at, now() + make_interval(secs => $3::int)) END
          WHERE game_id = $1 AND content_hash = $2 RETURNING ${INFO_COLS}`,
        [gameId, img.contentHash, ttl],
      );
      if (dup.rows[0]) return { ...toInfo(dup.rows[0]), duplicate: true, replaced: await this.dropOlder(gameId, dup.rows[0].code, meta) };
      // Otherwise the random code was taken: draw another.
    }
    throw Errors.unavailable('Could not allocate a free image code. Try again.');
  }

  /** keepLatest: the uploader keeps only the picture they just sent. */
  private async dropOlder(gameId: string, keep: string, meta: { uploaderId?: string; keepLatest?: boolean }): Promise<string[]> {
    if (!meta.keepLatest || !meta.uploaderId) return [];
    const r = await this.pg.query(`DELETE FROM image_code WHERE game_id = $1 AND uploader_id = $2 AND code <> $3 RETURNING code`, [gameId, meta.uploaderId, keep]);
    return r.rows.map((x) => x.code as string);
  }

  /** Delete expired codes and their pixels, in batches. Returns how many went. */
  async purgeExpired(batch = 1000): Promise<number> {
    let total = 0;
    for (;;) {
      const r = await this.pg.query(
        `DELETE FROM image_code WHERE ctid IN (SELECT ctid FROM image_code WHERE expires_at <= now() LIMIT $1)`,
        [batch],
      );
      total += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < batch) break;
    }
    await this.pg.query(`DELETE FROM image_upload_day WHERE day < (now() AT TIME ZONE 'utc')::date - 2`);
    return total;
  }

  /**
   * The hot path a game server calls. The pixels (base64 of the zstd bytes, as sent) are cached by
   * content hash, which never goes stale; whether the code may be shown is read every time, so a
   * deleted, rejected or expired code stops working at once, on every replica.
   */
  async load(gameId: string, code: string): Promise<{ width: number; height: number; data: string }> {
    const r = await this.pg.query(
      `SELECT status, ${LIVE} AS live, width, height, content_hash FROM image_code WHERE game_id = $1 AND code = $2`,
      [gameId, code],
    );
    const row = r.rows[0];
    if (!row) throw imageNotFound(code);
    if (!row.live) throw imageExpired(code);
    if (row.status !== 'approved') throw notApproved(code, row.status);
    const hash = row.content_hash as string;
    let pixels = this.pixels.get(hash);
    if (!pixels) {
      pixels = this.readPixels(gameId, code, hash);
      this.pixels.set(hash, pixels);
    }
    const data = await pixels;
    if (data === null) throw imageNotFound(code); // deleted between the two reads
    this.countLoad(gameId, code);
    return { width: row.width, height: row.height, data };
  }

  /** In flight or loaded, so many servers asking for one new picture cost one read. */
  private readonly pixels = new PixelCache();

  private readPixels(gameId: string, code: string, hash: string): Promise<string | null> {
    const p = this.pg
      .query(`SELECT rgba_zstd FROM image_code WHERE game_id = $1 AND code = $2 AND content_hash = $3`, [gameId, code, hash])
      .then((r) => (r.rows[0] ? (r.rows[0].rgba_zstd as Buffer).toString('base64') : null));
    p.then(
      (data) => (data === null ? this.pixels.delete(hash) : this.pixels.loaded(hash, data.length)),
      () => this.pixels.delete(hash),
    );
    return p;
  }

  // Loads are added up in memory and written together: one row update per code and interval,
  // instead of one per load.
  private readonly loads = new Map<string, { gameId: string; code: string; n: number }>();
  private flushTimer: NodeJS.Timeout | null = null;

  private countLoad(gameId: string, code: string): void {
    const k = `${gameId}/${code}`;
    const l = this.loads.get(k);
    if (l) l.n++;
    else this.loads.set(k, { gameId, code, n: 1 });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => void this.flushLoads().catch(() => undefined), LOADS_FLUSH_MS);
      this.flushTimer.unref();
    }
  }

  async flushLoads(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    // Sorted: two processes updating the same rows in different orders would deadlock.
    const l = [...this.loads.values()].sort((a, b) => (a.gameId + a.code < b.gameId + b.code ? -1 : 1));
    this.loads.clear();
    if (l.length === 0) return;
    await this.pg.query(
      `WITH hit AS (SELECT * FROM unnest($1::text[], $2::text[], $3::int[]) AS h(game_id, code, n)),
            held AS (SELECT i.game_id, i.code FROM image_code i JOIN hit USING (game_id, code) ORDER BY i.game_id, i.code FOR NO KEY UPDATE OF i)
       UPDATE image_code i SET loads = i.loads + hit.n, last_load_at = now()
         FROM hit JOIN held USING (game_id, code) WHERE i.game_id = hit.game_id AND i.code = hit.code`,
      [l.map((x) => x.gameId), l.map((x) => x.code), l.map((x) => x.n)],
    );
  }

  async get(gameId: string, code: string): Promise<ImageInfo> {
    await this.flushLoads(); // so `loads` includes what this process just served
    const r = await this.pg.query(`SELECT ${INFO_COLS} FROM image_code WHERE game_id = $1 AND code = $2`, [gameId, code]);
    if (!r.rows[0]) throw imageNotFound(code);
    return toInfo(r.rows[0]);
  }

  async preview(gameId: string, code: string): Promise<Buffer> {
    const r = await this.pg.query(`SELECT preview_png FROM image_code WHERE game_id = $1 AND code = $2`, [gameId, code]);
    if (!r.rows[0]) throw imageNotFound(code);
    return r.rows[0].preview_png;
  }

  async list(
    gameId: string,
    q: { status?: ImageStatus; uploaderId?: string; limit: number; offset: number },
  ): Promise<{ items: ImageInfo[]; total: number; pending: number }> {
    const where = ['game_id = $1'];
    const params: unknown[] = [gameId];
    if (q.status) where.push(`status = $${params.push(q.status)}`);
    if (q.uploaderId) where.push(`uploader_id = $${params.push(q.uploaderId)}`);
    const w = where.join(' AND ');
    const n = params.length;
    const [{ rows, total }, pending] = await Promise.all([
      paginate(
        this.pg,
        `SELECT ${INFO_COLS}, COUNT(*) OVER() AS total FROM image_code WHERE ${w} ORDER BY created_at DESC, code LIMIT $${n + 1} OFFSET $${n + 2}`,
        `SELECT count(*) FROM image_code WHERE ${w}`,
        params,
        q.limit,
        q.offset,
      ),
      this.pg.query(`SELECT count(*) FROM image_code WHERE game_id = $1 AND status = 'pending'`, [gameId]),
    ]);
    return { items: rows.map(toInfo), total, pending: Number(pending.rows[0].count) };
  }

  async update(
    gameId: string,
    code: string,
    b: { status?: ImageStatus; label?: string | null },
    reviewer: string | null,
    ttlSeconds = 0,
  ): Promise<ImageInfo> {
    const sets: string[] = [];
    const params: unknown[] = [gameId, code];
    if (b.status !== undefined) {
      sets.push(`status = $${params.push(b.status)}`, `reviewed_by = $${params.push(reviewer)}`, 'reviewed_at = now()');
      // Approving restarts the clock, so the time waiting in the queue does not count.
      if (b.status === 'approved' && ttlSeconds > 0) sets.push(`expires_at = CASE WHEN expires_at IS NULL THEN NULL ELSE now() + make_interval(secs => $${params.push(ttlSeconds)}::int) END`);
    }
    if (b.label !== undefined) sets.push(`label = $${params.push(b.label === '' ? null : b.label)}`);
    const r = await this.pg.query(`UPDATE image_code SET ${sets.join(', ')} WHERE game_id = $1 AND code = $2 RETURNING ${INFO_COLS}`, params);
    if (!r.rows[0]) throw imageNotFound(code);
    return toInfo(r.rows[0]);
  }

  async remove(gameId: string, code: string): Promise<void> {
    const r = await this.pg.query(`DELETE FROM image_code WHERE game_id = $1 AND code = $2`, [gameId, code]);
    if (r.rowCount === 0) throw imageNotFound(code);
  }
}
