import { addMoney, compareMoney, subtractMoney } from "../../../support/runtime-support/common";
import type { WalletState } from "./domain";

/** The part of an amount that one funding's Prepaid Lot pays for. */
export type WalletPrepaidPortion = Readonly<{ fundingId: string; amount: string }>;

/**
 * Money an account added by card, kept apart from sale proceeds: one lot per Wallet Funding Payment.
 * What is left of a lot is `requestedAmount` less what was spent, refunded to the card and clawed
 * back. The card fee was charged on top of the requested amount and is never credited; it is kept
 * here only so a reader can show what the card was charged.
 */
export type WalletPrepaidLot = Readonly<{
  fundingId: string;
  requestedAmount: string;
  feeAmount: string;
  grossAmount: string;
  spentAmount: string;
  refundedAmount: string;
  clawedBackAmount: string;
  capturedAt: string;
}>;

/**
 * When money in each lot can first be spent, as Payments answered it for one decision at `at`. A lot
 * it does not name waits: one credited after Payments was asked is never spent on a guess. The wait
 * concerns new spending only. Waiting money belongs to the account, can go back to its card, and is
 * taken back by a lost dispute like any other. Where no rule is given, nothing waits.
 */
export type PrepaidSpendRule = Readonly<{ at: string; spendableAt: ReadonlyMap<string, string> }>;

export type WalletWaitingPrepaid = Readonly<{
  fundingId: string;
  amount: string;
  /** Null when nobody could say. */
  spendableAt: string | null;
}>;

export type WalletPrepaidRefundReservationStatus = "active" | "committed" | "released" | "credited";

/**
 * Money in one lot set aside for one refund to the card. It moves nothing until the refund is known
 * to have succeeded (committed) or to have not happened (released). Neither ending can be undone,
 * and nothing ends a reservation on a timer. A committed refund that the processor then failed is
 * returned to its lot once (credited); that is the only step after an ending, and it is the last.
 */
export type WalletPrepaidRefundReservation = Readonly<{
  reservationId: string;
  fundingId: string;
  refundId: string;
  amount: string;
  status: WalletPrepaidRefundReservationStatus;
  reservedAt: string;
  settledAt: string | null;
  /** The processor's refund the commit named. Only a failure of that same refund may be credited. */
  processorRefundReference?: string;
}>;

/**
 * A card dispute the account lost. While `pending`, its lot takes no new spending or refunds; the
 * money is taken back once nothing reserved before it still depends on that lot.
 */
export type WalletPrepaidDispute = Readonly<{
  disputeId: string;
  fundingId: string;
  disputeAmount: string;
  disputeFeeAmount: string;
  status: "pending" | "applied";
  recordedAt: string;
  appliedAt: string | null;
}>;

export type WalletPrepaidRefundExceptionReason =
  | "reservation-missing"
  | "reservation-mismatch"
  | "reservation-released"
  | "failure-reservation-missing"
  | "failure-reservation-mismatch"
  | "failure-reservation-not-committed";

/**
 * A refund the card processor reports as paid, or as failed after it was paid, that matches no
 * usable reservation. Nothing was debited or credited for it.
 */
export type WalletPrepaidRefundException = Readonly<{
  reservationId: string;
  fundingId: string;
  refundId: string;
  amount: string;
  factId: string;
  reason: WalletPrepaidRefundExceptionReason;
  recordedAt: string;
}>;

export type PrepaidRefundIdentity = Readonly<{
  fundingId: string;
  refundId: string;
  amount: string;
  /** Compared with the wallet's currency as written, ignoring case and surrounding space. */
  currencyCode: string;
}>;

export type PrepaidRefundRefusalReason = "insufficient-unspent" | "unavailable" | "identity-conflict";

export type PrepaidRefundReservationDecision =
  | Readonly<{ outcome: "grant"; reservationId: string }>
  | Readonly<{ outcome: "existing"; reservation: WalletPrepaidRefundReservation }>
  | Readonly<{ outcome: "refused"; reason: PrepaidRefundRefusalReason }>;

export type PrepaidRefundCommitDecision =
  | Readonly<{ outcome: "commit"; reservation: WalletPrepaidRefundReservation }>
  | Readonly<{ outcome: "committed" }>
  | Readonly<{ outcome: "exception"; reason: WalletPrepaidRefundExceptionReason }>;

export type PrepaidRefundFailureCreditDecision =
  | Readonly<{ outcome: "credit"; reservation: WalletPrepaidRefundReservation }>
  | Readonly<{ outcome: "credited" }>
  | Readonly<{ outcome: "exception"; reason: WalletPrepaidRefundExceptionReason }>;

