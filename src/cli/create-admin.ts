/**
 * Bootstrap the first person with full access (global super_admin).
 *
 *   ADMIN_PASSWORD='a-long-password' node dist/cli/create-admin.js --email you@studio.com --name "You"
 *   (dev: npm run create-admin -- --email you@studio.com --name "You")
 *
 * If the e-mail already exists, the user just receives the super_admin role (password untouched).
 */
import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../config/env';
import { createPool } from '../core/plugins/postgres';
import { runMigrations } from '../core/db/migrate';
import { hashPassword } from '../core/auth/crypto';
import { withTx } from '../core/db/tx';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const email = arg('email')?.trim().toLowerCase();
  const name = arg('name')?.trim() || email;
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Usage: create-admin --email you@studio.com [--name "You"]');

  let password = process.env.ADMIN_PASSWORD;
  const config = loadConfig();
  const pool = createPool(config);
  try {
    await runMigrations(pool, () => {});
    const existing = await pool.query(`SELECT user_id FROM app_user WHERE lower(email) = $1`, [email]);
    if (!existing.rowCount && !password) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      password = await rl.question('Password (min 10 chars): ');
      rl.close();
    }
    if (!existing.rowCount && (!password || password.length < 10)) throw new Error('Password must have at least 10 characters.');

    const userId = await withTx(pool, async (c) => {
      let id = existing.rows[0]?.user_id as string | undefined;
      if (!id) {
        const r = await c.query(`INSERT INTO app_user (email, name, password_hash) VALUES ($1, $2, $3) RETURNING user_id`, [
          email,
          name,
          await hashPassword(password!),
        ]);
        id = r.rows[0].user_id as string;
      }
      await c.query(
        `INSERT INTO user_global_role (user_id, role_id, granted_by) VALUES ($1, 'global:super_admin', 'cli') ON CONFLICT DO NOTHING`,
        [id],
      );
      await c.query(
        `INSERT INTO audit_log (actor_kind, actor_id, actor_label, action, target_type, target_id, details)
         VALUES ('root', 'cli', 'create-admin', 'user.bootstrap_admin', 'user', $1, $2)`,
        [id, JSON.stringify({ email, created: !existing.rowCount })],
      );
      return id;
    });
    console.log(`${existing.rowCount ? 'Granted super_admin to existing user' : 'Created super_admin'} ${email} (${userId}).`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
