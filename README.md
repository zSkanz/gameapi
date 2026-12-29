# GameApi

HTTP API for Roblox game servers and the people who run them. Many game servers call it at
once; every mutation is atomic and exactly-once. Modules: **Limited Stock**, **Serial
numbers**, **Groups** (guilds, clans, parties), **RAP** (recent average price of items),
**Funnels** (onboarding/conversion analytics), **Events** (a searchable log of trades, drops
and anything else), **Live configs** (values changed without a
republish) and **Roblox data** (public stats, users, groups, badges, passes). Access is
organised in **projects** (each groups games, people and API keys) with **roles per project**
and **global roles**, and there is a web **admin panel** at `/panel`.

- **Runtime:** TypeScript + Fastify 5 (Node 22)
- **Datastore:** PostgreSQL is the single source of truth. Redis holds the rate limiter and
  a few-seconds read cache (disposable).
- **Deploy:** Docker Compose (API replicas behind Caddy, optional PgBouncer)
- **Reference:** open **`/docs`** on a running API (JSON at `/docs.json`), generated from the code.
- **Design:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Quick setup

- **Windows:** `setup.cmd` · **Linux / macOS:** `./setup.sh` (installs, creates `.env`, builds)

```bash
cp .env.example .env              # set API_KEYS and POSTGRES_PASSWORD
docker compose up --build         # postgres + redis + api on http://localhost:3000
```

Migrations run automatically at boot (advisory-locked). Then create the first person with
full access (they can sign in to the panel at `/panel` with this e-mail):

```bash
# Docker
docker compose run --rm -e ADMIN_PASSWORD='a-long-password' api node dist/cli/create-admin.js --email you@studio.com --name "You"
# local dev
ADMIN_PASSWORD='a-long-password' npm run create-admin -- --email you@studio.com --name "You"
```

## Access model

```
project ──< game                  a project groups games (each game has a global gameId)
project ──< member >── user       one role per person per project
user ──< global role              global roles apply to every project
project ──< api key               keys for game servers, with an explicit permission list
```

| Credential | Header | Reach |
|---|---|---|
| Root key (`API_KEYS` in env) | `X-Api-Key` or `Authorization: Bearer` | Everything. For bootstrap and trusted automation. |
| Project API key (`gk_…`) | `X-Api-Key` | Only its project, only its permissions. Use this in Roblox. |
| Person (`gs_…` from `POST /v1/auth/login`) | `Authorization: Bearer` | Global roles + their role in each project. |

**System roles.** Project: `owner` (everything, `*`), `admin` (everything but owner powers),
`developer` (game data read/write, project read), `viewer` (read-only). Global:
`super_admin` (`*`), `auditor` (read everything). Custom roles can be created per project
(`/v1/projects/:projectId/roles`) or globally (`/v1/roles`); the permission catalog is at
`GET /v1/permissions`.

**Guarantees.** Nobody can grant a permission they don't hold (roles, members, API keys,
global roles). A project always keeps at least one owner. Callers that can't see a project
get `404`, so ids can't be probed. Every admin change is written to an audit log.
Revocations and role changes apply at once on the replica that made them and within
`AUTH_CACHE_TTL_SECONDS` (30 s) on the others.

### Typical flow

```bash
API=http://localhost:3000
TOKEN=$(curl -s -X POST $API/v1/auth/login -H 'content-type: application/json' \
  -d '{"email":"you@studio.com","password":"a-long-password"}' | jq -r .data.token)
H=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')

curl -s -X POST $API/v1/projects "${H[@]}" -d '{"projectId":"studio-x","name":"Studio X"}'
curl -s -X POST $API/v1/projects/studio-x/games "${H[@]}" -d '{"gameId":"sword-sim","name":"Sword Sim"}'
curl -s -X POST $API/v1/users "${H[@]}" -d '{"email":"ana@studio.com","name":"Ana","password":"another-long-pass"}'
curl -s -X POST $API/v1/projects/studio-x/members "${H[@]}" -d '{"email":"ana@studio.com","roleId":"project:developer"}'
# key for the game servers (the full key is shown ONCE)
curl -s -X POST $API/v1/projects/studio-x/api-keys "${H[@]}" \
  -d '{"name":"sword-sim servers","permissions":["stock:read","stock:write","serial:read","serial:write"]}'
```

