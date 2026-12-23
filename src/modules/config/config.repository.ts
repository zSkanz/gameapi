import type { Pool, PoolClient } from 'pg';
import { AppError, Errors } from '../../core/errors/app-error';

/**
 * Live game configs. See sql/013_game_config.sql for the model.
 *
 * The limits are ours, not Roblox's. They sit above Experience Configs (1,000 keys of 100,000
 * characters) because a game server only downloads the keys that changed, in parts (see `sync`).
 * The cap on the whole config remains: a server holds all of it in memory, and a publish rewrites it.
 */
export const CONFIG_LIMITS = {
  maxKeys: 5_000,
  keyPattern: '^[A-Za-z][A-Za-z0-9_.-]{0,99}$',
  maxStringLength: 500_000,
  maxJsonLength: 500_000,
  /** Deeper than any real config, shallow enough that no JSON encoder or Luau copy recurses into trouble. */
  maxJsonDepth: 32,
  maxDescriptionLength: 500,
  maxMessageLength: 500,
  /** Serialized size of the whole config. */
  maxTotalBytes: 5_000_000,
  /** Older versions are dropped past this many; a config's history is for undo, not an archive. */
  keepRevisions: 200,
  /** Past this many stored bytes (as Postgres compresses them) old versions go sooner than that... */
  keepRevisionBytes: 100_000_000,
  /** ...but never the newest ones. */
  minRevisions: 20,
} as const;

const KEY_REGEX = new RegExp(CONFIG_LIMITS.keyPattern);

/**
 * Names every JS object already answers to ("constructor", "toString", ...). They pass the key
 * pattern, but `key in entries` and `entries[key]` find the inherited member when the key is
 * absent — a removal would never register and a diff would compare against a function.
 */
const RESERVED_KEYS: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype));

export type ConfigType = 'string' | 'number' | 'boolean' | 'json';

export interface ConfigEntry {
  type: ConfigType;
  value: unknown;
  description: string;
  /** When this key's value last changed in a publish. Absent on a draft entry not yet published. */
  updatedAt?: string;
}

export type ConfigEntries = Record<string, ConfigEntry>;

/** What a writer sends for one key: the entry, or null to remove the key. */
export type EntryPatch = Record<string, { type: ConfigType; value: unknown; description?: string } | null>;

const own = <T>(o: Record<string, T>, key: string): T | undefined => (Object.hasOwn(o, key) ? o[key] : undefined);

// ---------------------------------------------------------------- pure rules

/**
 * JSON with object keys sorted at every level. Postgres JSONB reorders keys on the way in, so a
 * plain JSON.stringify comparison calls {"sword":1,"shield":2} and {"shield":2,"sword":1}
 * different — which made a no-op edit look like a change that then could not be published.
 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Depth of nested objects/arrays, without recursion (so a hostile 100k-deep value cannot blow the stack). */
function jsonDepth(value: unknown): number {
  let max = 0;
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (v === null || typeof v !== 'object') continue;
    if (d > max) max = d;
    if (d > CONFIG_LIMITS.maxJsonDepth) return d; // no need to walk the rest
    for (const child of Object.values(v as Record<string, unknown>)) stack.push([child, d + 1]);
  }
  return max;
}

/** Postgres text and JSONB refuse NUL; catch it here as a 400 instead of a 500 from the driver. */
const hasNul = (s: string): boolean => s.includes('\u0000');

/**
 * hasNul for every string and key inside a JSON value. Walked rather than searched for in the
 * serialized text: there, an escaped backslash followed by the letters u0000 matches too, and that
 * is ordinary text. Depth is already capped by the time this runs.
 */
function jsonHasNul(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      if (hasNul(v)) return true;
    } else if (v !== null && typeof v === 'object') {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (hasNul(k)) return true;
        stack.push(child);
      }
    }
  }
  return false;
}

