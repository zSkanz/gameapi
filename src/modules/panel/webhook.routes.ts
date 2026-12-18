import { panelGame } from './panel.plugin';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ok } from '../../core/http/envelope';

import { Errors } from '../../core/errors/app-error';
import { GameParams, parseBody } from './panel.schemas';
import { assertSafeWebhookUrl, deliver, describeAction, findProjectWebhooks, findWebhook, maskWebhookUrl, type WebhookRow } from './webhook';

const SetWebhookBody = z
  .object({ url: z.string().min(1).max(500), enabled: z.boolean().default(true) })
  .strict();

/** Never returns `url` — the URL is a bearer credential, so it goes in and never comes back. */
function view(row: Record<string, unknown> | undefined) {
  if (!row) return null;
  return {
    url: maskWebhookUrl(row.url as string),
    enabled: row.enabled as boolean,
    lastStatus: row.last_status === null ? null : Number(row.last_status),
    lastError: (row.last_error as string | null) ?? null,
    lastOkAt: row.last_ok_at ? (row.last_ok_at as Date).toISOString() : null,
    lastAttemptAt: row.last_attempt_at ? (row.last_attempt_at as Date).toISOString() : null,
    createdBy: (row.created_by as string | null) ?? null,
    updatedAt: (row.updated_at as Date).toISOString(),
  };
}

const COLS = `game_id, url, enabled, last_status, last_error, last_ok_at, last_attempt_at, created_by, updated_at`;

export function registerPanelWebhookRoutes(app: FastifyInstance): void {
  const owner = (what: string) => ({
    config: { session: true },
    preHandler: [panelGame('games:manage', `Only someone who manages this project's games can ${what} the webhook.`)],
  });

  app.get('/games/:gameId/webhook', { config: { session: true }, preHandler: [panelGame('games:read')] }, async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const r = await app.pg.query(`SELECT ${COLS} FROM game_webhook WHERE game_id = $1`, [gameId]);
    return ok({ gameId, webhook: view(r.rows[0]) }, req.id);
  });

  app.put('/games/:gameId/webhook', owner('change'), async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const { url, enabled } = parseBody(SetWebhookBody, req.body);
    // Checked before it is stored, not before every send: a save is rare, a send is per action.
    await assertSafeWebhookUrl(url);

    const r = await app.pg.query(
      `INSERT INTO game_webhook (game_id, url, enabled, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (game_id) DO UPDATE
         SET url = EXCLUDED.url, enabled = EXCLUDED.enabled, updated_at = now(),
             last_status = NULL, last_error = NULL, last_attempt_at = NULL
       RETURNING ${COLS}`,
      [gameId, url, enabled, `panel:${req.panel!.userId}`],
    );
    return ok({ gameId, webhook: view(r.rows[0]) }, req.id);
  });

  app.delete('/games/:gameId/webhook', owner('remove'), async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const r = await app.pg.query(`DELETE FROM game_webhook WHERE game_id = $1 RETURNING game_id`, [gameId]);
    if (r.rowCount === 0) throw Errors.notFound('No webhook is configured for this game.');
    return ok({ gameId, removed: true }, req.id);
  });

  /**
   * Send a test message. Awaited, unlike real deliveries — the whole point is to find out
   * whether it works, so the result has to come back.
   */
  app.post('/games/:gameId/webhook/test', owner('test'), async (req) => {
    const { gameId } = GameParams.parse(req.params);
    const hook = await findWebhook(app.pg, gameId);
    if (!hook) throw Errors.notFound('No webhook is configured, or it is switched off.');

    await deliver(app.pg, app.log, hook, {
      username: req.panel!.username,
      role: req.panel!.role,
      gameId,
      action: describeAction({ method: 'POST', routeUrl: req.routeOptions.url ?? '/webhook/test', params: {}, body: {} })!,
      ip: req.ip,
      requestId: req.id,
      panelOrigin: app.config.env.PANEL_ORIGIN,
    });

    const r = await app.pg.query(`SELECT ${COLS} FROM game_webhook WHERE game_id = $1`, [gameId]);
    const w = view(r.rows[0]);
    // The status is reported, but never the response body: echoing what an arbitrary https URL
    // replied would turn this endpoint into a network scanner for whoever holds a panel account.
    return ok({ gameId, delivered: w?.lastError === null, webhook: w }, req.id);
  });
}

