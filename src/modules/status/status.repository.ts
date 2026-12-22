import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { audit } from '../../core/access/audit';
import { actorId } from '../../core/auth/principal';
import { withTx } from '../../core/db/tx';
import type { GameFeature } from '../../core/games/features';

export interface FeatureSwitch {
  feature: string;
  reason: string | null;
  disabledBy: string;
  disabledAt: string;
}

/** The features a person turned off, per game. */
export class StatusRepository {
  constructor(private readonly pg: Pool) {}

  async switches(gameId: string): Promise<Map<string, FeatureSwitch>> {
    const r = await this.pg.query(
      `SELECT feature, reason, disabled_by_label, disabled_at FROM game_feature_switch WHERE game_id = $1`,
      [gameId],
    );
    return new Map(
      r.rows.map((row) => [
        row.feature as string,
        {
          feature: row.feature as string,
          reason: (row.reason as string | null) ?? null,
          disabledBy: row.disabled_by_label as string,
          disabledAt: (row.disabled_at as Date).toISOString(),
        },
      ]),
    );
  }

  /** Turn a feature on or off. Repeating the same state only updates the reason. */
  async set(req: FastifyRequest, feature: GameFeature, enabled: boolean, reason: string | null): Promise<void> {
    const { gameId, projectId } = req.game!;
    const p = req.principal!;
    await withTx(this.pg, async (c) => {
      if (enabled) {
        const r = await c.query(`DELETE FROM game_feature_switch WHERE game_id = $1 AND feature = $2`, [gameId, feature]);
        if (r.rowCount === 0) return; // already on: nothing changed, nothing to audit
      } else {
        await c.query(
          `INSERT INTO game_feature_switch (game_id, feature, reason, disabled_by, disabled_by_label) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (game_id, feature) DO UPDATE SET reason = EXCLUDED.reason`,
          [gameId, feature, reason, actorId(p), p.label],
        );
      }
      await audit(c, req, {
        action: enabled ? 'game.feature_on' : 'game.feature_off',
        projectId,
        targetType: 'game',
        targetId: gameId,
        details: { feature, ...(enabled ? {} : { reason }) },
      });
    });
  }
}
