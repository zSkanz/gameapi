import type { Pool, PoolClient } from 'pg';
import type { PanelRole } from '../../core/auth/principal';
import { Errors } from '../../core/errors/app-error';
import { hashPassword } from '../../core/auth/password';

/**
 * Panel accounts are ordinary app_user rows. The panel's account type is not stored: it is
 * derived from global roles.
 *   owner  = holds global:super_admin
 *   admin  = holds any other global role (global:operator by default)
 *   member = no global role; access comes only from project memberships
 */
export interface PanelUserRow {
  userId: string;
  username: string;
  name: string;
  role: PanelRole;
  globalRoles: string[];
  mustChangePassword: boolean;
  disabledAt: string | null;
  passwordChangedAt: string;
  createdAt: string;
  createdBy: string | null;
  lastLoginAt: string | null;
}

/** Includes the hash, for the login path only. */
interface AuthRow extends PanelUserRow {
  passwordHash: string;
}

const OWNER_ROLE = 'global:super_admin';
const ADMIN_ROLE = 'global:operator';

const roleOf = (globalRoles: string[]): PanelRole =>
  globalRoles.includes(OWNER_ROLE) ? 'owner' : globalRoles.length > 0 ? 'admin' : 'member';

const iso = (v: unknown): string | null => (v ? (v as Date).toISOString() : null);

const map = (row: Record<string, unknown>): PanelUserRow => {
  const globalRoles = (row.global_roles as string[] | null) ?? [];
  return {
    userId: row.user_id as string,
    username: row.email as string,
    name: row.name as string,
    role: roleOf(globalRoles),
    globalRoles,
    mustChangePassword: row.must_change_password as boolean,
    // status is the source of truth; updated_at is the closest timestamp we have for it.
    disabledAt: row.status === 'disabled' ? iso(row.updated_at) : null,
    passwordChangedAt: iso(row.password_changed_at)!,
    createdAt: iso(row.created_at)!,
    createdBy: (row.created_by as string | null) ?? null,
    lastLoginAt: iso(row.last_login_at),
  };
};

const SELECT = `
  SELECT u.user_id, u.email, u.name, u.status, u.must_change_password, u.password_changed_at,
         u.created_at, u.updated_at, u.created_by, u.last_login_at, u.password_hash,
         COALESCE((SELECT array_agg(g.role_id ORDER BY g.role_id) FROM user_global_role g WHERE g.user_id = u.user_id),
                  '{}') AS global_roles
    FROM app_user u`;

const withHash = (row: Record<string, unknown> | undefined): AuthRow | null =>
  row ? { ...map(row), passwordHash: row.password_hash as string } : null;

export class PanelRepository {
  constructor(private readonly pg: Pool) {}

  /** Login lookup by e-mail, case-insensitive like the unique index. */
  async findForAuth(email: string): Promise<AuthRow | null> {
    const r = await this.pg.query(`${SELECT} WHERE lower(u.email) = lower($1)`, [email]);
    return withHash(r.rows[0]);
  }

  async findAuthById(userId: string): Promise<AuthRow | null> {
    const r = await this.pg.query(`${SELECT} WHERE u.user_id = $1`, [userId]);
    return withHash(r.rows[0]);
  }

  /** Stamped after the password verifies; a failed or throttled attempt is not a login. */
  async recordLogin(userId: string): Promise<void> {
    await this.pg.query(`UPDATE app_user SET last_login_at = now() WHERE user_id = $1`, [userId]);
  }

  /** Re-store the same password with current hash parameters. Changes nothing else. */
  async rehash(userId: string, password: string): Promise<void> {
    await this.pg.query(`UPDATE app_user SET password_hash = $2 WHERE user_id = $1`, [userId, await hashPassword(password)]);
  }

  async findById(userId: string): Promise<PanelUserRow | null> {
    const r = await this.pg.query(`${SELECT} WHERE u.user_id = $1`, [userId]);
    return r.rows[0] ? map(r.rows[0]) : null;
  }

  async list(): Promise<PanelUserRow[]> {
    const r = await this.pg.query(`${SELECT} ORDER BY u.created_at`);
    return r.rows.map(map);
  }

