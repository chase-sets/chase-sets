import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WALLET_SNAPSHOT_SCHEMA_VERSION } from "../api/runtime";
import { evolveWallet, initialWalletState, type WalletEvent, type WalletState } from "../domain/domain";
import { COMPLETE_WALLET_HISTORY, EARLY_WALLET_HISTORY, EVERY_WALLET_EVENT_TYPE } from "./wallet-history-fixture";

/**
 * What each snapshot version folds the fixture histories into. Never edit a line that has been released:
 * snapshots of that version are stored, and a wallet would continue from a state the code no longer produces.
 */
const FOLD_DIGESTS: Readonly<Record<number, string>> = {
  1: "b16e01b382557a5b6f95fd8f2c32ab5013c694da68a969537553b08de83a744e",
};

type Fold = (state: WalletState, event: WalletEvent) => WalletState;

/** Covers the state after every event, so a change that a later event hides still shows. */
function foldDigest(evolve: Fold) {
  const digest = createHash("sha256");
  for (const history of [COMPLETE_WALLET_HISTORY, EARLY_WALLET_HISTORY]) {
    history.reduce((state, event) => {
      const next = evolve(state, event);
      digest.update(JSON.stringify(next));
      return next;
    }, initialWalletState);
  }
  return digest.digest("hex");
}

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

  it.each<[string, Fold]>([
    ["a new state member", (state, event) => ({ ...evolveWallet(state, event), added: null }) as WalletState],
    [
      "a different calculation for one event type",
      (state, event) =>
        event.type === "settlement.wallet.spend-hold-released"
          ? { ...evolveWallet(state, event), heldBalanceAmount: "0.00" }
          : evolveWallet(state, event),
    ],
  ])("notices %s", (_change, changedFold) => {
    expect(foldDigest(changedFold)).not.toBe(foldDigest(evolveWallet));
  });
});