/** Validate and normalize one entry. Throws VALIDATION_ERROR naming the key and what is wrong. */
export function validateEntry(key: string, input: { type: unknown; value: unknown; description?: unknown }): ConfigEntry {
  const bad = (why: string) => Errors.validation(`Config "${key}": ${why}`, { key });
  if (!KEY_REGEX.test(key)) {
    throw Errors.validation(`"${key}" is not a valid config key: start with a letter; letters, digits, _ . - only; max 100.`, { key });
  }
  if (RESERVED_KEYS.has(key)) throw Errors.validation(`"${key}" is a reserved name; pick another key.`, { key });

  const description = input.description === undefined || input.description === null ? '' : input.description;
  if (typeof description !== 'string' || description.length > CONFIG_LIMITS.maxDescriptionLength || hasNul(description)) {
    throw bad(`description must be text of at most ${CONFIG_LIMITS.maxDescriptionLength} characters.`);
  }
  const { type, value } = input;
  switch (type) {
    case 'string':
      if (typeof value !== 'string') throw bad('a string config needs a text value.');
      if (value.length > CONFIG_LIMITS.maxStringLength) throw bad(`strings are limited to ${CONFIG_LIMITS.maxStringLength.toLocaleString('en-US')} characters.`);
      if (hasNul(value)) throw bad('text cannot contain a NUL character.');
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw bad('a number config needs a finite number.');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') throw bad('a boolean config needs true or false.');
      break;
    case 'json': {
      // An object or an array — the shape Luau decodes into a table. A bare scalar belongs in one
      // of the other types, and null would read as "no such key" in a game.
      if (value === null || typeof value !== 'object') throw bad('a JSON config needs an object or an array.');
      if (jsonDepth(value) > CONFIG_LIMITS.maxJsonDepth) throw bad(`JSON may nest at most ${CONFIG_LIMITS.maxJsonDepth} levels.`);
      const text = JSON.stringify(value);
      if (text.length > CONFIG_LIMITS.maxJsonLength) throw bad(`JSON is limited to ${CONFIG_LIMITS.maxJsonLength.toLocaleString('en-US')} characters.`);
      if (jsonHasNul(value)) throw bad('JSON cannot contain a NUL character.');
      break;
    }
    default:
      throw bad('type must be string, number, boolean or json.');
  }
  return { type, value, description: description.trim() };
}

/** Apply a patch onto a base state. Validates every touched key and the whole-config limits. */
export function applyPatch(base: ConfigEntries, patch: EntryPatch): ConfigEntries {
  const next: ConfigEntries = { ...base };
  for (const [key, change] of Object.entries(patch)) {
    if (change === null) {
      delete next[key];
      continue;
    }
    const entry = validateEntry(key, change);
    // A key whose value did not change keeps its updatedAt; publish stamps the ones that did.
    const prev = own(base, key);
    next[key] = prev && sameValue(prev, entry) ? { ...entry, updatedAt: prev.updatedAt } : entry;
  }
  assertWithinLimits(next);
  return next;
}

export function assertWithinLimits(entries: ConfigEntries): void {
  const count = Object.keys(entries).length;
  if (count > CONFIG_LIMITS.maxKeys) {
    throw Errors.validation(`A game can have at most ${CONFIG_LIMITS.maxKeys.toLocaleString('en-US')} configs (this would be ${count}).`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(entries));
  if (bytes > CONFIG_LIMITS.maxTotalBytes) {
    throw Errors.validation(`The whole config would be ${bytes.toLocaleString('en-US')} bytes; the limit is ${CONFIG_LIMITS.maxTotalBytes.toLocaleString('en-US')}.`);
  }
}

/** Same type and value. Descriptions and timestamps are metadata, not something a game reads. */
function sameValue(a: ConfigEntry, b: ConfigEntry): boolean {
  return a.type === b.type && canonical(a.value) === canonical(b.value);
}

export interface EntryChange {
  before: { type: ConfigType; value: unknown } | null;
  after: { type: ConfigType; value: unknown } | null;
  /** Only the description changed — shown in the draft, but not a change a game would see. */
  descriptionOnly?: boolean;
}

/** Per-key difference between two states, keys sorted. Empty object = identical. */
export function diffEntries(before: ConfigEntries, after: ConfigEntries): Record<string, EntryChange> {
  const out: Record<string, EntryChange> = {};
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    const b = own(before, key);
    const a = own(after, key);
    const slim = (e: ConfigEntry | undefined) => (e ? { type: e.type, value: e.value } : null);
    if (!b || !a) out[key] = { before: slim(b), after: slim(a) };
    else if (!sameValue(b, a)) out[key] = { before: slim(b), after: slim(a) };
    else if (b.description !== a.description) out[key] = { before: slim(b), after: slim(a), descriptionOnly: true };
  }
  return out;
}

