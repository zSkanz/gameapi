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
--   api:getOrCreate("excalibur", 1000)
--   const result = api:decrease("excalibur", 1)
--   if result.decremented == 1 then --[[ grant the item ]] end
--
--   -- groups (guilds/clans): the actor's group role is enforced when actorId is passed
--   const guild = api:createGroup({ kind = "guild", name = "Night Raiders", leaderId = tostring(player.UserId) })
--   api:addGroupMember(guild.groupId, friend.UserId, nil, tostring(player.UserId))
--   api:promote(guild.groupId, friend.UserId, tostring(player.UserId))
--   api:mergeGroupData(guild.groupId, { serverId = game.JobId })
--
--   -- RAP: record every completed trade, read values for the UI
--   api:recordSale("dragon-sword", 1250, 1, tostring(seller.UserId), tostring(buyer.UserId))
--   const values = api:getRapMany({ "dragon-sword", "golden-crown" })

const HttpService = game:GetService("HttpService")

export type Config = {
	baseUrl: string, -- "https://api.yourgame.com" (no trailing slash)
	apiKey: string | Secret, -- a project API key (gk_...), ideally from HttpService:GetSecret
	gameId: string,
	maxAttempts: number?, -- default 5
	baseDelay: number?, -- seconds, default 0.25 (exponential backoff with jitter)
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

-- RAP (recent average price) of tradable items.
export type RapItem = { itemKey: string, rap: number?, rapExact: number?, salesCount: number, volume: number, lastPrice: number?, lastSaleAt: string? }
export type SaleResult = { itemKey: string, price: number, quantity: number, rapBefore: number?, rap: number, rapExact: number, replayed: boolean }
export type RapDay = { day: string, sales: number, volume: number, averagePrice: number, minPrice: number, maxPrice: number, rap: number }

-- Server-side conditions worth retrying (with the SAME idempotency key).
const RETRIABLE_CODES = table.freeze({
	RATE_LIMITED = true,
	SERVICE_UNAVAILABLE = true,
})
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
	},
	GameApi
))

function GameApi.new(config: Config): GameApi
	assert(config.baseUrl ~= nil and config.baseUrl ~= "", "GameApi: baseUrl is required")
	assert(config.gameId ~= nil and config.gameId ~= "", "GameApi: gameId is required")
	assert(config.apiKey ~= nil, "GameApi: apiKey is required")
	const self = {
		_baseUrl = (string.gsub(config.baseUrl, "/+$", "")),
		_apiKey = config.apiKey,
		_gameId = config.gameId,
		_maxAttempts = config.maxAttempts or 5,
		_baseDelay = config.baseDelay or 0.25,
	}
	return setmetatable(self, GameApi)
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
function GameApi._request(self: GameApi, method: string, path: string, body: { [string]: any }?, idempotencyKey: string?): any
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
	for attempt = 1, self._maxAttempts do
		const sent, response = pcall(HttpService.RequestAsync, HttpService, request :: any)
		if not sent then
			-- Network failure or timeout: the mutation MAY have applied. Retrying with the
			-- same Idempotency-Key is safe: the server replays the stored result.
			lastError = { code = "NETWORK_ERROR", message = tostring(response), status = 0 }
			if attempt < self._maxAttempts then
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
		const retriable = RETRIABLE_STATUS[response.StatusCode] or (err ~= nil and RETRIABLE_CODES[err.code])
		if not retriable or attempt == self._maxAttempts then
			break
		end
		backoff(self, attempt, response.Headers["retry-after"])
	end
	error(lastError, 2)
end

const function encodeKey(key: string): string
	return HttpService:UrlEncode(key)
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

-- Read up to 100 keys in one request.
function GameApi.readMany(self: GameApi, stockKeys: { string }): BatchResult
	return self:_request("POST", "/stock/batch", { stockKeys = stockKeys })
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

return table.freeze(GameApi)
