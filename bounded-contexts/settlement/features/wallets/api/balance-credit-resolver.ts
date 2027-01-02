import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId, PaymentId } from "@chase-sets/primitives/typed-ids";
import {
  addMoney,
  compareMoney,
  normalizeCurrencyCode,
  normalizeMoneyAmount,
  normalizeSignedMoneyAmount,
  subtractMoney,
  type CurrencyCode,
} from "../../../support/runtime-support/common";
import {
  getAccountActiveSpendHoldAmount,
  getAccountActiveSpendHoldTotalAmount,
  getWallet,
} from "../read-model/queries";
import { balanceCreditHoldId, spendHoldExpiresAt, type WalletSpendHoldReleaseReason } from "../domain/domain";
import type { WalletServices } from "./runtime";

export { balanceCreditHoldId } from "../domain/domain";

export type SettlementBalanceCreditResolution = Readonly<{
  requestedAmount: string;
  appliedAmount: string;
  remainingExternalAmount: string;
  /** Set when a positive balance would otherwise have applied but was withheld -- see `blockedReason` docs below. */
  blockedReason: "wallet-terms-not-accepted" | null;
}>;

/**
 * The write side of the wallet the resolver reserves against. Injected (rather
 * than imported as a full runtime) so Settlement remains the only writer of its
 * own wallet streams while Payments only ever sees the cross-context resolver
 * port. Absent in read-only/preview wirings, in which case no reservation is
 * placed and behavior matches the pre-hold path.
 */
export type WalletSpendHoldPort = Pick<
  WalletServices,
  "placeSpendHold" | "releaseSpendHold" | "retireSpendHold" | "setSpendHoldExpiry"
>;

type PaymentSpendHold = Readonly<{ paymentId: PaymentId; buyerAccountId: AccountId }>;

export type SettlementBalanceCreditResolver = Readonly<{
  resolveBalanceCredit(
    input: Readonly<{
      buyerAccountId: AccountId;
      buyerUserId: string | null | undefined;
      currencyCode: CurrencyCode | string;
      requestedAmount: string;
      orderTotalAmount: string;
    }>,
  ): Promise<SettlementBalanceCreditResolution>;
  /**
   * Reserves the applied wallet credit for a payment at creation time. Returns
   * the amount actually held, which may be less than requested under concurrent
   * checkout contention (or "0.00" when a rival reserved it all). A no-op
   * returning the requested amount when no wallet write port is wired.
   */
  placeSpendHold(
    input: Readonly<{
      paymentId: PaymentId;
      buyerAccountId: AccountId;
      currencyCode: CurrencyCode | string;
      requestedAmount: string;
      expiresAt?: null;
    }>,
    context: EventStoreContext,
  ): Promise<{ heldAmount: string }>;
  /** Releases a payment's spend hold (payment failed/cancelled or a rejected concurrent checkout). Idempotent no-op when unwired or absent. */
  releaseSpendHold(
    input: Readonly<{
      paymentId: PaymentId;
      buyerAccountId: AccountId;
      reason: WalletSpendHoldReleaseReason;
    }>,
    context: EventStoreContext,
  ): Promise<void>;
  retireSpendHold(
    input: PaymentSpendHold & Readonly<{ reason: "payment-cancelled" }>,
    context: EventStoreContext,
  ): Promise<Awaited<ReturnType<WalletSpendHoldPort["retireSpendHold"]>> | "unwired">;
  setSpendHoldExpiry(input: PaymentSpendHold, context: EventStoreContext): Promise<void>;
  hasCapturedSpendHold(input: PaymentSpendHold): Promise<boolean>;
  hasReleasedSpendHold(input: PaymentSpendHold, reason: WalletSpendHoldReleaseReason): Promise<boolean>;
}>;

/**
 * The buyer-facing side of wallet-adjustment-enabled marketplace access:
 * spending a wallet balance built up (in part) from wallet adjustments as
 * checkout credit. Resolved cross-context, not imported, so Settlement stays
 * the only reader of its own wallet storage -- see
 * `bounded-contexts/settlement/context.json` `hostPorts` and
 * `deployables/platform-api/src/app.ts` for how this is wired from Identity.
 */
