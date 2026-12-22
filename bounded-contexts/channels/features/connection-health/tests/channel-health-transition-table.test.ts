import { describe, expect, it } from "vitest";
import { channelConnectionStatuses } from "../../connections/domain/contracts";
import { channelHealthStates, type ChannelHealthObservation, type ChannelHealthState } from "../domain/contracts";
import { healthAvailability, healthTransitionAllowed, observeReason } from "../domain/reducer";
import { consecutiveFailureThreshold } from "../domain/policy";

const policy = { windowSeconds: 900, consecutiveFailureThreshold: 3, failureBudgetCount: 5 };
function observation(
  reasonCode: ChannelHealthObservation["reasonCode"],
  outcome: ChannelHealthObservation["outcome"],
  sourceWorkId: string,
): ChannelHealthObservation {
  return {
    schemaVersion: "ChannelHealthObservation/v1",
    sourceKind: "channel-reconciliation",
    sourceWorkId,
    sourceAttempt: 1,
    resultOrdinal: 1,
    policyRevision: "b".repeat(64),
    evaluationGeneration: 1,
    connectionId: "connection-1",
    reasonCode,
    fingerprint: "a".repeat(64),
    outcome,
    occurredAt: "2026-10-07T12:00:00.000Z",
  };
}

describe("channel-health-transition-table", () => {
  for (const status of [...channelConnectionStatuses, null])
    for (const health of channelHealthStates) {
      it(`${status}/${health} has one closed admission and availability outcome`, () => {
        expect(healthTransitionAllowed(status, health)).toBe(status === "active" || status === "pending-setup");
        const availability = healthAvailability(status, health, true);
        expect(availability.systemPaused).toBe(health === "failing");
        expect(availability.outboundPublicationAllowed).toBe(
          status === "active" && (health === "healthy" || health === "degraded"),
        );
        expect(availability.pollingAllowed).toBe(availability.outboundPublicationAllowed);
        expect(availability.verifiedInboundSaleAllowed).toBe(status !== null);
        expect(healthAvailability(status, health, false).outboundPublicationAllowed).toBe(false);
      });
    }
  it("kills the default-arm and inbound-not-paused mutants", () => {
    expect(healthTransitionAllowed("active", "unrecognized" as ChannelHealthState)).toBe(false);
    expect(healthAvailability("active", "unrecognized" as ChannelHealthState, true).outboundPublicationAllowed).toBe(
      false,
    );
    expect(healthAvailability("paused", "failing", false).verifiedInboundSaleAllowed).toBe(true);
  });
  it("reserves the ruled single-failure threshold for downstream connector liveness", () => {
    expect(consecutiveFailureThreshold("connector-liveness", 3)).toBe(1);
    expect(consecutiveFailureThreshold("polling", 3)).toBe(3);
  });
  it.each([
    ["drift", 2],
    ["connector-liveness", 2],
    ["polling", 1],
  ] as const)("a %s failure after recovery is generation %i of the same fingerprint", (reasonCode, generation) => {
    const opened = observeReason(undefined, observation(reasonCode, "failure", "run-1"), 1, policy);
    const closed = observeReason(opened, observation(reasonCode, "success", "run-2"), 0, policy);
    expect(closed).toMatchObject({ generation: 1, state: "closed" });
    const reopened = observeReason(closed, observation(reasonCode, "failure", "run-3"), 1, policy);
    expect(reopened).toMatchObject({ generation, consecutiveFailures: 1, opening: { sourceWorkId: "run-3" } });
    expect(observeReason(reopened, observation(reasonCode, "failure", "run-4"), 2, policy).generation).toBe(generation);
  });
});