## Game endpoints

All under `/v1/games/{gameId}/…`. Mutations need an `Idempotency-Key`
(`^[A-Za-z0-9_-]{8,128}$`) generated **once per logical action** and reused on retries.

| Method & path | Purpose |
|---|---|
| `GET status` | What works right now, feature by feature (on, off, down) |
| `PUT status/{feature}` | Turn a feature off or on for the game servers (`games:manage`) |
| `POST stock/{key}/get` | Read; with `expectedStock`, get-or-create (seeds `stock` and `max`) |
| `POST stock/{key}/decrease` | Subtract `amount`, clamped at 0 |
| `POST stock/{key}/adjust` | Signed `delta`, clamped at 0 and at the record's `max` |
| `POST stock/{key}/set-max` | Set the ceiling; lowering it clamps stock down |
| `GET stock/{key}` · `POST stock/batch` · `GET stock` | Read one, up to 100, or list |
| `POST serial/{key}/get` | Create an issuer (`start`, optional `max`, optional linked `stockKey`) |
| `POST serial/{key}/issue` | Next unique number, exactly-once; a linked stock loses one unit |
| `GET serial/{key}` · `GET serial` | Read one or list |
| `POST groups` · `GET groups` · `GET groups/{id}` | Create (idempotent), list/search, read info + roles + balances |
| `PATCH groups/{id}` · `DELETE groups/{id}` | Edit name, tag, member limit, default role; disband |
| `PUT` / `PATCH groups/{id}/data` | Replace or merge custom JSON data (≤ 64 KB), optional compare-and-set |
| `GET/POST groups/{id}/members` · `DELETE …/members/{player}` | List, add, kick or leave |
| `POST …/members/{player}/role` · `/promote` · `/demote` | Change rank |
| `POST groups/{id}/leader` | Transfer leadership |
| `GET/POST groups/{id}/roles` · `PATCH/DELETE …/roles/{role}` | Custom ranked roles with group permissions |
| `POST groups/{id}/balances/{currency}/adjust` | Group bank, exactly-once, never negative |
| `GET groups/{id}/inventory` · `POST …/inventory/{item}/adjust` | Group inventory, exactly-once |
| `GET groups/players/{player}` | The groups a player is in |
| `POST rap/{item}/sales` | Record a sale; RAP moves 10% toward the price per unit |
| `GET rap/{item}` · `POST rap/batch` · `GET rap` | Read one, up to 500, or list by RAP / volume / recent |
| `GET rap/{item}/history` · `GET rap/{item}/sales` | Daily chart data and recent sales |

**Groups.** Every group has a `kind` (`guild`, `clan`…); a player is in at most one group per
kind. Roles are ranked 1–254; the leader holds the built-in `leader` role (255). Pass
`actorId` (the player acting) and the API enforces their group permission and rank: you can
only act on members and roles ranked below you, and only grant permissions you hold. Without
`actorId` the game server acts with full power.

| `POST funnel/log` · `GET funnel` · `GET funnel/{name}` | Batched funnel steps (mirrors AnalyticsService), funnel list and conversion |
| `POST events/log` · `GET events` · `GET events/types` | Batched game events (trades, drops…), search, types and how long each is kept |
| `GET config?knownVersion=N` | Live config values; with `&delta=1` only the keys that changed, large downloads in parts (`cursor`) |
| `GET roblox/universes` · `roblox/users` · `roblox/groups/{id}` · … | Public Roblox data a game server cannot fetch itself (cached) |
| `POST relay/{target}` · `POST relay/discord/{id}/{token}` | Webhook relay: queue a Discord (or any webhook) message, delivered from the API |
| `POST links/codes` · `POST links/confirm` | Link a player to an account of any other platform with a one-time code |
| `GET links/players/{player}` · `GET links/accounts/{provider}/{id}` | Look links up from either side |
| `DELETE links/players/{player}/{provider}` · `DELETE links/accounts/{provider}/{id}/players/{player}` | Unlink one player, from either side |
| `PUT links/accounts/{provider}/{id}/active` | Choose the account's active player |
| `POST deliveries` · `POST deliveries/{id}/cancel` | Leave rewards for a player or a linked account; cancel them |
| `GET deliveries` · `GET deliveries/{id}` | Search deliveries; the status of one |
| `POST deliveries/pending` · `POST deliveries/confirm` | What up to 100 players have to receive; confirm it was given |
| `POST codes` · `POST codes/batch` · `GET codes` · `GET codes/{id}` · `POST codes/{id}/cancel` · `DELETE codes/{id}` · `GET`/`PUT codes/settings` | One-time redeem codes: create one or up to 100, search, cancel, delete |
| `POST codes/redeem` | Redeem the code a player typed; it becomes a delivery for them |
| `GET relay/messages/{id}` | How a relayed message went (pending, sent, failed + reason) |

