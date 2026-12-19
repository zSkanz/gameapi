import { z } from 'zod';
import { sortFields } from '../../core/http/sorting';
import { GAME_ID_REGEX, STOCK_KEY_REGEX } from '../../core/constants';

/** Weight of each sale: the RAP moves this fraction of the way toward the sale price. */
export const RAP_ALPHA = 0.1;
export const MAX_PRICE = 1_000_000_000_000; // 1e12, < 2^53

const PlayerId = z.string().regex(/^[A-Za-z0-9:_.\-]{1,64}$/);
const ItemKey = z.string().regex(STOCK_KEY_REGEX);

export const GameParams = z.object({ gameId: z.string().regex(GAME_ID_REGEX) });
export const ItemParams = GameParams.extend({ itemKey: ItemKey });

export const SaleBody = z
  .object({
    price: z.number().int().min(1).max(MAX_PRICE), // unit price
    quantity: z.number().int().min(1).max(1_000_000).default(1),
    sellerId: PlayerId.optional(),
    buyerId: PlayerId.optional(),
  })
  .strict();

export const SetRapBody = z.object({ rap: z.number().min(0).max(MAX_PRICE) }).strict();

export const BatchBody = z.object({ itemKeys: z.array(ItemKey).min(1).max(500) }).strict();

export const RAP_SORTS = ['item', 'rap', 'lastPrice', 'sales', 'volume', 'recent'] as const;
export const ListRapQuery = z.object({
  ...sortFields(RAP_SORTS),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const HistoryQuery = z
  .object({
    days: z.coerce.number().int().min(1).max(365).default(30),
    /** One point per day (UTC, default) or per hour (up to 31 days). */
    interval: z.enum(['day', 'hour']).default('day'),
  })
  .refine((q) => q.interval === 'day' || q.days <= 31, { message: 'interval=hour goes up to days=31.' });
export const SalesQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });
