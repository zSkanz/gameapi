import type { FastifyRequest } from 'fastify';
import type { Queryable } from '../db/tx';

export interface AuditEntry {
  action: string;
  projectId?: string | null;
  targetType?: string;
  targetId?: string;
  details?: Record<string, unknown>;
}

/** Append one row to audit_log. Run it inside the same transaction as the change. */
export async function audit(db: Queryable, req: FastifyRequest, e: AuditEntry): Promise<void> {
  const p = req.principal!;
  await db.query(
    `INSERT INTO audit_log (actor_kind, actor_id, actor_label, action, project_id, target_type, target_id, details, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [p.kind, p.id, p.label, e.action, e.projectId ?? null, e.targetType ?? null, e.targetId ?? null, JSON.stringify(e.details ?? {}), req.id],
  );
}
