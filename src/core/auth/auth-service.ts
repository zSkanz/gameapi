import { timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { WILDCARD } from '../access/permissions';
import type { Principal } from './principal';
import { parseApiKey, safeEqual, sha256, sha256hex } from './crypto';


interface CacheEntry {
  principal: Principal | null;
  expires: number;
}

const MAX_CACHE_ENTRIES = 50_000;
const LAST_USED_EVERY_MS = 60_000;

/**
 * Turns a presented credential into a Principal. Three kinds:
 *  - gs_...  user session  -> user + global roles + project memberships (DB)
 *  - gk_...  project API key -> that project's permissions (DB)
 *  - other   root key from API_KEYS (env) -> global '*'
 *
 * DB lookups are cached in-process for AUTH_CACHE_TTL_SECONDS (keyed by sha256 of the token,
 * never the token), so the hot path costs one hash + one Map lookup. Negative results are
 * cached too, which also blunts brute-force load on Postgres. Revocations and role changes
 * take effect within the TTL on other replicas, and immediately on the one that made them.
 */
export class AuthService {
  private readonly rootDigests: { id: string; digest: Buffer }[];
  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastUsedWrite = new Map<string, number>();

  constructor(
    private readonly pg: Pool,
    rootKeys: string[],
    private readonly ttlMs: number,
  ) {
    this.rootDigests = rootKeys.map((raw, i) => ({ id: i === 0 ? 'env:primary' : `env:${i}`, digest: sha256(raw) }));
  }

  /** Drop every cached credential (called after any access change on this replica). */
  invalidateAll(): void {
    this.cache.clear();
  }

  async resolve(token: string): Promise<Principal | null> {
    if (token.length === 0 || token.length > 512) return null;
    const cacheKey = sha256hex(token);
    const now = Date.now();
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expires > now) {
      const p = hit.principal;
      if (p?.expiresAt !== undefined && p.expiresAt <= now) return null;
      return p;
    }

    let principal: Principal | null;
    if (token.startsWith('gs_')) principal = await this.resolveSession(token);
    else if (token.startsWith('gk_')) principal = await this.resolveApiKey(token);
    else principal = this.resolveRoot(token);

    if (this.ttlMs > 0) {
      if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
      this.cache.set(cacheKey, { principal, expires: now + this.ttlMs });
    }
    return principal;
  }

  private resolveRoot(token: string): Principal | null {
    const presented = sha256(token);
    let matched: string | null = null;
    for (const r of this.rootDigests) {
      if (timingSafeEqual(r.digest, presented)) matched = r.id; // no early break
    }
    if (!matched) return null;
    return { kind: 'root', id: matched, label: matched, global: new Set([WILDCARD]), projects: new Map() };
  }

  private async resolveApiKey(token: string): Promise<Principal | null> {
    const parsed = parseApiKey(token);
    if (!parsed) return null;
    const r = await this.pg.query(
      `SELECT k.key_id, k.name, k.secret_hash, k.permissions, k.project_id, k.game_id
       FROM api_key k JOIN project p ON p.project_id = k.project_id
       LEFT JOIN game g ON g.game_id = k.game_id
       WHERE k.key_id = $1 AND k.revoked_at IS NULL
         AND (k.game_id IS NULL OR g.deleted_at IS NULL)`,
      [parsed.keyId],
    );
    const row = r.rows[0];
    if (!row || !safeEqual(sha256hex(parsed.secret), row.secret_hash as string)) return null;
    this.touch('api_key', row.key_id as string);
    return {
      kind: 'api_key',
      id: row.key_id as string,
      label: row.name as string,
      global: new Set(),
      projects: new Map([[row.project_id as string, new Set(row.permissions as string[])]]),
      homeProjectId: row.project_id as string,
      ...(row.game_id ? { gameId: row.game_id as string } : {}),
    };
  }

  private async resolveSession(token: string): Promise<Principal | null> {
    const r = await this.pg.query(
      `SELECT u.user_id, u.email, s.expires_at
       FROM user_session s JOIN app_user u ON u.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now() AND u.status = 'active'`,
      [sha256hex(token)],
    );
    const row = r.rows[0];
    if (!row) return null;
    const principal = await this.loadUserPrincipal(row.user_id as string, row.email as string);
    principal.expiresAt = (row.expires_at as Date).getTime();
    this.touch('session', sha256hex(token));
    return principal;
  }

  /**
   * Principal for a panel cookie session. The session itself lives in Redis; this adds the
   * roles, cached like every other credential (keyed by user id) so a busy panel costs no
   * query per request. Disabled accounts resolve to null.
   */
  async resolveUser(userId: string): Promise<Principal | null> {
    const cacheKey = `user:${userId}`;
    const now = Date.now();
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expires > now) return hit.principal;
    const r = await this.pg.query(`SELECT email FROM app_user WHERE user_id = $1 AND status = 'active'`, [userId]);
    const principal = r.rows[0] ? await this.loadUserPrincipal(userId, r.rows[0].email as string) : null;
    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
    this.cache.set(cacheKey, { principal, expires: now + this.ttlMs });
    return principal;
  }

  /** Build a user's principal from global roles + memberships (one query). */
  async loadUserPrincipal(userId: string, email: string): Promise<Principal & { expiresAt?: number }> {
    const r = await this.pg.query(
      `SELECT NULL::text AS project_id, ro.permissions
         FROM user_global_role g JOIN role ro ON ro.role_id = g.role_id
        WHERE g.user_id = $1
       UNION ALL
       SELECT m.project_id, ro.permissions
         FROM project_member m JOIN role ro ON ro.role_id = m.role_id
        WHERE m.user_id = $1`,
      [userId],
    );
    const global = new Set<string>();
    const projects = new Map<string, Set<string>>();
    for (const row of r.rows as { project_id: string | null; permissions: string[] }[]) {
      if (row.project_id === null) {
        for (const p of row.permissions) global.add(p);
      } else {
        const s = projects.get(row.project_id) ?? new Set<string>();
        for (const p of row.permissions) s.add(p);
        projects.set(row.project_id, s);
      }
    }
    return { kind: 'user', id: userId, label: email, global, projects };
  }

  /** Best-effort, throttled last_used_at bookkeeping (never on the critical path). */
  private touch(kind: 'api_key' | 'session', id: string): void {
    const now = Date.now();
    const key = `${kind}:${id}`;
    if ((this.lastUsedWrite.get(key) ?? 0) > now - LAST_USED_EVERY_MS) return;
    if (this.lastUsedWrite.size > MAX_CACHE_ENTRIES) this.lastUsedWrite.clear();
    this.lastUsedWrite.set(key, now);
    const sql =
      kind === 'api_key'
        ? 'UPDATE api_key SET last_used_at = now() WHERE key_id = $1'
        : 'UPDATE user_session SET last_used_at = now() WHERE token_hash = $1';
    this.pg.query(sql, [id]).catch(() => {});
  }
}
