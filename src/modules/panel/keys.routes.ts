import type { FastifyInstance, FastifyRequest } from 'fastify';
import { orderBy, type SortColumns } from '../../core/http/sorting';

const KEY_COLUMNS: SortColumns<'label' | 'keyId' | 'scopes' | 'created' | 'lastUsed' | 'state'> = {
  label: ['lower(k.name)', 'asc'],
  keyId: ['k.key_id', 'asc'],
  scopes: ['cardinality(k.permissions)', 'desc'],
  created: ['k.created_at', 'desc'],
  lastUsed: ['k.last_used_at', 'desc'],
  state: ['(k.revoked_at IS NOT NULL)', 'asc'],
};
import { ok } from '../../core/http/envelope';
import { Errors } from '../../core/errors/app-error';
import { newApiKey, sha256hex } from '../../core/auth/crypto';
import { ungrantable } from '../../core/auth/principal';
import { panelActor, panelGame } from './panel.plugin';
import { CreateKeyBody, GameParams, KeyListQuery, KeyParams, UpdateKeyBody, parseBody } from './panel.schemas';

type Row = Record<string, unknown>;

const mapKey = (row: Row) => ({
  keyId: row.key_id as string,
  label: row.name as string,
  scopes: row.permissions as string[],
  /** 'game' = pinned to this game; 'project' = works for every game of the project. */
  appliesTo: row.game_id ? ('game' as const) : ('project' as const),
  createdAt: (row.created_at as Date).toISOString(),
  lastUsedAt: row.last_used_at ? (row.last_used_at as Date).toISOString() : null,
  revokedAt: row.revoked_at ? (row.revoked_at as Date).toISOString() : null,
  createdBy: (row.created_by_label as string | null) ?? (row.created_by as string | null) ?? null,
});

/** created_by holds `user:<uuid>` (panel) or a bare uuid (API); show the e-mail when we have one. */
const CREATED_BY = `LEFT JOIN app_user u ON u.user_id::text = regexp_replace(COALESCE(k.created_by, ''), '^user:', '')`;

/**
 * API keys from the panel. A key minted here is PINNED to this game (it cannot reach the other
 * games of the project); keys created through the API for the whole project are listed too,
 * since they also work here. Every statement is scoped by project AND game, so a key id pasted
 * from another tenant is a 404. Permissions you do not hold yourself cannot be granted.
 */
export function registerPanelKeysRoutes(app: FastifyInstance): void {
  const session = { session: true } as const;
  const ttl = () => app.config.env.AUTH_CACHE_TTL_SECONDS;
  const projectOf = (req: FastifyRequest) => req.game!.projectId;

  app.get('/games/:gameId/keys', { config: session, preHandler: [panelGame('keys:read')] }, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const { includeRevoked, limit, offset, sort, order } = KeyListQuery.parse(req.query);
    const r = await app.pg.query(
      `SELECT k.key_id, k.name, k.permissions, k.game_id, k.created_at, k.last_used_at, k.revoked_at, k.created_by,
              u.email AS created_by_label, COUNT(*) OVER() AS total
       FROM api_key k ${CREATED_BY}
       WHERE k.project_id = $1 AND (k.game_id IS NULL OR k.game_id = $2) AND ($5::boolean OR k.revoked_at IS NULL)
       ORDER BY ${orderBy(KEY_COLUMNS, { sort, order }, 'created', 'k.key_id')} LIMIT $3 OFFSET $4`,
      [projectOf(req), gameId, limit, offset, includeRevoked],
    );
    const total = r.rowCount && r.rowCount > 0 ? Number(r.rows[0].total) : 0;
    return ok({ gameId, total, limit, offset, items: r.rows.map(mapKey) }, req.id);
  });

  app.post('/games/:gameId/keys', { config: session, preHandler: [panelGame('keys:manage')] }, async (req, reply) => {
    const { gameId } = GameParams.parse(req.params);
    const { label, scopes } = parseBody(CreateKeyBody, req.body, 'VALIDATION_ERROR');
    const missing = ungrantable(req.principal!, projectOf(req), scopes);
    if (missing.length) throw Errors.privilegeEscalation(missing);

    // game.max_keys bounds live keys of a game: a noisy-neighbour guard, not a security boundary.
    const live = await app.pg.query(`SELECT COUNT(*)::int AS n FROM api_key WHERE game_id = $1 AND revoked_at IS NULL`, [gameId]);
    if (live.rows[0].n >= req.game!.maxKeys) {
      throw Errors.conflict(`This game already has its maximum of ${req.game!.maxKeys} active keys.`, { gameId });
    }
    const { keyId, secret, token } = newApiKey();
    const r = await app.pg.query(
      `INSERT INTO api_key (key_id, project_id, game_id, name, secret_hash, permissions, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [keyId, projectOf(req), gameId, label, sha256hex(secret), scopes, panelActor(req)],
    );
    reply.code(201);
    // The full key exists here and nowhere else: only its sha256 is stored.
    return ok({ key: { ...mapKey(r.rows[0]), createdBy: req.panel!.username }, fullKey: token }, req.id);
  });

  app.patch('/games/:gameId/keys/:keyId', { config: session, preHandler: [panelGame('keys:manage')] }, async (req) => {
    const { gameId, keyId } = KeyParams.parse(req.params);
    const { label, scopes } = parseBody(UpdateKeyBody, req.body, 'VALIDATION_ERROR');
    if (scopes) {
      const missing = ungrantable(req.principal!, projectOf(req), scopes);
      if (missing.length) throw Errors.privilegeEscalation(missing);
    }
    // A revoked key stays frozen: editing it would rewrite what the audit says it could do.
    const r = await app.pg.query(
      `UPDATE api_key k SET name = COALESCE($4, name), permissions = COALESCE($5, permissions)
       WHERE key_id = $1 AND project_id = $2 AND (game_id IS NULL OR game_id = $3) AND revoked_at IS NULL
       RETURNING *`,
      [keyId, projectOf(req), gameId, label ?? null, scopes ?? null],
    );
    if (r.rowCount === 0) throw Errors.notFound('No active key with that id for this game.');
    app.auth.invalidateAll();
    return ok({ ...mapKey(r.rows[0]), effectiveWithinSeconds: ttl() }, req.id);
  });

  app.post('/games/:gameId/keys/:keyId/revoke', { config: session, preHandler: [panelGame('keys:manage')] }, async (req) => {
    const { gameId, keyId } = KeyParams.parse(req.params);
    const r = await app.pg.query(
      `UPDATE api_key SET revoked_at = now()
       WHERE key_id = $1 AND project_id = $2 AND (game_id IS NULL OR game_id = $3) AND revoked_at IS NULL
       RETURNING key_id, name, revoked_at`,
      [keyId, projectOf(req), gameId],
    );
    if (r.rowCount === 0) throw Errors.notFound('No active key with that id for this game.');
    app.auth.invalidateAll();
    const row = r.rows[0];
    return ok({ keyId: row.key_id, label: row.name, revokedAt: (row.revoked_at as Date).toISOString(), effectiveWithinSeconds: ttl() }, req.id);
  });
}
