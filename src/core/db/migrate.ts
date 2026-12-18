import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';

/** Deterministic advisory-lock id so concurrent deployers serialize migrations. */
const MIGRATION_LOCK_ID = 4_820_115;

/**
 * Recursively collect every *.sql file that sits inside a `sql/` directory. The `sql/` segment
 * is required: this walks the whole build output, and the panel SPA also writes into dist/.
 */
async function findSqlFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // directory may not exist
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.name.endsWith('.sql') && path.basename(path.dirname(abs)) === 'sql') out.push(abs);
    }
  }
  await walk(root);
  return out;
}

/**
 * First line of a migration that must run OUTSIDE a transaction (CREATE/DROP INDEX CONCURRENTLY,
 * the only way to index a large live ledger without blocking writes). Such a file runs one
 * statement at a time and is recorded only after the last one succeeds, so it must be safe to
 * re-run from the top (DROP ... IF EXISTS before each CREATE).
 */
const NO_TRANSACTION = '-- migrate:no-transaction';

async function applyWithoutTransaction(client: PoolClient, sql: string, log: (msg: string) => void, id: string): Promise<void> {
  const statements = sql
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('--')));
  for (const statement of statements) {
    log(`migrate: ${id}: ${statement.replace(/^--.*$/gm, '').trim().split(/$/m)[0]}`);
    await client.query(statement);
  }
}

/** Checksum over LF-normalized content, so a Windows checkout (CRLF) hashes the same. */
export function migrationChecksum(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

export interface MigrationFile {
  /** Path relative to the source root, always with forward slashes (e.g. modules/stock/sql/001_init.sql). */
  id: string;
  abs: string;
}

/**
 * Order: by file name (the global NNN_ prefix), then by relative path as a tie-break.
 * Migration ids are the RELATIVE PATH, so two modules may both ship `003_init.sql`
 * without one silently shadowing the other.
 */
export async function listMigrations(root: string): Promise<MigrationFile[]> {
  const files = await findSqlFiles(root);
  return files
    .map((abs) => ({ abs, id: path.relative(root, abs).split(path.sep).join('/') }))
    .sort((a, b) => {
      const byName = path.basename(a.id).localeCompare(path.basename(b.id));
      return byName !== 0 ? byName : a.id.localeCompare(b.id);
    });
}

/**
 * Apply pending SQL migrations. Migrations are globbed from the whole source tree (core +
 * every modules/<x>/sql), so adding a module needs no core edit. Each file runs once inside
 * its own transaction, tracked in schema_migrations by relative path + checksum. Editing a
 * migration that was already applied aborts the run (write a new migration instead).
 */
export async function runMigrations(pool: Pool, log: (msg: string) => void = console.log, rootDir?: string): Promise<void> {
  // src root: dist/ in prod, src/ in dev (this file lives at <root>/core/db/migrate).
  const root = rootDir ?? path.resolve(__dirname, '..', '..');
  const files = await listMigrations(root);

  const client = await pool.connect();
  try {
    // Migrations may legitimately run longer than the API's statement timeout.
    await client.query('SET statement_timeout = 0');
    // Polled, not a blocking pg_advisory_lock: a session blocked inside that call holds a snapshot,
    // and CREATE INDEX CONCURRENTLY waits for every older snapshot — a deadlock across replicas.
    let waitingLogged = false;
    while (!(await client.query('SELECT pg_try_advisory_lock($1) AS ok', [MIGRATION_LOCK_ID])).rows[0].ok) {
      if (!waitingLogged) log('migrate: another process is migrating; waiting for it');
      waitingLogged = true;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         filename    TEXT PRIMARY KEY,
         applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await client.query(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`);

    const rows = (await client.query('SELECT filename, checksum FROM schema_migrations')).rows as {
      filename: string;
      checksum: string | null;
    }[];
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));

    for (const file of files) {
      const sql = await fs.readFile(file.abs, 'utf8');
      const sum = migrationChecksum(sql);
      const legacyName = path.basename(file.id);

      // Older versions tracked migrations by bare file name: adopt those rows in place.
      if (!applied.has(file.id) && applied.has(legacyName)) {
        await client.query('UPDATE schema_migrations SET filename=$1, checksum=$2 WHERE filename=$3', [
          file.id,
          sum,
          legacyName,
        ]);
        applied.delete(legacyName);
        applied.set(file.id, sum);
        continue;
      }

      if (applied.has(file.id)) {
        const stored = applied.get(file.id);
        if (stored == null) {
          await client.query('UPDATE schema_migrations SET checksum=$2 WHERE filename=$1', [file.id, sum]);
        } else if (stored !== sum) {
          throw new Error(
            `Migration ${file.id} was modified after it was applied (checksum mismatch). Revert the edit and add a new migration instead.`,
          );
        }
        continue;
      }

      log(`migrate: applying ${file.id}`);
      if (sql.replace(/\r\n/g, '\n').startsWith(NO_TRANSACTION)) {
        try {
          await applyWithoutTransaction(client, sql, log, file.id);
          await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file.id, sum]);
        } catch (err) {
          throw new Error(`Migration ${file.id} failed: ${(err as Error).message}`);
        }
        continue;
      }
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file.id, sum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file.id} failed: ${(err as Error).message}`);
      }
    }
    log('migrate: up to date');
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    client.release();
  }
}
