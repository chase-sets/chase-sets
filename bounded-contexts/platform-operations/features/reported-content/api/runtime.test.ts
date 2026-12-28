import { describe, expect, it, vi } from "vitest";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createReportedContentRuntime } from "./runtime";
import { createId } from "@chase-sets/primitives/typed-ids";
import { REPORTED_CONTENT_ACTIONS_BY_TARGET_TYPE, REPORTED_CONTENT_TARGET_TYPES } from "./contracts";

// Every target starts queued: the action precondition read finds its row.
function createDeps() {
  const appendToStream = vi.fn().mockResolvedValue([]);
  const eventStore = { appendToStream } as unknown as EventStore;
  const db = { query: vi.fn().mockResolvedValue({ rows: [{}] }) } as unknown as PgQueryable;
  return { eventStore, db, appendToStream };
}

const targetIdPrefix = { listing: "lst", review: "rev", "account-profile": "acc" } as const;

const context = { tenantId: "tnt_1", audit: { performedByUserId: "usr_ops", forAccountId: "acc_ops" } } as never;

describe("reported content runtime moderation actions (m108, #4269)", () => {
  it("action matrix appends the unchanged audit then a directive only for listing unlist", async () => {
    for (const targetType of REPORTED_CONTENT_TARGET_TYPES) {
      for (const action of REPORTED_CONTENT_ACTIONS_BY_TARGET_TYPE[targetType]) {
        const deps = createDeps();
        const params = {
          targetType,
          targetId: createId(targetIdPrefix[targetType]),
          action,
          note: "Operator reason",
          operatorUserId: createId("usr"),
        };
        const result = await createReportedContentRuntime(deps).recordModerationAction(params, context);
        expect(deps.appendToStream).toHaveBeenCalledTimes(1);
        const append = deps.appendToStream.mock.calls[0]![0];
        expect(append).toMatchObject({ expectedVersion: "any", context });
        expect(append.events[0]).toEqual({
          eventType: "platform-operations.reported-content.action-recorded",
          payload: { ...params, ...result },
        });
        expect(append.events.slice(1)).toEqual(
          targetType === "listing" && action === "unlist"
            ? [
                {
                  eventType: "platform-operations.reported-content.listing-removal-directed",
                  payload: {
                    actionId: result.actionId,
                    listingId: params.targetId,
                    operatorUserId: params.operatorUserId,
                    directedAt: result.recordedAt,
                  },
                },
              ]
            : [],
        );
      }
    }
  });

  it.each([
    ["a listing the Create Listing page named", { targetId: "lst_f46cffe263134fbdaa36159b52f24c09" }],
    ["a listing a Sell List confirmation named", { targetId: "lst_slc_chk_01_sll-2" }],
    ["the bootstrap platform admin", { operatorUserId: "usr_platform_admin" }],
  ])("directs the removal for %s", async (_case, overrides) => {
    const deps = createDeps();
    const params = {
      targetType: "listing",
      targetId: createId("lst"),
      action: "unlist" as const,
      note: null,
      operatorUserId: createId("usr"),
      ...overrides,
    };
    const result = await createReportedContentRuntime(deps).recordModerationAction(params, context);
    expect(deps.appendToStream.mock.calls[0]![0].events[1]).toEqual({
      eventType: "platform-operations.reported-content.listing-removal-directed",
      payload: {
        actionId: result.actionId,
        listingId: params.targetId,
        operatorUserId: params.operatorUserId,
        directedAt: result.recordedAt,
      },
    });
  });

  it("rejects invalid listing directive identities before appending either event", async () => {
    for (const overrides of [
      { targetId: "lst_" },
      { targetId: "lst_not valid" },
      { targetId: createId("rev") },
      { operatorUserId: "usr_not valid" },
    ]) {
      const deps = createDeps();
      await expect(
        createReportedContentRuntime(deps).recordModerationAction(
          {
            targetType: "listing",
            targetId: createId("lst"),
            action: "unlist",
            note: null,
            operatorUserId: null,
            ...overrides,
          },
          context,
        ),
      ).rejects.toMatchObject({ code: "invalid-listing-removal-directive" });
      expect(deps.appendToStream).not.toHaveBeenCalled();
    }
  });

  it("refuses an id that is not a moderation action's before it reads or appends anything", async () => {
    for (const actionId of ["", "rca_1", createId("raa"), createId("rca").toLowerCase()]) {
      const deps = createDeps();
      await expect(
        createReportedContentRuntime(deps).recordModerationAction(
          {
            actionId,
            targetType: "listing",
            targetId: createId("lst"),
            action: "dismiss",
            note: null,
            operatorUserId: null,
          },
          context,
        ),
      ).rejects.toMatchObject({ name: "ReportedContentActionRejectedError", code: "invalid-request" });
      expect(deps.db.query).not.toHaveBeenCalled();
      expect(deps.appendToStream).not.toHaveBeenCalled();
    }
  });

  it("preserves a nullable directive actor and propagates the failed atomic append", async () => {
    const deps = createDeps();
    const failure = new Error("append failed");
    deps.appendToStream.mockRejectedValue(failure);
    await expect(
      createReportedContentRuntime(deps).recordModerationAction(
        {
          targetType: "listing",
          targetId: createId("lst"),
          action: "unlist",
          note: null,
          operatorUserId: null,
        },
        context,
      ),
    ).rejects.toBe(failure);
    expect(deps.appendToStream).toHaveBeenCalledTimes(1);
    expect(deps.appendToStream.mock.calls[0]![0].events[1].payload.operatorUserId).toBeNull();
  });

  it("records a review-scoped action with a note", async () => {
    const { eventStore, db, appendToStream } = createDeps();
    const services = createReportedContentRuntime({ eventStore, db });

    await services.recordModerationAction(
      {
        targetType: "review",
        targetId: "rev_1",
        action: "withdraw-review",
        note: "Abusive language.",
        operatorUserId: "usr_ops",
      },
      context,
    );

    expect(appendToStream).toHaveBeenCalledTimes(1);
    const call = appendToStream.mock.calls[0]![0];
    expect(call.streamId).toBe("platform-operations.reported-content-review-rev_1");
    expect(call.events[0].payload).toMatchObject({
      targetType: "review",
      targetId: "rev_1",
      action: "withdraw-review",
      note: "Abusive language.",
    });
  });

  it("rejects a review-scoped action without a note", async () => {
    const { eventStore, db, appendToStream } = createDeps();
    const services = createReportedContentRuntime({ eventStore, db });

    await expect(
      services.recordModerationAction(
        { targetType: "review", targetId: "rev_1", action: "withdraw-review", note: null, operatorUserId: "usr_ops" },
        context,
      ),
    ).rejects.toMatchObject({ code: "note-required" });
    expect(appendToStream).not.toHaveBeenCalled();
  });

  it("rejects a listing-only action against a review target", async () => {
    const { eventStore, db, appendToStream } = createDeps();
    const services = createReportedContentRuntime({ eventStore, db });

    await expect(
      services.recordModerationAction(
        {
          targetType: "review",
          targetId: "rev_1",
          action: "unlist" as never,
          note: "Not applicable.",
          operatorUserId: "usr_ops",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "action-not-allowed" });
    expect(appendToStream).not.toHaveBeenCalled();
  });

  it("rejects a review-only action against a listing target", async () => {
    const { eventStore, db, appendToStream } = createDeps();
    const services = createReportedContentRuntime({ eventStore, db });

    await expect(
      services.recordModerationAction(
        {
          targetType: "listing",
          targetId: "lst_1",
          action: "withdraw-review" as never,
          note: "Not applicable.",
          operatorUserId: "usr_ops",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "action-not-allowed" });
    expect(appendToStream).not.toHaveBeenCalled();
  });

  it("still allows generic listing actions without a note", async () => {
    const { eventStore, db, appendToStream } = createDeps();
    const services = createReportedContentRuntime({ eventStore, db });

    await services.recordModerationAction(
      { targetType: "listing", targetId: "lst_1", action: "dismiss", note: null, operatorUserId: "usr_ops" },
      context,
    );

    expect(appendToStream).toHaveBeenCalledTimes(1);
  });

  it("answers the action's commit receipt, so a read after it waits for it", async () => {
    const { eventStore, db, appendToStream } = createDeps();
    appendToStream.mockImplementation(async ({ streamId, events }) =>
      events.map((event: { eventType: string }, index: number) => ({
        ...event,
        eventId: `evt_${index + 1}`,
        streamId,
        streamVersion: index + 1,
        globalPosition: String(41 + index),
      })),
    );
    const services = createReportedContentRuntime({ eventStore, db });

    const metadata = await runWithEventCommitMetadata(async () => {
      await services.recordModerationAction(
        {
          targetType: "listing",
          targetId: createId("lst"),
          action: "unlist",
          note: null,
          operatorUserId: createId("usr"),
        },
        context,
      );
      return getEventCommitMetadata();
    });

    expect(appendToStream.mock.calls[0]![0].wakeSourceContextName).toBe("platform-operations");
    expect(metadata.sources).toEqual([
      { sourceContextName: "platform-operations", eventIds: ["evt_1", "evt_2"], maxGlobalPosition: "42" },
    ]);
  });
});
