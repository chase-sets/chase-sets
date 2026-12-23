import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * What the carrier still has to be asked for a support case: a return label once a return is agreed, or a void once
 * the case is cancelled. The support source projection queues it with its checkpoint, and a worker job asks the
 * carrier afterwards, so no projection transaction is open during the call. A rebuild finds its rows and asks for
 * nothing twice.
 */
export type SupportReturnLabelOperation = "issue" | "void";

export type SupportReturnLabelWork = Readonly<{
  supportRequestId: string;
  operation: SupportReturnLabelOperation;
  flowType: string | null;
  resolvedAt: string | null;
  context: EventStoreContext;
  /** Counts each claim, and tells a claim from a later one. */
  attempts: number;
}>;

export async function queueSupportReturnLabelWork(
  db: PgQueryable,
  work: Omit<SupportReturnLabelWork, "attempts">,
): Promise<void> {
  await db.query(
    `INSERT INTO fulfillment_support_return_label_work (
       support_request_id, operation, flow_type, resolved_at, context_json
     ) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (support_request_id, operation) DO NOTHING`,
    [work.supportRequestId, work.operation, work.flowType, work.resolvedAt, JSON.stringify(work.context)],
  );
}

/** Takes the oldest due work for five minutes. A void waits until its case's label request is settled. */
export async function claimSupportReturnLabelWork(db: PgQueryable): Promise<SupportReturnLabelWork | null> {
  const { rows } = await db.query<Omit<SupportReturnLabelWork, "resolvedAt"> & { resolvedAt: Date | string | null }>(
    `WITH due AS (
       SELECT work.support_request_id, work.operation
       FROM fulfillment_support_return_label_work work
       WHERE work.due_at <= now()
         AND (work.operation = 'issue' OR NOT EXISTS (
           SELECT 1 FROM fulfillment_support_return_label_work issue
           WHERE issue.support_request_id = work.support_request_id
             AND issue.operation = 'issue'
             AND issue.due_at IS NOT NULL
         ))
       ORDER BY work.due_at, work.support_request_id, work.operation
       LIMIT 1
       FOR UPDATE OF work SKIP LOCKED
     )
     UPDATE fulfillment_support_return_label_work work
     SET attempts = work.attempts + 1, due_at = now() + interval '5 minutes'
     FROM due
     WHERE work.support_request_id = due.support_request_id AND work.operation = due.operation
     RETURNING work.support_request_id AS "supportRequestId", work.operation, work.flow_type AS "flowType",
       work.resolved_at AS "resolvedAt", work.context_json AS context, work.attempts`,
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, resolvedAt: row.resolvedAt === null ? null : new Date(row.resolvedAt).toISOString() };
}

export async function finishSupportReturnLabelWork(db: PgQueryable, work: SupportReturnLabelWork): Promise<void> {
  await db.query(
    `UPDATE fulfillment_support_return_label_work SET due_at = NULL
     WHERE support_request_id = $1 AND operation = $2 AND attempts = $3`,
    [work.supportRequestId, work.operation, work.attempts],
  );
}

/** Waits 1, 2, 4 and so on up to 60 minutes. */
export async function postponeSupportReturnLabelWork(db: PgQueryable, work: SupportReturnLabelWork): Promise<void> {
  await db.query(
    `UPDATE fulfillment_support_return_label_work SET due_at = now() + make_interval(mins => $4)
     WHERE support_request_id = $1 AND operation = $2 AND attempts = $3`,
    [work.supportRequestId, work.operation, work.attempts, Math.min(60, 2 ** Math.min(work.attempts - 1, 6))],
  );
}