// ---------------------------------------------------------------- persistence

export interface ConfigState {
  version: number;
  publishedAt: string | null;
  publishedBy: string | null;
  published: ConfigEntries;
  draft: ConfigEntries | null;
  draftRevision: number;
  draftUpdatedAt: string | null;
  draftUpdatedBy: string | null;
  /** published -> draft, precomputed so every reader shows the same diff. Empty without a draft. */
  changes: Record<string, EntryChange>;
}

/**
 * One published version, each value already serialized. Every server downloads what changed after a
 * publish, and encoding megabytes per request would put that cost on the event loop thousands of times.
 */
export class PublishedValues {
  /** Sorted by key, so a cursor means the same place on every replica. */
  readonly keys: readonly string[];
  /** Rough size in memory, for the cache's budget. */
  readonly size: number;
  /** Changed keys since an older version, or null when that history is incomplete. Same for every caller. */
  readonly changedSince = new Map<number, Promise<string[] | null>>();
  private readonly json = new Map<string, string>();
  private whole: string | undefined;

  constructor(
    readonly version: number,
    readonly publishedAt: string | null,
    entries: ConfigEntries,
  ) {
    this.keys = Object.keys(entries).sort();
    let size = 200;
    for (const key of this.keys) {
      const text = JSON.stringify(entries[key]!.value);
      this.json.set(key, text);
      size += key.length + text.length;
    }
    this.size = size;
  }

  /** The serialized value of one key, or undefined when this version does not have it. */
  valueJson(key: string): string | undefined {
    return this.json.get(key);
  }

  /** `{ key: value }` for every key: what a client without `delta=1` downloads. */
  get entriesJson(): string {
    this.whole ??= `{${this.keys.map((k) => `${JSON.stringify(k)}:${this.json.get(k)!}`).join(',')}}`;
    return this.whole;
  }
}

/** One part of what a game server is missing. */
export interface SyncPage {
  version: number;
  publishedAt: string | null;
  /** The version these changes apply on top of. 0: this is the whole config, replace everything. */
  since: number;
  entriesJson: string;
  removed: string[];
  /** How many keys the finished version has, so a client can check what it assembled. */
  keyCount: number;
  /** Send back to get the next part; null on the last one. */
  cursor: string | null;
}

/** Split where a part gets this big: a few parts for a full config, one for nearly every publish. */
export const SYNC_PART_BYTES = 500_000;
/** Further behind than this a server takes the whole config: reading that many diffs costs more. */
export const SYNC_MAX_BEHIND = 20;
/** A download that started this many publishes ago can still finish; an older one starts over. */
const SYNC_KEEP_VERSIONS = 5;

/**
 * Lay out one part. `changed` is the keys to send, sorted (null = all of them); a key the version no
 * longer has goes to `removed`. Always makes progress: a value above the budget travels alone.
 */
