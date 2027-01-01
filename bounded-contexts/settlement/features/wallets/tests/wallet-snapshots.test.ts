import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WALLET_SNAPSHOT_SCHEMA_VERSION } from "../api/runtime";
import { evolveWallet, initialWalletState, type WalletEvent, type WalletState } from "../domain/domain";
import {
  COMPLETE_WALLET_HISTORY,
  EARLY_WALLET_HISTORY,
  EVERY_WALLET_EVENT_TYPE,
  IRREGULAR_WALLET_HISTORY,
  PENDING_REFUND_WALLET_HISTORY,
} from "./wallet-history.test-data";

/**
 * What each snapshot version folds the fixture histories into. Never edit a line that has been released:
 * snapshots of that version are stored, and a wallet would continue from a state the code no longer produces.
 */
const FOLD_DIGESTS: Readonly<Record<number, string>> = {
  1: "864194f7e8d76fb3c293f35c2c9843e19e5c6c7924a67465cd826b9e12cda7fa",
  // Card money kept in lots: new state members and seven new event types.
  2: "ba3314e43e70d71939d96b52ba97ce0bb361be5ec1e574db13ac880fed282200",
  // A paid card refund that failed goes back to its lot: one new event type and reservation status.
  3: "582b50f8baadbbf970222ab12433c0780f50daef57af900d3ba8bc29e8543765",
  // A refund that was pending clears with its sale and takes from available balance: one new event field.
  4: "0ea540984cebba8fec93dcfd7d7b190f6cb85beb5c6db6fbfc7e2f555c0c4a3f",
};

type Fold = (state: WalletState, event: WalletEvent) => WalletState;

const BEFORE_PENDING_REFUNDS = [COMPLETE_WALLET_HISTORY, EARLY_WALLET_HISTORY, IRREGULAR_WALLET_HISTORY];

/** Covers the state after every event, so a change that a later event hides still shows. */
function foldDigest(evolve: Fold, histories = [...BEFORE_PENDING_REFUNDS, PENDING_REFUND_WALLET_HISTORY]) {
  const digest = createHash("sha256");
  for (const history of histories) {
    history.reduce((state, event) => {
      const next = evolve(state, event);
      digest.update(JSON.stringify(next));
      return next;
    }, initialWalletState);
  }
  return digest.digest("hex");
}

describe("wallet snapshot contents", () => {
  // A snapshot is stored as JSON, which drops members that are undefined; both sides are compared as stored.
  const stored = (state: WalletState) => JSON.parse(JSON.stringify(state)) as WalletState;

  it.each<[string, readonly WalletEvent[]]>([
    ["with every event type, card money included", COMPLETE_WALLET_HISTORY],
    ["from before negative balance events", EARLY_WALLET_HISTORY],
    ["with irregular events", IRREGULAR_WALLET_HISTORY],
    ["with a refund that was pending with its sale", PENDING_REFUND_WALLET_HISTORY],
  ])("continues a history %s from a snapshot after any event to the full replay's state", (_title, events) => {
    const replayed = stored(events.reduce(evolveWallet, initialWalletState));
    for (let cut = 1; cut <= events.length; cut += 1) {
      const snapshot = stored(events.slice(0, cut).reduce(evolveWallet, initialWalletState));
      expect(stored(events.slice(cut).reduce(evolveWallet, snapshot)), `snapshot after event ${cut}`).toStrictEqual(
        replayed,
      );
    }
  });

  it("keeps card money lots, reservations, disputes and exceptions in the snapshot", () => {
    const state = stored(COMPLETE_WALLET_HISTORY.reduce(evolveWallet, initialWalletState));
    expect(state.prepaidBalanceAmount).toBe("0.00");
    expect(state.prepaidLots.map((lot) => lot.fundingId)).toEqual(["wfp_1", "wfp_2"]);
    expect(state.prepaidRefundReservations.map((reservation) => reservation.status)).toEqual([
      "committed",
      "released",
      "credited",
    ]);
    expect(state.prepaidDisputes.map((dispute) => dispute.status)).toEqual(["applied", "applied"]);
    expect(state.prepaidRefundExceptions).toHaveLength(1);
  });
});

