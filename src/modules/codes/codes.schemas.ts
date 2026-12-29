import { z } from 'zod';
import { sortFields } from '../../core/http/sorting';
import { CancelBody, DeliveryTerms } from '../deliveries/deliveries.schemas';
import { CODE_ALPHABET, GameParams, PlayerId } from '../links/links.schemas';

export { CancelBody, CODE_ALPHABET, GameParams };
/** A code the way it is stored, from however someone typed it. */
export const bareCode = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase();
/** The random part, after the game's prefix. 31^12, about 59 bits: not guessable, with or without the attempt limit. */
export const CODE_LENGTH = 12;
export const MAX_WRONG_ATTEMPTS = 10;
export const ATTEMPT_WINDOW_SECONDS = 600;

export const DEFAULT_EXPIRES_SECONDS = 2_592_000; // 30 days
export const MAX_CODES_PER_BATCH = 100;

/** Every code expires. */
const CodeTerms = { ...DeliveryTerms, expiresInSeconds: DeliveryTerms.expiresInSeconds.unwrap().default(DEFAULT_EXPIRES_SECONDS) };
export const CreateCodeBody = z.strictObject(CodeTerms);
export type CreateCodeBody = z.output<typeof CreateCodeBody>;

export const CreateBatchBody = z.strictObject({ ...CodeTerms, quantity: z.number().int().min(1).max(MAX_CODES_PER_BATCH) });
export type CreateBatchBody = z.output<typeof CreateBatchBody>;

/** Empty = no prefix. */
export const SettingsBody = z.strictObject({
  prefix: z
    .string()
    .max(200)
    .transform(bareCode)
    .refine((s) => /^([A-Z0-9]{2,8})?$/.test(s), 'prefix must have 2 to 8 letters or digits, or be empty'),
});

export const RedeemBody = z.strictObject({
  /** Whatever a player typed. Anything that is not a code is simply not found. */
  code: z
    .string()
    .max(200)
    .transform(bareCode),
  playerId: PlayerId,
});
export const CodeParams = GameParams.extend({ codeId: z.uuid() });

export const CODE_STATUS = ['active', 'redeemed', 'canceled', 'expired'] as const;
export type CodeStatus = (typeof CODE_STATUS)[number];
export const CODE_SORTS = ['code', 'status', 'rewards', 'reason', 'source', 'created', 'expires', 'redeemedBy', 'redeemed'] as const;
export type CodeSort = (typeof CODE_SORTS)[number];
export const ListQuery = z.object({
  status: z.enum(CODE_STATUS).optional(),
  source: DeliveryTerms.source,
  playerId: PlayerId.optional(),
  /** Part of a code, a player id, or text in the rewards, reason or source. */
  q: z.string().trim().max(200).refine((s) => !s.includes('\0'), 'q has a character that cannot be searched').optional(),
  ...sortFields(CODE_SORTS),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type ListQuery = z.output<typeof ListQuery>;
