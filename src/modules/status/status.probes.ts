import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { GAME_FEATURES, type GameFeature } from '../../core/games/features';

/**
 * Is each feature able to work right now? Asked by every live game server about once a minute,
 * so answers are shared: one round of checks per process every few seconds, whatever the number
 * of servers asking.
 */

/** Every feature lives in Postgres except roblox, which needs Roblox's own web APIs. */
const TABLES: Record<Exclude<GameFeature, 'roblox'>, string> = {
  stock: 'stock',
  serial: 'serial',
  groups: 'player_group',
  rap: 'rap_item',
  images: 'image_code',
  scripts: 'game_script',
  funnel: 'funnel',
  events: 'game_event',
  config: 'game_config',
  relay: 'relay_message',
  links: 'account_link',
  deliveries: 'player_delivery',
  codes: 'redeem_code',
};
const STORED = Object.entries(TABLES) as [GameFeature, string][];

const STORE_TTL_MS = 5_000;
const ROBLOX_OK_TTL_MS = 60_000;
const ROBLOX_DOWN_TTL_MS = 15_000;
const ROBLOX_TIMEOUT_MS = 3_000;

/** Swappable for tests. */
export const probeIo = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

export class FeatureProbes {
  private store: { until: number; down: Promise<Set<GameFeature>> } | null = null;
  private roblox: { until: number; up: Promise<boolean> } | null = null;

  constructor(
    private readonly pg: Pool,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Forget the shared answers (tests). */
  reset(): void {
    this.store = null;
    this.roblox = null;
  }

  /** The features that are not working. */
  async down(): Promise<Set<GameFeature>> {
    const [stored, robloxUp] = await Promise.all([this.storedDown(), this.robloxUp()]);
    return new Set(GAME_FEATURES.filter((f) => (f === 'roblox' ? !robloxUp : stored.has(f))));
  }

  private storedDown(): Promise<Set<GameFeature>> {
    if (!this.store || this.store.until <= Date.now()) {
      this.store = { until: Date.now() + STORE_TTL_MS, down: this.checkStored() };
    }
    return this.store.down;
  }

  /** One query reads all the tables. Only when it fails are they asked one by one, to name the broken ones. */
  private async checkStored(): Promise<Set<GameFeature>> {
    const probe = (table: string) => `(SELECT 1 FROM ${table} LIMIT 1)`;
    try {
      await this.pg.query(`SELECT ${STORED.map(([, table]) => probe(table)).join(', ')}`);
      return new Set();
    } catch (err) {
      this.log.error({ err }, 'feature check failed, checking one by one');
    }
    const down = new Set<GameFeature>();
    await Promise.all(
      STORED.map(async ([feature, table]) => {
        try {
          await this.pg.query(`SELECT ${probe(table)}`);
        } catch {
          down.add(feature);
        }
      }),
    );
    return down;
  }

  private robloxUp(): Promise<boolean> {
    if (!this.roblox || this.roblox.until <= Date.now()) {
      const entry = { until: Date.now() + ROBLOX_OK_TTL_MS, up: this.checkRoblox() };
      this.roblox = entry;
      // Down is re-checked sooner, so a recovery is not hidden for a whole minute.
      void entry.up.then((up) => {
        if (!up) entry.until = Date.now() + ROBLOX_DOWN_TTL_MS;
      });
    }
    return this.roblox.up;
  }

  /** Any answer below 500 means Roblox is reachable; a 429 only means "slow down". */
  private async checkRoblox(): Promise<boolean> {
    try {
      const res = await probeIo.fetch('https://users.roblox.com/v1/users/1', {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(ROBLOX_TIMEOUT_MS),
      });
      void res.body?.cancel().catch(() => undefined);
      return res.status < 500;
    } catch {
      return false;
    }
  }
}
