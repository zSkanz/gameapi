--!strict
-- GameApiClient — ModuleScript for ServerScriptService (server-only: HttpService requests
-- are not allowed from the client).
--
-- Modern Luau: `const` bindings, string interpolation, exported types, strict mode.
-- Exactly-once rule: every mutation generates its Idempotency-Key ONCE, before the retry
-- loop, and reuses it on every attempt, so a retry after a timeout can never double-apply.
--
--   const GameApi = require(game.ServerScriptService.GameApiClient)
--   const api = GameApi.new({
--       baseUrl = "https://api.yourgame.com",
--       apiKey = HttpService:GetSecret("gameapi_key"), -- Secrets Store, never hard-coded
--       gameId = "sword-sim",
--   })
--
--   -- is the API working? Checked now and then every minute, feature by feature
--   const status = api:watchStatus()
--   status:Observe("stock", function(available, reason) shopEnabled = available end)
--
--   api:getOrCreate("excalibur", 1000)
--   const result = api:decrease("excalibur", 1)
--   if result.decremented == 1 then --[[ grant the item ]] end
--
--   -- groups (guilds/clans): the actor's group role is enforced when actorId is passed
--   const guild = api:createGroup({ kind = "guild", name = "Night Raiders", leaderId = tostring(player.UserId) })
--   api:addGroupMember(guild.groupId, friend.UserId, nil, tostring(player.UserId))
--   api:promote(guild.groupId, friend.UserId, tostring(player.UserId))
--   api:mergeGroupData(guild.groupId, { serverId = game.JobId })
--   const top = api:getGroupLeaderboard("balance:coins", { kind = "guild", limit = 10 })
--   const mine = api:getGroupRank(guild.groupId, "data.power", 2) -- #rank plus 2 above/below
--
--   -- RAP: record every completed trade, read values for the UI
--   api:recordSale("dragon-sword", 1250, 1, tostring(seller.UserId), tostring(buyer.UserId))
--   const values = api:getRapMany({ "dragon-sword", "golden-crown" })
--
--   -- image codes: load a picture by its code, send the buffer to clients, draw it there
--   -- with ImageCodeLoader (a separate ModuleScript in ReplicatedStorage)
--   const image = api:getImage("K7M2Q")
--   drawImage:FireAllClients(image) -- { code, width, height, compressed }
--
--   -- live configs (changed from the panel, no republish), same shape as ConfigService
--   const config = api:getConfigAsync()
--   config.UpdateAvailable:Connect(function() config:Refresh() end)
--   const bossHealth = config:GetValue("bossHealth")
--
--   -- funnels (same shape as AnalyticsService): QUEUED and sent in batches, never one per call
--   api:logOnboardingFunnelStep(player, 1, "Spawned")
--   api:logFunnelStep(player, "Shop", sessionId, 2, "Opened item")
--   -- optional: say what the player is on, once, and every funnel can be read per platform.
--   -- The names are yours: a new one creates its category in the panel
--   api:setPlayerPlatform(player, "Console", "PlayStation")
--
--   -- event log: trades, rare drops, bans... searched in the panel's Events tab. Also queued
--   api:logTrade(playerA, { "legendary-sword" }, playerB, { { item = "golden-crown", serial = 7 } })
--   api:logEvent("rare-drop", { players = { player }, items = { "dragon-egg" }, data = { chance = 0.001 } })
--
--   -- Discord (or any webhook) through the API, which Discord does not block like Roblox
--   api:sendWebhook("purchases", { content = `{player.Name} bought the Dragon Sword` })
--
--   -- link a player to an account on another platform: show the code, they type it there
--   const link = api:createLinkCode(player, "discord")
--
--   -- rewards other services left for players: give, save, and they are confirmed
--   api:processDeliveries(Players:GetPlayers(), function(player, delivery) return giveRewards(player, delivery) end)
--
--   -- a one-time code the player typed (after looking in your own codes); same callback
--   const redeemed = api:redeemCode(player, typedCode, giveRewards)
--
--   -- public Roblox data HttpService cannot reach (stats, users, groups, badges, passes)
--   const info = api:getGameInfo()

const HttpService = game:GetService("HttpService")
const EncodingService = game:GetService("EncodingService")
const Players = game:GetService("Players")

export type Config = {
	baseUrl: string, -- "https://api.yourgame.com" (no trailing slash)
	apiKey: string | Secret, -- a project API key (gk_...), ideally from HttpService:GetSecret
	gameId: string,
	maxAttempts: number?, -- default 5
	baseDelay: number?, -- seconds, default 0.25 (exponential backoff with jitter)
	configPollSeconds: number?, -- how often live configs are checked; default 15, min 5
	statusPollSeconds: number?, -- how often watchStatus checks the API; default 60, min 15
}

export type ApiError = {
	code: string,
	message: string,
	status: number,
	details: { [string]: any }?,
}

export type StockState = { gameId: string, stockKey: string, stock: number, max: number, created: boolean? }
export type DecreaseResult = { gameId: string, stockKey: string, requested: number, decremented: number, stock: number, clamped: boolean }
export type AdjustResult = { gameId: string, stockKey: string, delta: number, applied: number, stock: number, max: number, clamped: boolean, capped: boolean }
export type SetMaxResult = { gameId: string, stockKey: string, max: number, stock: number, stockClamped: boolean }
export type BatchResult = { items: { { stockKey: string, stock: number, max: number } }, missing: { string } }
export type SerialState = {
	gameId: string,
	serialKey: string,
	start: number,
	next: number,
	max: number?,
	stockKey: string?,
	issued: number,
	remaining: number?,
	created: boolean?,
}
export type IssueResult = { gameId: string, serialKey: string, serial: number, remaining: number?, replayed: boolean }
export type SerialOptions = { start: number?, max: number?, stockKey: string? }

-- Groups (guilds, clans, parties...). actorId is the player doing the action: when given,
-- the API checks their group role (permission + rank). Leave it nil for server-side actions.
export type GroupRole = { roleId: string, name: string, rank: number, permissions: { string } }
export type Group = {
	groupId: string,
	kind: string,
	name: string,
	tag: string?,
	leaderId: string,
	defaultRoleId: string,
	maxMembers: number?,
	memberCount: number,
	data: { [string]: any },
	dataVersion: number,
	roles: { GroupRole }?,
	balances: { [string]: number }?,
	replayed: boolean?,
}
export type GroupMember = { playerId: string, roleId: string, roleName: string, rank: number, isLeader: boolean, joinedAt: string }
export type CreateGroupOptions = {
	kind: string?,
	name: string,
	tag: string?,
	leaderId: string,
	maxMembers: number?,
	data: { [string]: any }?,
	roles: { { roleId: string, name: string, rank: number, permissions: { string }? } }?,
	defaultRoleId: string?,
}
export type Page<T> = { total: number, limit: number, offset: number, items: { T } }

-- Group leaderboards. by: "members", "balance:coins", "item:sword" or "data.power" (any number
-- in the group data, nested with dots: "data.stats.power"). Ties share a rank (1, 2, 2, 4).
export type LeaderboardEntry = { rank: number, groupId: string, kind: string, name: string, tag: string?, leaderId: string, memberCount: number, value: number }
export type Leaderboard = { by: string, order: string, kind: string?, total: number, limit: number, offset: number, items: { LeaderboardEntry } }
export type GroupRank = { by: string, groupId: string, rank: number?, value: number?, total: number, around: { LeaderboardEntry } }
export type LeaderboardOptions = { kind: string?, order: ("desc" | "asc")?, search: string?, limit: number?, offset: number? }

-- RAP (recent average price) of tradable items.
export type RapItem = { itemKey: string, rap: number?, rapExact: number?, salesCount: number, volume: number, lastPrice: number?, lastSaleAt: string? }
export type SaleResult = { itemKey: string, price: number, quantity: number, rapBefore: number?, rap: number, rapExact: number, replayed: boolean }
export type RapDay = { day: string, sales: number, volume: number, averagePrice: number, minPrice: number, maxPrice: number, rap: number }

-- Image codes. compressed is the zstd'd RGBA8 pixels, ready for ImageCodeLoader on a client.
export type ImageData = { code: string, width: number, height: number, compressed: buffer }
export type ImageInfo = {
	code: string, status: "pending" | "approved" | "rejected", width: number, height: number, bytes: number,
	uploaderId: string?, label: string?, source: string?, loads: number, lastLoadAt: string?, createdAt: string,
}

-- Webhook relay. A message is a Discord webhook body ({ content, embeds, username, ... }), a
-- plain string (sent as content), or any JSON table for a non-Discord target.
export type RelayResult = { queued: boolean, id: number, target: string, replayed: boolean, pending: number }
export type RelayMessage = {
	id: number, target: string, status: "pending" | "sent" | "failed", attempts: number,
	lastStatus: number?, lastError: string?, createdAt: string, doneAt: string?,
}
export type RelayOptions = { threadId: string? }

-- Account links: a player and their account on another platform (any provider).
-- An account can have several players; the active one gets the deliveries sent to the account.
export type AccountLink = { playerId: string, provider: string, externalId: string, active: boolean, linkedAt: string }
export type LinkedAccount = { provider: string, externalId: string, activePlayerId: string?, items: { AccountLink } }
export type LinkCode = { code: string, side: "player" | "account", provider: string, expiresAt: string }

-- Deliveries: rewards a service left for a player. A reward is a type plus
-- whatever fields that service and the game agreed on: { type = "item", id = "SmallHealthPotion", amount = 5 }.
export type Reward = { type: string, [string]: any }
export type Delivery = {
	deliveryId: string,
	status: "pending" | "delivered" | "canceled" | "expired",
	playerId: string?, -- nil while its account is not linked to a player
	account: { provider: string, externalId: string }?,
	rewards: { Reward },
	reason: string?,
	source: string?,
	createdAt: string,
	expiresAt: string?,
	deliveredAt: string?,
	canceledAt: string?,
	cancelReason: string?,
	replayed: boolean?,
}
export type DeliveryOptions = {
	player: (PlayerRef | string)?, -- this, or account
	account: { provider: string, externalId: string }?,
	rewards: { Reward },
	reason: string?,
	source: string?,
	expiresInSeconds: number?,
}
-- What came of a code. "given": saved and confirmed. "already_used": this player had already received
-- it. "later": not saved now, processDeliveries brings it back.
export type RedeemResult = { status: "given" | "already_used" | "later", delivery: Delivery }
-- What the redeem codes look like: one of `prefixes`, then `randomLength` characters.
export type CodeSettings = { prefix: string, prefixes: { string }, randomLength: number }
export type ConfirmResult = {
	deliveryId: string,
	result: "delivered" | "canceled" | "expired" | "waiting_for_link" | "not_found",
	alreadyDelivered: boolean,
}

-- API status. on = working, off = turned off in the panel, down = failing (or the API is unreachable).
export type FeatureName = "stock" | "serial" | "groups" | "rap" | "images" | "scripts" | "funnel" | "events" | "config" | "roblox" | "relay" | "links" | "deliveries" | "codes"
export type FeatureStatus = { state: "on" | "off" | "down", reason: string? }
export type ApiStatus = { status: "ok" | "partial" | "down", features: { [string]: FeatureStatus }, checkedAt: string }

-- Events. An item is its key, or a table when there is more to say. Extra fields are kept.
export type EventItem = string | { item: string, name: string?, serial: (number | string)?, quantity: number?, [string]: any }
-- In a trade, a player's items are what they GAVE.
export type EventPlayer = PlayerRef | { player: PlayerRef, items: { EventItem }? }
export type EventInfo = {
	message: string?, -- one line for people, shown and searched in the panel
	players: { EventPlayer }?,
	items: { EventItem }?, -- items of the event itself, when they belong to no player in particular
	data: { [string]: any }?, -- anything else worth keeping; must survive JSONEncode
}
type QueuedEvent = { type: string, eventId: string, at: number, message: string?, players: { any }, items: { any }, data: { [string]: any }? }

-- Funnels. Roblox reads only these three custom fields and ignores anything else; so do we.
export type CustomFields = { CustomField01: string?, CustomField02: string?, CustomField03: string? }
-- A player, or a raw UserId. Both accepted everywhere a player is taken.
export type PlayerRef = Player | number

type FunnelEvent = {
	playerId: number,
	step: number,
	sessionId: string?,
	at: number,
	msSincePrev: number?,
	customFields: CustomFields?,
	platform: string?,
	subplatform: string?,
}
type PlayerPlatform = { platform: string, subplatform: string? }
type FunnelBucket = { kind: string, steps: { [number]: string }, maxStep: number, events: { FunnelEvent } }

-- Shared by every config snapshot of one client: the latest published version and test overrides.
type ConfigState = {
	loaded: boolean,
	firstLoad: { done: boolean, err: any }?, -- the download every script asking at startup waits for
	polling: boolean,
	version: number,
	values: { [string]: any },
	testing: { [string]: any },
	snapshot: any, -- the ConfigSnapshot the whole server shares; nil until first requested
	failures: number, -- consecutive failed checks, for backoff
	lastWarnAt: number,
}

const FUNNEL_FLUSH_SIZE = 100 -- the server's per-request batch cap
const FUNNEL_FLUSH_SECONDS = 20
const EVENT_FLUSH_SIZE = 50 -- sent at this many queued, or with the funnels' timer
const EVENT_QUEUE_MAX = 2000 -- kept while the API is unreachable; past it the oldest go
const EVENT_MAX_BYTES = 15000 -- the server takes 16 KB per event
const CONFIG_POLL_SECONDS = 15 -- a changed config reaches a server within this, plus the publish
const CONFIG_POLL_MIN_SECONDS = 5
const CONFIG_DOWNLOAD_ROUNDS = 3 -- times one check may start over when the version it was downloading is gone
const STATUS_POLL_SECONDS = 60
const STATUS_POLL_MIN_SECONDS = 15
const STATUS_RECHECK_SECONDS = 5 -- one failed check is asked again this soon before anything is turned off
const FEATURES: { FeatureName } = table.freeze({ "stock", "serial", "groups", "rap", "images", "scripts", "funnel", "events", "config", "roblox", "relay", "links", "deliveries", "codes" }) :: any

-- Server-side conditions worth retrying (with the SAME idempotency key).
const RETRIABLE_CODES = table.freeze({
	RATE_LIMITED = true,
	SERVICE_UNAVAILABLE = true,
})
-- Asking again soon cannot help, and a player is waiting for the answer.
const FINAL_CODES: { [string]: boolean } = table.freeze({
	CODE_TOO_MANY_ATTEMPTS = true,
}) :: any
const RETRIABLE_STATUS = table.freeze({
	[429] = true,
	[502] = true,
	[503] = true,
	[504] = true,
})

const GameApi = {}
GameApi.__index = GameApi

export type GameApi = typeof(setmetatable(
	{} :: {
		_baseUrl: string,
		_apiKey: string | Secret,
		_gameId: string,
		_maxAttempts: number,
		_baseDelay: number,
		_configPollSeconds: number,
		_statusPollSeconds: number,
		_statusWatch: any, -- the StatusWatch the whole server shares; nil until first requested
		_funnelQueue: { [string]: FunnelBucket },
		_lastStepAt: { [string]: number },
		_platforms: { [number]: PlayerPlatform },
		_events: { queue: { QueuedEvent }, sending: boolean, failing: boolean, dropped: number },
		_config: ConfigState,
		_images: { [string]: { at: number, image: ImageData } },
		_codeFormat: { at: number, settings: CodeSettings }?,
		_giving: { [string]: boolean }, -- deliveries in the hands of a `give` callback right now
	},
	GameApi
))

-- ── Config snapshots ───────────────────────────────────────────────────────────
-- Same shape as Roblox's ConfigSnapshot (GetValue, Refresh, UpdateAvailable,
-- GetValueChangedSignal, Outdated) and the same rule: a snapshot never changes under you.
-- A new version only marks it Outdated and fires UpdateAvailable; values move when YOU call
-- Refresh (between rounds, not mid-fight).

const ConfigSnapshot = {}
ConfigSnapshot.__index = ConfigSnapshot

type SnapshotFields = {
	Version: number,
	Outdated: boolean,
	UpdateAvailable: RBXScriptSignal,
	_state: ConfigState,
	_values: { [string]: any },
	_testing: { [string]: any },
	_updateEvent: BindableEvent,
	_changedEvents: { [string]: BindableEvent },
}

export type ConfigSnapshot = typeof(setmetatable({} :: SnapshotFields, ConfigSnapshot))

-- A private copy, so one snapshot's tables can be modified without touching another's.
const function copy(value: any): any
	if type(value) ~= "table" then
		return value
	end
	const out = {}
	for k, v in value do
		out[k] = copy(v)
	end
	return out
end

-- Structural equality, so re-downloading an unchanged JSON config fires no change signal.
const function deepEqual(a: any, b: any): boolean
	if type(a) ~= "table" or type(b) ~= "table" then
		return a == b
	end
	for k, v in a do
		if not deepEqual(v, b[k]) then
			return false
		end
	end
	for k in b do
		if a[k] == nil then
			return false
		end
	end
	return true
end

const function newSnapshot(state: ConfigState): ConfigSnapshot
	const updateEvent = Instance.new("BindableEvent")
	const snapshot: ConfigSnapshot = setmetatable({
		Version = state.version,
		Outdated = false,
		UpdateAvailable = updateEvent.Event,
		_state = state,
		_values = copy(state.values),
		_testing = copy(state.testing),
		_updateEvent = updateEvent,
		_changedEvents = {},
	}, ConfigSnapshot)
	return snapshot
end

-- The value for a key at this snapshot's version, or nil if the key does not exist.
function ConfigSnapshot.GetValue(self: ConfigSnapshot, key: string): any
	const testing = self._testing[key]
	if testing ~= nil then
		return testing
	end
	return self._values[key]
end

-- Fires with the new value when a Refresh changes this key.
function ConfigSnapshot.GetValueChangedSignal(self: ConfigSnapshot, key: string): RBXScriptSignal
	local event = self._changedEvents[key]
	if not event then
		event = Instance.new("BindableEvent")
		self._changedEvents[key] = event
	end
	return event.Event
end

-- Move this snapshot to the latest values (and test overrides), firing a signal per changed key.
function ConfigSnapshot.Refresh(self: ConfigSnapshot)
	const state = self._state
	const before = {}
	for key in self._changedEvents do
		before[key] = self:GetValue(key)
	end

	self._values = copy(state.values)
	self._testing = copy(state.testing)
	self.Version = state.version
	self.Outdated = false

	for key, event in self._changedEvents do
		const after = self:GetValue(key)
		if not deepEqual(before[key], after) then
			event:Fire(after)
		end
	end
end

function ConfigSnapshot._markOutdated(self: ConfigSnapshot)
	self.Outdated = true
	self._updateEvent:Fire()
end

-- ── Status watch ───────────────────────────────────────────────────────────────
-- What works right now, kept up to date by one background check per server. See watchStatus.

const StatusWatch = {}
StatusWatch.__index = StatusWatch

type StatusWatchFields = {
	Online: boolean, -- the API answers and accepts this server's key
	Changed: RBXScriptSignal, -- (feature, available, reason) each time a feature goes or comes back
	_features: { [string]: FeatureStatus },
	_event: BindableEvent,
	_ready: boolean, -- the first check finished
	_failures: number, -- consecutive checks with no usable answer
	_warnedOld: boolean,
}

export type StatusWatch = typeof(setmetatable({} :: StatusWatchFields, StatusWatch))

const function newStatusWatch(): StatusWatch
	const event = Instance.new("BindableEvent")
	const watch: StatusWatch = setmetatable({
		Online = false,
		Changed = event.Event,
		_features = {},
		_event = event,
		_ready = false,
		_failures = 0,
		_warnedOld = false,
	}, StatusWatch)
	return watch
end

const function assertFeature(feature: string)
	assert(table.find(FEATURES :: { string }, feature), `GameApi: unknown feature "{feature}" (use one of {table.concat(FEATURES :: { string }, ", ")})`)
end

-- { state = "on" | "off" | "down", reason }
function StatusWatch.Get(self: StatusWatch, feature: FeatureName): FeatureStatus
	assertFeature(feature)
	return self._features[feature] or { state = "down", reason = "Not reported by the API." }
end

function StatusWatch.IsAvailable(self: StatusWatch, feature: FeatureName): boolean
	return self:Get(feature).state == "on"
end

-- Calls back at once with the current state, and again whenever it changes. The one call most
-- games need: enable or disable that part of the game inside it.
function StatusWatch.Observe(self: StatusWatch, feature: FeatureName, callback: (available: boolean, reason: string?) -> ()): RBXScriptConnection
	assertFeature(feature)
	const connection = self._event.Event:Connect(function(changed: string, available: boolean, reason: string?)
		if changed == feature then
			callback(available, reason)
		end
	end)
	const now = self:Get(feature)
	task.spawn(callback, now.state == "on", now.reason)
	return connection
end

-- Everything is updated before the first signal fires, so a handler never sees half a change.
function StatusWatch._apply(self: StatusWatch, online: boolean, features: { [string]: FeatureStatus })
	const before = {}
	for _, feature in FEATURES do
		before[feature] = self:IsAvailable(feature)
	end
	self.Online = online
	self._features = features
	for _, feature in FEATURES do
		const now = self:Get(feature)
		if before[feature] ~= (now.state == "on") then
			self._event:Fire(feature, now.state == "on", now.reason)
		end
	end
end

function StatusWatch._applyAll(self: StatusWatch, online: boolean, state: "on" | "down", reason: string?)
	const features: { [string]: FeatureStatus } = {}
	for _, feature in FEATURES do
		features[feature] = { state = state, reason = reason }
	end
	self:_apply(online, features)
end

function GameApi.new(config: Config): GameApi
	assert(config.baseUrl ~= nil and config.baseUrl ~= "", "GameApi: baseUrl is required")
	assert(config.gameId ~= nil and config.gameId ~= "", "GameApi: gameId is required")
	assert(config.apiKey ~= nil, "GameApi: apiKey is required")
	const self = {
		-- The panel's older examples ended in /v1, which _request adds itself: accept both.
		_baseUrl = (string.gsub(string.gsub(config.baseUrl, "/+$", ""), "/v1$", "")),
		_apiKey = config.apiKey,
		_gameId = config.gameId,
		_maxAttempts = config.maxAttempts or 5,
		_baseDelay = config.baseDelay or 0.25,
		_configPollSeconds = math.max(CONFIG_POLL_MIN_SECONDS, config.configPollSeconds or CONFIG_POLL_SECONDS),
		_statusPollSeconds = math.max(STATUS_POLL_MIN_SECONDS, config.statusPollSeconds or STATUS_POLL_SECONDS),
		_statusWatch = nil :: any,
		_funnelQueue = {},
		-- Last step time per (funnel, player, session), so msSincePrev measures the PLAYER
		-- rather than the flush interval.
		_lastStepAt = {},
		_platforms = {},
		_events = { queue = {}, sending = false, failing = false, dropped = 0 },
		_images = {},
		_codeFormat = nil :: any,
		_giving = {},
		_config = {
			loaded = false,
			firstLoad = nil,
			polling = false,
			version = 0,
			values = {},
			testing = {},
			snapshot = nil,
			failures = 0,
			lastWarnAt = 0,
		},
	}
	const api: GameApi = setmetatable(self, GameApi)

	-- Funnel and event batches go out on a timer, at the size cap and at shutdown (funnels also
	-- when a player leaves).
	task.spawn(function()
		while true do
			task.wait(FUNNEL_FLUSH_SECONDS)
			pcall(api.flushFunnels, api)
			pcall(api.flushEvents, api)
		end
	end)
	-- Without this every shutdown silently drops its tail, which is exactly when a player
	-- finishes onboarding and leaves.
	game:BindToClose(function()
		-- Side by side: shutdown allows 30 seconds for everything. flushEvents also waits for a
		-- batch the timer had already taken.
		local eventsDone = false
		task.spawn(function()
			pcall(api.flushEvents, api)
			eventsDone = true
		end)
		pcall(api.flushFunnels, api)
		while not eventsDone do
			task.wait(0.1)
		end
	end)
	-- Flush BEFORE forgetting them, or the last step of the session leaves with the player.
	Players.PlayerRemoving:Connect(function(player)
		pcall(function()
			api:flushFunnels()
			api:_forgetPlayer(player.UserId)
		end)
	end)

	return api
end

const function backoff(self: GameApi, attempt: number, retryAfter: string?)
	const hinted = if retryAfter then tonumber(retryAfter) else nil
	const exponential = self._baseDelay * 2 ^ (attempt - 1)
	const delay = hinted or exponential
	task.wait(math.min(delay, 10) * (0.75 + math.random() * 0.5)) -- jitter: spread retries from many servers
end

const function decode(body: string): any?
	if body == "" then
		return nil
	end
	const ok, parsed = pcall(HttpService.JSONDecode, HttpService, body)
	return if ok then parsed else nil
end

-- One HTTP call with retries. Returns the envelope's `data`, or raises an ApiError table.
function GameApi._request(
	self: GameApi,
	method: string,
	path: string,
	body: { [string]: any }?,
	idempotencyKey: string?,
	maxAttempts: number?
): any
	const attempts = maxAttempts or self._maxAttempts
	const headers: { [string]: string | Secret } = { ["X-Api-Key"] = self._apiKey }
	if body ~= nil then
		headers["Content-Type"] = "application/json"
	end
	if idempotencyKey then
		headers["Idempotency-Key"] = idempotencyKey
	end
	const request = {
		Url = `{self._baseUrl}/v1/games/{HttpService:UrlEncode(self._gameId)}{path}`,
		Method = method,
		Headers = headers,
		Body = if body ~= nil then HttpService:JSONEncode(body) else nil,
	}

	local lastError: ApiError = { code = "NETWORK_ERROR", message = "no attempt made", status = 0 }
	for attempt = 1, attempts do
		const sent, response = pcall(HttpService.RequestAsync, HttpService, request :: any)
		if not sent then
			-- Network failure or timeout: the mutation MAY have applied. Retrying with the
			-- same Idempotency-Key is safe: the server replays the stored result.
			lastError = { code = "NETWORK_ERROR", message = tostring(response), status = 0 }
			if attempt < attempts then
				backoff(self, attempt, nil)
			end
			continue
		end

		const envelope = decode(response.Body)
		if envelope and envelope.ok then
			return envelope.data
		end

		const err = if envelope and envelope.error then envelope.error else nil
		lastError = {
			code = if err then err.code else `HTTP_{response.StatusCode}`,
			message = if err then err.message else response.StatusMessage,
			status = response.StatusCode,
			details = if err then err.details else nil,
		}
		const retriable = RETRIABLE_STATUS[response.StatusCode]
			or (err ~= nil and RETRIABLE_CODES[err.code])
			-- A 200 whose body does not decode was cut short on the way. Asking again is safe for a read.
			or (method == "GET" and response.StatusCode == 200 and envelope == nil)
		if not retriable or FINAL_CODES[lastError.code] or attempt == attempts then
			break
		end
		backoff(self, attempt, response.Headers["retry-after"])
	end
	error(lastError, 2)
end

const function encodeKey(key: string): string
	return HttpService:UrlEncode(key)
end

-- ── Status ─────────────────────────────────────────────────────────────────────

-- One reading of what works. Raises when the API does not answer: most games want watchStatus.
function GameApi.getStatus(self: GameApi, attempts: number?): ApiStatus
	return self:_request("GET", "/status", nil, nil, attempts)
end

-- One check. Returns the seconds to wait before the next one.
function GameApi._checkStatus(self: GameApi, watch: StatusWatch): number
	const first = not watch._ready
	-- At startup a few quick attempts; afterwards the loop itself is the retry.
	const ok, result = pcall(self.getStatus, self, if first then 3 else 1)
	if ok then
		watch._failures = 0
		watch:_apply(true, result.features)
		return self._statusPollSeconds
	end

	const err: any = if type(result) == "table" then result else { code = "UNKNOWN", message = tostring(result), status = 0 }
	if err.status == 404 and err.code == "NOT_FOUND" then
		-- An API older than this package has no status route. It answered, so it is up.
		watch._failures = 0
		if not watch._warnedOld then
			watch._warnedOld = true
			warn("[GameApi] this API has no /status route yet (update the server); assuming everything works")
		end
		watch:_applyAll(true, "on")
		return self._statusPollSeconds
	end
	if err.status == 429 then
		-- Too many requests says nothing about what works: keep what is known.
		watch._failures = 0
		if first then
			watch:_applyAll(true, "on")
		end
		return self._statusPollSeconds
	end

	watch._failures += 1
	-- A refusal (revoked key, disabled game) is an answer. Silence may be a blip, so it is
	-- asked again before the game turns anything off.
	const refused = err.status >= 400 and err.status < 500
	if not refused and not first and watch._failures == 1 then
		return STATUS_RECHECK_SECONDS
	end
	if first or watch.Online then
		warn(`[GameApi] the API is not available ({err.code}: {err.message}); checking every {self._statusPollSeconds} seconds`)
	end
	watch:_applyAll(false, "down", if refused then err.message else "The API is not responding.")
	return self._statusPollSeconds
end

-- Watch what works, feature by feature: checked now and then every statusPollSeconds (60).
-- Yields for the first check and never raises: if the API is unreachable, everything reads as
-- "down" until it answers again. Every call returns the SAME watch, with one check per server.
--
--   const status = api:watchStatus()
--   status:Observe("rap", function(available, reason)
--       tradingEnabled = available -- runs now, and again each time RAP goes or comes back
--   end)
--   if status:IsAvailable("stock") then --[[ open the shop ]] end
--   status.Changed:Connect(function(feature, available, reason) print(feature, available, reason) end)
function GameApi.watchStatus(self: GameApi): StatusWatch
	const existing: StatusWatch? = self._statusWatch
	if existing then
		while not existing._ready do
			task.wait()
		end
		return existing
	end

	const watch = newStatusWatch()
	self._statusWatch = watch
	const firstDelay = self:_checkStatus(watch)
	watch._ready = true
	task.spawn(function()
		local delay = firstDelay
		while true do
			-- Jitter, so servers started together do not ask in lockstep.
			task.wait(delay * (0.9 + math.random() * 0.2))
			delay = self:_checkStatus(watch)
		end
	end)
	return watch
