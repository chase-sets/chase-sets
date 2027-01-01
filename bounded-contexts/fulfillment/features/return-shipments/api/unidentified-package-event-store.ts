import type { EventStore } from "@chase-sets/event-core/event-store";
import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { FulfillmentDomainError } from "../domain/common";
import type { UnidentifiedReturnPackageRecordedEvent } from "../domain/unidentified-package";

const recordedType: UnidentifiedReturnPackageRecordedEvent["type"] =
  "fulfillment.unidentified-return-package.recorded.v1";

/**
 * Refuses a custody identifier another package has. The lock lasts until the package is stored, so
 * of two packages sent together the second finds the first. It reads the stored events, because the
 * package pages can be behind, or empty while they are rebuilt.
 */
async function requireUnusedCustodyIdentifier(
  db: PgQueryable,
  { unidentifiedPackageId, custodyIdentifier }: UnidentifiedReturnPackageRecordedEvent["data"],
) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('return_custody_identifier:' || $1::text, 0))", [
    custodyIdentifier,
  ]);
  const { rows } = await db.query<{ package_id: string }>(
    `SELECT payload->>'unidentifiedPackageId' AS package_id
     FROM event_store_events
     WHERE event_type = $1
       AND payload->>'custodyIdentifier' = $2
       AND payload->>'unidentifiedPackageId' <> $3
     ORDER BY global_position
     LIMIT 1`,
    [recordedType, custodyIdentifier, unidentifiedPackageId],
  );
  if (rows[0]) {
    throw new FulfillmentDomainError(
      `Package ${rows[0].package_id} already has the custody identifier ${custodyIdentifier}. Give this package another one.`,
    );
  }
}

/** The event store of unidentified packages: no two of them share a custody identifier. */
export function createUnidentifiedPackageEventStore(
  pool: PgTransactionalPool,
  eventStore: PostgresEventStore,
): EventStore {
  return {
    readStream: eventStore.readStream,
    readAll: eventStore.readAll,
    appendToStream: (input) =>
      withPgTransaction(pool, async (client) => {
        for (const event of input.events) {
          if (event.eventType !== recordedType) continue;
          await requireUnusedCustodyIdentifier(
            client,
            event.payload as unknown as UnidentifiedReturnPackageRecordedEvent["data"],
          );
        }
        return eventStore.appendToStreamInTransaction(client, input);
      }),
  };
}
