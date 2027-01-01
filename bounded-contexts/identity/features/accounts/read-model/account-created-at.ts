import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core";

/** When each account was created, by its ID. Null for an account Identity has no history of. */
export type IdentityAccountCreatedAtReader = (accountId: string) => Promise<string | null>;

/** The time the account's first event was recorded. It cannot change, unlike anything in the read model. */
export function createAccountCreatedAtReader(
  eventStore: Pick<EventStore, "readStream">,
): IdentityAccountCreatedAtReader {
  return async (accountId) => {
    // @stream-read-contract bounded-contexts/identity/features/accounts/read-model/account-created-at.test.ts
    const [created] = await eventStore.readStream({ streamId: `identity.account-${accountId}`, limit: 1 });
    return created?.recordedAt ?? null;
  };
}

export function createIdentityAccountCreatedAtReader(pool: PgTransactionalPool): IdentityAccountCreatedAtReader {
  return createAccountCreatedAtReader(createPostgresEventStore({ pool }));
}