end

-- ── Stock ──────────────────────────────────────────────────────────────────────

-- Server startup: make sure the key exists (idempotent seed of stock AND max).
function GameApi.getOrCreate(self: GameApi, stockKey: string, expectedStock: number): StockState
	return self:_request("POST", `/stock/{encodeKey(stockKey)}/get`, { expectedStock = expectedStock })
end

-- Pure read (no create). Served from a short cache, so it is cheap to poll.
function GameApi.read(self: GameApi, stockKey: string): StockState
	return self:_request("GET", `/stock/{encodeKey(stockKey)}`)
end

-- Read up to 100 keys in one request: one call for a whole shop refresh instead of one per
-- item. Unknown keys come back in `missing` instead of failing the call.
function GameApi.batchRead(self: GameApi, stockKeys: { string }): BatchResult
	return self:_request("POST", "/stock/batch", { stockKeys = stockKeys })
end
GameApi.readMany = GameApi.batchRead

-- Every stock key of this game, paginated (limit max 1000).
function GameApi.listStock(self: GameApi, limit: number?, offset: number?): Page<{ stockKey: string, stock: number, max: number }>
	return self:_request("GET", `/stock?limit={limit or 100}&offset={offset or 0}`)
end

-- Purchase. `decremented` tells how many units were really taken (0 when sold out).
function GameApi.decrease(self: GameApi, stockKey: string, amount: number): DecreaseResult
	const idempotencyKey = HttpService:GenerateGUID(false) -- ONCE per logical purchase
	return self:_request("POST", `/stock/{encodeKey(stockKey)}/decrease`, { amount = amount }, idempotencyKey)
end

-- Restock / correction. Positive deltas stop at the record's max; negative ones at 0.
function GameApi.adjust(self: GameApi, stockKey: string, delta: number): AdjustResult
	const idempotencyKey = HttpService:GenerateGUID(false)
	return self:_request("POST", `/stock/{encodeKey(stockKey)}/adjust`, { delta = delta }, idempotencyKey)
end

-- Change the ceiling. Lowering it below the current stock clamps the stock down.
function GameApi.setMax(self: GameApi, stockKey: string, targetStockMax: number): SetMaxResult
	const idempotencyKey = HttpService:GenerateGUID(false)
	return self:_request("POST", `/stock/{encodeKey(stockKey)}/set-max`, { targetStockMax = targetStockMax }, idempotencyKey)
end

-- ── Serial numbers ─────────────────────────────────────────────────────────────

-- Create the issuer once (start defaults to 1; max = nil means unlimited; stockKey links
-- each issue to one unit of that stock).
function GameApi.getOrCreateSerial(self: GameApi, serialKey: string, options: SerialOptions?): SerialState
	const opts = options or {}
	return self:_request("POST", `/serial/{encodeKey(serialKey)}/get`, {
		start = opts.start,
		max = opts.max,
		stockKey = opts.stockKey,
	})
end

function GameApi.readSerial(self: GameApi, serialKey: string): SerialState
	return self:_request("GET", `/serial/{encodeKey(serialKey)}`)
end

-- Every serial issuer of this game, paginated (limit max 1000).
function GameApi.listSerials(self: GameApi, limit: number?, offset: number?): Page<SerialState>
	return self:_request("GET", `/serial?limit={limit or 100}&offset={offset or 0}`)
end

-- Hand out the next number. Raises SERIAL_EXHAUSTED when the max or the linked stock runs out.
function GameApi.issueSerial(self: GameApi, serialKey: string): IssueResult
	const idempotencyKey = HttpService:GenerateGUID(false)
	return self:_request("POST", `/serial/{encodeKey(serialKey)}/issue`, nil, idempotencyKey)
end

-- ── Groups ─────────────────────────────────────────────────────────────────────

const function actorQuery(actorId: string?): string
	return if actorId then `?actorId={HttpService:UrlEncode(actorId)}` else ""
end

const function groupPath(groupId: string): string
	return `/groups/{encodeKey(groupId)}`
end

-- Create a group. Built-in "leader" role (rank 255) goes to leaderId; without roles a
-- "member" role (rank 1) is created. A player can be in one group per kind.
function GameApi.createGroup(self: GameApi, options: CreateGroupOptions): Group
	return self:_request("POST", "/groups", options :: any, HttpService:GenerateGUID(false))
end

function GameApi.getGroup(self: GameApi, groupId: string): Group
	return self:_request("GET", groupPath(groupId))
end

-- Groups of a player in this game (one per kind), with their role in each.
function GameApi.getPlayerGroups(self: GameApi, playerId: string | number): { Group & GroupMember }
	return self:_request("GET", `/groups/players/{encodeKey(tostring(playerId))}`)
end

function GameApi.listGroups(self: GameApi, kind: string?, search: string?, limit: number?, offset: number?): Page<Group>
	local query = `?limit={limit or 50}&offset={offset or 0}`
	if kind then
		query ..= `&kind={HttpService:UrlEncode(kind)}`
	end
	if search then
		query ..= `&search={HttpService:UrlEncode(search)}`
	end
	return self:_request("GET", `/groups{query}`)
end

-- Top groups by any number, e.g. api:getGroupLeaderboard("balance:coins", { kind = "guild", limit = 10 }).
-- Up to 5 seconds old, so it is safe to call from every server on a timer.
function GameApi.getGroupLeaderboard(self: GameApi, by: string, options: LeaderboardOptions?): Leaderboard
	const o: LeaderboardOptions = options or {}
	local query = `by={HttpService:UrlEncode(by)}&limit={o.limit or 50}&offset={o.offset or 0}&order={o.order or "desc"}`
	if o.kind then
		query ..= `&kind={HttpService:UrlEncode(o.kind)}`
	end
	if o.search then
		query ..= `&search={HttpService:UrlEncode(o.search)}`
	end
	return self:_request("GET", `/groups/leaderboard?{query}`)
end

-- Where one group stands ("your guild is #12"); around = how many neighbours above and below.
-- rank is nil when the group is not on that board (e.g. it has no such number in its data).
function GameApi.getGroupRank(self: GameApi, groupId: string, by: string, around: number?, kind: string?): GroupRank
	local query = `by={HttpService:UrlEncode(by)}&around={around or 0}`
	if kind then
		query ..= `&kind={HttpService:UrlEncode(kind)}`
	end
	return self:_request("GET", `{groupPath(groupId)}/rank?{query}`)
end

-- changes: { name?, tag?, maxMembers?, defaultRoleId? }
function GameApi.updateGroup(self: GameApi, groupId: string, changes: { [string]: any }, actorId: string?): Group
	const body = table.clone(changes)
	body.actorId = actorId
	return self:_request("PATCH", groupPath(groupId), body)
end

function GameApi.disbandGroup(self: GameApi, groupId: string, actorId: string?)
	return self:_request("DELETE", `{groupPath(groupId)}{actorQuery(actorId)}`)
end