/** Response bodies kept for the notifier, keyed by request. A WeakMap: nothing to clean up. */
const responses = new WeakMap<object, string>();
const MAX_RESULT_BYTES = 64 * 1024;

/**
 * Fire the webhook for panel mutations. One hook on the /v1/panel scope, so a new route is
 * logged the day it ships instead of the day someone remembers to add a call.
 *
 * Placed in onResponse: the status code is known, the response is already on its way to the
 * browser, and nothing here can delay or fail the action it describes. The response body is
 * kept (onSend) only so describeAction can show results such as the stock after an adjust; it
 * reads named, non-secret fields from it for specific routes and nothing else.
 */
export function registerWebhookNotifier(scope: FastifyInstance): void {
  scope.addHook('onSend', async (req, _reply, payload) => {
    if (req.panel && req.method !== 'GET' && req.method !== 'HEAD' && typeof payload === 'string' && payload.length <= MAX_RESULT_BYTES) {
      responses.set(req, payload);
    }
    return payload;
  });

  scope.addHook('onResponse', async (req, reply) => {
    // Only human actions. `req.panel` is set by the cookie branch of the auth hook and nothing
    // else — this is exactly the "not the API, just what a person did" filter.
    if (!req.panel) return;
    if (req.method === 'GET' || req.method === 'HEAD') return;
    if (reply.statusCode >= 300) return; // a refused action is not an action
    const routeUrl = req.routeOptions.url ?? '';
    // Their bodies hold passwords, and they are not game-scoped anyway.
    if (routeUrl.includes('/auth/')) return;
    if (routeUrl.endsWith('/webhook/test')) return; // the test route sends its own message

    const params = (req.params ?? {}) as Record<string, string | undefined>;
    const gameId = params.gameId;
    // Project administration goes to every webhook in the project; account admin goes nowhere.
    const projectId = !gameId && routeUrl.includes('/admin/projects/:projectId') ? params.projectId : undefined;
    if (!gameId && !projectId) return;

    const raw = responses.get(req);
    responses.delete(req);

    // Deliberately not awaited: onResponse still holds the request alive, and a slow Discord
    // must not pin a connection. Errors are handled inside deliver().
    void (async () => {
      try {
        const hooks: WebhookRow[] = gameId
          ? [await findWebhook(scope.pg, gameId)].filter((h): h is WebhookRow => h !== null)
          : await findProjectWebhooks(scope.pg, projectId!);
        if (hooks.length === 0) return;

        let result: Record<string, unknown> | undefined;
        try {
          const parsed = raw ? (JSON.parse(raw) as { data?: unknown }) : undefined;
          if (parsed?.data && typeof parsed.data === 'object') result = parsed.data as Record<string, unknown>;
        } catch {
          result = undefined;
        }

        let group: { name: string; kind: string; tag: string | null } | null = null;
        if (gameId && params.groupId) {
          const g = await scope.pg.query(`SELECT name, kind, tag FROM player_group WHERE game_id = $1 AND group_id = $2`, [gameId, params.groupId]).catch(() => null);
          group = g?.rows[0] ?? null;
        }
        if (projectId && params.userId && routeUrl.includes('/members/') && !result?.email) {
          const u = await scope.pg.query(`SELECT email FROM app_user WHERE user_id = $1`, [params.userId]).catch(() => null);
          if (u?.rows[0]) result = { ...(result ?? {}), email: u.rows[0].email };
        }

        const action = describeAction({ method: req.method, routeUrl, params, body: req.body, result, group });
        if (!action) return;
        for (const hook of hooks) {
          await deliver(scope.pg, scope.log, hook, {
            username: req.panel!.username,
            role: req.panel!.role,
            gameId: hook.gameId,
            action,
            ip: req.ip,
            requestId: req.id,
            panelOrigin: scope.config.env.PANEL_ORIGIN,
            projectWide: !gameId,
          });
        }
      } catch (err) {
        scope.log.warn({ err, gameId, projectId }, 'webhook notify failed');
      }
    })();
  });
}
