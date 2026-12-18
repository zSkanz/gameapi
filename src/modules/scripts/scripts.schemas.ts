import { z } from 'zod';
import { GAME_ID_REGEX } from '../../core/constants';

export const MAX_SOURCE_BYTES = 256 * 1024;
export const SCRIPT_ID_REGEX = /^[a-z0-9][a-z0-9_\-]{0,47}$/;
export const KV_KEY_REGEX = /^[A-Za-z0-9:_.\-/]{1,200}$/;

const ScriptId = z.string().regex(SCRIPT_ID_REGEX, 'scriptId: lower-case letters, digits, _ and - (max 48), e.g. "image-codes".');

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
export const ScriptParams = GameParams.extend({ scriptId: ScriptId });
export const RunParams = ScriptParams.extend({ '*': z.string().max(500).optional() });

const Limits = {
  timeoutMs: z.number().int().min(50).max(15_000).optional(),
  memoryMb: z.number().int().min(4).max(128).optional(),
};

export const PutScriptBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).nullable().optional(),
    source: z.string().min(1).max(MAX_SOURCE_BYTES),
    enabled: z.boolean().optional(),
    ...Limits,
    /** Optimistic concurrency: refuse to overwrite a script someone else saved meanwhile. */
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const PatchScriptBody = z
  .object({ enabled: z.boolean().optional(), name: z.string().trim().min(1).max(80).optional(), ...Limits })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change.' });

/** Run a draft (unsaved source) or the saved script, as the caller, and get its logs back. */
export const TestRunBody = z
  .object({
    source: z.string().min(1).max(MAX_SOURCE_BYTES).optional(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
    path: z.string().max(500).default('/'),
    query: z.record(z.string(), z.string()).optional(),
    body: z.unknown().optional(),
    ...Limits,
  })
  .strict();

export const KvListQuery = z.object({
  prefix: z.string().max(200).default(''),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