export function buildPage(v: PublishedValues, since: number, changed: readonly string[] | null, after: string | null, budget = SYNC_PART_BYTES): SyncPage {
  const keys = changed ?? v.keys;
  const parts: string[] = [];
  const removed: string[] = [];
  let bytes = 0;
  let last: string | null = null;
  let cursor: string | null = null;
  for (const key of keys) {
    if (after !== null && key <= after) continue;
    const json = v.valueJson(key);
    const size = key.length + 4 + (json === undefined ? 0 : Buffer.byteLength(json));
    if (last !== null && bytes + size > budget) {
      cursor = `${v.version}.${since}.${last}`;
      break;
    }
    if (json === undefined) removed.push(key);
    else parts.push(`${JSON.stringify(key)}:${json}`);
    bytes += size;
    last = key;
  }
  return { version: v.version, publishedAt: v.publishedAt, since, entriesJson: `{${parts.join(',')}}`, removed, keyCount: v.keys.length, cursor };
}

/** The version, base and last key a cursor stands for. Clients only hand it back, but it is still input. */
export function parseCursor(cursor: string): { version: number; since: number; after: string } {
  const m = /^(\d{1,15})\.(\d{1,15})\.(.+)$/.exec(cursor);
  if (!m || !KEY_REGEX.test(m[3]!) || Number(m[2]) >= Number(m[1])) throw Errors.validation('Invalid config cursor.');
  return { version: Number(m[1]), since: Number(m[2]), after: m[3]! };
}

/** 410: the version being downloaded in parts is gone. Mixing versions is never the answer; start over. */
const versionGone = (version: number) =>
  new AppError('CONFIG_VERSION_GONE', 410, `Config version ${version} can no longer be downloaded. Start again without a cursor.`, { details: { version } });

/** A version in the history list: which keys changed, not their values (those can be megabytes). */
export interface RevisionSummary {
  version: number;
  publishedAt: string;
  publishedBy: string | null;
  message: string | null;
  changedKeys: string[];
}

export interface RevisionDetail extends Omit<RevisionSummary, 'changedKeys'> {
  changes: Record<string, EntryChange>;
}

const iso = (v: unknown): string | null => (v ? (v as Date).toISOString() : null);

/** Game servers poll this; one database read per game per worker per few seconds is plenty. */
const VALUES_CACHE_MS = 3_000;
/**
 * A caller claiming a newer version than the cache holds skips it — but only once the entry is this
 * old. knownVersion is caller-supplied, so without the floor `?knownVersion=999999999` makes every
 * poll a full reload.
 */
const NEWER_VERSION_MIN_AGE_MS = 1_000;
/** A draft write waits at most this long for another writer's row lock, rather than holding a pool slot. */
const LOCK_TIMEOUT = '3s';

/** Published configs kept in memory per process. The least recently loaded game goes first. */
const VALUES_CACHE_MAX_SIZE = 128_000_000;
/** Older versions kept, across games, for downloads a publish interrupted. */
const OLD_VERSIONS_CACHED = 6;

class ValuesCache {
  readonly entries = new Map<string, { at: number; value: PublishedValues }>();
  /** Concurrent misses for the same game share one query. */
  readonly inflight = new Map<string, Promise<PublishedValues>>();
  /** "<gameId>:<version>" -> a version that is no longer the current one. */
  readonly old = new Map<string, Promise<PublishedValues | null>>();
  private size = 0;

  remember(gameId: string, value: PublishedValues): void {
    this.forget(gameId);
    this.entries.set(gameId, { at: Date.now(), value });
    this.size += value.size;
    for (const oldest of this.entries.keys()) {
      if (this.size <= VALUES_CACHE_MAX_SIZE || oldest === gameId) break;
      this.forget(oldest);
    }
  }

  forget(gameId: string): void {
    const hit = this.entries.get(gameId);
    if (!hit) return;
    this.size -= hit.value.size;
    this.entries.delete(gameId);
  }
}

/**
 * One values cache per pool, shared by every ConfigRepository on it — the game-facing module and
 * the panel each construct their own, and a publish from either must clear the cache both read.
 */
const cachesByPool = new WeakMap<Pool, ValuesCache>();

export class ConfigRepository {
  private readonly cache: ValuesCache;

