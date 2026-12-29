import { z } from 'zod';
import { GAME_ID_REGEX } from '../../core/constants';

export const DEFAULT_CODE_SECONDS = 600;
export const MAX_CODE_SECONDS = 86_400;
export const MAX_PLAYERS_PER_ACCOUNT = 50;
export const CODE_LENGTH = 8;
/** No 0/O, 1/I/L: people read these aloud and type them. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** Same charset as groups and RAP. A Roblox UserId may also come as a number. */
export const PlayerId = z.preprocess(
  (v) => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v),
  z.string('playerId must be text or a whole number').regex(/^[A-Za-z0-9:_.\-]{1,64}$/, 'playerId must match ^[A-Za-z0-9:_.-]{1,64}$'),
);
export const Provider = z.string('provider must be text').regex(/^[a-z0-9_.\-]{1,32}$/, 'provider must match ^[a-z0-9_.-]{1,32}$');
/** Text only: ids of many platforms are larger than a JSON number can hold exactly. */
export const ExternalId = z
  .string('externalId must be text: large ids lose digits as numbers')
  .regex(/^[^\s\p{Cc}\p{Cs}]{1,128}$/u, 'externalId must be 1 to 128 characters without spaces');
const Expires = z.number().int().min(60).max(MAX_CODE_SECONDS).default(DEFAULT_CODE_SECONDS);
const Code = z
  .string()
  .max(64)
  .transform((s) => s.replace(/[\s-]/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{1,16}$/, 'code must be letters and numbers'));

/** The game speaks for a player; an outside service speaks for an account. Different permissions. */
export const hasField = (body: unknown, field: string): boolean => typeof body === 'object' && body !== null && field in body;

export const PlayerCodeBody = z.strictObject({ playerId: PlayerId, provider: Provider, expiresInSeconds: Expires });
export const AccountCodeBody = z.strictObject({ provider: Provider, externalId: ExternalId, expiresInSeconds: Expires });
export const PlayerConfirmBody = z.strictObject({ code: Code, playerId: PlayerId });
export const AccountConfirmBody = z.strictObject({ code: Code, provider: Provider, externalId: ExternalId });

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
export const PlayerParams = GameParams.extend({ playerId: PlayerId });
export const PlayerProviderParams = PlayerParams.extend({ provider: Provider });
export const AccountParams = GameParams.extend({ provider: Provider, externalId: ExternalId });
export const AccountPlayerParams = AccountParams.extend({ playerId: PlayerId });
export const ActiveBody = z.strictObject({ playerId: PlayerId });
