import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { SettlementDomainError } from "../../../support/runtime-support/common";
import { createSettlementWalletWriter } from "./balance-credit-hold-port";
import type { OutsidePrepaidRefundSettlementResult, WalletServices } from "./runtime";

type PrepaidRefundIdentity = Readonly<{
  accountId: string;
  fundingId: string;
  refundId: string;
  currencyCode: "usd";
  amount: string;
}>;

type PrepaidRefundReservation = PrepaidRefundIdentity & Readonly<{ reservationId: string }>;

/**
 * The authority Payments asks before, and tells after, it refunds added funds to a card. Settlement
 * is the only writer of the wallet stream, and every answer here is a decision of that stream:
 *
 * - `reserve` sets the exact amount aside in the named lot, in the same commit boundary that grants
 *   spend holds, or refuses. It never answers from the read model.
 * - `commit` turns the reservation of a refund the processor paid into its one debit. It throws when
 *   no exact open reservation matches; the mismatch is then recorded on the wallet and nothing is
 *   debited, so the caller keeps the refund open for an operator instead of treating it as settled.
 * - `release` ends the reservation of a refund that did not happen: one the processor made and then
 *   failed or cancelled before it was paid, or one it refused to make and that its complete list of
 *   the payment's refunds does not hold. It never undoes a commit.
 * - `credit` returns the money of a committed refund the processor then failed or cancelled, once.
 *   It throws when no exact committed reservation of that processor refund matches; the mismatch is
 *   then recorded on the wallet and nothing is credited.
 * - `settleOutside` takes refunds Payments did not make off the lot and releases the refused refund
 *   they kept on hold, together and once. See `settleOutsidePrepaidRefunds` for what it refuses.
 *
 * The shape matches Payments' `prepaidRefundAuthority` host port; the composition root binds it.
 */
export type SettlementPrepaidRefundAuthority = Readonly<{
  reserve(
    identity: PrepaidRefundIdentity,
  ): Promise<
    | Readonly<{ outcome: "reserved"; reservation: PrepaidRefundReservation }>
    | Readonly<{ outcome: "refused"; reason: "insufficient-unspent" | "unavailable" | "identity-conflict" }>
  >;
  commit(
    success: PrepaidRefundReservation &
      Readonly<{ processorRefundReference: string; processorPaymentReference: string; factId: string }>,
  ): Promise<Readonly<{ outcome: "committed" }>>;
  release(
    nonExecution: PrepaidRefundReservation &
      (
        | Readonly<{
            evidence: "refund-failed";
            processorRefundReference: string;
            processorStatus: "failed" | "cancelled";
            evidenceId: string;
          }>
        | Readonly<{
            evidence: "create-rejected";
            providerRequestId: string;
            rejectionCode: string;
            absenceEvidenceId: string;
          }>
      ),
  ): Promise<Readonly<{ outcome: "released" }>>;
  credit(
    failure: PrepaidRefundReservation &
      Readonly<{
        processorRefundReference: string;
        processorPaymentReference: string;
        failureReason: string | null;
        failureBalanceTransactionReference: string | null;
        factId: string;
      }>,
  ): Promise<Readonly<{ outcome: "credited" }>>;
  settleOutside(
    settlement: PrepaidRefundReservation &
      Readonly<{
        providerRequestId: string;
        rejectionCode: string;
        absenceEvidenceId: string;
        outsideRefunds: readonly Readonly<{ processorRefundReference: string; amount: string }>[];
        unrelatedAdjustmentIds: readonly string[];
        confirmOnly: boolean;
      }>,
  ): Promise<OutsidePrepaidRefundSettlementResult>;
}>;

/** Payments calls this port for an account's own refund, outside any request of Settlement's. */
function refundContext(accountId: string): EventStoreContext {
  return {
    tenantId: "tnt_identity" as never,
    audit: { performedByUserId: "usr_identity_system" as never, forAccountId: accountId as never },
  };
}