  constructor(private readonly pg: Pool) {
    let cache = cachesByPool.get(pg);
    if (!cache) cachesByPool.set(pg, (cache = new ValuesCache()));
    this.cache = cache;
  }

  /**
   * The hot read. Cached in-process briefly; a publish on this worker clears it after commit.
   * `atLeast` is the version the caller already holds: a cached copy older than that is stale by
   * definition (another worker published), so it is skipped instead of served.
   */
  async values(gameId: string, atLeast = 0): Promise<PublishedValues> {
    const hit = this.cache.entries.get(gameId);
    if (hit) {
      const age = Date.now() - hit.at;
      if (age < VALUES_CACHE_MS && (hit.value.version >= atLeast || age < NEWER_VERSION_MIN_AGE_MS)) return hit.value;
    }

    const pending = this.cache.inflight.get(gameId);
    if (pending) return pending;

    return this.load(gameId);
  }

  /** Read the current version from the database, sharing one query between concurrent callers. */
  private load(gameId: string): Promise<PublishedValues> {
    const hit = this.cache.entries.get(gameId);
    const load = (async () => {
      // An expired entry is usually still current: ask for the version alone, and pull the (up to
      // megabytes) published document only when it moved. Every publish bumps the version.
      if (hit) {
        const v = await this.pg.query(`SELECT version FROM game_config WHERE game_id = $1`, [gameId]);
        if (Number(v.rows[0]?.version ?? 0) === hit.value.version) {
          this.cache.remember(gameId, hit.value);
          return hit.value;
        }
      }
      const r = await this.pg.query(`SELECT version, published, published_at FROM game_config WHERE game_id = $1`, [gameId]);
      const row = r.rows[0];
      const value = row
        ? new PublishedValues(Number(row.version), iso(row.published_at), row.published as ConfigEntries)
        : new PublishedValues(0, null, {});
      this.cache.remember(gameId, value);
      return value;
    })().finally(() => this.cache.inflight.delete(gameId));
    this.cache.inflight.set(gameId, load);
    return load;
  }

  /**
   * What a server holding `known` is missing: the changed keys, or the whole config when the history
   * between the two versions is not complete (a new server, one far behind, a data reset). Null when
   * it is up to date, or ahead of this process, which happens for a moment after a publish elsewhere.
   */
  async sync(gameId: string, known: number): Promise<{ version: number; page: SyncPage | null }> {
    const v = await this.values(gameId, known);
    if (known >= v.version) return { version: v.version, page: null };
    const changed = known > 0 ? await this.changedKeys(gameId, known, v) : null;
    return { version: v.version, page: buildPage(v, changed === null ? 0 : known, changed, null) };
  }

  /**
   * The next part of a download, always of the version it started with even if another was published
   * meanwhile, and always on the same base. Whatever can no longer be answered exactly is a 410.
   */
  async syncNext(gameId: string, cursor: string): Promise<SyncPage> {
    const { version, since, after } = parseCursor(cursor);
    const v = await this.valuesAt(gameId, version);
    if (v === null) throw versionGone(version);
    const changed = since > 0 ? await this.changedKeys(gameId, since, v) : null;
    if (since > 0 && changed === null) throw versionGone(version);
    return buildPage(v, since, changed, after);
  }

  /** One exact version: the current one, or one of the few before it. Null if it cannot be had. */
  private async valuesAt(gameId: string, version: number): Promise<PublishedValues | null> {
    let current = await this.values(gameId, version);
    // The part came to a process that has not seen this version yet: look now instead of failing. Twice
    // at most, because the first look may join a query that started before the publish.
    for (let i = 0; i < 2 && current.version < version; i++) current = await (this.cache.inflight.get(gameId) ?? this.load(gameId));
    if (current.version === version) return current;
    // The version is the caller's to choose, so only recent ones are worth megabytes of loading.
    if (current.version < version || current.version - version > SYNC_KEEP_VERSIONS) return null;

    const id = `${gameId}:${version}`;
    const cached = this.cache.old.get(id);
    if (cached) return cached;
    const load = this.pg
      .query(`SELECT entries, published_at FROM game_config_revision WHERE game_id = $1 AND version = $2`, [gameId, version])
      .then((r) => (r.rows[0] ? new PublishedValues(version, iso(r.rows[0].published_at), r.rows[0].entries as ConfigEntries) : null));
    this.cache.old.set(id, load);
    load.catch(() => this.cache.old.delete(id));
    for (const oldest of this.cache.old.keys()) {
      if (this.cache.old.size <= OLD_VERSIONS_CACHED) break;
      this.cache.old.delete(oldest);
    }
    return load;
  }

