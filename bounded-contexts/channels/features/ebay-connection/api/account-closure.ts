import { isConfigurationEpochWait } from "@chase-sets/event-core/configuration-epoch";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ConnectionEpochs } from "../../connections/api/owner-epochs";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import { assertOpaqueId } from "../../connections/domain/validation";
import type { ConnectorFeedServices } from "../../connector-feed/api/runtime";
import { forgetEbaySeller } from "../read-model/binding";
import { ebayAccountCleared, lockEbayAccount, markEbayAccountClosed } from "../read-model/closed-account";

// Another change to the connection can hold its locks past the epoch step limit, or finish the shared closure first.
// A fault that needs repair blocks this account's stream instead, so other accounts' closures go on.
const isWaiting = (error: unknown): error is Error =>
  (error instanceof ChannelConnectionError && error.code === "connection-change-pending" && !error.permanent) ||
  isConfigurationEpochWait(error);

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
}) {
  async function bindings(db: PgQueryable, accountId: string, lock = false) {
    const { rows } = await db.query<Binding>(
      `SELECT binding_id,current_connection_id FROM channels_ebay_seller_bindings
      WHERE account_id=$1 ORDER BY binding_id ${lock ? "FOR UPDATE" : ""}`,
      [accountId],
    );
    return rows;
  }
  // Commits first. A start that ran before it has its attempt removed here, and a later start is refused. A callback
  // takes the same account lock, so it either finished and is found below or is refused.
  async function refuseAuthorizations(accountId: string) {
    await withPgTransaction(deps.db, async (db) => {
      await db.query("LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE");
      await lockEbayAccount(db, accountId);
      await markEbayAccountClosed(db, accountId);
      await db.query("DELETE FROM channels_ebay_oauth_attempts WHERE account_id=$1", [accountId]);
    });
  }
  async function clearConnections(accountId: string) {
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
      },
    );
  }
  async function close(accountId: string) {
    try {
      await refuseAuthorizations(accountId);
      await clearConnections(accountId);
    } catch (error) {
      if (isWaiting(error))
        // The runner records only this message, so it has to name the cause.
        throw createTransientProjectionError(
          `eBay account closure is waiting for a connection change: ${error.message}`,
          { cause: error },
        );
      throw error;
    }
  }

  return async function closeEbayConnections(accountId: string): Promise<void> {
    assertOpaqueId(accountId, "accountId");
    if (await ebayAccountCleared(deps.db, accountId)) return;
    // The closure commits in steps and may notify other contexts' databases, so it cannot run inside the
    // transaction that delivers the event. It runs once that transaction ends, and the redelivery finds it done.
    if (deps.db.deferUntilBackendReleased?.(`ebay-account-closure:${accountId}`, () => close(accountId)))
      throw createTransientProjectionError("eBay account closure runs after this delivery ends.");
    await close(accountId);
  };
}