const ZERO = "0.00";

function minMoney(left: string, right: string) {
  return compareMoney(left, right) <= 0 ? left : right;
}

function nonNegative(amount: string) {
  return compareMoney(amount, ZERO) > 0 ? amount : ZERO;
}

function isWalletCurrency(state: WalletState, currencyCode: string) {
  return state.currencyCode !== null && state.currencyCode === currencyCode.trim().toLowerCase();
}

export function sumPrepaidPortions(portions: readonly WalletPrepaidPortion[] | undefined): string {
  return (portions ?? []).reduce((total, portion) => addMoney(total, portion.amount), ZERO);
}

/** One reservation per refund of a funding, so a retry can only ever find the first one. */
export function prepaidRefundReservationId(fundingId: string, refundId: string): string {
  return `prr_${fundingId}_${refundId}`;
}

export function prepaidLotRemainingAmount(lot: WalletPrepaidLot): string {
  return subtractMoney(
    subtractMoney(subtractMoney(lot.requestedAmount, lot.spentAmount), lot.refundedAmount),
    lot.clawedBackAmount,
  );
}

/** What active spend holds have set aside in a lot. */
export function prepaidLotHeldAmount(state: WalletState, fundingId: string): string {
  let held = ZERO;
  for (const hold of state.spendHolds) {
    if (hold.status !== "active" || !hold.prepaidPortions) continue;
    for (const portion of hold.prepaidPortions) {
      if (portion.fundingId === fundingId) held = addMoney(held, portion.amount);
    }
  }
  return held;
}

/** What refunds that have not ended yet have set aside in a lot. */
export function prepaidLotReservedAmount(state: WalletState, fundingId: string): string {
  return state.prepaidRefundReservations.reduce(
    (total, reservation) =>
      reservation.status === "active" && reservation.fundingId === fundingId
        ? addMoney(total, reservation.amount)
        : total,
    ZERO,
  );
}

/** A lost dispute that has not been taken back yet closes its lot to new spending and refunds. */
export function hasPendingPrepaidDispute(state: WalletState, fundingId: string): boolean {
  return state.prepaidDisputes.some((dispute) => dispute.fundingId === fundingId && dispute.status === "pending");
}

/** What is left of a lot that no hold and no refund has set aside. */
export function prepaidLotUnreservedAmount(state: WalletState, lot: WalletPrepaidLot): string {
  return nonNegative(
    subtractMoney(
      subtractMoney(prepaidLotRemainingAmount(lot), prepaidLotHeldAmount(state, lot.fundingId)),
      prepaidLotReservedAmount(state, lot.fundingId),
    ),
  );
}

/** Prepaid money a new purchase may use: every open lot's unreserved remainder that no longer waits. */
export function prepaidSpendableAmount(state: WalletState, rule?: PrepaidSpendRule): string {
  let spendable = ZERO;
  for (const lot of state.prepaidLots) {
    if (hasPendingPrepaidDispute(state, lot.fundingId) || isWaiting(lot.fundingId, rule)) continue;
    spendable = addMoney(spendable, prepaidLotUnreservedAmount(state, lot));
  }
  return spendable;
}

/** Written so that a missing or unreadable time waits. */
function isWaiting(fundingId: string, rule: PrepaidSpendRule | undefined): boolean {
  if (!rule) return false;
  const from = rule.spendableAt.get(fundingId);
  return from === undefined || !(Date.parse(from) <= Date.parse(rule.at));
}

/** What each open lot would add to what can be spent once its wait is over, oldest lot first. */
export function waitingPrepaidLots(state: WalletState, rule: PrepaidSpendRule): WalletWaitingPrepaid[] {
  return state.prepaidLots.flatMap((lot) => {
    if (hasPendingPrepaidDispute(state, lot.fundingId) || !isWaiting(lot.fundingId, rule)) return [];
    const amount = prepaidLotUnreservedAmount(state, lot);
    if (compareMoney(amount, ZERO) <= 0) return [];
    return [{ fundingId: lot.fundingId, amount, spendableAt: rule.spendableAt.get(lot.fundingId) ?? null }];
  });
}

/**
 * Prepaid money that may go back to a card: every open lot's unreserved remainder, less money the
 * account owes. Money owed is a negative available balance, or holds that available balance no
 * longer covers. A purchase nets the same debt off what prepaid money can buy, so an account
 * cannot move to its card the money that covers what it owes.
 */
