import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { id, insert } from "./callers";
import { sides } from "./databases";
import { ago, day } from "./times";

/** The TypeScript API keeps a policy for a second. */
export const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_100));

/** Since when Identity has this account on record, on both sides, or that it has nothing of it. */
export async function knownSince({ databases }: Bench, account: string, since: string | null) {
  const stream = `identity.account-${account}`;
  for (const side of sides) {
    const db = databases.on(side, "identity");
    for (const table of ["event_store_events", "event_store_streams"])
      await db.query(`DELETE FROM ${table} WHERE stream_id = $1`, [stream]);
    if (since === null) continue;
    await createPostgresEventStore({ pool: db }).appendToStream({
      streamId: stream,
      expectedVersion: "no_stream",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: account },
      } as unknown as EventStoreContext,
      events: [
        {
          eventType: "identity.account.created",
          payload: { accountId: account, name: "owner", displayName: "owner", accountType: "personal" },
        },
      ],
    });
    await db.query("UPDATE event_store_events SET recorded_at = $2 WHERE stream_id = $1", [stream, since]);
  }
}

const document = "wallet-funding-account-limits";
/** What an account may hold, and when its money can be spent, as both sides have it stored. Null is nothing stored. */
export async function allowing({ databases }: Bench, limits: JsonObject | null) {
  for (const side of sides) {
    const db = databases.on(side, "payments");
    await db.query("DELETE FROM platform_policy_documents WHERE document_id = $1", [document]);
    if (limits === null) continue;
    await insert(db, "platform_policy_documents", {
      document_id: document,
      policy_key: "payments.wallet-funding-account-limits",
      context_name: "payments",
      schema_summary: "",
      status: "active",
      value: JSON.stringify(limits),
      effective_from: ago(day),
      created_at: ago(day),
      updated_at: ago(day),
    });
  }
  await forgotten();
}

/** When the payment of this money was started, which Payments has on record. Null is nothing of it. */
export async function startedAt({ databases }: Bench, account: string, fundingId: string, at: string | null) {
  const reservations = "payments_wallet_funding_creation_reservations";
  for (const side of sides) {
    const db = databases.on(side, "payments");
    await db.query(`DELETE FROM ${reservations} WHERE funding_id = $1`, [fundingId]);
    if (at !== null)
      await insert(db, reservations, {
        funding_id: fundingId,
        account_id: account,
        requested_amount: "10.00",
        created_at: at,
      });
  }
}
