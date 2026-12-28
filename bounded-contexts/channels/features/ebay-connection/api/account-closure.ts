import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ConnectionClosure } from "../../account-closure/api/account-closure";
import type { ConnectionEpochs } from "../../connections/api/owner-epochs";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import type { ConnectorFeedServices } from "../../connector-feed/api/runtime";
import { forgetEbaySeller } from "../read-model/binding";
import { ebayAccountCleared, lockEbayAccount, markEbayAccountClosed } from "../read-model/closed-account";

type Binding = { binding_id: string; current_connection_id: string | null };

/**
 * Ends a closed Chase Sets account's eBay connections and removes the private data behind them. It never calls eBay:
 * the disconnect is recorded as unconfirmed, and nothing is written as an eBay account deletion.
 */
export function createEbayAccountClosure(deps: {
  db: PgTransactionalPool;
  connectionEpochs: ConnectionEpochs;
  connectorFeed: Pick<ConnectorFeedServices, "disconnectChannelConnectionInTransaction">;
  context: (accountId: string) => EventStoreContext;
}): ConnectionClosure {
  async function bindings(db: PgQueryable, accountId: string, lock = false) {
    const { rows } = await db.query<Binding>(
      `SELECT binding_id,current_connection_id FROM channels_ebay_seller_bindings
      WHERE account_id=$1 ORDER BY binding_id ${lock ? "FOR UPDATE" : ""}`,
      [accountId],
    );
    return rows;
  }
  // A start that ran before this commits has its attempt removed here, and a later start is refused. A callback
  // takes the same account lock, so it either finished and is found by `clear` or is refused.
  async function refuse(db: PgQueryable, accountId: string) {
    await db.query("LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE");
    await lockEbayAccount(db, accountId);
    await markEbayAccountClosed(db, accountId);
    await db.query("DELETE FROM channels_ebay_oauth_attempts WHERE account_id=$1", [accountId]);
  }
  async function clear(accountId: string) {
    const targets = (await bindings(deps.db, accountId)).flatMap((row) => row.current_connection_id ?? []);
    await deps.connectionEpochs.transaction(
      targets.map((connectionId) => `connection/${connectionId}`),
      async (db) => {
        for (const row of await bindings(db, accountId, true)) {
          const connectionId = row.current_connection_id;
          if (connectionId) {
            // Only a process of the previous release can still connect here. The retry covers its connection.
            if (!targets.includes(connectionId)) throw new ChannelConnectionError("connection-change-pending");
            await deps.connectorFeed.disconnectChannelConnectionInTransaction(
              db,
              { accountId, connectionId },
              deps.context(accountId),
              "unconfirmed",
            );
          }
          await forgetEbaySeller(db, row.binding_id);
        }
        await db.query("DELETE FROM channels_ebay_seller_setup WHERE account_id=$1", [accountId]);
        // What the setup checks found names the seller's eBay policies and locations.
        await db.query(
          "UPDATE channels_ebay_setup_cycles SET eligibility=NULL WHERE account_id=$1 AND eligibility IS NOT NULL",
          [accountId],
        );
      },
    );
  }
  return { refuse, clear, cleared: (accountId) => ebayAccountCleared(deps.db, accountId) };
}
