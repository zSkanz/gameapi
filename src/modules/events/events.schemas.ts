import { z } from 'zod';
import { sortFields } from '../../core/http/sorting';
import { GAME_ID_REGEX } from '../../core/constants';

export const MAX_EVENT_BATCH = 100;
/** One event, as JSON. Keeps a page of the panel light and a mistake in the game cheap. */
export const MAX_EVENT_BYTES = 16_384;
/** Fits a whole batch of large events; Roblox cannot send more than this in one request. */
export const LOG_BODY_LIMIT = 1024 * 1024;
/** Distinct types per game. A type with a player's name in it would otherwise make one per player. */
export const MAX_EVENT_TYPES = 100;
export const MAX_RETENTION_DAYS = 3650;

/** Text a person would type. Postgres cannot store NUL or half a surrogate pair, and control characters only hide things. */
const text = (max: number) =>
  z
    .string()
    .overwrite((s) => cleanText(s).replace(/[\s\p{Cc}]+/gu, ' ').trim())
    .pipe(z.string().min(1).max(max));

export const cleanText = (s: string): string => s.replace(/\0/g, '').replace(/\p{Cs}/gu, '\uFFFD');

/** "Trade" and "trade" are one type. */
const EventType = text(64).overwrite((s) => s.toLowerCase());

/** A Roblox UserId (negative for Studio's test players), or any other id as text. */
const PlayerId = z.union([z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).transform(String), text(64)]);

const Item = z.union([
  text(200).transform((item) => ({ item })),
  // Extra fields are kept and shown in the event's details.
  z.looseObject({
    item: text(200),
    name: text(200).optional(),
    serial: z.union([z.number().int(), text(64)]).optional(),
    quantity: z.number().int().min(1).max(1_000_000_000).optional(),
  }),
]);
export type EventItem = z.infer<typeof Item>;
const Items = z.array(Item).max(200);

const Player = z.union([
  PlayerId.transform((id) => ({ id, items: [] as EventItem[] })),
  z.strictObject({ id: PlayerId, name: text(100).optional(), items: Items.default([]) }),
]);

export const EventInput = z.strictObject({
  type: EventType,
  /** Made once per event by the sender, so a retry is not a second event. */
  eventId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  /** Unix seconds (decimals allowed). Up to year 2100, or to_timestamp() overflows. */
  at: z.number().min(0).max(4_102_444_800).optional(),
  message: text(500).optional(),
  players: z.array(Player).max(100).default([]),
  items: Items.default([]),
  /** An empty Luau table arrives as []. */
  data: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
});
export type EventInput = z.output<typeof EventInput>;

/**
 * Events are checked one by one in the handler, so a bad one never costs the rest of the batch.
 */
export const LogBody = z.strictObject({
  serverId: z.string().max(100).optional(),
  events: z.array(z.unknown()).min(1).max(MAX_EVENT_BATCH),
});
/** The same body with the event spelled out, for the API reference. */
export const LogBodyDoc = LogBody.extend({ events: z.array(EventInput).min(1).max(MAX_EVENT_BATCH) });

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
export const TypeParams = GameParams.extend({ type: EventType });

export const EVENT_SORTS = ['when', 'type', 'player', 'item', 'units'] as const;
const filter = z.string().trim().max(200).optional();
export const ListEventsQuery = z.object({
  ...sortFields(EVENT_SORTS),
  type: filter,
  player: filter,
  item: filter,
  q: filter,
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type ListEventsQuery = z.infer<typeof ListEventsQuery>;

export const RetentionBody = z.strictObject({ retentionDays: z.number().int().min(0).max(MAX_RETENTION_DAYS) });