export type TermsAcceptanceResolver = Readonly<{
  resolveTermsAcceptanceStatus(
    subject: Readonly<{ userId: string; accountId: AccountId }>,
  ): Promise<Readonly<{ accepted: boolean; requiredVersion: string }>>;
}>;

export type SettlementBalanceCreditResolverDeps = Readonly<{
  /**
   * Absent or unresolved counts as NOT accepted -- fail closed. A buyer can
   * never draw down wallet balance as checkout credit unless a wired
   * resolver affirmatively proves they hold the active Terms of Service
   * version. This is deliberate defense-in-depth: it holds even if a caller
   * forgets to surface the resulting `blockedReason` in its own UI.
   */
  termsAcceptanceResolver?: TermsAcceptanceResolver;
  /**
   * The wallet write port used to place/release buyer-spend holds. When wired,
   * the resolver authoritatively reserves applied credit at payment creation so
   * concurrent checkouts cannot double-spend it. When absent, no reservation is
   * placed (read-only / preview wirings).
   */
  walletSpendHolds?: WalletSpendHoldPort;
  /**
   * Reads the wallet's own state. When wired, a wallet that holds Prepaid Balance is quoted from it,
   * because only the wallet stream knows which prepaid money a refund reservation or a lost dispute
   * has closed to spending, and which of it still waits. A wallet without prepaid money is still
   * quoted from the read model.
   */
  getSpendableBalance?: WalletServices["getSpendableBalance"];
}>;

function minMoney(...values: readonly string[]) {
  return values.reduce((minimum, value) => (compareMoney(value, minimum) < 0 ? value : minimum));
}

function maxMoney(...values: readonly string[]) {
  return values.reduce((maximum, value) => (compareMoney(value, maximum) > 0 ? value : maximum));
}

