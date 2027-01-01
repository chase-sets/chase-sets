import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { id } from "./callers";
import { sides, type Side } from "./databases";
import { ago, day } from "./times";

export type WalletEvent = readonly [kind: string, payload: JsonObject];

const when = ago(day);
/** Longer ago than any added money waits. */
const settled = ago(4 * day);

/** What a wallet's own stream may say, as one of its events. */
export function walletOf(account: string) {
  const event = (kind: string, payload: JsonObject): WalletEvent => [
    `settlement.wallet.${kind}`,
    { accountId: account, ...payload },
  ];
  return {
    account,
    stream: `settlement.wallet-${account}`,
    event,
    opened: event("opened", { currencyCode: "usd", openedAt: when }),
    funded: (fundingId: string, requestedAmount: string, capturedAt = settled) =>
      event("prepaid-funded.v1", {
        fundingId,
        requestedAmount,
        feeAmount: "0.89",
        grossAmount: "10.89",
        currencyCode: "usd",
        capturedAt,
      }),
    posted: (ledgerEntryId: string, direction: "credit" | "debit", amount: string, more: JsonObject = {}) =>
      event("ledger-entry-posted", {
        ledgerEntryId,
        kind: direction === "credit" ? "sale" : "purchase",
        direction,
        amount,
        currencyCode: "usd",
        fundsStatus: "available",
        orderId: null,
        paymentId: null,
        payoutId: null,
        description: null,
        postedAt: when,
        ...more,
      }),
    held: (holdId: string, amount: string, more: JsonObject = {}) =>
      event("spend-hold-placed", { holdId, paymentId: "pmt_1", amount, placedAt: when, expiresAt: null, ...more }),
    /** What becomes of a refund to the card, which is named after its funding. */
    refund: (kind: string, fundingId: string, amount: string, more: JsonObject = {}) =>
      event(`prepaid-refund-${kind}.v1`, {
        reservationId: `prr_${fundingId}_wfr_1`,
        fundingId,
        refundId: "wfr_1",
        amount,
        ...more,
      }),
    lost: (fundingId: string, disputeAmount: string, more: JsonObject = {}) =>
      event("prepaid-dispute-lost-recorded.v1", {
        disputeId: "dp_1",
        fundingId,
        disputeAmount,
        disputeFeeAmount: "15.00",
        currencyCode: "usd",
        recordedAt: when,
        ...more,
      }),
  };
}

const told = (events: readonly WalletEvent[]) => events.map(([eventType, payload]) => ({ eventType, payload }));
const by = (account: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 9), forAccountId: account },
  }) as unknown as EventStoreContext;

/** What an append to a wallet's stream takes, for whoever has a transaction of their own. */
export const appended = (account: string, events: readonly WalletEvent[], after: number) => ({
  streamId: `settlement.wallet-${account}`,
  expectedVersion: after || ("no_stream" as const),
  context: by(account),
  events: told(events),
});

/** Stores more events of one wallet on both sides, after as many as it has. */
export async function tellWallet(bench: Bench, account: string, events: readonly WalletEvent[], after = 0) {
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: bench.databases.on(side as Side, "settlement") });
    for (let from = 0; from < events.length; from += 200)
      await store.appendToStream(appended(account, events.slice(from, from + 200), after + from));
  }
}
