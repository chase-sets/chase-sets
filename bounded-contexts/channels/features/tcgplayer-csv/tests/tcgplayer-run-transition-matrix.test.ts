import { describe, expect, it } from "vitest";
import {
  channelSyncRunStates,
  channelSyncRunTerminalStates,
  channelSyncRunTriggers,
  type ChannelSyncRunState,
  type ChannelSyncRunTrigger,
} from "../domain/contracts";
import { channelSyncRunTransitions, decideChannelSyncRunTransition } from "../domain/lifecycle";

describe("tcgplayer-run-transition-matrix", () => {
  it("exhausts every exported state and trigger with a deterministic result or refusal", () => {
    const cells = new Map<string, string>();
    for (const state of channelSyncRunStates) {
      for (const trigger of channelSyncRunTriggers) {
        try {
          cells.set(key(state, trigger), decideChannelSyncRunTransition(state, trigger, { verificationMatched: true }));
        } catch (error) {
          cells.set(key(state, trigger), error instanceof Error ? error.message : "unknown");
        }
      }
    }
    expect(cells.size).toBe(channelSyncRunStates.length * channelSyncRunTriggers.length);
    for (const transition of channelSyncRunTransitions) {
      expect(cells.get(key(transition.from, transition.trigger))).toBe(transition.to);
    }
    expect(channelSyncRunTerminalStates).toContain("staged-applied");
    expect(channelSyncRunTerminalStates).not.toContain("awaiting-live-verification");
    for (const terminal of channelSyncRunTerminalStates) {
      for (const trigger of channelSyncRunTriggers) expect(cells.get(key(terminal, trigger))).toBe("terminal");
    }
  });

  it("makes verification mismatch irreversibly unknown", () => {
    expect(decideChannelSyncRunTransition("awaiting-verification", "verify", { verificationMatched: false })).toBe(
      "application-unknown",
    );
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/12495
  it("keeps Staged-applied, the journaled move and the Live result distinct", () => {
    expect(decideChannelSyncRunTransition("awaiting-verification", "verify-staged")).toBe("staged-applied");
    expect(decideChannelSyncRunTransition("awaiting-verification", "admit-move")).toBe("awaiting-live-verification");
    expect(
      decideChannelSyncRunTransition("awaiting-live-verification", "verify-live", { verificationMatched: true }),
    ).toBe("applied");
    expect(decideChannelSyncRunTransition("awaiting-live-verification", "verify-live")).toBe("application-unknown");
    expect(decideChannelSyncRunTransition("awaiting-live-verification", "reservation-lease-expired")).toBe(
      "application-unknown",
    );
    // A Staged result never becomes Live, and a journaled move is never admitted twice.
    expect(() => decideChannelSyncRunTransition("staged-applied", "verify-live")).toThrow("terminal");
    expect(() => decideChannelSyncRunTransition("awaiting-live-verification", "admit-move")).toThrow(
      "illegal-transition",
    );
    expect(() => decideChannelSyncRunTransition("awaiting-verification", "verify-live")).toThrow("illegal-transition");
  });

  it("makes a repeated upload attempt irreversibly unknown", () => {
    expect(decideChannelSyncRunTransition("awaiting-verification", "report-upload-attempted")).toBe(
      "application-unknown",
    );
  });
});

function key(state: ChannelSyncRunState, trigger: ChannelSyncRunTrigger): string {
  return `${state}:${trigger}`;
}
