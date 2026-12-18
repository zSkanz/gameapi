import { z } from 'zod';
import { AppError } from '../errors/app-error';

/** Parse a body with a schema, mapping any failure to the given error code (400). */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown, code = 'VALIDATION_ERROR'): z.infer<S> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw new AppError(code, 400, result.error.issues[0]?.message ?? 'Invalid request body.', {
      details: { issues: result.error.issues },
    });
  }
  return result.data;
}

/** Parse params/query, mapping failures to VALIDATION_ERROR. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  return parseBody(schema, input, 'VALIDATION_ERROR');
}

export const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListQuery = z.infer<typeof ListQuery>;

export interface Page<T> {
  total: number;
  limit: number;
  offset: number;
  items: T[];
}