export function createPrepaidRefundAuthority(
  wallets: Pick<
    WalletServices,
    | "reservePrepaidRefund"
    | "commitPrepaidRefund"
    | "releasePrepaidRefund"
    | "creditPrepaidRefundFailure"
    | "settleOutsidePrepaidRefunds"
  >,
): SettlementPrepaidRefundAuthority {
  return {
    async reserve(identity) {
      const result = await wallets.reservePrepaidRefund(
        {
          accountId: identity.accountId as AccountId,
          fundingId: identity.fundingId,
          refundId: identity.refundId,
          amount: identity.amount,
          currencyCode: identity.currencyCode,
        },
        refundContext(identity.accountId),
      );
      if (result.outcome === "refused") return result;
      return {
        outcome: "reserved",
        reservation: {
          accountId: identity.accountId,
          fundingId: identity.fundingId,
          refundId: identity.refundId,
          currencyCode: identity.currencyCode,
          amount: identity.amount,
          reservationId: result.reservationId,
        },
      };
    },
    async commit(success) {
      const result = await wallets.commitPrepaidRefund(
        {
          accountId: success.accountId as AccountId,
          reservationId: success.reservationId,
          fundingId: success.fundingId,
          refundId: success.refundId,
          amount: success.amount,
          currencyCode: success.currencyCode,
          factId: success.factId,
          processorRefundReference: success.processorRefundReference,
        },
        refundContext(success.accountId),
      );
      if (result.outcome !== "committed") {
        throw new SettlementDomainError(`prepaid_refund_commit_exception:${result.reason}`);
      }
      return { outcome: "committed" };
    },
    async release(nonExecution) {
      const reservation = {
        accountId: nonExecution.accountId as AccountId,
        reservationId: nonExecution.reservationId,
        fundingId: nonExecution.fundingId,
        refundId: nonExecution.refundId,
        amount: nonExecution.amount,
      };
      await wallets.releasePrepaidRefund(
        nonExecution.evidence === "create-rejected"
          ? {
              ...reservation,
              evidence: "create-rejected",
              providerRequestId: nonExecution.providerRequestId,
              rejectionCode: nonExecution.rejectionCode,
              absenceEvidenceId: nonExecution.absenceEvidenceId,
            }
          : {
              ...reservation,
              processorStatus: nonExecution.processorStatus,
              evidenceId: nonExecution.evidenceId,
            },
        refundContext(nonExecution.accountId),
      );
      return { outcome: "released" };
    },
    async credit(failure) {
      const result = await wallets.creditPrepaidRefundFailure(
        {
          accountId: failure.accountId as AccountId,
          reservationId: failure.reservationId,
          fundingId: failure.fundingId,
          refundId: failure.refundId,
          amount: failure.amount,
          currencyCode: failure.currencyCode,
          processorRefundReference: failure.processorRefundReference,
          failureReason: failure.failureReason,
          failureBalanceTransactionReference: failure.failureBalanceTransactionReference,
          factId: failure.factId,
        },
        refundContext(failure.accountId),
      );
      if (result.outcome !== "credited") {
        throw new SettlementDomainError(`prepaid_refund_credit_exception:${result.reason}`);
      }
      return { outcome: "credited" };
    },
    settleOutside: (settlement) =>
      wallets.settleOutsidePrepaidRefunds(
        {
          accountId: settlement.accountId as AccountId,
          fundingId: settlement.fundingId,
          currencyCode: settlement.currencyCode,
          held: {
            reservationId: settlement.reservationId,
            refundId: settlement.refundId,
            amount: settlement.amount,
            providerRequestId: settlement.providerRequestId,
            rejectionCode: settlement.rejectionCode,
            absenceEvidenceId: settlement.absenceEvidenceId,
          },
          outsideRefunds: settlement.outsideRefunds,
          unrelatedAdjustmentIds: settlement.unrelatedAdjustmentIds,
          confirmOnly: settlement.confirmOnly,
        },
        refundContext(settlement.accountId),
      ),
  };
}

/** The prepaid refund authority over Settlement's own wallet streams. */
export function createSettlementPrepaidRefundAuthority(pool: PgTransactionalPool): SettlementPrepaidRefundAuthority {
  return createPrepaidRefundAuthority(createSettlementWalletWriter(pool));
}
