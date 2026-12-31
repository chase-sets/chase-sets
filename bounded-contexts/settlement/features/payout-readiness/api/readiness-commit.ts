import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { AppendToStreamInput, StoredEvent } from "@chase-sets/event-core/storage";
import type { EnqueueNotificationInput, NotificationOutbox } from "@chase-sets/outbound-messaging";

/** Stores what was recorded about an account's payout setup and what its seller is told about it, or neither. */
export type PayoutReadinessCommit = (
  append: AppendToStreamInput,
  notice: EnqueueNotificationInput | null,
) => Promise<readonly StoredEvent[]>;

export function createPayoutReadinessCommit(
  deps: Readonly<{
    pool: PgTransactionalPool;
    eventStore: Pick<PostgresEventStore, "appendToStreamInTransaction">;
    notificationOutboxOn: (db: PgQueryable) => NotificationOutbox;
  }>,
): PayoutReadinessCommit {
  return (append, notice) =>
    withPgTransaction(deps.pool, async (db) => {
      const stored = await deps.eventStore.appendToStreamInTransaction(db, append);
      if (notice) {
        await deps.notificationOutboxOn(db).enqueueNotification(notice);
      }
      return stored;
    });
}