**Webhook relay (optional).** Discord blocks and rate-limits many requests coming straight
from Roblox servers. A game can send through the API instead: `POST relay/{target}` with a
normal Discord webhook body (or any JSON for a non-Discord target) answers at once with a
message id, and a delivery worker in every API process sends it from the API's own address.
Targets are saved in the panel (**Webhook relay** tab), so the webhook URL never sits in game
code; `POST relay/discord/{id}/{token}` is a drop-in for an existing Discord URL with no setup.
Delivery is one message at a time per webhook, in order, follows Discord's
`X-RateLimit-*` headers and 429 `retry_after`, retries 5xx and timeouts with backoff (6
attempts), and turns a target off when Discord says the webhook was deleted (so dead webhooks
never pile up invalid requests against the API's IP). Bodies are checked against Discord's
limits before queueing, `allowed_mentions` is forced off unless the target allows mentions,
and non-Discord targets are signed (`X-GameApi-Signature: sha256=HMAC(secret, "<timestamp>.<body>")`).
Up to 1,000 messages can wait per game; delivered and failed ones are kept 24 hours. The key
needs `relay:send` (unticked by default on new keys).

**Account links.** Ties a player to an account on any platform (`provider` is a free name, `externalId`
its id, always as text). One side creates a code, the other confirms it, once, before it expires (10
minutes by default). A player has one account per provider; an account can have up to 50 players. One of
them is active and gets what is sent to the account: the first one linked, until the account's side picks
another; if the active one is unlinked, the one linked the longest takes over. The two sides are
separate permissions: `links:player` for the game, which knows who the player is, and `links:account`
for the service of that platform, so neither can speak for the other. `links:read` looks links up.

**Deliveries.** A service leaves rewards for a player (`deliveries:create`), a game server hands them
over (`deliveries:confirm`): each key gets only its half, and `deliveries:read` follows the status
(`pending`, `delivered`, `canceled`, `expired`). A delivery has 1 to 20 rewards, each an object with a
`type` and any other fields the two agreed on, like `{"type":"item","id":"SmallHealthPotion","amount":5}`.

```bash
curl -X POST $API/v1/games/sword-sim/deliveries -H "X-Api-Key: $KEY" -H 'content-type: application/json' \
  -H 'Idempotency-Key: invites-10-240561290012' \
  -d '{"account":{"provider":"discord","externalId":"240561290012"},"rewards":[{"type":"points","amount":100}],"reason":"10 invites"}'
```

Sent to an `account`, it goes to the player active at that moment, or waits for the first one who links;
once it has a player it never changes hands. The `Idempotency-Key` is unique in the game and kept for good (rows are
never purged), so a key that names the achievement can only pay once. On the game side a delivery comes
back until it is confirmed: save its `deliveryId` in the same save as the reward and skip the ones
already there. In the Roblox client, `api:processDeliveries(players, give)` fetches, calls `give` and
confirms the ones it saved. A confirmation is accepted up to 10 minutes past the expiry.

**Redeem codes.** A service creates a code (`codes:create`) with rewards in the format of the deliveries, and
whoever types it first in the game gets them, once. Every code expires: `expiresInSeconds`, 30 days if omitted.
Whoever has `codes:create` sees whole codes; `codes:read` alone sees their status and first characters. A deleted
code leaves the lists and can no longer be redeemed. The panel's **Redeem codes** tab does all of it too. `POST codes/redeem` (`codes:redeem`) turns the code into a delivery for the player, so a
server that dies before saving loses nothing: the game gives it and confirms it like any other, which needs
`deliveries:confirm`. The same player redeeming again gets the same delivery. A player who types 10 codes
that do not exist in 10 minutes has to wait. In the Roblox client: `api:redeemCode(player, code, give)`,
after looking in the game's own codes.

Each game can give its codes a prefix (`NH-K7M2-Q9XA-4TBW`), in the panel's **Redeem codes** tab or with
`PUT codes/settings` (`games:manage`). `GET codes/settings` says what codes look like, and the Roblox client uses it
to refuse anything else a player types without asking the API. Changing the prefix leaves existing codes working.

**Status.** `GET status` reports each feature (stock, serial, groups, rap, images, scripts,
funnel, events, config, roblox, relay, links, deliveries, codes) as `on`, `off` (a person turned it off in the panel's **Status**
tab, with an optional reason) or `down` (its check is failing). Any key of the game can read it,
and it has its own rate-limit bucket. While a feature is off, its game routes answer
`403 FEATURE_DISABLED`; the panel can still change its data. If the API is unreachable there is
no answer at all, which the Roblox client's `watchStatus` reports as everything down.

**Funnels per platform.** An event on `POST funnel/log` may carry `platform` and `subplatform`
as free text (`"Console"`, `"PlayStation"`); in the Roblox client, `api:setPlayerPlatform(player,
"Console", "PlayStation")` once per player covers every funnel. There is no fixed list: a new
name creates its category, names that differ only in case are the same one, and each run counts in
the first platform it reported, so the categories add up to the total. The panel shows a funnel in
total or for one category. Runs without a platform appear as "Not informed".

**Events.** A log of what happened in the game: `api:logTrade(playerA, itemsFromA, playerB, itemsFromB)`
or `api:logEvent(type, { players, items, message, data })`. The first event of a type creates it (up
to 100 per game). The panel's **Events** tab, and `GET events`, filter by type, player, item (on any
side of a trade), date and free text. Each type is kept 90 days unless changed in the panel, 0 being
forever; older events are deleted hourly. Every event carries its own id, so a retried batch is
stored once, and a bad event is reported in `rejected` without losing the others. While the API does
not answer, the Roblox client holds up to 2,000 events per server. The key needs `events:write`.
Substring search uses the `pg_trgm` extension, which the migration creates.

