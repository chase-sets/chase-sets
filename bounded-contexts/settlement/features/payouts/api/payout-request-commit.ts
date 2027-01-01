import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { AppendToStreamsResult } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import { releaseUncommittedPayoutRequestIdempotency } from "../read-model/queries";

/** The idempotency key a request took, and the payout it took it for. */
export type PayoutRequestKey = Readonly<{ accountId: string; idempotencyKey: string; payoutId: string }>;

/** The key no longer names the request's payout, so the request stored nothing. */
export class PayoutRequestKeyLostError extends Error {
  constructor() {
    super("The payout request no longer holds its idempotency key.");
    this.name = "PayoutRequestKeyLostError";
  }
}

/**
 * Stores a payout only while its key names it, and gives the key back only while the payout is not stored. Both lock
 * the key's row first, so whichever comes first decides.
 */
export type PayoutRequestCommit = Readonly<{
  append: (key: PayoutRequestKey, inputs: readonly AppendToStreamInput[]) => Promise<readonly AppendToStreamsResult[]>;
  /** Gives back the key of a refused request. False when its payout is stored or the key no longer names it. */
  release: (key: PayoutRequestKey) => Promise<boolean>;
}>;

const LOCK_KEY_SQL = `
  SELECT payout_id
  FROM settlement_payout_request_idempotency
  WHERE account_id = $1 AND idempotency_key = $2 AND payout_id = $3
  FOR UPDATE`;

export function createPayoutRequestCommit(
  deps: Readonly<{
    pool: PgTransactionalPool;
    eventStore: Pick<PostgresEventStore, "appendToStreamsInTransaction">;
  }>,
): PayoutRequestCommit {
  return {
    append: (key, inputs) =>
      withPgTransaction(
        deps.pool,
        async (client: PgQueryable) => {
          const held = await client.query(LOCK_KEY_SQL, [key.accountId, key.idempotencyKey, key.payoutId]);
          if (held.rows.length === 0) throw new PayoutRequestKeyLostError();
          return deps.eventStore.appendToStreamsInTransaction(client, inputs);
        },
        { isolationLevel: "read committed" },
      ),
    release: (key) =>
      withPgTransaction(
        deps.pool,
        async (client: PgQueryable) => {
          const held = await client.query(LOCK_KEY_SQL, [key.accountId, key.idempotencyKey, key.payoutId]);
          if (held.rows.length === 0) return false;
          // A statement of its own, so that it sees what was stored while this one waited for the row.
          return releaseUncommittedPayoutRequestIdempotency(client, key);
        },
        { isolationLevel: "read committed" },
      ),
  };
}
