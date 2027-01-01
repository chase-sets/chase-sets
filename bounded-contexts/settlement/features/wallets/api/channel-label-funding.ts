import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import type { AccountId, LedgerEntryId } from "@chase-sets/primitives/typed-ids";
import { normalizeCurrencyCode } from "../../../support/runtime-support/common";
import type { WalletState } from "../domain/domain";
import type { PrepaidSpendWaitPort } from "./prepaid-spend-wait";
import { createWalletRuntime, type WalletServices } from "./runtime";

/**
 * One label purchase, as Fulfillment names it. Every hold and charge is keyed by its operation, which
 * buys one shipment and so at most one label.
 */
type LabelPurchase = Readonly<{
  context: EventStoreContext;
  sellerAccountId: string;
  operationId: string;
  orderReferences: readonly string[];
  amountCents: number;
  currency: string;
}>;

/**
 * How long a purchase keeps its hold. A purchase finishes within its request; this only returns the
 * money when one was abandoned. A label bought after its hold expired is still charged, and so is
 * one bought in time whose charge was only made after the hold expired.
 */
const LABEL_HOLD_TTL_MS = 24 * 60 * 60 * 1000;
/** A hold with less time left than this could be returned while its label is bought, so it is replaced. */
const LABEL_HOLD_MIN_LEFT_MS = 60 * 60 * 1000;

const holdId = (purchase: LabelPurchase) => `hold_channel_label_${purchase.operationId}`;
const entryId = (purchase: Pick<LabelPurchase, "operationId">) =>
  `led_channel_label_${purchase.operationId}` as LedgerEntryId;
const refundId = (purchase: Pick<LabelPurchase, "operationId">) =>
  `led_channel_label_refund_${purchase.operationId}` as LedgerEntryId;

/** A purchase's holds, oldest first. It has more than one only when an earlier one expired. */
const holdsOf = (state: WalletState, purchase: LabelPurchase) =>
  state.spendHolds.filter((hold) => hold.holdId === holdId(purchase) || hold.holdId.startsWith(`${holdId(purchase)}_`));
const activeHoldOf = (state: WalletState, purchase: LabelPurchase) =>
  holdsOf(state, purchase).find((hold) => hold.status === "active");

/**
 * Pays for a seller's channel labels from their wallet: money they added by card first, then their
 * available balance. The full price is held before a label is bought, never part of it, and becomes
 * the charge in the same commit that ends the hold.
 */