**Reset data (panel only).** The game's **Reset data** tab erases what you tick, e.g. before a
launch: groups, RAP, sales, stock, serials, funnels, events, images, script data, config. Only a project
owner can, by typing the game name, and no API key ever reaches it. Every erased row goes to a
backup in the same statement (`game_reset_row`), restorable from the tab for 30 days; a restore
replaces the current data, which is backed up first. Keys, scripts, webhooks, people and
settings are never touched. It runs in the background, in batches, so the API keeps answering.

Responses always use `{ ok, data | error, meta }`; errors carry a stable `error.code`, and
429/503 send `Retry-After`.

## Roblox client

Download it from the API reference: `/docs` has a **Roblox package** card with the model
(`/docs/client/GameApiClient.rbxmx`, drag it into Studio's Explorer) and the source
(`/docs/client/GameApiClient.lua`). Both are served from the running build.

[clients/roblox/GameApiClient.lua](clients/roblox/GameApiClient.lua) is a strict-mode Luau
ModuleScript (`const`, exported types, string interpolation). It reads the key from the
Secrets Store (`HttpService:GetSecret`), generates each Idempotency-Key once per action,
retries network errors, 429 and 5xx with exponential backoff + jitter (honouring
`Retry-After`), and raises a typed `ApiError` table otherwise.

```lua
const GameApi = require(game.ServerScriptService.GameApiClient)
const api = GameApi.new({
	baseUrl = "https://api.yourgame.com",
	apiKey = game:GetService("HttpService"):GetSecret("gameapi_key"),
	gameId = "sword-sim",
})

-- Checks the API now and then every 60 s; runs now and on every change
const status = api:watchStatus()
status:Observe("stock", function(available, reason) shopEnabled = available end)

api:getOrCreate("excalibur", 1000)
const ok, result = pcall(api.decrease, api, "excalibur", 1)

-- Discord through the API (webhook relay): returns as soon as it is queued
api:sendWebhook("purchases", { content = `{player.Name} bought the Dragon Sword` })
api:sendDiscordWebhook(HttpService:GetSecret("discord_hook"), "Server started")
```

## Admin panel

A React panel served by the API at **`/panel`** (built with `npm run build`). People sign in
with their account e-mail; the session is an `HttpOnly`, `SameSite=Strict` `__Host-` cookie
kept in Redis, and every state-changing request is checked against `PANEL_ORIGIN`. New
accounts get a generated password that must be changed at first sign-in.

The panel uses the same access model as the API, so there is one set of rules:

| Account type | Meaning |
|---|---|
| **owner** | Holds `global:super_admin`: everything, including accounts and purge |
| **admin** | Holds a global role (`global:operator` by default): runs every game's data, not keys or accounts |
| **member** | No global role: sees only the projects they were added to, with their role there |

Sections: **Overview** (totals, games, projects, recent activity), **Projects** (games,
people and their roles, custom roles with a permission picker, project-wide API keys,
activity, settings), **Games**, **Accounts** (with each person's projects and global roles),
**Audit log**, **Roblox lookup** and a link to the API reference. The administration screens
call the same routes as the API (`/v1/panel/admin/*` is `/v1/*` behind the panel cookie), so
the same permission checks apply.

Inside a game, each tab and button follows the person's role in the game's project (stock,
serials, API keys, groups, RAP, funnels, configs, status, Discord log, webhook relay, Roblox link). Keys minted in the panel are
pinned to that one game. Stock keys, serials, funnels and games are soft-deleted first and
can be restored; purging (irreversible) needs full control of the project.

## Scale

- **Requests for one hot item share a transaction.** Purchases and serials of the same key that
  arrive while another is running go together in the next one (`src/core/db/coalesce.ts`), so a
  hot key uses one connection per process and gets cheaper per request as it gets busier. A lone
  purchase is still one SQL statement: lock, idempotency claim, ledger row and update happen
  in a single autocommit statement, so a hot item's row lock is held for microseconds.
  Measured with one API process on a 4-vCPU box shared with Postgres, Redis and the load
  generator (100 connections): one hot key **~8,100 purchases/s** (was ~1,300) and **~9,900
  serials/s** (was ~640), 200 keys ~3,500 purchases/s, cached reads ~20,000/s, zero oversell.
  With 4 processes, 100,000 players asking for the same serial at once are served in ~9 s.
- **Scale out:** `API_REPLICAS` (containers behind Caddy) and/or `CLUSTER_WORKERS` (Node
  workers per container). Past ~10 processes, enable PgBouncer: `docker compose --profile
  pgbouncer up` and `DB_HOST=pgbouncer`. Keep `replicas × workers × PG_POOL_MAX` under
  `PG_MAX_CONNECTIONS` when connecting directly.
- **Cheap hot path:** credentials and game status are cached in-process (30 s / 5 s), the
  rate limiter counts in memory and syncs with Redis every 100 ms, reads are served from a 3 s Redis cache that
  every write invalidates, image pixels are cached in-process by content, `LOG_REQUESTS=false` drops per-request logs.
- **Load test:** `node scripts/loadtest.mjs http://localhost:3000 <rootKey> 20 200`.

## Production

```bash
API_REPLICAS=6 docker compose -f docker-compose.yml --profile prod up -d --build
./ops/deploy.sh <image-tag>        # pull, migrate, health-gated rolling restart
```

`--profile prod` adds Caddy (TLS, load balancing, `/metrics` blocked) and `pg-backup`
(daily `pg_dump`, 14-day retention). In production the API refuses root keys shorter than
32 characters.

## Development

| Script | What |
|---|---|
| `npm run dev` | API with reload |
| `npm run build` | Compile to `dist/` + copy `.sql` assets |
| `npm run migrate` / `migrate:dev` | Apply migrations |
| `npm run create-admin` | Bootstrap a super admin |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests; integration tests too when `TEST_DATABASE_URL` is set |

Integration tests run against real Postgres and Redis:

```bash
TEST_DATABASE_URL=postgres://gameapi:gameapi@localhost:5432/gameapi_test npm test
```

Migrations live in `src/**/sql/NNN_name.sql` (one global number sequence) and are tracked by
path + checksum: never edit an applied migration, add a new one.

### Adding a module

Create `src/modules/<name>/` (`schemas`, `routes`, `repository`, `errors`, `sql/`), protect
each route with `requireGame('<name>:read' | '<name>:write')`, add the permissions to
`src/core/access/permissions.ts`, and add the module to `MODULES` in `src/app.ts`.