export function createSettlementBalanceCreditResolver(
  db: PgQueryable,
  deps: SettlementBalanceCreditResolverDeps = {},
): SettlementBalanceCreditResolver {
  async function hasReleasedSpendHold(input: PaymentSpendHold, reason: WalletSpendHoldReleaseReason) {
    const result = await db.query(
      `SELECT hold_id FROM settlement_wallet_spend_holds
       WHERE hold_id = $1 AND account_id = $2 AND payment_id = $3
         AND status = 'released' AND release_reason = $4`,
      [balanceCreditHoldId(input.paymentId), input.buyerAccountId, input.paymentId, reason],
    );
    return result.rows.length === 1;
  }
  return {
    async resolveBalanceCredit(input) {
      normalizeCurrencyCode(String(input.currencyCode));
      const requestedAmount = normalizeMoneyAmount(input.requestedAmount, {
        fieldName: "Balance credit amount",
        allowZero: true,
      });
      const orderTotalAmount = normalizeMoneyAmount(input.orderTotalAmount, {
        fieldName: "Order total",
        allowZero: true,
      });
      // A purchase that asks for no wallet balance depends on nothing the wallet says.
      if (compareMoney(requestedAmount, "0.00") === 0) {
        return {
          requestedAmount,
          appliedAmount: "0.00",
          remainingExternalAmount: orderTotalAmount,
          blockedReason: null,
        };
      }
      const [wallet, activeHoldAmount] = await Promise.all([
        getWallet(db, input.buyerAccountId),
        getAccountActiveSpendHoldAmount(db, input.buyerAccountId),
      ]);
      // Spendable availability nets out balance already reserved by other
      // in-flight checkouts, so a preview/quote never offers held funds a second
      // time. The authoritative cap still lives in the wallet aggregate at
      // `placeSpendHold`; this read-model subtraction keeps quotes accurate and
      // avoids a re-quote loop once a rival's hold has projected.
      const prepaidBalanceAmount = wallet.prepaid_balance_amount ?? "0.00";
      let spendableAmount = maxMoney(
        "0.00",
        subtractMoney(
          // A refund or dispute can leave this below zero, which spends as nothing.
          normalizeSignedMoneyAmount(wallet.available_balance_amount, "Available balance"),
          normalizeMoneyAmount(activeHoldAmount, { fieldName: "Held balance", allowZero: true }),
        ),
      );
      // Money added by card is spent before available balance. The quote for a wallet that holds any
      // comes from the same calculation the hold itself is decided with.
      if (compareMoney(prepaidBalanceAmount, "0.00") > 0) {
        spendableAmount = deps.getSpendableBalance
          ? (await deps.getSpendableBalance(input.buyerAccountId)).spendableAmount
          : maxMoney(
              "0.00",
              subtractMoney(
                addMoney(prepaidBalanceAmount, wallet.available_balance_amount),
                await getAccountActiveSpendHoldTotalAmount(db, input.buyerAccountId),
              ),
            );
      }
      const eligibleAmount = minMoney(requestedAmount, spendableAmount, orderTotalAmount);

      if (compareMoney(eligibleAmount, "0.00") <= 0) {
        return {
          requestedAmount,
          appliedAmount: "0.00",
          remainingExternalAmount: subtractMoney(orderTotalAmount, "0.00"),
          blockedReason: null,
        };
      }

      const termsStatus = input.buyerUserId
        ? await deps.termsAcceptanceResolver?.resolveTermsAcceptanceStatus({
            userId: input.buyerUserId,
            accountId: input.buyerAccountId,
          })
        : undefined;
      if (!termsStatus?.accepted) {
        return {
          requestedAmount,
          appliedAmount: "0.00",
          remainingExternalAmount: orderTotalAmount,
          blockedReason: "wallet-terms-not-accepted",
        };
      }

      return {
        requestedAmount,
        appliedAmount: eligibleAmount,
        remainingExternalAmount: subtractMoney(orderTotalAmount, eligibleAmount),
        blockedReason: null,
      };
    },
    async placeSpendHold(input, context) {
      const requestedAmount = normalizeMoneyAmount(input.requestedAmount, {
        fieldName: "Balance credit amount",
        allowZero: true,
      });
      // No write port wired: preserve the pre-hold behavior (apply what was
      // resolved). Production always wires the port, closing the race.
      if (!deps.walletSpendHolds || compareMoney(requestedAmount, "0.00") <= 0) {
        return { heldAmount: requestedAmount };
      }
      const placedAt = new Date().toISOString();
      const result = await deps.walletSpendHolds.placeSpendHold(
        {
          accountId: input.buyerAccountId,
          holdId: balanceCreditHoldId(input.paymentId),
          paymentId: input.paymentId,
          amount: requestedAmount,
          currencyCode: normalizeCurrencyCode(String(input.currencyCode)),
          placedAt,
          expiresAt: input.expiresAt === null ? null : spendHoldExpiresAt(placedAt),
        },
        context,
      );
      return { heldAmount: result.heldAmount };
    },
    async releaseSpendHold(input, context) {
      if (!deps.walletSpendHolds) {
        return;
      }
      await deps.walletSpendHolds.releaseSpendHold(
        {
          accountId: input.buyerAccountId,
          holdId: balanceCreditHoldId(input.paymentId),
          reason: input.reason,
        },
        context,
      );
    },
    async retireSpendHold(input, context) {
      if (!deps.walletSpendHolds) return "unwired";
      return deps.walletSpendHolds.retireSpendHold(
        {
          accountId: input.buyerAccountId,
          holdId: balanceCreditHoldId(input.paymentId),
          paymentId: input.paymentId,
          reason: input.reason,
        },
        context,
      );
    },
    async setSpendHoldExpiry(input, context) {
      await deps.walletSpendHolds?.setSpendHoldExpiry(
        { accountId: input.buyerAccountId, holdId: balanceCreditHoldId(input.paymentId) },
        context,
      );
    },
    hasCapturedSpendHold: (input) => hasReleasedSpendHold(input, "payment-captured"),
    hasReleasedSpendHold,
  };
}
