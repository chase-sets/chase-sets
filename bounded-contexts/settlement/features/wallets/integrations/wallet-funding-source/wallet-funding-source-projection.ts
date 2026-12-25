import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { normalizeCurrencyCode } from "../../../../support/runtime-support/common";
import type { WalletServices } from "../../api/runtime";

/** The wallet writes this reaction drives. A port so it can be tested with a fake. */
export type WalletFundingSourcePort = Pick<
  WalletServices,
  "creditPrepaidFunding" | "commitPrepaidRefund" | "recordPrepaidDisputeLost"
>;

function eventContext(event: {
  tenantId: EventStoreContext["tenantId"];
  audit: EventStoreContext["audit"];
  trace: EventStoreContext["trace"];
}): EventStoreContext {
  return { tenantId: event.tenantId, audit: event.audit, trace: event.trace };
}

/**
 * Turns Payments' Wallet Funding facts into the account's Prepaid Balance. It writes no read-model
 * table of its own: every effect is a wallet command, and each is decided once per funding, refund
 * or dispute, so a redelivered or replayed fact changes nothing.
 *
 * - captured: credits the requested amount as that funding's lot. The card fee is not credited.
 * - refunded: commits the refund's reservation through the same command the refund authority uses.
 *   A fact that matches no exact open reservation is recorded on the wallet as an exception and
 *   debits nothing; the fact is not rejected, so later facts of that funding still apply.
 * - dispute lost: records the disputed amount and the processor's dispute fee to be taken back.
 *   An opened or won dispute moves no money.
 */
export function buildSettlementWalletFundingSourceHandlers(wallets: WalletFundingSourcePort): ProjectorHandlerMap {
  return {
    "payments.wallet-funding-captured": async (event) => {
      const data = event.data as ChaseSetsEventPayloads["payments.wallet-funding-captured"];
      await wallets.creditPrepaidFunding(
        {
          accountId: data.accountId,
          fundingId: data.fundingId,
          requestedAmount: data.requestedAmount,
          feeAmount: data.feeAmount,
          grossAmount: data.grossAmount,
          currencyCode: normalizeCurrencyCode(data.currencyCode),
          capturedAt: data.occurredAt,
        },
        eventContext(event),
      );
    },
    "payments.wallet-funding-refunded": async (event) => {
      const data = event.data as ChaseSetsEventPayloads["payments.wallet-funding-refunded"];
      await wallets.commitPrepaidRefund(
        {
          accountId: data.accountId,
          reservationId: data.reservationId,
          fundingId: data.fundingId,
          refundId: data.refundId,
          amount: data.refundAmount,
          // Passed as written: a currency the wallet does not hold is recorded as a mismatch.
          currencyCode: data.currencyCode,
          factId: data.factId,
          committedAt: data.occurredAt,
        },
        eventContext(event),
      );
    },
    "payments.wallet-funding-dispute-recorded": async (event) => {
      const data = event.data as ChaseSetsEventPayloads["payments.wallet-funding-dispute-recorded"];
      if (data.lifecycle !== "lost") return;
      await wallets.recordPrepaidDisputeLost(
        {
          accountId: data.accountId,
          disputeId: data.disputeId,
          fundingId: data.fundingId,
          disputeAmount: data.disputeAmount,
          disputeFeeAmount: data.disputeFeeAmount,
          currencyCode: normalizeCurrencyCode(data.currencyCode),
          recordedAt: data.occurredAt,
        },
        eventContext(event),
      );
    },
  };
}