  /**
   * Keys whose value moved between `since` and `v`, sorted, or null when the history has a hole. Every
   * publish writes one revision row; a data reset moves the version without one, so counting the rows
   * is what tells "nothing else changed" from "we do not know".
   */
  private changedKeys(gameId: string, since: number, v: PublishedValues): Promise<string[] | null> {
    const behind = v.version - since;
    if (behind > SYNC_MAX_BEHIND) return Promise.resolve(null);
    const cached = v.changedSince.get(since);
    if (cached) return cached;
    const load = this.pg
      .query(
        `SELECT ARRAY(SELECT e.key FROM jsonb_each(r.changes) e WHERE NOT e.value ? 'descriptionOnly') AS keys
         FROM game_config_revision r WHERE r.game_id = $1 AND r.version > $2 AND r.version <= $3`,
        [gameId, since, v.version],
      )
      .then((r) => (r.rows.length === behind ? [...new Set(r.rows.flatMap((row) => row.keys as string[]))].sort() : null));
    v.changedSince.set(since, load);
    load.catch(() => v.changedSince.delete(since));
    return load;
  }

  /** Drop the cached values after the row was changed elsewhere (a data reset). */
  forget(gameId: string): void {
    this.cache.forget(gameId);
  }

  async state(gameId: string): Promise<ConfigState> {
    const r = await this.pg.query(`SELECT * FROM game_config WHERE game_id = $1`, [gameId]);
    return toState(r.rows[0]);
  }

  /** Partial update: listed keys change, null removes a key, everything else stays. */
  patchDraft(gameId: string, patch: EntryPatch, actor: string, expectedRevision?: number): Promise<ConfigState> {
    return this.writeDraft(gameId, actor, expectedRevision, (s) => applyPatch(s.draft ?? s.published, patch));
  }

  /** Full replacement: the body is the whole intended config; keys not listed are removed. */
  overwriteDraft(gameId: string, entries: EntryPatch, actor: string, expectedRevision?: number): Promise<ConfigState> {
    return this.writeDraft(gameId, actor, expectedRevision, (s) => {
      const nulls = Object.entries(entries).filter(([, v]) => v === null);
      if (nulls.length > 0) throw Errors.validation(`An overwrite lists the full config; "${nulls[0]![0]}" cannot be null there.`);
      // Start from published so an unchanged key keeps its updatedAt.
      const removed = Object.fromEntries(Object.keys(s.published).filter((k) => !Object.hasOwn(entries, k)).map((k) => [k, null]));
      return applyPatch(s.published, { ...removed, ...entries });
    });
  }

  discardDraft(gameId: string, actor: string, expectedRevision?: number): Promise<ConfigState> {
    return this.writeDraft(gameId, actor, expectedRevision, () => null);
  }

  /** Stage an old version's full state as the draft. Nothing goes live until it is published. */
  async restore(gameId: string, version: number, actor: string, expectedRevision?: number): Promise<ConfigState> {
    const r = await this.pg.query(`SELECT entries FROM game_config_revision WHERE game_id = $1 AND version = $2`, [gameId, version]);
    if (!r.rows[0]) throw Errors.notFound(`This game has no config version ${version}.`);
    const entries = r.rows[0].entries as ConfigEntries;
    return this.writeDraft(gameId, actor, expectedRevision, (s) => {
      // Keep current updatedAt for keys whose value is the same as now.
      const restored: ConfigEntries = {};
      for (const [k, e] of Object.entries(entries)) {
        const cur = own(s.published, k);
        restored[k] = cur && sameValue(cur, e) ? { ...e, updatedAt: cur.updatedAt } : { type: e.type, value: e.value, description: e.description };
      }
      return restored;
    });
  }