  /** Create an account with a generated password that must be changed at first login. */
  async create(
    email: string,
    name: string,
    password: string,
    role: PanelRole,
    createdBy: string | null,
  ): Promise<PanelUserRow> {
    const hash = await hashPassword(password);
    const client = await this.pg.connect();
    let userId: string;
    try {
      await client.query('BEGIN');
      const r = await client.query(
        `INSERT INTO app_user (email, name, password_hash, must_change_password, created_by)
         VALUES ($1, $2, $3, true, $4) RETURNING user_id`,
        [email, name, hash, createdBy],
      );
      userId = r.rows[0].user_id as string;
      await this.setGlobalRole(client, userId, role, createdBy);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err as { code?: string }).code === '23505') {
        throw Errors.conflict('An account with that e-mail already exists.', { username: email });
      }
      throw err;
    } finally {
      client.release();
    }
    return (await this.findById(userId))!;
  }

  /** Self-service change: clears must_change_password. Returns the fresh row. */
  async setPassword(userId: string, password: string): Promise<PanelUserRow> {
    return this.writePassword(userId, password, false);
  }

  /** Reset by an administrator: the target must change it again at next login. */
  async resetPassword(userId: string, password: string): Promise<PanelUserRow> {
    return this.writePassword(userId, password, true);
  }

  private async writePassword(userId: string, password: string, mustChange: boolean): Promise<PanelUserRow> {
    const hash = await hashPassword(password);
    const r = await this.pg.query(
      `UPDATE app_user
          SET password_hash = $2, must_change_password = $3, password_changed_at = now(), updated_at = now()
        WHERE user_id = $1`,
      [userId, hash, mustChange],
    );
    if (r.rowCount === 0) throw Errors.notFound('Account not found.');
    // API bearer sessions die too: a password change is the remedy for a leaked credential.
    await this.pg.query(`DELETE FROM user_session WHERE user_id = $1`, [userId]);
    return (await this.findById(userId))!;
  }

  /**
   * Change account type and/or enabled state, refusing to leave the platform with no active
   * owner. The surviving owners are locked FOR UPDATE inside the transaction so two concurrent
   * demotions cannot both see "another owner exists" and both proceed.
   */
  async update(
    userId: string,
    patch: { role?: PanelRole; disabled?: boolean },
    actor: string | null,
  ): Promise<PanelUserRow> {
    const client: PoolClient = await this.pg.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(
        `SELECT u.status,
                EXISTS (SELECT 1 FROM user_global_role g WHERE g.user_id = u.user_id AND g.role_id = $2) AS owner
           FROM app_user u WHERE u.user_id = $1 FOR UPDATE`,
        [userId, OWNER_ROLE],
      );
      if (cur.rowCount === 0) throw Errors.notFound('Account not found.');
      const wasOwner = cur.rows[0].owner === true && cur.rows[0].status === 'active';
      const losesOwnership =
        wasOwner && ((patch.role !== undefined && patch.role !== 'owner') || patch.disabled === true);
      if (losesOwnership) {
        const others = await client.query(
          `SELECT u.user_id FROM app_user u JOIN user_global_role g ON g.user_id = u.user_id
            WHERE g.role_id = $1 AND u.status = 'active' AND u.user_id <> $2
            FOR UPDATE OF u`,
          [OWNER_ROLE, userId],
        );
        if (others.rowCount === 0) {
          throw Errors.conflict('This is the last owner. Promote another account to owner first.', { userId });
        }
      }
      if (patch.role !== undefined) await this.setGlobalRole(client, userId, patch.role, actor);
      if (patch.disabled !== undefined) {
        await client.query(`UPDATE app_user SET status = $2, updated_at = now() WHERE user_id = $1`, [
          userId,
          patch.disabled ? 'disabled' : 'active',
        ]);
        if (patch.disabled) await client.query(`DELETE FROM user_session WHERE user_id = $1`, [userId]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return (await this.findById(userId))!;
  }

  /**
   * owner  -> exactly global:super_admin
   * admin  -> keeps any custom non-owner global role, else global:operator
   * member -> no global role
   */
  private async setGlobalRole(client: PoolClient, userId: string, role: PanelRole, actor: string | null): Promise<void> {
    if (role === 'member') {
      await client.query(`DELETE FROM user_global_role WHERE user_id = $1`, [userId]);
      return;
    }
    if (role === 'owner') {
      await client.query(`DELETE FROM user_global_role WHERE user_id = $1 AND role_id <> $2`, [userId, OWNER_ROLE]);
      await client.query(
        `INSERT INTO user_global_role (user_id, role_id, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [userId, OWNER_ROLE, actor],
      );
      return;
    }
    await client.query(`DELETE FROM user_global_role WHERE user_id = $1 AND role_id = $2`, [userId, OWNER_ROLE]);
    await client.query(
      `INSERT INTO user_global_role (user_id, role_id, granted_by)
       SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM user_global_role WHERE user_id = $1)`,
      [userId, ADMIN_ROLE, actor],
    );
  }
}