export function createChannelLabelFunding(
  wallets: Pick<
    WalletServices,
    | "loadWalletState"
    | "getSpendableBalance"
    | "reserveSpendHold"
    | "chargeSpendHold"
    | "releaseSpendHold"
    | "postEntry"
  >,
  now: () => Date = () => new Date(),
) {
  return {
    async source(sellerAccountId: string) {
      const spendable = await wallets.getSpendableBalance(sellerAccountId as AccountId, now().toISOString());
      return {
        kind: "wallet" as const,
        availableCents: Number(moneyToCents(spendable.spendableAmount)),
        currency: spendable.currencyCode.toUpperCase(),
      };
    },
    /**
     * Holds the full price. A hold that expired, or is about to, is replaced by a new one, so a
     * purchase is only ever made on money that stays held while it is made. One whose money was
     * returned or charged is never funded again.
     */
    async reserve(purchase: LabelPurchase): Promise<"held" | "insufficient" | "unavailable"> {
      const placedAt = now();
      const accountId = purchase.sellerAccountId as AccountId;
      let state = await wallets.loadWalletState(accountId);
      const ending = activeHoldOf(state, purchase);
      if (ending?.expiresAt && Date.parse(ending.expiresAt) < placedAt.getTime() + LABEL_HOLD_MIN_LEFT_MS) {
        await wallets.releaseSpendHold(
          { accountId, holdId: ending.holdId, reason: "expired", releasedAt: placedAt.toISOString() },
          purchase.context,
        );
        state = await wallets.loadWalletState(accountId);
      }
      const holds = holdsOf(state, purchase);
      const active = activeHoldOf(state, purchase);
      const charged = state.entries.some((entry) => entry.ledgerEntryId === entryId(purchase));
      if (charged || (!active && holds.some((hold) => hold.releaseReason !== "expired"))) return "unavailable";
      const nextId = holds.length ? `${holdId(purchase)}_${holds.length}` : holdId(purchase);
      const held = await wallets.reserveSpendHold(
        {
          accountId: purchase.sellerAccountId as AccountId,
          holdId: active?.holdId ?? nextId,
          amount: centsToMoneyAmount(purchase.amountCents),
          currencyCode: normalizeCurrencyCode(purchase.currency),
          placedAt: placedAt.toISOString(),
          expiresAt: new Date(placedAt.getTime() + LABEL_HOLD_TTL_MS).toISOString(),
        },
        purchase.context,
      );
      return held === "closed" ? "unavailable" : held;
    },
    /**
     * Charges a bought label, once. It answers `unheld` when the charge had no hold to end with it:
     * the hold expired and its money went back first, so the charge came out of whatever the wallet
     * had then, below zero if need be. Asking again answers the same, so a request that failed
     * between the charge and its answer does not lose it.
     */
    async settle(
      purchase: LabelPurchase,
      label: Readonly<{
        providerMode: "test" | "production";
        postageAmountCents?: number | null;
        postageCurrency?: string | null;
      }>,
    ): Promise<void | "unheld"> {
      // A test label costs nothing, even one finished after the shop began buying real labels.
      if (label.providerMode === "test") return this.release(purchase);
      const state = await wallets.loadWalletState(purchase.sellerAccountId as AccountId);
      const active = activeHoldOf(state, purchase);
      // A hold the charge ended carries the charge's reason; one that expired first does not.
      const endedByCharge = holdsOf(state, purchase).some((hold) => hold.releaseReason === "channel-label-purchased");
      await wallets.chargeSpendHold(
        {
          accountId: purchase.sellerAccountId as AccountId,
          holdId: active?.holdId ?? holdId(purchase),
          ledgerEntryId: entryId(purchase),
          amount: centsToMoneyAmount(label.postageAmountCents ?? purchase.amountCents),
          currencyCode: normalizeCurrencyCode(label.postageCurrency ?? purchase.currency),
          reason: "channel-label-purchased",
          description: ledgerDescription("Shipping label", purchase.orderReferences),
          chargedAt: now().toISOString(),
        },
        purchase.context,
      );
      if (!active && !endedByCharge) return "unheld";
    },
    async release(purchase: LabelPurchase) {
      // Most purchases that close never held anything, and the seller may not have a wallet yet.
      const active = activeHoldOf(await wallets.loadWalletState(purchase.sellerAccountId as AccountId), purchase);
      if (!active) return;
      await wallets.releaseSpendHold(
        {
          accountId: purchase.sellerAccountId as AccountId,
          holdId: active.holdId,
          reason: "label-purchase-failed",
          releasedAt: now().toISOString(),
        },
        purchase.context,
      );
    },
    /**
     * Returns exactly what a label was charged, once, after the carrier refunded it. A label that was
     * never charged returns nothing.
     */
    async refund(purchase: Omit<LabelPurchase, "amountCents" | "currency">) {
      const accountId = purchase.sellerAccountId as AccountId;
      const refunded = (state: WalletState) =>
        state.entries.some((entry) => entry.ledgerEntryId === refundId(purchase));
      const state = await wallets.loadWalletState(accountId);
      const charge = state.entries.find((entry) => entry.ledgerEntryId === entryId(purchase));
      if (!charge || refunded(state)) return;
      try {
        await wallets.postEntry(
          {
            accountId,
            ledgerEntryId: refundId(purchase),
            kind: "platform-purchase",
            direction: "credit",
            amount: charge.amount,
            currencyCode: charge.currencyCode,
            fundsStatus: "available",
            description: ledgerDescription("Refunded shipping label", purchase.orderReferences),
            postedAt: now().toISOString(),
            // What the label took from added funds goes back to added funds, not to earnings.
            refundOfLedgerEntryId: charge.ledgerEntryId,
          },
          purchase.context,
        );
      } catch (error) {
        // Another request may have recorded the same refund a moment ago.
        if (!refunded(await wallets.loadWalletState(accountId))) throw error;
      }
    },
  };
}

/** What the seller reads beside this entry in their wallet. */
function ledgerDescription(what: string, orderReferences: readonly string[]): string {
  return `${what} for order ${orderReferences.join(", ")}`;
}

/** The seller-wallet funding Fulfillment buys channel labels with, over Settlement's own wallet streams. */
export function createSettlementChannelLabelFunding(
  pool: PgTransactionalPool,
  prepaidSpendWait: PrepaidSpendWaitPort | undefined,
) {
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "settlement" }),
  });
  return createChannelLabelFunding(
    createWalletRuntime({
      eventStore,
      checkpointStore: createPostgresProjectionStore({ db: pool }),
      db: pool,
      prepaidSpendWait,
    }),
  );
}
