import { z } from 'zod';
import { GAME_ID_REGEX } from '../../core/constants';

/** 31 symbols: digits and capitals without 0/O, 1/I/L, so a code read off a screen is typed right. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_LENGTH = 5;
/** Codes are typed by players: accept lower case and surrounding spaces, store upper case. */
export const CODE_REGEX = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

/** Largest file we will download or accept (before shrinking). */
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
/** Base64 of MAX_SOURCE_BYTES plus JSON overhead. */
export const UPLOAD_BODY_LIMIT = Math.ceil((MAX_SOURCE_BYTES * 4) / 3) + 64 * 1024;
/** EditableImage's own ceiling. */
export const MAX_EDGE = 1024;

const Code = z
  .string()
  .transform((s) => s.trim().toUpperCase())
  .pipe(z.string().regex(CODE_REGEX, `A code is ${CODE_LENGTH} characters from ${CODE_ALPHABET}.`));

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
export const CodeParams = GameParams.extend({ code: Code });

const UploaderId = z.string().regex(/^[A-Za-z0-9:_.\-]{1,64}$/, 'uploaderId: letters, digits and : _ . - (max 64).');

export const CreateBody = z
  .object({
    url: z.string().url().max(2048).optional(),
    data: z.string().max(UPLOAD_BODY_LIMIT).optional(), // base64, with or without a data: prefix
    uploaderId: UploaderId.optional(),
    label: z.string().trim().max(100).optional(),
    /** Shrink further than the game's max size (never larger). */
    maxSize: z.number().int().min(16).max(MAX_EDGE).optional(),
  })
  .strict()
  .refine((b) => (b.url === undefined) !== (b.data === undefined), { message: 'Send exactly one of url or data.' });

export const LoadQuery = z.object({
  /** zstd (default) is ~3-10x smaller; none is for clients that cannot decompress. */
  compression: z.enum(['zstd', 'none']).default('zstd'),
});

export const ListQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  uploaderId: UploaderId.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});

export const UpdateBody = z
  .object({
    status: z.enum(['pending', 'approved', 'rejected']).optional(),
    label: z.string().trim().max(100).nullable().optional(),
  })
  .strict()
  .refine((b) => b.status !== undefined || b.label !== undefined, { message: 'Nothing to change.' });

export const SettingsBody = z
  .object({
    requireApproval: z.boolean().optional(),
    maxSize: z.number().int().min(16).max(MAX_EDGE).optional(),
    maxImages: z.number().int().min(1).max(1_000_000).optional(),
    perUploaderPerDay: z.number().int().min(0).max(100_000).optional(),
    /** Seconds a code works after it is created or approved. 0 = never expires. Max 30 days. */
    ttlSeconds: z.number().int().min(0).max(2_592_000).optional(),
    /** A new picture from the same uploader deletes their previous ones. */
    keepLatest: z.boolean().optional(),
  })
  .strict();
