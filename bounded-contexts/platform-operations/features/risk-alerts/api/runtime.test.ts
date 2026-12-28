import { describe, expect, it, vi } from "vitest";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { PayoutReviewHoldCrossContextPort } from "./cross-context";
import { createRiskAlertRuntime } from "./runtime";

const context = Object.freeze({
  tenantId: "tnt_synthetic_operator",
  audit: Object.freeze({ performedByUserId: "usr_synthetic_operator", forAccountId: "acc_synthetic_operator" }),
}) satisfies EventStoreContext;

function createDeps(options: Readonly<{ candidate?: boolean; missing?: boolean; lookupError?: Error }> = {}) {
  const appendToStream = vi.fn().mockResolvedValue([]);
  const placeRiskAlertHold = vi
    .fn<PayoutReviewHoldCrossContextPort["placeRiskAlertHold"]>()
    .mockResolvedValue({ outcome: "placed", version: 1 });
  const eventStore = { appendToStream } as unknown as EventStore;
  const query = vi.fn().mockImplementation(async () => {
    if (options.lookupError) throw options.lookupError;
    return {
      rows: options.missing
        ? []
        : [
            {
              alert_id: "risk_synthetic_alert",
              account_id: "acc_synthetic_flagged_seller",
              manual_payout_review_candidate: options.candidate ?? false,
            },
          ],
    };
  });
  const db = { query } as unknown as PgQueryable;
  return {
    eventStore,
    db,
    appendToStream,
    query,
    placeRiskAlertHold,
    payoutReviewHoldCrossContext: { placeRiskAlertHold },
  };
}

