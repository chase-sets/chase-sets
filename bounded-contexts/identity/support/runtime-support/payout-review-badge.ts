import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import { createIdentityManualPayoutReviewBadgeReader } from "../../features/accounts/api/runtime";

export function createCommittedManualPayoutReviewBadgeReader(pool: PgTransactionalPool) {
  // Read Identity outside the projection-aware pool, which uses Settlement's active transaction.
  return createIdentityManualPayoutReviewBadgeReader(
    createPostgresEventStore({
      pool,
      wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "identity" }),
    }),
  );
}
