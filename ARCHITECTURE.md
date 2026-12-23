# GameApi — Architecture

This document describes the system as built. The README covers usage.

## 1. Goals

1. **Correctness under concurrency.** Many Roblox servers buy the same item at once; stock
   never goes below zero and a retried request never applies twice.
2. **Multi-tenant access.** Projects group games; people have a role per project and
   optionally global roles; game servers use project-scoped keys.
3. **Cheap hot path.** A purchase costs one SQL statement, or a share of one when many arrive together.
4. **Operable on one VPS,** scaling out by adding API replicas.

## 2. Components

```
Roblox servers ──HTTPS──▶ Caddy ──▶ API replicas (Fastify, N containers × M workers)
People / tools ─────────▶   │             │  ▲
                            │             │  └─ in-process caches: credentials (30 s), games (5 s)
                            │             ├──▶ Redis     rate limits, 3 s read cache (disposable)
                            │             └──▶ Postgres  source of truth (optionally via PgBouncer)
                            └─ /metrics blocked, TLS, least-conn LB, /ready health checks
```

Redis can disappear without losing data: the rate limiter fails open and reads fall back
to Postgres. `/ready` depends on Postgres only; `/degraded` reports Redis.

## 3. Request lifecycle

1. `onRequest` **auth** — token from `X-Api-Key` or `Authorization: Bearer`:
   `gs_…` session → user principal (global roles + memberships), `gk_…` → project key,
   anything else → compared in constant time with the root keys. Results (including
   misses) are cached in-process by sha256 of the token. Failures from one IP beyond
   `RATE_LIMIT_AUTH_FAIL_PER_MIN` get 429.
2. `onRequest` **rate limit** — sliding window per credential and per game, counted in
   memory and synced with Redis every 100 ms (a caller can pass its limit by 1-2% across replicas).
   Logins, failed authentications and any limit under 1,000 per minute are checked in Redis exactly.
3. `preHandler` **authorization** — `requireGame(perm)` resolves `:gameId` → project
   (cached), rejects disabled games/projects, checks `perm` in that project.
   `requireProject(perm)` / `requireGlobal(perm)` guard admin routes. A caller who can't
   see a project gets 404.
4. Handler → repository → `{ ok, data, meta }`. Errors map to `{ ok:false, error:{code} }`.

## 4. Access control

Tables: `project`, `game(project_id)`, `app_user`, `role(scope, project_id, permissions[])`,
`project_member(project_id, user_id, role_id)`, `user_global_role`, `api_key(project_id,
permissions[])`, `user_session`, `audit_log`.

- A permission is `resource:action` (`stock:write`, `members:manage`…). `*` = all
  permissions of the scope it is granted in. Global permissions apply to every project.
- `can(principal, perm, projectId)` = global grant, or grant in that project.
- **Anti-escalation:** whenever a role, membership, global role or API key is created or
  changed, every permission involved (old and new) must be held by the caller in that scope.
- **Last owner:** a project keeps at least one member with a `*` role.
- Passwords: scrypt (N=16384, r=8). Sessions and API keys: 256-bit random, stored as sha256.
  Login timing is the same for unknown e-mails.
- Pre-existing games were migrated into one project each (same id) so nothing lost access.
- An API key can be pinned to one game (`api_key.game_id`): it then cannot address the other
  games of its project. Keys minted in the admin panel are always pinned.

### Admin panel

`/panel` is a React SPA (Vite, `src/panel-ui`) served from memory by the API, talking to
`/v1/panel/*`. Those routes take **only** a session cookie (`config.session`); a bearer token
or API key on them is refused, and a cookie on any other route is ignored. The cookie maps to
a Redis session (idle + absolute expiry, a per-user generation counter for "revoke all");
the person's principal is built from the same roles as the API and cached like any other
credential. Account types are derived, never stored: owner = `global:super_admin`, admin =
another global role (`global:operator` by default), member = project roles only. Every panel
guard (`panelGame(perm)`, `panelGlobal(perm)`) checks the same permissions as the API against
the game's project, and a game you cannot see is a 404. Mutating requests must carry an
`Origin` equal to `PANEL_ORIGIN`, and new or reset passwords must be changed before anything
else is reachable.

