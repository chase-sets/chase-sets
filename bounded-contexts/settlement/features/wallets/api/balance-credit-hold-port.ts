import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { PrepaidSpendWaitPort } from "./prepaid-spend-wait";
import { createWalletRuntime, type WalletServices } from "./runtime";
import {
  createSettlementBalanceCreditResolver,
  type SettlementBalanceCreditResolver,
  type TermsAcceptanceResolver,
  type WalletSpendHoldPort,
} from "./balance-credit-resolver";

export function createSettlementCheckoutBalanceCreditResolver(
  pool: PgTransactionalPool,
  termsAcceptanceResolver: TermsAcceptanceResolver | undefined,
  prepaidSpendWait: PrepaidSpendWaitPort | undefined,
): SettlementBalanceCreditResolver {
  const wallets = createSettlementWalletWriter(pool, prepaidSpendWait);
  return createSettlementBalanceCreditResolver(pool, {
    termsAcceptanceResolver,
    walletSpendHolds: spendHoldPortOf(wallets),
    getSpendableBalance: wallets.getSpendableBalance,
  });
}

/**
 * A wallet runtime over Settlement's own wallet event store, for a cross-context port that must
 * decide money against the wallet stream. The event store is wired with Settlement's
 * wake-notification config so its events wake Settlement's projections like any other wallet write.
 * No projectors are run from this instance. Without `prepaidSpendWait` it can spend no added money.
 */
export function createSettlementWalletWriter(
  pool: PgTransactionalPool,
  prepaidSpendWait?: PrepaidSpendWaitPort,
): WalletServices {
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "settlement" }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  return createWalletRuntime({ eventStore, checkpointStore, db: pool, prepaidSpendWait });
}

function spendHoldPortOf(wallets: WalletServices): WalletSpendHoldPort {
  return {
    placeSpendHold: wallets.placeSpendHold,
    releaseSpendHold: wallets.releaseSpendHold,
    retireSpendHold: wallets.retireSpendHold,
    setSpendHoldExpiry: wallets.setSpendHoldExpiry,
  };
}

/**
 * Builds the wallet write port that lets the cross-context balance-credit
 * resolver place and release buyer-spend holds directly against Settlement's own
 * wallet event store. This keeps Settlement the sole writer of its wallet
 * streams (Payments only ever holds the resolver port), while giving the
 * resolver -- which otherwise only reads Settlement's read model -- the
 * authoritative reservation write needed to close the concurrent-checkout race.
 *
 * The event store is wired with Settlement's wake-notification config so
 * spend-hold events wake Settlement's projections exactly like any other wallet
 * write. No projectors are run from this instance; it exists only to issue the
 * spend-hold commands.
 */
export function createSettlementWalletSpendHoldPort(pool: PgTransactionalPool): WalletSpendHoldPort {
  return spendHoldPortOf(createSettlementWalletWriter(pool));
}
