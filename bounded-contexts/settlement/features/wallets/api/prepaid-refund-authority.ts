import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { SettlementDomainError } from "../../../support/runtime-support/common";
import { createSettlementWalletWriter } from "./balance-credit-hold-port";
import type { WalletServices } from "./runtime";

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
 * - `release` ends the reservation of a refund that did not happen. It never undoes a commit.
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
      Readonly<{ processorRefundReference: string; processorStatus: "failed" | "cancelled"; evidenceId: string }>,
  ): Promise<Readonly<{ outcome: "released" }>>;
}>;

/** Payments calls this port for an account's own refund, outside any request of Settlement's. */
function refundContext(accountId: string): EventStoreContext {
  return {
    tenantId: "tnt_identity" as never,
    audit: { performedByUserId: "usr_identity_system" as never, forAccountId: accountId as never },
  };
}

export function createPrepaidRefundAuthority(
  wallets: Pick<WalletServices, "reservePrepaidRefund" | "commitPrepaidRefund" | "releasePrepaidRefund">,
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
        },
        refundContext(success.accountId),
      );
      if (result.outcome !== "committed") {
        throw new SettlementDomainError(`prepaid_refund_commit_exception:${result.reason}`);
      }
      return { outcome: "committed" };
    },
    async release(nonExecution) {
      await wallets.releasePrepaidRefund(
        {
          accountId: nonExecution.accountId as AccountId,
          reservationId: nonExecution.reservationId,
          fundingId: nonExecution.fundingId,
          refundId: nonExecution.refundId,
          amount: nonExecution.amount,
          processorStatus: nonExecution.processorStatus,
          evidenceId: nonExecution.evidenceId,
        },
        refundContext(nonExecution.accountId),
      );
      return { outcome: "released" };
    },
  };
}

/** The prepaid refund authority over Settlement's own wallet streams. */
export function createSettlementPrepaidRefundAuthority(pool: PgTransactionalPool): SettlementPrepaidRefundAuthority {
  return createPrepaidRefundAuthority(createSettlementWalletWriter(pool));
}