## 5. Stock and serial correctness

Requests for the same key that reach a process while another is running wait in memory and go
together in one transaction (`core/db/coalesce.ts`), at most 500 at a time: lock the row, read the
ledger for replays, apply each request in order, write the ledger rows and the new value. A lone
stock mutation, the common case, is one statement:

```sql
WITH prev  AS (SELECT current_stock, max_stock FROM stock WHERE … FOR UPDATE),
     calc  AS (SELECT …, <new value> FROM prev),
     claim AS (INSERT INTO stock_ledger … FROM calc
               ON CONFLICT (game_id, stock_key, event_id) DO NOTHING RETURNING …),
     upd   AS (UPDATE stock SET current_stock = calc.new_value FROM calc, claim WHERE …)
SELECT …
```

Concurrent requests queue on the row lock and each re-reads the newest value (READ
COMMITTED re-check), so the floor and ceiling hold. A repeated `Idempotency-Key` hits the
unique constraint, writes nothing, and the stored result is replayed; the same key with a
different body is 422. Creation (`get` with `expectedStock`) is serialized per game with an
advisory transaction lock so the `max_keys` quota is exact.

Serial issue locks the issuer row, checks `max`, decrements the linked stock (and writes a
`serial_issue` row in the stock ledger) and advances the counter in one transaction;
the ledger `UNIQUE(game_id, serial_key, event_id)` makes it exactly-once.

The Redis read cache is deleted after every committed change, so a caller always reads its
own write.

Soft delete (`deleted_at`) is the only liveness signal for stock keys, serials, funnels and
games: every game-facing read and write filters it, so a deleted key answers 404 and a deleted
game stops authenticating its pinned keys. Restore is a pure un-delete. Purge requires a prior
soft delete, takes the ledger high-water mark inside its transaction and drains the ledger in
batches afterwards, so a key re-created mid-drain keeps its own idempotency rows. Purging a
stock also deletes the serials linked to it (a NULL link would mean "unlimited").

## 6. Data and migrations

`src/**/sql/NNN_name.sql`, one global number sequence, applied in order under an advisory
lock, each in its own transaction, recorded by relative path + checksum. Editing an applied
migration aborts startup. `004_statement_timeout` sets a 5 s per-database statement timeout
(so it also applies through PgBouncer); the migration runner disables it for itself.

`game_event` is append-only too, with a retention per type (`game_event_type.retention_days`). Its
`search` column holds everything searchable about an event as text, behind one trigram index; the
`player_refs` / `item_refs` arrays then check that the match is in the right place.

Ledgers (`stock_ledger`, `serial_ledger`, `audit_log`) are append-only and grow without
bound; add retention or partitioning when they reach tens of millions of rows.

## 7. Scaling

| Lever | When |
|---|---|
| `CLUSTER_WORKERS`, `API_REPLICAS` | CPU-bound API (JSON, TLS) |
| PgBouncer (`--profile pgbouncer`) | More than ~10 API processes |
| `READ_CACHE_TTL_SECONDS` | Heavy polling of the same keys |
| `LOG_REQUESTS=false` | Very high request rates |
| Bigger Postgres / faster disk | Many distinct keys written per second |

A single hot key is bounded by one transaction at a time per key, each carrying up to 500 requests.
`scripts/loadtest.mjs` measures it.

## 8. Failure modes

| Failure | Behaviour |
|---|---|
| Postgres down | Mutations 503 + `Retry-After`; `/ready` fails, Caddy drains the replica |
| One feature broken, or turned off in the panel | `GET /v1/games/{id}/status` reports it `down` / `off`; game servers using `watchStatus` see it within about a minute |
| Redis down | Rate limits off (logged), reads from Postgres, everything else works |
| Client timeout after commit | Retry with the same Idempotency-Key replays the result |
| Replica crash | Caddy health check removes it; cluster primary restarts workers |
