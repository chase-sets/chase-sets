import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { hasProjectionAppliedEvent } from "./subscription-store";
import { createProjectionDependencyWaitError } from "./subscriptions";

/**
 * Returns once another projection has applied the event a handler is about to act on, for a handler
 * that reads what that projection writes. `db` is the database that holds the projection's checkpoint.
 *
 * A projection that is only behind is a dependency wait: the subscription stays on the event and tries
 * again. One that has stopped on the event's stream will not catch up by itself, and waiting for it would
 * hold every other stream too, so that is an ordinary failure: it stops this stream for the caller as
 * well, and the rest go on. Retry the projection's stream first, then the caller's.
 */
export async function requireProjectionAppliedEvent(
  db: PgQueryable,
  projection: Readonly<{ projectionName: string; checkpointKey: string }>,
  event: Readonly<{ id: string; type: string; streamId: string; globalPosition: string | number | bigint }>,
): Promise<void> {
  const eventId = String(event.id);
  const globalPosition = String(event.globalPosition);
  if (
    await hasProjectionAppliedEvent(db, projection.checkpointKey, {
      id: eventId,
      streamId: event.streamId,
      globalPosition,
    })
  )
    return;
  const stopped = await db.query(
    `SELECT 1 FROM event_projection_blocked_streams
     WHERE projection_key = $1 AND stream_id = $2 AND state IN ('blocked', 'retrying')
       AND first_blocked_global_position <= $3::bigint`,
    [projection.checkpointKey, event.streamId, globalPosition],
  );
  if (stopped.rows.length > 0)
    throw new Error(
      `${projection.projectionName} has stopped on ${event.streamId}. Retry that stream there first, then here.`,
    );
  throw createProjectionDependencyWaitError(
    `${projection.projectionName} has not applied ${event.type} ${eventId} yet.`,
    eventId,
  );
}