-- Custom data (e.g. { serverId = game.JobId }). mergeGroupData only sets top-level keys
-- (Luau can't send a null), so use setGroupData to remove keys. expectedVersion (from getGroup().dataVersion) turns the write into a compare-and-set.
function GameApi.setGroupData(self: GameApi, groupId: string, data: { [string]: any }, expectedVersion: number?, actorId: string?)
	return self:_request("PUT", `{groupPath(groupId)}/data`, { data = data, expectedVersion = expectedVersion, actorId = actorId })
end

function GameApi.mergeGroupData(self: GameApi, groupId: string, data: { [string]: any }, expectedVersion: number?, actorId: string?)
	return self:_request("PATCH", `{groupPath(groupId)}/data`, { data = data, expectedVersion = expectedVersion, actorId = actorId })
end

function GameApi.listGroupMembers(self: GameApi, groupId: string, limit: number?, offset: number?): Page<GroupMember>
	return self:_request("GET", `{groupPath(groupId)}/members?limit={limit or 100}&offset={offset or 0}`)
end

function GameApi.addGroupMember(self: GameApi, groupId: string, playerId: string | number, roleId: string?, actorId: string?): GroupMember
	return self:_request("POST", `{groupPath(groupId)}/members`, { playerId = tostring(playerId), roleId = roleId, actorId = actorId })
end

-- Kick (actorId = who kicks) or leave (actorId == playerId).
function GameApi.removeGroupMember(self: GameApi, groupId: string, playerId: string | number, actorId: string?)
	return self:_request("DELETE", `{groupPath(groupId)}/members/{encodeKey(tostring(playerId))}{actorQuery(actorId)}`)
end

function GameApi.setGroupRole(self: GameApi, groupId: string, playerId: string | number, roleId: string, actorId: string?): GroupMember
	return self:_request("POST", `{groupPath(groupId)}/members/{encodeKey(tostring(playerId))}/role`, { roleId = roleId, actorId = actorId })
end

function GameApi.promote(self: GameApi, groupId: string, playerId: string | number, actorId: string?): GroupMember
	return self:_request("POST", `{groupPath(groupId)}/members/{encodeKey(tostring(playerId))}/promote`, { actorId = actorId })
end

function GameApi.demote(self: GameApi, groupId: string, playerId: string | number, actorId: string?): GroupMember
	return self:_request("POST", `{groupPath(groupId)}/members/{encodeKey(tostring(playerId))}/demote`, { actorId = actorId })
end

function GameApi.transferLeadership(self: GameApi, groupId: string, playerId: string | number, actorId: string?)
	return self:_request("POST", `{groupPath(groupId)}/leader`, { playerId = tostring(playerId), actorId = actorId })
end

-- permissions: invite, kick, manage_ranks, manage_roles, edit_info, edit_data, deposit,
-- withdraw, inventory_deposit, inventory_withdraw, or "*". rank 1..254.
function GameApi.createGroupRole(self: GameApi, groupId: string, role: GroupRole, actorId: string?): GroupRole
	return self:_request("POST", `{groupPath(groupId)}/roles`, {
		roleId = role.roleId,
		name = role.name,
		rank = role.rank,
		permissions = role.permissions,
		actorId = actorId,
	})
end

-- changes: { name?, rank?, permissions? }
function GameApi.updateGroupRole(self: GameApi, groupId: string, roleId: string, changes: { [string]: any }, actorId: string?): GroupRole
	const body = table.clone(changes)
	body.actorId = actorId
	return self:_request("PATCH", `{groupPath(groupId)}/roles/{encodeKey(roleId)}`, body)
end

-- Members holding the role move to reassignTo (required when the role is in use).
function GameApi.deleteGroupRole(self: GameApi, groupId: string, roleId: string, reassignTo: string?, actorId: string?)
	local query = actorQuery(actorId)
	if reassignTo then
		query ..= `{if query == "" then "?" else "&"}reassignTo={HttpService:UrlEncode(reassignTo)}`
	end
	return self:_request("DELETE", `{groupPath(groupId)}/roles/{encodeKey(roleId)}{query}`)
end

-- Deposit (delta > 0) or withdraw (delta < 0). Exactly once; raises INSUFFICIENT_FUNDS.
function GameApi.adjustGroupBalance(self: GameApi, groupId: string, currency: string, delta: number, actorId: string?)
	return self:_request(
		"POST",
		`{groupPath(groupId)}/balances/{encodeKey(currency)}/adjust`,
		{ delta = delta, actorId = actorId },
		HttpService:GenerateGUID(false)
	)
end

function GameApi.getGroupInventory(self: GameApi, groupId: string, limit: number?, offset: number?): Page<{ itemKey: string, quantity: number }>
	return self:_request("GET", `{groupPath(groupId)}/inventory?limit={limit or 100}&offset={offset or 0}`)
end

-- Put in (delta > 0) or take out (delta < 0). Exactly once; raises INSUFFICIENT_ITEMS.
function GameApi.adjustGroupItem(self: GameApi, groupId: string, itemKey: string, delta: number, actorId: string?)
	return self:_request(
		"POST",
		`{groupPath(groupId)}/inventory/{encodeKey(itemKey)}/adjust`,
		{ delta = delta, actorId = actorId },
		HttpService:GenerateGUID(false)
	)
end

-- ── RAP (recent average price) ─────────────────────────────────────────────────

-- Call after every completed sale/trade. Each unit moves the RAP 10% toward price.
function GameApi.recordSale(self: GameApi, itemKey: string, price: number, quantity: number?, sellerId: string?, buyerId: string?): SaleResult
	return self:_request(
		"POST",
		`/rap/{encodeKey(itemKey)}/sales`,
		{ price = price, quantity = quantity, sellerId = sellerId, buyerId = buyerId },
		HttpService:GenerateGUID(false)
	)
end

function GameApi.getRap(self: GameApi, itemKey: string): RapItem
	return self:_request("GET", `/rap/{encodeKey(itemKey)}`)
end

-- Up to 500 items in one call; returns a map itemKey -> RapItem.
function GameApi.getRapMany(self: GameApi, itemKeys: { string }): { [string]: RapItem }
	return self:_request("POST", "/rap/batch", { itemKeys = itemKeys }).items
end

function GameApi.getRapHistory(self: GameApi, itemKey: string, days: number?): { RapDay }
	return self:_request("GET", `/rap/{encodeKey(itemKey)}/history?days={days or 30}`)
end

function GameApi.setRap(self: GameApi, itemKey: string, rap: number): RapItem
	return self:_request("POST", `/rap/{encodeKey(itemKey)}/set`, { rap = rap })
end

-- ── Image codes ────────────────────────────────────────────────────────────────
-- A player turns a picture into a 5-character code (a Discord bot calls POST /images); the game
-- loads it by code. Needs "Enable Mesh / Image APIs" in the experience settings. Loads are cached
-- here for 5 minutes, so a code shown in many places costs one request per server.

const IMAGE_CACHE_SECONDS = 300
const IMAGE_CACHE_MAX = 64

-- Players type codes: trims spaces and upper-cases. Raises IMAGE_NOT_FOUND, IMAGE_EXPIRED, IMAGE_PENDING or
-- IMAGE_REJECTED (see err.code) when the code cannot be shown.
function GameApi.getImage(self: GameApi, code: string): ImageData
	const key = string.upper((string.gsub(code, "%s", "")))
	const hit = self._images[key]
	if hit and os.clock() - hit.at < IMAGE_CACHE_SECONDS then
		return hit.image
	end
	const res = self:_request("GET", `/images/{encodeKey(key)}`)
	const image: ImageData = {
		code = res.code,
		width = res.width,
		height = res.height,
		compressed = EncodingService:Base64Decode(buffer.fromstring(res.data)),
	}
	-- Bounded: drop everything once full (simple, and a server rarely shows 64 distinct images).
	local count = 0
	for _ in self._images do
		count += 1
	end
	if count >= IMAGE_CACHE_MAX then
		table.clear(self._images)
	end
	self._images[key] = { at = os.clock(), image = image }
	return image
end

-- Status, size, uploader and load count, without the pixels. Works for pending/rejected codes.
function GameApi.getImageInfo(self: GameApi, code: string): ImageInfo
	return self:_request("GET", `/images/{encodeKey(string.upper((string.gsub(code, "%s", ""))))}/info`)
end

-- Upload from the server (a public https image URL). Same picture = same code.
function GameApi.createImageFromUrl(self: GameApi, url: string, uploaderId: string?, label: string?): ImageInfo
	return self:_request("POST", "/images", { url = url, uploaderId = uploaderId, label = label })
end

-- ── Game scripts ───────────────────────────────────────────────────────────────
-- Custom endpoints written in the panel (Scripts tab). Returns whatever the script returns;
-- an error the script raised with fail(status, code, message) comes back as err.code.
--   const result = api:runScript("image-codes", "POST", "/discord", { url = url, discordUserId = id })
function GameApi.runScript(self: GameApi, scriptId: string, method: string, path: string, body: any?): any
	const route = if string.sub(path, 1, 1) == "/" then path else `/{path}`
	return self:_request(string.upper(method), `/scripts/{encodeKey(scriptId)}/run{route}`, body)
end

-- ── Account links ──────────────────────────────────────────────────────────────
-- Ties a player to their account on another platform with a one-time code. The code can start on
-- either side: the game shows one and the player types it on the platform, or the other way round.
-- The key needs "links:player" (and "links:read" for the two lookups).

const function playerIdOf(player: PlayerRef | string): string
	return if typeof(player) == "Instance" then tostring(player.UserId) else tostring(player)
end

-- A code for the player to type on the other platform. Lasts 10 minutes unless told otherwise;
-- asking again replaces it.
function GameApi.createLinkCode(self: GameApi, player: PlayerRef | string, provider: string, expiresInSeconds: number?): LinkCode
	return self:_request("POST", "/links/codes", { playerId = playerIdOf(player), provider = provider, expiresInSeconds = expiresInSeconds })
end

-- The player typed, in the game, a code they got on the other platform. Raises LINK_CODE_NOT_FOUND,
-- LINK_CODE_EXPIRED, LINK_CODE_USED, LINK_PLAYER_TAKEN or LINK_ACCOUNT_FULL (see err.code).
function GameApi.confirmLinkCode(self: GameApi, player: PlayerRef | string, code: string): AccountLink
	return self:_request("POST", "/links/confirm", { playerId = playerIdOf(player), code = code })
end

-- Every account linked to the player, one per provider at most.
function GameApi.getLinks(self: GameApi, player: PlayerRef | string): { AccountLink }
	return self:_request("GET", `/links/players/{encodeKey(playerIdOf(player))}`).items
end

-- Every player linked to an account, and which one is active. externalId is text: large ids lose
-- digits as numbers.
function GameApi.getLinksByAccount(self: GameApi, provider: string, externalId: string): LinkedAccount
	return self:_request("GET", `/links/accounts/{encodeKey(provider)}/{encodeKey(externalId)}`)
end

-- false when there was no link.
function GameApi.unlinkAccount(self: GameApi, player: PlayerRef | string, provider: string): boolean
	return self:_request("DELETE", `/links/players/{encodeKey(playerIdOf(player))}/{encodeKey(provider)}`).unlinked
end

-- ── Deliveries ─────────────────────────────────────────────────────────────────
-- Rewards another service (a bot, a website, a second game...) left for a player. The key needs
-- "deliveries:confirm" to hand them over; creating them needs "deliveries:create".
--
-- A delivery keeps coming back until it is confirmed, so a server that dies in between never loses
-- one. The other half is yours: save delivery.deliveryId in the player's data IN THE SAME SAVE as
-- the reward, and give nothing for an id that is already there.
--
--   api:processDeliveries(Players:GetPlayers(), function(player, delivery)
--       const data = profiles[player]
--       if not data then return false end -- not loaded yet: comes back next time
--       if not data.deliveries[delivery.deliveryId] then
--           for _, reward in delivery.rewards do
--               if reward.type == "points" then data.points += reward.amount end
--           end
--           data.deliveries[delivery.deliveryId] = true
--           if not saveNow(player) then return false end
--           notify(player, delivery.reason)
--       end
--       return true -- saved: confirm it
--   end)

const DELIVERY_BATCH = 100 -- the server's cap for players and for confirmations

-- What these players have to receive, oldest first, at most 10 each. Any number of players.
function GameApi.getPendingDeliveries(self: GameApi, players: { PlayerRef | string }): { Delivery }
	const out: { Delivery } = {}
	for first = 1, #players, DELIVERY_BATCH do
		const ids = {}
		for i = first, math.min(first + DELIVERY_BATCH - 1, #players) do
			table.insert(ids, playerIdOf(players[i]))
		end
		const items = self:_request("POST", "/deliveries/pending", { playerIds = ids }).items
		table.move(items, 1, #items, #out + 1, out)
	end
	return out
end

-- Say that these were given. Safe to repeat.
function GameApi.confirmDeliveries(self: GameApi, deliveryIds: { string }): { ConfirmResult }
	const out: { ConfirmResult } = {}
	for first = 1, #deliveryIds, DELIVERY_BATCH do
		const ids = table.move(deliveryIds, first, math.min(first + DELIVERY_BATCH - 1, #deliveryIds), 1, {})
		const items = self:_request("POST", "/deliveries/confirm", { deliveryIds = ids }).items
		table.move(items, 1, #items, #out + 1, out)
	end
	return out
end

-- Runs `give` for one delivery. Never twice at the same time for the same one: a second run would
-- find the reward in the player's data before it is saved, and confirm something that may be lost.
function GameApi._give(self: GameApi, player: Player, delivery: Delivery, give: (player: Player, delivery: Delivery) -> boolean): boolean
	const id = delivery.deliveryId
	if self._giving[id] then
		return false
	end
	self._giving[id] = true
	const ok, result = pcall(give, player, delivery)
	self._giving[id] = nil
	if not ok then
		warn(`GameApi: delivery {id} was not given: {if type(result) == "table" and result.message then result.message else result}`)
	end
	return ok and result == true
end

-- Fetch, hand over and confirm in one call. `give` runs once per delivery, one at a time, and
-- returns true once the reward is SAVED; anything else (or an error) leaves it for the next call.
-- Call it when a player's data loads and every minute or so. Returns how many were confirmed.
function GameApi.processDeliveries(self: GameApi, players: { Player }, give: (player: Player, delivery: Delivery) -> boolean): number
	const byId: { [string]: Player } = {}
	for _, player in players do
		byId[tostring(player.UserId)] = player
	end
	const given: { string } = {}
	for _, delivery in self:getPendingDeliveries(players :: any) do
		const player = byId[delivery.playerId :: string]
		if player == nil or player.Parent == nil then
			continue -- left meanwhile
		end
		if self:_give(player, delivery, give) then
			table.insert(given, delivery.deliveryId)
		end
	end
	if #given > 0 then
		self:confirmDeliveries(given)
	end
	return #given
end

-- Leave rewards for a player from a game server. `key` names what is being rewarded
-- ("season-3-top10-123", 8 to 128 letters, numbers, _ and -): the same key never creates a second
-- delivery, not even from another server. Without it, only the retries of this call are covered.
function GameApi.createDelivery(self: GameApi, options: DeliveryOptions, key: string?): Delivery
	const idempotencyKey = key or HttpService:GenerateGUID(false)
	return self:_request("POST", "/deliveries", {
		playerId = if options.player ~= nil then playerIdOf(options.player) else nil,
		account = options.account,
		rewards = options.rewards,
		reason = options.reason,
		source = options.source,
		expiresInSeconds = options.expiresInSeconds,
	}, idempotencyKey)
end

-- Needs "deliveries:read".
function GameApi.getDelivery(self: GameApi, deliveryId: string): Delivery
	return self:_request("GET", `/deliveries/{encodeKey(deliveryId)}`)
end

-- Raises DELIVERY_ALREADY_DELIVERED or DELIVERY_EXPIRED when it is too late.
function GameApi.cancelDelivery(self: GameApi, deliveryId: string, reason: string?): Delivery
	return self:_request("POST", `/deliveries/{encodeKey(deliveryId)}/cancel`, { reason = reason })
end

-- ── Redeem codes ───────────────────────────────────────────────────────────────
-- One-time codes that another service created (a bot, a giveaway, support...). In your codes screen,
-- look in your own codes first and come here only when it is not one of them. `give` is the same
-- callback as in processDeliveries. The key needs "codes:redeem" and "deliveries:confirm".
--
--   local function onCodeTyped(player, typed)
--       const own = config:GetValue("redeemCodes")[string.lower(typed)] -- however you look yours up
--       if own then return redeemOwnCode(player, own) end
--
--       const ok, result = pcall(api.redeemCode, api, player, typed, giveRewards)
--       if ok then
--           if result.status == "given" then return "Code redeemed!" end
--           if result.status == "already_used" then return "You already used this code." end
--           return "Code accepted! Your reward arrives in a moment."
--       end
--       const code = if type(result) == "table" then result.code else nil
--       if code == "CODE_NOT_FOUND" then return "This code does not exist." end
--       if code == "CODE_ALREADY_REDEEMED" then return "Someone already used this code." end
--       if code == "CODE_EXPIRED" or code == "CODE_CANCELED" then return "This code is no longer valid." end
--       if code == "CODE_TOO_MANY_ATTEMPTS" then return "Too many wrong codes. Try again in a few minutes." end
--       return "Could not check the code now. Try again." -- the code is still good
--   end
--
-- Run processDeliveries too (when a player's data loads and every minute or so): it brings back what
-- a server redeemed and could not save.
--
-- Text that cannot be a code (another prefix or length: see "Redeem codes" in the panel) raises
-- CODE_NOT_FOUND here, without a request. The format is read from the API, at most once a minute and
-- only when some text does not match, so changing the prefix in the panel needs no change here.
const CODE_FORMAT_SECONDS = 60

const function looksLikeCode(settings: CodeSettings, typed: string): boolean
	const bare = string.upper((string.gsub(typed, "[^%w]", "")))
	for _, prefix in settings.prefixes do
		if #bare == #prefix + settings.randomLength and string.sub(bare, 1, #prefix) == prefix then
			return true
		end
	end
	return false
end

-- What codes start with and how long they are. Needs "codes:redeem" or "codes:read".
function GameApi.getCodeSettings(self: GameApi): CodeSettings
	return self:_request("GET", "/codes/settings")
end

function GameApi._maybeCode(self: GameApi, typed: string): boolean
	const known = self._codeFormat
	if known and looksLikeCode(known.settings, typed) then
		return true
	end
	if known and os.clock() - known.at < CODE_FORMAT_SECONDS then
		return false
	end
	const ok, settings = pcall(self.getCodeSettings, self)
	if not ok then
		return true -- cannot tell: let the API answer
	end
	self._codeFormat = { at = os.clock(), settings = settings }
	return looksLikeCode(settings, typed)
end

function GameApi.redeemCode(self: GameApi, player: Player, code: string, give: (player: Player, delivery: Delivery) -> boolean): RedeemResult
	if not self:_maybeCode(code) then
		error({ code = "CODE_NOT_FOUND", message = "No such code.", status = 404 } :: ApiError, 2)
	end
	const delivery: Delivery = self:_request("POST", "/codes/redeem", { playerId = playerIdOf(player), code = code }).delivery
	if delivery.status ~= "pending" then
		return { status = "already_used", delivery = delivery }
	end
	if not self:_give(player, delivery, give) then
		return { status = "later", delivery = delivery }
	end
	-- Saved, so the player has it. If this fails, the next processDeliveries confirms it.
	const ok, err = pcall(self.confirmDeliveries, self, { delivery.deliveryId })
	if not ok then
		warn(`GameApi: delivery {delivery.deliveryId} not confirmed yet: {if type(err) == "table" and err.message then err.message else err}`)
	end
	return { status = "given", delivery = delivery }
end

-- ── Webhook relay ──────────────────────────────────────────────────────────────
-- Discord blocks and rate-limits many requests that come straight from Roblox servers. Send
-- through the API instead: it answers at once ("queued") and delivers from its own address,
-- one message at a time per webhook, obeying Discord's limits and retrying on errors.
-- Optional: nothing changes for a game that does not use it. The key needs "relay:send".
--
--   -- a target saved in the panel (Webhook relay tab): the URL stays on the server
--   api:sendWebhook("purchases", { content = `{player.Name} bought {item}` })
--   api:sendWebhook("logs", "Server started") -- a string is sent as content
--
--   -- or keep your existing Discord URL, no panel setup needed:
--   api:sendDiscordWebhook(HttpService:GetSecret("discord_hook"), { embeds = { embed } })
--
-- Both yield until the message is queued (not delivered): wrap in task.spawn to never wait.

const function relayBody(message: any): any
	if type(message) == "string" then
		return { content = message }
	end
	return message
end

const function relayPath(path: string, options: RelayOptions?): string
	if options and options.threadId then
		return `{path}?thread_id={HttpService:UrlEncode(options.threadId)}`
	end
	return path
end

-- Queue a message for a relay target created in the panel. Retries reuse one Idempotency-Key,
-- so a timeout never posts the message twice. Raises RELAY_TARGET_NOT_FOUND,
-- RELAY_TARGET_DISABLED, RELAY_INVALID_PAYLOAD (with the reason) or RELAY_QUEUE_FULL.
function GameApi.sendWebhook(self: GameApi, target: string, message: any, options: RelayOptions?): RelayResult
	const idempotencyKey = HttpService:GenerateGUID(false)
	return self:_request("POST", relayPath(`/relay/{encodeKey(target)}`, options), relayBody(message), idempotencyKey)
end

-- Same, for a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>). Keep the
-- URL in the Secrets Store: it lets anyone post as your webhook.
function GameApi.sendDiscordWebhook(self: GameApi, webhookUrl: string, message: any, options: RelayOptions?): RelayResult
	local id, token = string.match(webhookUrl, "/api/webhooks/(%d+)/([%w_%-]+)")
	assert(id and token, "GameApi: not a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)")
	const threadId = string.match(webhookUrl, "[?&]thread_id=(%d+)")
	const opts: RelayOptions = { threadId = if options and options.threadId then options.threadId else threadId }
	const idempotencyKey = HttpService:GenerateGUID(false)
	return self:_request("POST", relayPath(`/relay/discord/{id}/{token}`, opts), relayBody(message), idempotencyKey)
end

-- How a queued message went: status "pending", "sent" or "failed" (lastError says why).
function GameApi.getWebhookMessage(self: GameApi, id: number): RelayMessage
	return self:_request("GET", `/relay/messages/{string.format("%d", id)}`)
end

-- ── Roblox data ────────────────────────────────────────────────────────────────
-- Public Roblox data a game server cannot read itself (HttpService refuses roblox.com). Works
-- for ANY experience, user or group. Cached server-side (60s for live stats, up to 10 minutes
-- for profiles and groups). Something Roblox does not have raises NOT_FOUND.

-- "1,2,3" with every id as an integer: tostring(1e10) would give "1e+10".
const function csvIds(ids: { number }): string
	const parts = {}
	for i, id in ids do
		parts[i] = string.format("%d", id)
	end
	return table.concat(parts, ",")
end

-- Cursors are opaque tokens, so they are URL-encoded.
const function withCursor(path: string, cursor: string?): string
	return if cursor then `{path}?cursor={HttpService:UrlEncode(cursor)}` else path
end

-- Stats for up to 50 experiences: playing, visits, favorites, votes, likeRatio, name, creator...
function GameApi.getUniverses(self: GameApi, universeIds: { number }): any
	return self:_request("GET", `/roblox/universes?ids={csvIds(universeIds)}`)
end

-- One experience's stats, this game's by default. nil in an unpublished place (GameId 0).
function GameApi.getGameInfo(self: GameApi, universeId: number?): any
	const id = universeId or game.GameId
	if id == 0 then
		return nil
	end
	return self:_request("GET", `/roblox/universes?ids={csvIds({ id })}`).items[1]
end

-- A place id (roblox.com/games/<id>) -> its universe id, or nil.
function GameApi.getUniverseIdFromPlace(self: GameApi, placeId: number): number?
	return self:_request("GET", `/roblox/places/{string.format("%d", placeId)}/universe`).universeId
end

-- An experience's badges with award statistics, 100 per page. Returns { items, nextCursor }.
function GameApi.getBadges(self: GameApi, universeId: number?, cursor: string?): any
	const id = universeId or game.GameId
	if id == 0 then
		return { items = {}, nextCursor = nil }
	end
	return self:_request("GET", withCursor(`/roblox/universes/{string.format("%d", id)}/badges`, cursor))
end

-- An experience's game passes with price (nil when not for sale), 100 per page.
function GameApi.getGamePasses(self: GameApi, universeId: number?, cursor: string?): any
	const id = universeId or game.GameId
	if id == 0 then
		return { items = {}, nextCursor = nil }
	end
	return self:_request("GET", withCursor(`/roblox/universes/{string.format("%d", id)}/game-passes`, cursor))
end

-- Up to 100 users by id. Returns { items, missing }.
function GameApi.getUsers(self: GameApi, userIds: { number }): any
	return self:_request("GET", `/roblox/users?ids={csvIds(userIds)}`)
end

-- Up to 100 users by username (case-insensitive). Unknown names are listed in `missing`.
function GameApi.getUsersByUsername(self: GameApi, usernames: { string }): any
	const names = {}
	for i, name in usernames do
		names[i] = HttpService:UrlEncode(name)
	end
	return self:_request("GET", `/roblox/users/by-username?names={table.concat(names, ",")}`)
end

-- One full profile (description, createdAt, friends, followers...), online or not.
function GameApi.getUser(self: GameApi, userId: number): any
	return self:_request("GET", `/roblox/users/{string.format("%d", userId)}`)
end

-- Every Roblox group a user is in, with their role. Returns { userId, items }.
function GameApi.getUserGroups(self: GameApi, userId: number): any
	return self:_request("GET", `/roblox/users/{string.format("%d", userId)}/groups`)
end

-- One Roblox group: name, owner, memberCount, shout, roles. (getGroup is the API's own guilds.)
function GameApi.getRobloxGroup(self: GameApi, groupId: number): any
	return self:_request("GET", `/roblox/groups/{string.format("%d", groupId)}`)
end

-- ── Live configs ───────────────────────────────────────────────────────────────
-- Values changed from the panel without republishing: flags, prices, drop rates. One
-- background check per server every configPollSeconds (backing off while the API fails),
-- downloading only the keys that changed. Needs a key with config:read.

-- Everything this server is missing, or nil if it is up to date. The API sends only the keys that
-- changed since `known`, in several parts when they are large; nothing is applied until every part
-- of ONE version is here, so a game never sees half of a publish.
function GameApi._downloadConfig(self: GameApi, known: number, attempts: number?): any?
	for round = 1, CONFIG_DOWNLOAD_ROUNDS do
		const first = self:_request("GET", `/config?delta=1&knownVersion={string.format("%d", known)}`, nil, nil, attempts)
		if not first.changed then
			return nil
		end

		const update = {
			version = first.version,
			-- An API from before partial updates answers without `since`: that is the whole config.
			since = first.since or 0,
			keyCount = first.keyCount,
			entries = first.entries or {},
			removed = first.removed or {},
		}
		local cursor = first.cursor
		local restart = false
		while cursor do
			-- The normal retries here even when polling: losing one part should not cost all the others.
			const ok, part = pcall(self._request, self, "GET", `/config?cursor={encodeKey(cursor)}`, nil, nil, nil)
			if not ok then
				if type(part) == "table" and part.status == 410 and round < CONFIG_DOWNLOAD_ROUNDS then
					restart = true
					break
				end
				error(part, 0)
			end
			if part.since == nil then
				-- That same older API: it ignored the cursor and sent a whole config of its own.
				return { version = part.version, since = 0, entries = part.entries or {}, removed = {} }
			end
			if part.version ~= update.version or part.since ~= update.since then
				restart = true
				break
			end
			for key, value in part.entries do
				update.entries[key] = value
			end
			table.move(part.removed, 1, #part.removed, #update.removed + 1, update.removed)
			cursor = part.cursor
		end
		if not restart then
			return update
		end
	end
	error({ code = "CONFIG_CHANGING", message = "the config kept changing during the download", status = 0 }, 0)
end

-- One attempt when polling: the loop itself is the retry.
function GameApi._loadConfig(self: GameApi, attempts: number?): boolean
	const state = self._config
	local known = state.version
	while true do
		const update = self:_downloadConfig(known, attempts)
		-- Only ever forward: another API worker can briefly answer one version behind.
		if update == nil or update.version <= state.version then
			state.loaded = true
			return false
		end

		-- Built aside and swapped in with no yield in between.
		local values = update.entries
		if update.since > 0 then
			values = if update.since == state.version then table.clone(state.values) else {}
			for key, value in update.entries do
				values[key] = value
			end
			for _, key in update.removed do
				values[key] = nil
			end
		end
		local count = 0
		for _ in values do
			count += 1
		end
		if update.keyCount == nil or count == update.keyCount then
			state.loaded = true
			state.version = update.version
			state.values = values
			return true
		end
		-- The result does not add up to the published version: never apply it. Take the whole config.
		if known == 0 then
			error({ code = "CONFIG_INCOMPLETE", message = "the downloaded config is missing keys", status = 0 }, 0)
		end
		known = 0
	end
end

-- Scripts that ask at the same time share one download, and its error if it fails.
function GameApi._firstLoad(self: GameApi)
	const state = self._config
	const running = state.firstLoad
	if running ~= nil then
		while not running.done do
			task.wait()
		end
		if running.err ~= nil then
			error(running.err, 0)
		end
		return
	end
	const load = { done = false, err = nil :: any }
	state.firstLoad = load
	const ok, err = pcall(self._loadConfig, self)
	state.firstLoad = nil
	load.done = true
	if not ok then
		load.err = err
		error(err, 0)
	end
end

-- The server's snapshot of the live config. Yields on the first call and raises only if the
-- config never loaded; after that an unreachable API just keeps the last values. Every call
-- returns the SAME snapshot, so Refresh is server-wide: refresh from one place.
function GameApi.getConfigAsync(self: GameApi): ConfigSnapshot
	const state = self._config
	if not state.loaded then
		self:_firstLoad()
	end
	if state.snapshot == nil then
		state.snapshot = newSnapshot(state)
	end

	if not state.polling then
		state.polling = true
		task.spawn(function()
			-- Jitter the first check so servers started together do not poll in lockstep.
			task.wait(self._configPollSeconds * (0.5 + math.random()))
			while true do
				const ok, result = pcall(self._loadConfig, self, 1)
				if ok then
					state.failures = 0
					if result then
						(state.snapshot :: ConfigSnapshot):_markOutdated()
					end
				else
					state.failures += 1
					-- Visible, but not every round: a revoked key or missing config:read should show.
					if os.clock() - state.lastWarnAt > 300 then
						state.lastWarnAt = os.clock()
						const why = if type(result) == "table" then `{result.code}: {result.message}` else tostring(result)
						warn(`[GameApi] config check failing ({state.failures} in a row), keeping version {state.version}: {why}`)
					end
				end
				-- Back off while failing (x2 per failure, capped at 5 minutes), with a little jitter.
				const delay = self._configPollSeconds * math.min(2 ^ state.failures, 300 / self._configPollSeconds)
				task.wait(delay * (0.9 + math.random() * 0.2))
			end
		end)
	end

	return state.snapshot :: ConfigSnapshot
end

-- Override a key on THIS server only (try a value live or in Studio). Applies after Refresh.
function GameApi.setConfigTestingValue(self: GameApi, key: string, value: any)
	self._config.testing[key] = value
	if self._config.snapshot ~= nil then
		(self._config.snapshot :: ConfigSnapshot):_markOutdated()
	end
end

-- Remove a testing override; the published value applies again after Refresh.
function GameApi.clearConfigTestingValue(self: GameApi, key: string)
	self._config.testing[key] = nil
	if self._config.snapshot ~= nil then
		(self._config.snapshot :: ConfigSnapshot):_markOutdated()
	end
end

-- ── Funnels ────────────────────────────────────────────────────────────────────
-- Same shape as AnalyticsService, but QUEUED: a Roblox server gets ~500 HTTP requests per
-- minute for everything, and a 6-step funnel across 30 players is 180 events on its own.

function GameApi._queueFunnelStep(
	self: GameApi,
	funnelName: string,
	kind: string,
	player: PlayerRef,
	sessionId: string?,
	step: number,
	stepName: string?,
	customFields: CustomFields?
)
	local bucket = self._funnelQueue[funnelName]
	if not bucket then
		-- maxStep is tracked explicitly: steps arrive in any order, so `steps` has holes and
		-- the length operator is undefined on it.
		bucket = { kind = kind, steps = {}, maxStep = 0, events = {} }
		self._funnelQueue[funnelName] = bucket
	end
	const b = bucket :: FunnelBucket

	-- Step names ride along on every flush: that is what makes the funnel auto-create.
	if stepName then
		b.steps[step] = stepName
	end
	if step > b.maxStep then
		b.maxStep = step
	end

	const userId: number = if typeof(player) == "Instance" then (player :: Player).UserId else player :: number

	-- Milliseconds: UnixTimestamp is whole seconds, too coarse for sub-second transitions.
	const nowMs = DateTime.now().UnixTimestampMillis
	const runKey = `{funnelName}|{string.format("%d", userId)}|{sessionId or ""}`
	const prev = self._lastStepAt[runKey]
	self._lastStepAt[runKey] = nowMs

	const known = self._platforms[userId]
	table.insert(b.events, {
		playerId = userId,
		step = step,
		sessionId = sessionId,
		at = math.floor(nowMs / 1000), -- the server takes unix SECONDS
		-- nil when the previous step was not seen here; the server leaves nil out of averages.
		msSincePrev = if prev then math.max(0, nowMs - prev) else nil,
		customFields = customFields,
		platform = if known then known.platform else nil,
		subplatform = if known then known.subplatform else nil,
	})

	if #b.events >= FUNNEL_FLUSH_SIZE then
		self:flushFunnels()
	end
end

-- Drop what is kept per player once they are gone, so the tables do not grow forever.
function GameApi._forgetPlayer(self: GameApi, userId: number)
	-- The flush before this can take seconds; someone who already rejoined keeps their new data.
	if Players:GetPlayerByUserId(userId) then
		return
	end
	self._platforms[userId] = nil
	const needle = `|{string.format("%d", userId)}|`
	for key in self._lastStepAt do
		if string.find(key, needle, 1, true) then
			self._lastStepAt[key] = nil
		end
	end
end

-- Say what a player is on, so every funnel can be read in total or per platform. Call it once per
-- player; steps still queued get it too. Any text works and a new name creates its category in the
-- panel: ("Mobile"), ("Desktop"), ("Console", "PlayStation")... Case does not matter. An attempt
-- keeps the first platform it was logged with. Pass nil to clear.
--
-- Roblox does not tell the server the device: a LocalScript has to work it out and send it (the
-- panel's Funnels tab has one to paste). A client can lie, so check the name against your own list.
function GameApi.setPlayerPlatform(self: GameApi, player: PlayerRef, platform: string?, subplatform: string?)
	const userId: number = if typeof(player) == "Instance" then (player :: Player).UserId else player :: number
	self._platforms[userId] = if platform and platform ~= "" then { platform = platform, subplatform = subplatform } else nil
end

-- The one unnamed funnel per experience. Mirrors LogOnboardingFunnelStepEvent.
function GameApi.logOnboardingFunnelStep(self: GameApi, player: PlayerRef, step: number, stepName: string?, customFields: CustomFields?)
	self:_queueFunnelStep("onboarding", "onboarding", player, nil, step, stepName, customFields)
end

-- A named, repeatable funnel (max 10 per game). Mirrors LogFunnelStepEvent.
-- funnelSessionId ties one attempt together; omit it for a once-per-player funnel.
function GameApi.logFunnelStep(
	self: GameApi,
	player: PlayerRef,
	funnelName: string,
	funnelSessionId: string?,
	step: number,
	stepName: string?,
	customFields: CustomFields?
)
	self:_queueFunnelStep(funnelName, "custom", player, funnelSessionId, step, stepName, customFields)
end

-- Every funnel this game has logged, with its step count and last event time.
function GameApi.listFunnels(self: GameApi): any
	return self:_request("GET", "/funnel")
end

-- Send everything queued. Safe to call by hand; with nothing queued it does nothing.
function GameApi.flushFunnels(self: GameApi)
	for funnelName, bucket in self._funnelQueue do
		if #bucket.events == 0 then
			continue
		end
		-- Take the batch BEFORE the request, so a retry never resends events queued meanwhile.
		const events = bucket.events
		bucket.events = {}
		-- The first steps are often logged before the player's device has answered.
		for _, event in events do
			const known = self._platforms[event.playerId]
			if known and not event.platform then
				event.platform = known.platform
				event.subplatform = known.subplatform
			end
		end

		const steps = {}
		for i = 1, bucket.maxStep do
			steps[i] = bucket.steps[i] or `Step {i}`
		end

		-- No Idempotency-Key: the server dedupes on (funnel, player, session, step).
		const ok, err = pcall(function()
			self:_request("POST", "/funnel/log", {
				funnelName = funnelName,
				kind = bucket.kind,
				steps = if bucket.maxStep > 0 then steps else nil,
				events = events,
			})
		end)
		if not ok then
			-- Analytics must never break the game: drop the batch and say so.
			warn(`[GameApi] funnel flush failed for {funnelName}, dropped {#events} events: {err}`)
		end
	end
end

-- ── Events ─────────────────────────────────────────────────────────────────────
-- A log of what happened in the game, searched in the panel's Events tab by type, player, item
-- and date. Queued like funnels, but kept and sent again when the API does not answer: a trade
-- log with holes is not much of a log. Needs events:write on the API key.

const function eventPlayer(entry: any): any
	const detailed = type(entry) == "table"
	const who: any = if detailed then entry.player else entry
	const items = if detailed then entry.items else nil
	if typeof(who) == "Instance" then
		return { id = (who :: Player).UserId, name = (who :: Player).Name, items = items }
	end
	-- Only the id is known; the name is there if they are still in this server.
	const present = if type(who) == "number" then Players:GetPlayerByUserId(who) else nil
	return { id = who, name = if present then present.Name else nil, items = items }
end

-- Log one event. Any type works, and a new one creates its filter in the panel; put what varies
-- (names, ids) in players, items or data, not in the type. Never yields for the network and never
-- raises over a bad `data`. Returns the event's id.
--
--   api:logEvent("rare-drop", { players = { player }, items = { "dragon-egg" }, data = { chance = 0.001 } })
--   api:logEvent("ban", { players = { 1234567890 }, message = "Exploiting" })
function GameApi.logEvent(self: GameApi, eventType: string, info: EventInfo?): string
	const given: EventInfo = info or {}
	const players = {}
	for _, entry in given.players or {} do
		table.insert(players, eventPlayer(entry))
	end
	local event: QueuedEvent = {
		type = eventType,
		eventId = HttpService:GenerateGUID(false),
		at = DateTime.now().UnixTimestampMillis / 1000,
		message = given.message,
		players = players,
		items = given.items or {},
		data = given.data,
	}

	-- Encoded here, so one bad event is caught alone instead of taking its batch with it, and what
	-- is queued cannot change if the game later edits the same tables.
	const function freeze(): (boolean, any)
		return pcall(function(): any
			const json = HttpService:JSONEncode(event)
			assert(#json <= EVENT_MAX_BYTES, "larger than 15 KB")
			return HttpService:JSONDecode(json)
		end)
	end
	local ok, frozen = freeze()
	if not ok then
		warn(`[GameApi] event "{eventType}" logged without its data: {frozen}`)
		event.data = nil
		ok, frozen = freeze()
	end
	if not ok then
		warn(`[GameApi] event "{eventType}" not logged: {frozen}`)
		return event.eventId
	end
	event = frozen

	const state = self._events
	table.insert(state.queue, event)
	if #state.queue > EVENT_QUEUE_MAX then
		table.remove(state.queue, 1)
		state.dropped += 1
	end
	-- While the API is failing only the timer tries, or every new event would be a request.
	if #state.queue >= EVENT_FLUSH_SIZE and not state.failing and not state.sending then
		task.spawn(self.flushEvents, self)
	end
	return event.eventId
end

-- Log a finished trade: what each side gave. Call it once, after the items changed hands. It only
-- records; stock, RAP and inventories do not move (see recordSale for the RAP).
--
--   api:logTrade(playerA, { { item = "legendary-sword", serial = 43 } }, playerB, { "golden-crown", "shield" })
function GameApi.logTrade(
	self: GameApi,
	playerA: PlayerRef,
	itemsFromA: { EventItem },
	playerB: PlayerRef,
	itemsFromB: { EventItem },
	data: { [string]: any }?
): string
	return self:logEvent("trade", {
		players = { { player = playerA, items = itemsFromA }, { player = playerB, items = itemsFromB } },
		data = data,
	})
end

-- Send everything queued. Safe to call by hand; with nothing queued it does nothing.
function GameApi.flushEvents(self: GameApi)
	const state = self._events
	-- One at a time: an outage then costs one request at a time, and events stay in order.
	while state.sending do
		task.wait(0.1)
	end
	state.sending = true
	pcall(self._sendEvents, self, #state.queue)
	state.sending = false
end

-- Send the first `count` queued events, in batches. Stops at the first batch that has to wait.
function GameApi._sendEvents(self: GameApi, count: number)
	const state = self._events
	while count > 0 and #state.queue > 0 do
		-- Take the batch BEFORE the request, so events queued meanwhile are not mixed in.
		const batch = table.move(state.queue, 1, math.min(#state.queue, EVENT_FLUSH_SIZE), 1, {})
		state.queue = table.move(state.queue, #batch + 1, #state.queue, 1, {})
		count -= #batch

		const ok, result = pcall(function(): any
			-- No Idempotency-Key: each event has its own id.
			return self:_request("POST", "/events/log", { serverId = if game.JobId ~= "" then game.JobId else nil, events = batch })
		end)

		if ok then
			state.failing = false
			for _, bad in result.rejected do
				const event = batch[bad.index + 1]
				warn(`[GameApi] the API refused an event "{if event then event.type else "?"}": {bad.reason}`)
			end
			if state.dropped > 0 then
				warn(`[GameApi] {state.dropped} events were lost while the API was unavailable`)
				state.dropped = 0
			end
			continue
		end

		const err: any = if type(result) == "table" then result else { code = "UNKNOWN", message = tostring(result), status = 0 }
		if err.status == 400 or err.status == 413 then
			-- Sending the same thing again would fail the same way.
			warn(`[GameApi] the API refused {#batch} events ({err.code}: {err.message})`)
			continue
		end
		-- Anything else can pass: an outage, the feature turned off, a key still without
		-- events:write. Back to the front of the queue for the next round.
		if not state.failing then
			const hint = if err.code == "FORBIDDEN" then " Give this API key events:write in the panel." else ""
			warn(`[GameApi] events are waiting, the API did not take them ({err.code}: {err.message}).{hint}`)
		end
		state.failing = true
		const waiting = table.move(state.queue, 1, #state.queue, #batch + 1, batch)
		const excess = math.max(0, #waiting - EVENT_QUEUE_MAX)
		state.dropped += excess
		state.queue = table.move(waiting, excess + 1, #waiting, 1, {})
		return
	end
end

return table.freeze(GameApi)
