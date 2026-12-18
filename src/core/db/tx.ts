import type { Pool, PoolClient } from 'pg';

export type Queryable = Pool | PoolClient;

/** Run `fn` inside BEGIN/COMMIT on one pooled connection; ROLLBACK on any error. */
export async function withTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Paginated SELECT helper. `sql` must select a `total` column via `COUNT(*) OVER()` and end
 * with `LIMIT $n OFFSET $n+1` (limit/offset appended to `params`). When the page is empty
 * but rows exist (offset past the end), a separate COUNT keeps `total` accurate.
 */
export async function paginate<R extends Record<string, unknown>>(
  db: Queryable,
  sql: string,
  countSql: string,
  params: unknown[],
  limit: number,
  offset: number,
): Promise<{ rows: R[]; total: number }> {
  const r = await db.query(sql, [...params, limit, offset]);
  if (r.rows.length > 0) return { rows: r.rows as R[], total: Number(r.rows[0].total) };
  if (offset === 0) return { rows: [], total: 0 };
  const c = await db.query(countSql, params);
  return { rows: [], total: Number(c.rows[0]?.count ?? 0) };
}