describe("risk alert action runtime", () => {
  it("risk alert action appends for an allowed action", async () => {
    for (const { action, candidate } of [
      { action: "request-manual-payout-review", candidate: true },
      { action: "acknowledge", candidate: true },
      { action: "acknowledge", candidate: false },
    ] as const) {
      const deps = createDeps({ candidate });
      const result = await createRiskAlertRuntime(deps).recordRiskAlertAction(
        {
          alertId: "risk_synthetic_alert",
          action,
          note: "Synthetic operator evidence",
          operatorUserId: "usr_synthetic_operator",
          actorPermissions: ["payout-review-holds.manage"],
        },
        context,
      );

      expect(deps.query).toHaveBeenCalledTimes(1);
      if (action === "request-manual-payout-review") {
        expect(deps.placeRiskAlertHold).toHaveBeenCalledExactlyOnceWith(
          {
            accountId: "acc_synthetic_flagged_seller",
            reason: "Synthetic operator evidence",
            sourceReference: "risk_synthetic_alert",
            actorPermissions: ["payout-review-holds.manage"],
          },
          context,
        );
        expect(deps.query).toHaveBeenCalledBefore(deps.placeRiskAlertHold);
        expect(deps.placeRiskAlertHold).toHaveBeenCalledBefore(deps.appendToStream);
      } else {
        expect(deps.placeRiskAlertHold).not.toHaveBeenCalled();
      }
      expect(deps.appendToStream).toHaveBeenCalledTimes(1);
      expect(deps.appendToStream.mock.calls[0]![0]).toMatchObject({
        streamId: "platform-operations.risk-alert-risk_synthetic_alert",
        expectedVersion: "any",
        context,
        events: [
          {
            eventType: "platform-operations.risk-alert.action-recorded",
            payload: {
              actionId: result.actionId,
              alertId: "risk_synthetic_alert",
              action,
              note: "Synthetic operator evidence",
              operatorUserId: "usr_synthetic_operator",
              recordedAt: result.recordedAt,
            },
          },
        ],
      });
    }
  });

  it("risk alert action refuses a non-candidate payout review", async () => {
    const deps = createDeps({ candidate: false });

    await expect(
      createRiskAlertRuntime(deps).recordRiskAlertAction(
        {
          alertId: "risk_synthetic_alert",
          action: "request-manual-payout-review",
          note: null,
          operatorUserId: "usr_synthetic_operator",
        },
        context,
      ),
    ).rejects.toMatchObject({ name: "RiskAlertActionRejectedError", code: "action-not-allowed" });
    expect(deps.placeRiskAlertHold).not.toHaveBeenCalled();
    expect(deps.appendToStream).not.toHaveBeenCalled();
  });

  it("risk alert action refuses an unknown alert", async () => {
    for (const action of ["request-manual-payout-review", "acknowledge"] as const) {
      const deps = createDeps({ missing: true });

      await expect(
        createRiskAlertRuntime(deps).recordRiskAlertAction(
          {
            alertId: "risk_missing_alert",
            action,
            note: null,
            operatorUserId: "usr_synthetic_operator",
          },
          context,
        ),
      ).rejects.toMatchObject({ name: "RiskAlertActionRejectedError", code: "alert-not-found" });
      expect(deps.placeRiskAlertHold).not.toHaveBeenCalled();
      expect(deps.appendToStream).not.toHaveBeenCalled();
    }
  });

  it("refuses an id that is not a risk alert action's before it reads or holds anything", async () => {
    for (const actionId of ["", "raa_1", createId("rca"), createId("raa").toLowerCase()]) {
      const deps = createDeps({ candidate: true });
      await expect(
        createRiskAlertRuntime(deps).recordRiskAlertAction(
          {
            actionId,
            alertId: "risk_synthetic_alert",
            action: "request-manual-payout-review",
            note: null,
            operatorUserId: "usr_synthetic_operator",
          },
          context,
        ),
      ).rejects.toMatchObject({ name: "RiskAlertActionRejectedError", code: "invalid-request" });
      expect(deps.query).not.toHaveBeenCalled();
      expect(deps.placeRiskAlertHold).not.toHaveBeenCalled();
      expect(deps.appendToStream).not.toHaveBeenCalled();
    }
  });

  it("does not record the action if Settlement rejects the hold", async () => {
    const deps = createDeps({ candidate: true });
    const rejection = new Error("synthetic hold rejection");
    deps.placeRiskAlertHold.mockRejectedValue(rejection);

    await expect(
      createRiskAlertRuntime(deps).recordRiskAlertAction(
        {
          alertId: "risk_synthetic_alert",
          action: "request-manual-payout-review",
          note: null,
          operatorUserId: "usr_synthetic_operator",
        },
        context,
      ),
    ).rejects.toBe(rejection);
    expect(deps.placeRiskAlertHold).toHaveBeenCalledTimes(1);
    expect(deps.appendToStream).not.toHaveBeenCalled();
  });

  it("risk alert action appends nothing when the alert lookup fails", async () => {
    const lookupError = new Error("synthetic lookup failure");
    const deps = createDeps({ lookupError });

    await expect(
      createRiskAlertRuntime(deps).recordRiskAlertAction(
        {
          alertId: "risk_synthetic_alert",
          action: "acknowledge",
          note: null,
          operatorUserId: "usr_synthetic_operator",
        },
        context,
      ),
    ).rejects.toBe(lookupError);
    expect(deps.appendToStream).not.toHaveBeenCalled();
  });

  it("risk alert action answers its commit receipt, so a read after it waits for it", async () => {
    const deps = createDeps();
    deps.appendToStream.mockImplementation(async ({ streamId, events }) =>
      events.map((event: { eventType: string }) => ({
        ...event,
        eventId: "evt_risk",
        streamId,
        streamVersion: 1,
        globalPosition: "77",
      })),
    );

    const metadata = await runWithEventCommitMetadata(async () => {
      await createRiskAlertRuntime(deps).recordRiskAlertAction(
        {
          alertId: "risk_synthetic_alert",
          action: "acknowledge",
          note: null,
          operatorUserId: "usr_synthetic_operator",
        },
        context,
      );
      return getEventCommitMetadata();
    });

    expect(deps.appendToStream.mock.calls[0]![0].wakeSourceContextName).toBe("platform-operations");
    expect(metadata.sources).toEqual([
      { sourceContextName: "platform-operations", eventIds: ["evt_risk"], maxGlobalPosition: "77" },
    ]);
  });
});
