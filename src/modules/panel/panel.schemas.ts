import { z } from 'zod';
import { sortFields } from '../../core/http/sorting';
import { GAME_ID_REGEX, STOCK_KEY_REGEX, MAX_STOCK, MAX_DELTA, MAX_SERIAL } from '../../core/constants';
import { GAME_KEY_PERMISSIONS } from '../../core/access/permissions';
import { ListQuery } from '../../core/http/schemas';

export { parseBody, ListQuery } from '../../core/http/schemas';

/** Long enough to matter, bounded so a 1 MB "password" cannot buy 1 MB of scrypt. */
const password = z.string().min(12).max(200);

export const LoginBody = z
  .object({ username: z.string().trim().min(1).max(254), password: z.string().min(1).max(200) })
  .strict();

export const ChangePasswordBody = z
  .object({ currentPassword: z.string().min(1).max(200), newPassword: password })
  .strict()
  .refine((b) => b.currentPassword !== b.newPassword, { message: 'The new password must be different.' });

/** Accounts sign in with their e-mail. role = account type (global access); 'member' = project roles only. */
export const CreateUserBody = z
  .object({
    username: z.email().max(254),
    name: z.string().trim().min(1).max(120).optional(),
    role: z.enum(['owner', 'admin', 'member']).default('member'),
  })
  .strict();

export const UpdateUserBody = z
  .object({ role: z.enum(['owner', 'admin', 'member']).optional(), disabled: z.boolean().optional() })
  .strict()
  .refine((b) => b.role !== undefined || b.disabled !== undefined, { message: 'Nothing to update.' });

export const UserParams = z.object({ userId: z.uuid() });

// ---- games ----
export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });

export const CreateGameBody = z
  .object({
    gameId: z.string().regex(GAME_ID_REGEX),
    name: z.string().min(1).max(120),
    maxKeys: z.number().int().min(1).max(1_000_000).default(10_000),
    projectId: z.string().regex(GAME_ID_REGEX).optional(),
  })
  .strict();

export const GAME_SORTS = ['game', 'project', 'status', 'stockKeys', 'serials', 'activeKeys', 'keyLimit', 'created'] as const;
export const GameListQuery = ListQuery.extend({
  ...sortFields(GAME_SORTS),
  q: z.string().max(64).optional(),
  projectId: z.string().regex(GAME_ID_REGEX).optional(),
  includeDeleted: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

// ---- api keys ----
export const KeyParams = GameParams.extend({ keyId: z.string().regex(/^gk_[0-9a-f]{12}$/) });

// Clamped to the game scopes by the schema itself: a panel scope on an api key would be a
// privilege escalation, and DbApiKeyStore strips them again on read.
const keyLabel = z.string().min(1).max(80);
const keyScopes = z
  .array(z.enum(GAME_KEY_PERMISSIONS))
  .min(1)
  .transform((s) => [...new Set(s)]);

export const CreateKeyBody = z
  .object({
    label: keyLabel,
    // config:write is opt-in: it changes what every server reads, and most keys live in game scripts.
    scopes: keyScopes.default(GAME_KEY_PERMISSIONS.filter((s) => s !== 'config:write')),
  })
  .strict();

export const UpdateKeyBody = z
  .object({ label: keyLabel.optional(), scopes: keyScopes.optional() })
  .strict()
  .refine((b) => b.label !== undefined || b.scopes !== undefined, { message: 'Nothing to update.' });

export const KEY_SORTS = ['label', 'keyId', 'scopes', 'created', 'lastUsed', 'state'] as const;
export const KeyListQuery = ListQuery.extend({
  ...sortFields(KEY_SORTS),
  includeRevoked: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

// ---- stock ----
export const StockParams = GameParams.extend({ stockKey: z.string().regex(STOCK_KEY_REGEX) });

export const STOCK_SORTS = ['key', 'stock', 'max', 'state', 'linked'] as const;
export const PanelStockListQuery = ListQuery.extend({
  ...sortFields(STOCK_SORTS),
  q: z.string().max(128).optional(),
  includeDeleted: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});
export const SERIAL_SORTS = ['key', 'next', 'issued', 'remaining', 'start', 'max', 'stock', 'state'] as const;
export const PanelSerialListQuery = ListQuery.extend({
  ...sortFields(SERIAL_SORTS),
  q: z.string().max(128).optional(),
  includeDeleted: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

export const CreateStockBody = z
  .object({
    stockKey: z.string().regex(STOCK_KEY_REGEX),
    stock: z.number().int().min(0).max(MAX_STOCK),
    max: z.number().int().min(0).max(MAX_STOCK),
  })
  .strict()
  .refine((b) => b.stock <= b.max, { message: 'stock cannot exceed max' });

export const SetStockBody = z.object({ stock: z.number().int().min(0).max(MAX_STOCK) }).strict();
export const SetMaxBody = z.object({ max: z.number().int().min(0).max(MAX_STOCK) }).strict();
export const AdjustBody = z
  .object({ delta: z.number().int().min(-MAX_DELTA).max(MAX_DELTA).refine((v) => v !== 0, 'delta must be non-zero') })
  .strict();
export const DecreaseBody = z.object({ amount: z.number().int().min(1).max(MAX_STOCK) }).strict();

// ---- serial ----
export const SerialParams = GameParams.extend({ serialKey: z.string().regex(STOCK_KEY_REGEX) });

export const CreateSerialBody = z
  .object({
    serialKey: z.string().regex(STOCK_KEY_REGEX),
    start: z.number().int().min(0).max(MAX_SERIAL).default(1),
    max: z.number().int().min(1).max(MAX_SERIAL).nullable().optional(),
    stockKey: z.string().regex(STOCK_KEY_REGEX).nullable().optional(),
  })
  .strict()
  .refine((b) => b.max == null || b.max >= b.start, { message: 'max must be >= start' });

export const UpdateSerialBody = z
  .object({
    max: z.number().int().min(1).max(MAX_SERIAL).nullable().optional(),
    stockKey: z.string().regex(STOCK_KEY_REGEX).nullable().optional(),
  })
  .strict()
  .refine((b) => b.max !== undefined || b.stockKey !== undefined, { message: 'Nothing to update.' });

/**
 * Purge is irreversible and destroys the ledger, so it asks the operator to type the key back.
 * The confirm value is checked against the path param in the handler.
 */
export const ConfirmBody = z.object({ confirm: z.string().min(1).max(128) }).strict();
