import { z } from 'zod';

/**
 * Sortable lists: ?sort=<column>&order=asc|desc. Each list names its columns, the SQL each one
 * sorts by and its natural direction (numbers and dates: highest/newest first; text: A to Z).
 * A fixed whitelist: user input never reaches the SQL. Blanks always go last, and a unique
 * tiebreak keeps pages stable.
 */
export const SortOrder = z.enum(['asc', 'desc']);
export type SortOrder = z.infer<typeof SortOrder>;
export type SortColumns<K extends string> = Record<K, readonly [sql: string, natural: SortOrder]>;

export function sortFields<K extends string>(columns: readonly [K, ...K[]]) {
  return { sort: z.enum(columns).optional(), order: SortOrder.optional() };
}

export function orderBy<K extends string>(columns: SortColumns<K>, q: { sort?: K | undefined; order?: SortOrder | undefined }, fallback: K, tiebreak: string): string {
  const [sql, natural] = columns[q.sort ?? fallback];
  const dir = (q.order ?? natural) === 'asc' ? 'ASC' : 'DESC';
  return `${sql} ${dir} NULLS LAST, ${tiebreak}`;
}

/** Docs text for a sortable list. */
export const sortDoc = (columns: readonly string[], fallback: string) =>
  `Sort with ?sort=${columns.join('|')} (default ${fallback}) and ?order=asc|desc (default: highest/newest first for numbers and dates, A-Z for text).`;
