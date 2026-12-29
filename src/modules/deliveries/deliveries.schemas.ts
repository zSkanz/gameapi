import { z } from 'zod';
import { ExternalId, GameParams, PlayerId, Provider } from '../links/links.schemas';

export { GameParams };
export const MAX_REWARDS = 20;
/** All the rewards of a delivery together, as JSON. */
export const MAX_REWARDS_BYTES = 8_192;
export const MAX_BATCH = 100;
/** Per player and request, so one player with many cannot crowd out the others. */
export const PENDING_PER_PLAYER = 10;
export const MAX_EXPIRES_SECONDS = 315_360_000; // 10 years

/** Postgres cannot store NUL or half a surrogate pair. */
const storable = (v: unknown): boolean => {
  if (typeof v === 'string') return !/[\0\p{Cs}]/u.test(v);
  if (Array.isArray(v)) return v.every(storable);
  if (v !== null && typeof v === 'object') return Object.entries(v).every(([k, x]) => storable(k) && storable(x));
  return true;
};
const text = (name: string, max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\p{Cc}\p{Cs}]/u.test(s), `${name} must not have control characters`);

const Account = z.strictObject({ provider: Provider, externalId: ExternalId });
/** A type, and any other fields the game understands: { type: 'item', id: 'SmallHealthPotion', amount: 5 }. */
export const Reward = z.looseObject({ type: text('type', 64) });
export type Reward = z.output<typeof Reward>;

/** What is given, why and until when. Redeem codes take the same. */
export const DeliveryTerms = {
  rewards: z
    .array(Reward)
    .min(1)
    .max(MAX_REWARDS)
    .refine((r) => Buffer.byteLength(JSON.stringify(r)) <= MAX_REWARDS_BYTES, `rewards must fit in ${MAX_REWARDS_BYTES / 1024} KB of JSON`)
    .refine(storable, 'rewards has text that cannot be stored (a NUL or a broken character)'),
  reason: text('reason', 500).optional(),
  source: text('source', 64).optional(),
  expiresInSeconds: z.number().int().min(60).max(MAX_EXPIRES_SECONDS).optional(),
};

export const CreateDeliveryBody = z
  .strictObject({ playerId: PlayerId.optional(), account: Account.optional(), ...DeliveryTerms })
  .refine((b) => (b.playerId === undefined) !== (b.account === undefined), 'Send playerId or account, one of them.');
export type CreateDeliveryBody = z.output<typeof CreateDeliveryBody>;

export const CancelBody = z.strictObject({ reason: text('reason', 500).optional() });
export const PendingBody = z.strictObject({ playerIds: z.array(PlayerId).min(1).max(MAX_BATCH) });
export const ConfirmBody = z.strictObject({ deliveryIds: z.array(z.uuid().toLowerCase()).min(1).max(MAX_BATCH) });
export const DeliveryParams = GameParams.extend({ deliveryId: z.uuid() });

export const DELIVERY_STATUS = ['pending', 'delivered', 'canceled', 'expired'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUS)[number];
export const ListQuery = z
  .object({
    playerId: PlayerId.optional(),
    provider: Provider.optional(),
    externalId: ExternalId.optional(),
    status: z.enum(DELIVERY_STATUS).optional(),
    source: text('source', 64).optional(),
    type: text('type', 64).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .refine((q) => q.externalId === undefined || q.provider !== undefined, 'externalId needs provider.');
export type ListQuery = z.output<typeof ListQuery>;
