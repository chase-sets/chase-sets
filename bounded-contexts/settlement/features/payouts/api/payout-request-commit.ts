import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { AppendToStreamsResult } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import { releaseUncommittedPayoutRequestIdempotency } from "../read-model/queries";

/** The idempotency key a request holds, and the payout it holds it for. */
export type PayoutRequestKey = Readonly<{ accountId: string; idempotencyKey: string; payoutId: string }>;

/** A repeat freed the request's key, so this request stored nothing. The repeat may make a payout of its own. */
export class PayoutRequestKeyLostError extends Error {
  constructor() {
    super("The payout request no longer holds its idempotency key.");
    this.name = "PayoutRequestKeyLostError";
  }
}

/**
 * Lets a repeat free the key of a request that died. Both sides lock the key's row first: a payout is stored only
 * while the key still names it, and the key is freed only while that payout is not stored. So whichever comes first
 * stops the other. An empty append to the payout's stream could not do that, because it leaves the stream's version
 * as it was and a late first append would still pass.
 */
export type PayoutRequestCommit = Readonly<{
  append: (key: PayoutRequestKey, inputs: readonly AppendToStreamInput[]) => Promise<readonly AppendToStreamsResult[]>;
  /** Whether the key was freed. It stays when its payout is stored or its request is recent. */
  freeAbandoned: (key: PayoutRequestKey) => Promise<boolean>;
}>;

const LOCK_KEY_SQL = `
  SELECT payout_id
  FROM settlement_payout_request_idempotency
  WHERE account_id = $1 AND idempotency_key = $2 AND payout_id = $3
  FOR UPDATE`;

// A server that was not replaced yet stores a payout without looking at the key. Its requests are over by then.
const LOCK_ABANDONED_KEY_SQL = `
  SELECT payout_id
  FROM settlement_payout_request_idempotency
  WHERE account_id = $1 AND idempotency_key = $2 AND payout_id = $3
    AND created_at <= now() - interval '2 minutes'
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
    freeAbandoned: (key) =>
      withPgTransaction(
        deps.pool,
        async (client: PgQueryable) => {
          const held = await client.query(LOCK_ABANDONED_KEY_SQL, [key.accountId, key.idempotencyKey, key.payoutId]);
          if (held.rows.length === 0) return false;
          // A statement of its own, so that it sees what the request stored while this one waited for the row.
          return releaseUncommittedPayoutRequestIdempotency(client, key);
        },
        { isolationLevel: "read committed" },
      ),
  };
}
