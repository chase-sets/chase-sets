import { CHASE_SETS_READ_AFTER_WRITE_HEADER, encodeFreshWriteReceipt } from "@chase-sets/http/responses";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { sides } from "./databases";

const store = (pool: PgTransactionalPool, streamId: string, eventTypes: readonly string[]) =>
  createPostgresEventStore({ pool }).appendToStream({
    streamId,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: eventTypes.map((eventType, n) => ({ eventType, payload: { n } })),
  });

/** Stores so many events in a context for a read to wait for. */
export const noteEvents = (pool: PgTransactionalPool, source: string, count: number) =>
  store(pool, `${source}.parity-${id("ord", 1)}`, new Array<string>(count).fill(`${source}.parity.noted`));

/** Stores a new stream on both sides, in one transaction each, and says where its last event is. */
export async function append(
  { databases }: Bench,
  source: PlatformApiContextName,
  streamId: string,
  eventTypes: readonly string[],
): Promise<number> {
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const pool = databases.on(side, source);
      await store(pool, streamId, eventTypes);
      const { rows } = await pool.query<{ last: string }>(
        "SELECT max(global_position)::text AS last FROM event_store_events",
      );
      return Number(rows[0]!.last);
    }),
  );
  if (typescript !== native) throw new Error(`${streamId} ends at ${typescript} and at ${native}`);
  return typescript!;
}

export type Subscribed = readonly [projection: string, version: number];

/** Says on both sides that these projections have applied the events of `source` up to `position`. */
export async function applied(
  { databases }: Bench,
  context: PlatformApiContextName,
  source: string,
  position: number,
  projections: readonly Subscribed[],
) {
  for (const side of sides) {
    const db = databases.on(side, context);
    for (const [projection, version] of projections) {
      const key = `${projection}:${source}:v${version}`;
      await db.query(
        `INSERT INTO event_subscription_checkpoints
            (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at)
          VALUES ($1, $2, $3, $4, $5, now())
          ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
        [key, projection, source, version, position],
      );
      await db.query(
        `INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at)
          VALUES ('subscription', $1, $2, now())
          ON CONFLICT (projection_kind, projection_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
        [key, position],
      );
    }
  }
}

/** The last event of a source, and the ids of those a caller was told of. */
export type Seen = number | Readonly<{ position: number; events: readonly string[] }>;

/** A read that names the last event it must see of each source. */
export const after = (
  { at }: Bench,
  path: string,
  sources: Readonly<Record<string, Seen>>,
  caller: CallerName = "owner",
) =>
  at(path, caller, {
    headers: {
      [CHASE_SETS_READ_AFTER_WRITE_HEADER]: encodeFreshWriteReceipt({
        observedAtMs: Date.now(),
        sources: Object.entries(sources).map(([sourceContextName, seen]) => ({
          sourceContextName,
          maxGlobalPosition: String(typeof seen === "number" ? seen : seen.position),
          eventIds: typeof seen === "number" ? [] : [...seen.events],
        })),
      }),
    },
  });
