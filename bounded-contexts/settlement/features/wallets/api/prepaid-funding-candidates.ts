import { compareMoney } from "../../../support/runtime-support/common";
import type { WalletPrepaidRefundReservationStatus } from "../domain/prepaid";
import type { WalletPrepaidBalanceDetail } from "./runtime";

export const PREPAID_FUNDING_CANDIDATES_PAGE_SIZE = 100;

/**
 * An account's funded lots together with the version of the wallet stream they were read at.
 * `refundableTotalAmount` is what refunds of all of them could ask for together.
 */
export type WalletPrepaidFundingLots = Readonly<{
  revision: number;
  detail: WalletPrepaidBalanceDetail;
  refundableTotalAmount: string;
}>;

export type SettlementPrepaidFundingCandidate = Readonly<{
  funding_id: string;
  currency_code: string;
  captured_at: string;
  requested_amount: string;
  fee_amount: string;
  gross_amount: string;
  spent_amount: string;
  refunded_amount: string;
  clawed_back_amount: string;
  remaining_amount: string;
  /** Left in the lot and set aside by nothing: what a refund could still ask for. */
  unreserved_amount: string;
  /** Whether a refund could reserve anything from this lot now. */
  refundable: boolean;
  refundable_amount: string;
  refunds: readonly Readonly<{
    reservation_id: string;
    refund_id: string;
    amount: string;
    status: WalletPrepaidRefundReservationStatus;
    reserved_at: string;
    settled_at: string | null;
  }>[];
}>;

export type SettlementPrepaidFundingCandidates = Readonly<{
  /** The wallet version every page of one read must share. */
  revision: number;
  /** Every lot the wallet holds, whatever is left in it. */
  total_lot_count: number;
  /**
   * What refunds of every lot could ask for together, the same on every page of one read. It is less
   * than the lots' own refundable amounts added up when the account owes money: each lot is limited
   * by the debt alone, and all of them together only once.
   */
  refundable_total_amount: string;
  items: readonly SettlementPrepaidFundingCandidate[];
  /** The last funding ID of this page, or null on the last page. */
  next_cursor: string | null;
}>;

export type PrepaidFundingCandidatesRequest = Readonly<{
  limit: number;
  /** Continues after this funding ID, at the revision the first page answered. */
  after?: Readonly<{ fundingId: string; revision: number }>;
}>;

export type PrepaidFundingCandidatesResult =
  | Readonly<{ outcome: "page"; page: SettlementPrepaidFundingCandidates }>
  | Readonly<{ outcome: "changed"; revision: number }>
  | Readonly<{ outcome: "unknown-cursor" }>;

function candidates(detail: WalletPrepaidBalanceDetail): SettlementPrepaidFundingCandidate[] {
  return detail.lots
    .map((lot) => ({
      funding_id: lot.fundingId,
      // A lot exists only on an opened wallet, which always has its currency.
      currency_code: detail.currencyCode!,
      captured_at: lot.capturedAt,
      requested_amount: lot.requestedAmount,
      fee_amount: lot.feeAmount,
      gross_amount: lot.grossAmount,
      spent_amount: lot.spentAmount,
      refunded_amount: lot.refundedAmount,
      clawed_back_amount: lot.clawedBackAmount,
      remaining_amount: lot.remainingAmount,
      unreserved_amount: lot.spendableAmount,
      refundable: compareMoney(lot.refundableAmount, "0.00") > 0,
      refundable_amount: lot.refundableAmount,
      refunds: detail.refundReservations
        .filter((reservation) => reservation.fundingId === lot.fundingId)
        .map((reservation) => ({
          reservation_id: reservation.reservationId,
          refund_id: reservation.refundId,
          amount: reservation.amount,
          status: reservation.status,
          reserved_at: reservation.reservedAt,
          settled_at: reservation.settledAt,
        })),
    }))
    .sort((left, right) => (left.funding_id < right.funding_id ? -1 : left.funding_id > right.funding_id ? 1 : 0));
}

/**
 * One page of an account's funded lots in funding ID order. No lot is left out for being spent,
 * refunded, disputed or otherwise unable to be refunded, so a reader that follows the cursor to its
 * end and counts `total_lot_count` lots knows it saw them all. A wallet that changed after the first
 * page answers `changed`: the reader starts again instead of mixing two versions.
 */
export function pagePrepaidFundingCandidates(
  { revision, detail, refundableTotalAmount }: WalletPrepaidFundingLots,
  request: PrepaidFundingCandidatesRequest,
): PrepaidFundingCandidatesResult {
  const { after } = request;
  if (after && after.revision !== revision) return { outcome: "changed", revision };
  const all = candidates(detail);
  const start = after ? all.findIndex((lot) => lot.funding_id === after.fundingId) + 1 : 0;
  if (after && start === 0) return { outcome: "unknown-cursor" };
  const items = all.slice(start, start + request.limit);
  const more = start + items.length < all.length;
  return {
    outcome: "page",
    page: {
      revision,
      total_lot_count: all.length,
      refundable_total_amount: refundableTotalAmount,
      items,
      next_cursor: more ? items[items.length - 1]!.funding_id : null,
    },
  };
}

/** One lot by its funding ID, or null while the wallet does not hold it. */
export function findPrepaidFundingCandidate(
  { detail }: WalletPrepaidFundingLots,
  fundingId: string,
): SettlementPrepaidFundingCandidate | null {
  return candidates(detail).find((lot) => lot.funding_id === fundingId) ?? null;
}