export function prepaidRefundableAmount(state: WalletState): string {
  const owed = nonNegative(subtractMoney(state.heldBalanceAmount, state.availableBalanceAmount));
  return nonNegative(subtractMoney(prepaidSpendableAmount(state), owed));
}

/** Takes up to `amount` from the front of `portions`, in their order. */
export function takePrepaidPortions(
  portions: readonly WalletPrepaidPortion[] | undefined,
  amount: string,
): WalletPrepaidPortion[] {
  const taken: WalletPrepaidPortion[] = [];
  let need = amount;
  for (const portion of portions ?? []) {
    const part = minMoney(need, portion.amount);
    if (compareMoney(part, ZERO) <= 0) continue;
    taken.push({ fundingId: portion.fundingId, amount: part });
    need = subtractMoney(need, part);
  }
  return taken;
}

/** Removes `taken` from `portions`, lot by lot, dropping what reaches zero. */
export function subtractPrepaidPortions(
  portions: readonly WalletPrepaidPortion[],
  taken: readonly WalletPrepaidPortion[],
): WalletPrepaidPortion[] {
  return portions.flatMap((portion) => {
    const left = taken.reduce(
      (amount, part) => (part.fundingId === portion.fundingId ? subtractMoney(amount, part.amount) : amount),
      portion.amount,
    );
    return compareMoney(left, ZERO) > 0 ? [{ fundingId: portion.fundingId, amount: left }] : [];
  });
}

/**
 * Chooses the prepaid money a spend of `amount` uses, oldest lot first. `reserved` is what a hold set
 * aside for this spend and is used before anything else, even from a lot a lost dispute has since
 * closed: a dispute never takes money a purchase already reserved. `reservedStillHeld` says whether
 * that hold is still active in `state`. `fresh` then adds unreserved money from open lots, up to
 * `freshLimit` when one is given and never from a lot that still waits under `rule`. Only a spend
 * that has already happened may go on to waiting money: see `waitingAfter`.
 */
export function drawPrepaidPortions(
  state: WalletState,
  amount: string,
  source: Readonly<{
    reserved: readonly WalletPrepaidPortion[];
    reservedStillHeld: boolean;
    fresh: boolean;
    /** The most `fresh` may add. Absent means as much as the spend still needs. */
    freshLimit?: string;
    rule?: PrepaidSpendRule;
    /**
     * What this spend can use of available balance. Once `fresh` would need more than that, it takes
     * the rest from lots that still wait, so the account does not owe while it has the money. Absent
     * means a waiting lot is never used.
     */
    waitingAfter?: string;
  }>,
): WalletPrepaidPortion[] {
  if (state.prepaidLots.length === 0) return [];
  let need = amount;
  const drawn = new Map<string, string>();
  const drawnUnreserved = new Map<string, string>();
  const unreserved = (lot: WalletPrepaidLot) =>
    nonNegative(subtractMoney(prepaidLotUnreservedAmount(state, lot), drawnUnreserved.get(lot.fundingId) ?? ZERO));
  const take = (fundingId: string, limit: string, fromUnreserved: boolean) => {
    const part = minMoney(need, limit);
    if (compareMoney(part, ZERO) <= 0) return;
    drawn.set(fundingId, addMoney(drawn.get(fundingId) ?? ZERO, part));
    if (fromUnreserved) drawnUnreserved.set(fundingId, addMoney(drawnUnreserved.get(fundingId) ?? ZERO, part));
    need = subtractMoney(need, part);
  };
  for (const portion of source.reserved) {
    const lot = state.prepaidLots.find((candidate) => candidate.fundingId === portion.fundingId);
    if (!lot) continue;
    if (source.reservedStillHeld) take(lot.fundingId, portion.amount, false);
    else take(lot.fundingId, minMoney(portion.amount, unreserved(lot)), true);
  }
  if (source.fresh) {
    let freshLeft = source.freshLimit ?? need;
    // What the spend's own hold set aside in available balance is paid from there whatever follows.
    const fromAvailable = subtractMoney(need, freshLeft);
    const takeFresh = (waiting: boolean) => {
      for (const lot of state.prepaidLots) {
        if (hasPendingPrepaidDispute(state, lot.fundingId) || isWaiting(lot.fundingId, source.rule) !== waiting)
          continue;
        const before = need;
        take(lot.fundingId, minMoney(unreserved(lot), nonNegative(freshLeft)), true);
        freshLeft = subtractMoney(freshLeft, subtractMoney(before, need));
      }
    };
    takeFresh(false);
    if (source.waitingAfter !== undefined) {
      freshLeft = subtractMoney(freshLeft, nonNegative(subtractMoney(source.waitingAfter, fromAvailable)));
      takeFresh(true);
    }
  }
  return state.prepaidLots.flatMap((lot) => {
    const part = drawn.get(lot.fundingId);
    return part ? [{ fundingId: lot.fundingId, amount: part }] : [];
  });
}