describe("wallet snapshot version", () => {
  it("covers every wallet event type", () => {
    expect([...new Set(COMPLETE_WALLET_HISTORY.map((event) => event.type))].sort()).toEqual(
      Object.keys(EVERY_WALLET_EVENT_TYPE).sort(),
    );
  });

  it("changes whenever a wallet's history folds to a different state", () => {
    expect(
      foldDigest(evolveWallet),
      "Wallet histories now fold to a different state, so stored snapshots are stale. " +
        "Raise WALLET_SNAPSHOT_SCHEMA_VERSION and add the new version's digest; leave the released ones alone.",
    ).toBe(FOLD_DIGESTS[WALLET_SNAPSHOT_SCHEMA_VERSION]);
  });

  it("folds histories without a pending refund as version 3 did", () => {
    expect(foldDigest(evolveWallet, BEFORE_PENDING_REFUNDS)).toBe(FOLD_DIGESTS[3]);
  });

  it.each<[string, Fold]>([
    ["a new state member", (state, event) => ({ ...evolveWallet(state, event), added: null }) as WalletState],
    [
      "a different calculation for one event type",
      (state, event) =>
        event.type === "settlement.wallet.spend-hold-released"
          ? { ...evolveWallet(state, event), heldBalanceAmount: "0.00" }
          : evolveWallet(state, event),
    ],
    [
      "a pending debit that no longer lowers the pending balance",
      (state, event) =>
        event.type === "settlement.wallet.ledger-entry-posted" &&
        event.data.fundsStatus === "pending" &&
        event.data.direction === "debit"
          ? { ...evolveWallet(state, event), pendingBalanceAmount: state.pendingBalanceAmount }
          : evolveWallet(state, event),
    ],
    [
      "a cleared refund that raises the available balance",
      (state, event) =>
        event.type === "settlement.wallet.ledger-entry-available-recorded"
          ? evolveWallet(state, { ...event, data: { ...event.data, direction: undefined } })
          : evolveWallet(state, event),
    ],
    [
      "null in place of an entry's missing payment",
      (state, event) => {
        const next = evolveWallet(state, event);
        return { ...next, entries: next.entries.map((entry) => ({ ...entry, paymentId: entry.paymentId ?? null })) };
      },
    ],
    [
      "null in place of a hold's missing expiry",
      (state, event) => {
        const next = evolveWallet(state, event);
        return { ...next, spendHolds: next.spendHolds.map((hold) => ({ ...hold, expiresAt: hold.expiresAt ?? null })) };
      },
    ],
    [
      "a second release of a hold that is ignored",
      (state, event) =>
        event.type === "settlement.wallet.spend-hold-released" &&
        state.spendHolds.some((hold) => hold.holdId === event.data.holdId && hold.status === "released")
          ? state
          : evolveWallet(state, event),
    ],
    [
      "a second opening that is ignored",
      (state, event) =>
        event.type === "settlement.wallet.opened" && state.openedAt !== null ? state : evolveWallet(state, event),
    ],
    [
      "a hold that forgets which lots it reserved",
      (state, event) => {
        const next = evolveWallet(state, event);
        return event.type === "settlement.wallet.spend-hold-placed"
          ? { ...next, spendHolds: next.spendHolds.map(({ prepaidPortions: _portions, ...hold }) => hold) }
          : next;
      },
    ],
    [
      "a spend from a lot that also lowers the available balance",
      (state, event) =>
        event.type === "settlement.wallet.ledger-entry-posted" &&
        event.data.direction === "debit" &&
        (event.data.prepaidPortions ?? []).length > 0
          ? evolveWallet(state, { ...event, data: { ...event.data, prepaidPortions: [] } })
          : evolveWallet(state, event),
    ],
    [
      "a paid card refund that leaves its lot as it was",
      (state, event) =>
        event.type === "settlement.wallet.prepaid-refund-committed.v1"
          ? { ...evolveWallet(state, event), prepaidLots: state.prepaidLots }
          : evolveWallet(state, event),
    ],
    [
      "a paid card refund that failed and leaves its lot as it was",
      (state, event) =>
        event.type === "settlement.wallet.prepaid-refund-failure-credited.v1"
          ? { ...evolveWallet(state, event), prepaidLots: state.prepaidLots }
          : evolveWallet(state, event),
    ],
    [
      "a failed card refund that keeps its reservation active",
      (state, event) =>
        event.type === "settlement.wallet.prepaid-refund-released.v1"
          ? { ...evolveWallet(state, event), prepaidRefundReservations: state.prepaidRefundReservations }
          : evolveWallet(state, event),
    ],
    [
      "a lost dispute that leaves the prepaid balance as it was",
      (state, event) =>
        event.type === "settlement.wallet.prepaid-clawed-back.v1"
          ? { ...evolveWallet(state, event), prepaidBalanceAmount: state.prepaidBalanceAmount }
          : evolveWallet(state, event),
    ],
    [
      "a refund exception that is not kept",
      (state, event) =>
        event.type === "settlement.wallet.prepaid-refund-exception-recorded.v1"
          ? { ...evolveWallet(state, event), prepaidRefundExceptions: state.prepaidRefundExceptions }
          : evolveWallet(state, event),
    ],
  ])("notices %s", (_change, changedFold) => {
    expect(foldDigest(changedFold)).not.toBe(foldDigest(evolveWallet));
  });
});