  async publish(gameId: string, actor: string, message: string | null, expectedRevision?: number): Promise<{ version: number; state: ConfigState }> {
    if (message !== null && hasNul(message)) throw Errors.validation('The message cannot contain a NUL character.');
    const out = await this.tx(async (c) => {
      const s = await this.lockState(c, gameId);
      checkRevision(s, expectedRevision);
      if (s.draft === null) throw Errors.conflict('There is nothing to publish: the draft is empty.', { gameId });

      const changes = diffEntries(s.published, s.draft);
      if (Object.keys(changes).length === 0) throw Errors.conflict('The draft is identical to what is published.', { gameId });

      const now = new Date().toISOString();
      const next: ConfigEntries = {};
      for (const [k, e] of Object.entries(s.draft)) {
        const change = own(changes, k);
        const valueChanged = change !== undefined && !change.descriptionOnly;
        // An unchanged value keeps the time it last changed, read from `published` rather than the draft:
        // a key edited and then undone in the draft lost its updatedAt on the way.
        const updatedAt = valueChanged ? now : (own(s.published, k)?.updatedAt ?? e.updatedAt ?? now);
        next[k] = { type: e.type, value: e.value, description: e.description, updatedAt };
      }
      const version = s.version + 1;

      await c.query(
        `INSERT INTO game_config_revision (game_id, version, entries, changes, message, published_by, published_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [gameId, version, JSON.stringify(next), JSON.stringify(changes), message, actor, now],
      );
      const u = await c.query(
        `UPDATE game_config
         SET version = $2, published = $3, published_at = $4, published_by = $5,
             draft = NULL, draft_revision = draft_revision + 1, draft_updated_at = $4, draft_updated_by = $5
         WHERE game_id = $1
         RETURNING *`,
        [gameId, version, JSON.stringify(next), now, actor],
      );
      await c.query(
        // pg_column_size reads the stored size without decompressing the documents.
        `DELETE FROM game_config_revision d
         USING (SELECT version, sum(pg_column_size(entries) + pg_column_size(changes)) OVER (ORDER BY version DESC) AS bytes
                FROM game_config_revision WHERE game_id = $1) s
         WHERE d.game_id = $1 AND d.version = s.version
           AND (d.version <= $2::bigint - $3::int OR (s.bytes > $4::bigint AND d.version <= $2::bigint - $5::int))`,
        [gameId, version, CONFIG_LIMITS.keepRevisions, CONFIG_LIMITS.keepRevisionBytes, CONFIG_LIMITS.minRevisions],
      );
      return { version, state: toState(u.rows[0]) };
    });
    // After COMMIT: cleared inside the transaction, a read in between would re-cache the old version.
    this.cache.forget(gameId);
    return out;
  }

  async revisions(gameId: string, limit: number, offset: number): Promise<{ items: RevisionSummary[]; total: number }> {
    const [rows, count] = await Promise.all([
      this.pg.query(
        // Only the changed key NAMES: the values ride in `changes` and can be megabytes per version.
        `SELECT version, published_at, published_by, message,
                ARRAY(SELECT jsonb_object_keys(changes) ORDER BY 1) AS changed_keys
         FROM game_config_revision
         WHERE game_id = $1 ORDER BY version DESC LIMIT $2 OFFSET $3`,
        [gameId, limit, offset],
      ),
      this.pg.query(`SELECT COUNT(*)::int AS n FROM game_config_revision WHERE game_id = $1`, [gameId]),
    ]);
    return {
      items: rows.rows.map((r) => ({
        version: Number(r.version),
        publishedAt: iso(r.published_at)!,
        publishedBy: (r.published_by as string | null) ?? null,
        message: (r.message as string | null) ?? null,
        changedKeys: (r.changed_keys as string[] | null) ?? [],
      })),
      total: (count.rows[0]?.n as number) ?? 0,
    };
  }

  async revision(gameId: string, version: number): Promise<RevisionDetail> {
    const r = await this.pg.query(
      `SELECT version, published_at, published_by, message, changes FROM game_config_revision WHERE game_id = $1 AND version = $2`,
      [gameId, version],
    );
    const row = r.rows[0];
    if (!row) throw Errors.notFound(`This game has no config version ${version}.`);
    return {
      version: Number(row.version),
      publishedAt: iso(row.published_at)!,
      publishedBy: (row.published_by as string | null) ?? null,
      message: (row.message as string | null) ?? null,
      changes: row.changes as Record<string, EntryChange>,
    };
  }

  /** Read-modify-write of the draft under a row lock, with the optional revision check. */
  private writeDraft(
    gameId: string,
    actor: string,
    expectedRevision: number | undefined,
    compute: (s: ConfigState) => ConfigEntries | null,
  ): Promise<ConfigState> {
    return this.tx(async (c) => {
      const s = await this.lockState(c, gameId);
      checkRevision(s, expectedRevision);
      let draft = compute(s);
      // A draft that ends up identical to what is live is no draft at all.
      if (draft !== null && Object.keys(diffEntries(s.published, draft)).length === 0) draft = null;
      // Nothing moved: no megabyte rewrite, no revision bump that would 409 the next honest writer.
      if (sameDraft(s.draft, draft)) return s;
      const u = await c.query(
        `UPDATE game_config
         SET draft = $2, draft_revision = draft_revision + 1, draft_updated_at = now(), draft_updated_by = $3
         WHERE game_id = $1
         RETURNING *`,
        [gameId, draft === null ? null : JSON.stringify(draft), actor],
      );
      return toState(u.rows[0]);
    });
  }

  /** The config row for this game, created on first write, locked for the transaction. */
  private async lockState(c: PoolClient, gameId: string): Promise<ConfigState> {
    await c.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await c.query(`INSERT INTO game_config (game_id) VALUES ($1) ON CONFLICT (game_id) DO NOTHING`, [gameId]);
    const r = await c.query(`SELECT * FROM game_config WHERE game_id = $1 FOR UPDATE`, [gameId]);
    return toState(r.rows[0]);
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pg.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
}

/** Two drafts are the same when every key has the same type, value and description. */
function sameDraft(a: ConfigEntries | null, b: ConfigEntries | null): boolean {
  if (a === null || b === null) return a === b;
  const strip = (e: ConfigEntries) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, [v.type, v.value, v.description]]));
  return canonical(strip(a)) === canonical(strip(b));
}

function checkRevision(s: ConfigState, expected: number | undefined): void {
  if (expected !== undefined && expected !== s.draftRevision) {
    throw Errors.conflict('The draft changed since you loaded it. Reload, then apply your edit again.', {
      expectedRevision: expected,
      draftRevision: s.draftRevision,
    });
  }
}

function toState(row: Record<string, unknown> | undefined): ConfigState {
  if (!row) {
    return { version: 0, publishedAt: null, publishedBy: null, published: {}, draft: null, draftRevision: 0, draftUpdatedAt: null, draftUpdatedBy: null, changes: {} };
  }
  const published = row.published as ConfigEntries;
  const draft = (row.draft as ConfigEntries | null) ?? null;
  return {
    version: Number(row.version),
    publishedAt: iso(row.published_at),
    publishedBy: (row.published_by as string | null) ?? null,
    published,
    draft,
    draftRevision: Number(row.draft_revision),
    draftUpdatedAt: iso(row.draft_updated_at),
    draftUpdatedBy: (row.draft_updated_by as string | null) ?? null,
    changes: draft ? diffEntries(published, draft) : {},
  };
}