/**
 * Decides a refund reservation against the wallet's own state. A refund may only use what is left of
 * the named lot that no hold and no other refund has set aside, and never the part of Prepaid
 * Balance that covers money the account owes. A lot with a lost dispute is never refundable: the
 * card payment it came from has already been taken back.
 */
export function evaluatePrepaidRefundReservation(
  state: WalletState,
  identity: PrepaidRefundIdentity,
): PrepaidRefundReservationDecision {
  const prior = state.prepaidRefundReservations.find(
    (reservation) => reservation.fundingId === identity.fundingId && reservation.refundId === identity.refundId,
  );
  if (prior) {
    // A refund that ended without paying, either way, is over: asking again needs a new refund id.
    if (
      prior.status === "released" ||
      prior.status === "credited" ||
      compareMoney(prior.amount, identity.amount) !== 0
    ) {
      return { outcome: "refused", reason: "identity-conflict" };
    }
    return { outcome: "existing", reservation: prior };
  }
  if (state.accountId === null || !isWalletCurrency(state, identity.currencyCode)) {
    return { outcome: "refused", reason: "unavailable" };
  }
  const lot = state.prepaidLots.find((candidate) => candidate.fundingId === identity.fundingId);
  if (!lot || state.prepaidDisputes.some((dispute) => dispute.fundingId === identity.fundingId)) {
    return { outcome: "refused", reason: "unavailable" };
  }
  const refundable = minMoney(prepaidLotUnreservedAmount(state, lot), prepaidRefundableAmount(state));
  if (compareMoney(refundable, identity.amount) < 0) {
    return { outcome: "refused", reason: "insufficient-unspent" };
  }
  return { outcome: "grant", reservationId: prepaidRefundReservationId(identity.fundingId, identity.refundId) };
}

/** Matches a paid refund to its reservation. Anything but an exact match is an exception, never a debit. */
export function evaluatePrepaidRefundCommit(
  state: WalletState,
  fact: PrepaidRefundIdentity & Readonly<{ reservationId: string }>,
): PrepaidRefundCommitDecision {
  const reservation = state.prepaidRefundReservations.find(
    (candidate) => candidate.reservationId === fact.reservationId,
  );
  if (!reservation) return { outcome: "exception", reason: "reservation-missing" };
  if (
    reservation.fundingId !== fact.fundingId ||
    reservation.refundId !== fact.refundId ||
    compareMoney(reservation.amount, fact.amount) !== 0 ||
    !isWalletCurrency(state, fact.currencyCode)
  ) {
    return { outcome: "exception", reason: "reservation-mismatch" };
  }
  if (reservation.status === "released") return { outcome: "exception", reason: "reservation-released" };
  // A refund that was committed and then returned was committed: asking again changes nothing.
  if (reservation.status === "committed" || reservation.status === "credited") return { outcome: "committed" };
  return { outcome: "commit", reservation };
}

/**
 * Matches a refund that failed after it was paid to its committed reservation. Only an exact match,
 * naming the same processor refund the commit named, may return the money, and only once. Anything
 * else is an exception, never a credit: a reservation that was never committed took no money, and
 * one that was released already gave its money back.
 */
export function evaluatePrepaidRefundFailureCredit(
  state: WalletState,
  fact: PrepaidRefundIdentity & Readonly<{ reservationId: string; processorRefundReference: string }>,
): PrepaidRefundFailureCreditDecision {
  const reservation = state.prepaidRefundReservations.find(
    (candidate) => candidate.reservationId === fact.reservationId,
  );
  if (!reservation) return { outcome: "exception", reason: "failure-reservation-missing" };
  if (
    reservation.fundingId !== fact.fundingId ||
    reservation.refundId !== fact.refundId ||
    compareMoney(reservation.amount, fact.amount) !== 0 ||
    !isWalletCurrency(state, fact.currencyCode)
  ) {
    return { outcome: "exception", reason: "failure-reservation-mismatch" };
  }
  if (reservation.status === "active" || reservation.status === "released") {
    return { outcome: "exception", reason: "failure-reservation-not-committed" };
  }
  if (reservation.processorRefundReference !== fact.processorRefundReference) {
    return { outcome: "exception", reason: "failure-reservation-mismatch" };
  }
  if (reservation.status === "credited") return { outcome: "credited" };
  return { outcome: "credit", reservation };
}
