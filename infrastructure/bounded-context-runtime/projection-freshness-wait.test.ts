import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventCoreMock, createEventCorePostgresMock, resetMockPoolState } from "./index-test-harness";

vi.mock("@chase-sets/event-core", () => createEventCoreMock());
vi.mock("@chase-sets/event-core-postgres", () => createEventCorePostgresMock());

import { ProjectionFreshnessTimeoutError, waitForProjectionFreshness } from "./index";

// The rule itself runs against Postgres in handled-event-waits.db.test.ts.
describe("freshness by handled events", () => {
  function fixture() {
    const checkpoints = [{ rows: [] }, { rows: [{ checkpoint_key: "orders:ordering:v1", checkpoint: "8" }] }];
    const source = { head: "9", events: [] as Record<string, string>[] };
    const query = vi.fn(
      async (text: string): Promise<unknown> =>
        text.includes("pg_sequence_last_value")
          ? [{ rows: [] }, { rows: [{ head: source.head }] }]
          : text.includes("FROM event_store_events")
            ? [{ rows: [] }, { rows: source.events }]
            : checkpoints,
    );
    const pool = { query } as never;
    const runner = {
      sourceContextName: "ordering",
      checkpointKey: "orders:ordering:v1",
      eventTypes: ["ordering.order-placed"] as readonly string[] | undefined,
      streamPrefixes: ["ordering."] as readonly string[] | undefined,
      getSourcePool: () => pool,
      refreshStatus: async () => ({
        lastGlobalPosition: "8",
        state: "behind",
        lastError: null,
      }),
    };
    const group = {
      targetContextName: "ordering",
      projectionName: "orders",
      projectionRevision: 1,
      handlerKind: "projection",
      targetPool: pool,
      subscriptionRunners: [runner],
    };
    const input = {
      projectionGroups: [group],
      targetContextNames: ["ordering"],
      dependencies: [{ targetContextName: "ordering", projectionName: "orders" }],
      receipt: {
        observedAtMs: 1,
        sources: [{ sourceContextName: "ordering", maxGlobalPosition: "9", eventIds: ["evt_9"] }],
      },
      timeoutMs: 0,
      pollIntervalMs: 1,
      handledEventsOnly: true,
    };
    return { source, query, runner, group, input };
  }
  const kept = { skipped: 0, keptCheckpointRule: 1, queryFailed: false };

  it("asks nothing and says nothing unless it is turned on", async () => {
    const { input, query } = fixture();
    for (const handledEventsOnly of [undefined, false]) {
      const refused = await waitForProjectionFreshness({ ...input, handledEventsOnly }).catch((error) => error);
      expect(refused).toBeInstanceOf(ProjectionFreshnessTimeoutError);
      expect(refused.details).not.toHaveProperty("handledEventWaits");
      expect(refused.details.pending).toEqual([expect.objectContaining({ requiredGlobalPosition: "9" })]);
    }
    expect(query).not.toHaveBeenCalled();
    await expect(waitForProjectionFreshness(input)).resolves.toEqual({
      handledEventWaits: { skipped: 1, keptCheckpointRule: 0, queryFailed: false },
    });
    expect(query).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["its event types are unknown", { eventTypes: undefined }],
    ["it selects no event type", { eventTypes: [] }],
    ["it selects no stream", { streamPrefixes: [] }],
    ["its source is unknown", { getSourcePool: undefined }],
    ["its checkpoint has a name that code would not give it", { checkpointKey: "orders:ordering:v1') --" }],
  ])("keeps the checkpoint rule, unasked, when %s", async (_why, change) => {
    const { input, runner, query } = fixture();
    Object.assign(runner, change);
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({ details: { handledEventWaits: kept } });
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["a head it does not have", null],
    ["a head below the receipt", "8"],
  ])("keeps the checkpoint rule, without a scan, when the source answers %s", async (_what, head) => {
    const { source, input, query } = fixture();
    source.head = head as string;
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({
      details: { handledEventWaits: { ...kept, queryFailed: head === null } },
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("reads every stream when the subscription names no prefix", async () => {
    const { source, input, runner } = fixture();
    runner.streamPrefixes = undefined;
    source.events = [{ position: "9", event_type: "ordering.order-placed", stream_id: "other-1" }];
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({
      details: { handledEventWaits: { skipped: 0, keptCheckpointRule: 0, queryFailed: false } },
    });
  });

  it.each([
    ["reaction", 1],
    ["reader", 2],
  ])("leaves a reaction and what reads after it to their own rules: the %s", async (who, pending) => {
    const { input, group, query } = fixture();
    const reaction = {
      ...group,
      projectionName: "reaction",
      handlerKind: "reaction",
      subscriptionRunners: [
        {
          ...group.subscriptionRunners[0]!,
          readReceiptApplicationOutputs: async () => ({ state: "pending" as const, outputPositions: [] }),
        },
      ],
    };
    const dependencies = [{ targetContextName: "ordering", projectionName: "reaction" }, ...input.dependencies];
    await expect(
      waitForProjectionFreshness(
        who === "reader"
          ? { ...input, projectionGroups: [reaction, group], dependencies }
          : { ...input, projectionGroups: [reaction], dependencies: undefined },
      ),
    ).rejects.toMatchObject({
      details: { handledEventWaits: { skipped: 0, keptCheckpointRule: pending, queryFailed: false } },
    });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("reaction output freshness", () => {
  function fixture() {
    const reaction = {
      sourceContextName: "marketplace",
      checkpointKey: "reaction:marketplace:v1",
      refreshStatus: vi.fn(async () => ({ lastGlobalPosition: "1000", state: "degraded", lastError: "private" })),
      readReceiptApplicationOutputs: vi.fn(async (_ids: readonly string[]) => ({
        state: "applied" as "applied" | "pending" | "failed",
        outputPositions: ["20"],
      })),
    };
    const destination = {
      sourceContextName: "ordering",
      checkpointKey: "orders:ordering:v1",
      refreshStatus: vi.fn(async () => ({ lastGlobalPosition: "19", state: "behind", lastError: null })),
      readOutputApplicationStatus: vi.fn(async (_positions: readonly string[]) => ({
        failed: false,
        requiredGlobalPosition: "20" as string | null,
      })),
    };
    return {
      reaction,
      destination,
      input: {
        projectionGroups: [
          {
            targetContextName: "ordering",
            projectionName: "reaction",
            handlerKind: "reaction",
            subscriptionRunners: [reaction],
          },
          { targetContextName: "ordering", projectionName: "orders", subscriptionRunners: [destination] },
        ],
        targetContextNames: ["ordering"],
        dependencies: [
          { targetContextName: "ordering", projectionName: "reaction" },
          { targetContextName: "ordering", projectionName: "orders" },
        ],
        receipt: {
          observedAtMs: 1,
          sources: [{ sourceContextName: "marketplace", maxGlobalPosition: "1000", eventIds: ["accepted"] }],
        },
        timeoutMs: 0,
        pollIntervalMs: 1,
      },
    };
  }

  it("holds the destination at its recorded position, never the independent receipt position", async () => {
    const { input, destination } = fixture();
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({
      name: "ProjectionFreshnessTimeoutError",
      details: { pending: [expect.objectContaining({ projectionName: "orders", requiredGlobalPosition: "20" })] },
    });
    expect(destination.readOutputApplicationStatus).toHaveBeenCalledWith(["20"]);
    destination.refreshStatus.mockResolvedValue({ lastGlobalPosition: "20", state: "caught-up", lastError: null });
    await expect(waitForProjectionFreshness(input)).resolves.toEqual({});
  });

  it.each(["missing", "NULL"])("pends on a %s reaction output record despite its checkpoint", async () => {
    const { input, reaction, destination } = fixture();
    reaction.readReceiptApplicationOutputs.mockResolvedValue({ state: "pending", outputPositions: [] });
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({
      name: "ProjectionFreshnessTimeoutError",
      details: { pending: [expect.objectContaining({ projectionName: "reaction" })] },
    });
    expect(destination.readOutputApplicationStatus).not.toHaveBeenCalled();
  });

  it("requires the reaction checkpoint even when its output record is applied", async () => {
    const { input, reaction } = fixture();
    reaction.refreshStatus.mockResolvedValue({ lastGlobalPosition: "999", state: "behind", lastError: "private" });
    await expect(waitForProjectionFreshness(input)).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
  });

  it("refuses receipt-scoped reaction failure immediately, even below its checkpoint", async () => {
    const { input, reaction } = fixture();
    reaction.refreshStatus.mockResolvedValue({ lastGlobalPosition: "0", state: "degraded", lastError: "private" });
    reaction.readReceiptApplicationOutputs.mockResolvedValue({ state: "failed", outputPositions: [] });
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({
      name: "ProjectionFreshnessFailedError",
      details: { pending: [expect.objectContaining({ projectionName: "reaction" })] },
    });
  });

  it("refuses destination poison or deferral only after reaching its exact output target", async () => {
    const { input, destination } = fixture();
    destination.readOutputApplicationStatus.mockResolvedValue({ failed: true, requiredGlobalPosition: "20" });
    await expect(waitForProjectionFreshness(input)).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
    destination.refreshStatus.mockResolvedValue({ lastGlobalPosition: "20", state: "degraded", lastError: null });
    await expect(waitForProjectionFreshness(input)).rejects.toMatchObject({ name: "ProjectionFreshnessFailedError" });
  });

  it("has no destination requirement for an empty record or outputs the destination does not handle", async () => {
    const { input, reaction, destination } = fixture();
    reaction.readReceiptApplicationOutputs.mockResolvedValue({ state: "applied", outputPositions: [] });
    await expect(waitForProjectionFreshness(input)).resolves.toEqual({});
    reaction.readReceiptApplicationOutputs.mockResolvedValue({ state: "applied", outputPositions: ["20"] });
    destination.readOutputApplicationStatus.mockResolvedValue({ failed: false, requiredGlobalPosition: null });
    await expect(waitForProjectionFreshness(input)).resolves.toEqual({});
  });

  it("waits for everything a reaction had written when the receipt leaves out a large write's events", async () => {
    const { input, reaction, destination } = fixture();
    const large = {
      ...input,
      receipt: {
        ...input.receipt,
        sources: [{ sourceContextName: "marketplace", maxGlobalPosition: "1000", eventIds: [] }],
      },
    };
    const at = (lastGlobalPosition: string) => ({ lastGlobalPosition, state: "behind", lastError: null });
    const query = vi.fn(async () => ({ rows: [{ last: "40" }] }));
    Object.assign(destination, { getSourcePool: () => ({ query }) });

    reaction.refreshStatus.mockResolvedValue({ lastGlobalPosition: "999", state: "behind", lastError: "private" });
    destination.refreshStatus.mockResolvedValue(at("40"));
    await expect(waitForProjectionFreshness(large)).rejects.toMatchObject({
      details: { pending: [expect.objectContaining({ projectionName: "reaction" })] },
    });
    expect(query).not.toHaveBeenCalled();

    reaction.refreshStatus.mockResolvedValue({ lastGlobalPosition: "1000", state: "caught-up", lastError: "private" });
    destination.refreshStatus.mockResolvedValue(at("39"));
    await expect(waitForProjectionFreshness(large)).rejects.toMatchObject({
      details: { pending: [expect.objectContaining({ projectionName: "orders", requiredGlobalPosition: "40" })] },
    });

    // Other people keep writing; the read waits only for where the events ended when it first looked.
    destination.refreshStatus.mockReset();
    destination.refreshStatus.mockResolvedValueOnce(at("39")).mockResolvedValue(at("40"));
    query.mockReset();
    query.mockResolvedValueOnce({ rows: [{ last: "40" }] }).mockResolvedValue({ rows: [{ last: "75" }] });
    await expect(waitForProjectionFreshness({ ...large, timeoutMs: 100 })).resolves.toBeDefined();
    expect(query).toHaveBeenCalledTimes(1);
    expect(reaction.readReceiptApplicationOutputs).not.toHaveBeenCalled();
    expect(destination.readOutputApplicationStatus).not.toHaveBeenCalled();
  });

  it("keeps a destination's target once it is read, whatever the reaction's record says later", async () => {
    const { input, reaction, destination } = fixture();
    let looks = 0;
    reaction.refreshStatus.mockImplementation(async () => {
      looks += 1;
      if (looks === 1) return { lastGlobalPosition: "0", state: "behind", lastError: "private" };
      if (looks === 3) {
        reaction.readReceiptApplicationOutputs.mockResolvedValue({ state: "applied", outputPositions: ["99999"] });
        destination.refreshStatus.mockResolvedValue({ lastGlobalPosition: "20", state: "caught-up", lastError: null });
      }
      return { lastGlobalPosition: "1000", state: "degraded", lastError: "private" };
    });
    await waitForProjectionFreshness({ ...input, timeoutMs: 100 });
    expect(reaction.readReceiptApplicationOutputs).toHaveBeenCalledTimes(3);
    expect(destination.readOutputApplicationStatus).toHaveBeenLastCalledWith(["20"]);
  });

  it("never takes a large write's readers for fresh when it cannot ask where their events end", async () => {
    const { input, destination } = fixture();
    destination.refreshStatus.mockResolvedValue({ lastGlobalPosition: "40", state: "behind", lastError: null });
    const sources = [{ sourceContextName: "marketplace", maxGlobalPosition: "1000", eventIds: [] }];
    await expect(
      waitForProjectionFreshness({ ...input, receipt: { ...input.receipt, sources } }),
    ).rejects.toMatchObject({ details: { pending: [expect.objectContaining({ projectionName: "orders" })] } });
  });
});

describe("bounded context projection freshness waits", () => {
  beforeEach(() => {
    resetMockPoolState();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for matching projection runners to reach a write receipt", async () => {
    let lastGlobalPosition = "1";
    let refreshCount = 0;

    await waitForProjectionFreshness({
      projectionGroups: [
        {
          targetContextName: "marketplace",
          projectionName: "marketplace-listing-projection",
          subscriptionRunners: [
            {
              sourceContextName: "marketplace",
              refreshStatus: async () => {
                refreshCount += 1;
                if (refreshCount > 1) {
                  lastGlobalPosition = "5";
                }

                return {
                  lastGlobalPosition,
                  state: "behind",
                  lastError: null,
                };
              },
            },
          ],
        },
      ],
      targetContextNames: ["marketplace"],
      receipt: {
        observedAtMs: 1,
        sources: [{ sourceContextName: "marketplace", maxGlobalPosition: "5", eventIds: ["evt_5"] }],
      },
      timeoutMs: 100,
      pollIntervalMs: 1,
    });

    expect(refreshCount).toBe(2);
  });

  it("fails closed when projections do not reach the receipt before timeout", async () => {
    await expect(
      waitForProjectionFreshness({
        projectionGroups: [
          {
            targetContextName: "marketplace",
            projectionName: "marketplace-listing-projection",
            subscriptionRunners: [
              {
                sourceContextName: "marketplace",
                refreshStatus: async () => ({
                  lastGlobalPosition: "1",
                  state: "behind",
                  lastError: null,
                }),
              },
            ],
          },
        ],
        targetContextNames: ["marketplace"],
        receipt: {
          observedAtMs: 1,
          sources: [{ sourceContextName: "marketplace", maxGlobalPosition: "5", eventIds: ["evt_5"] }],
        },
        timeoutMs: 0,
        pollIntervalMs: 1,
      }),
    ).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
  });

  it("returns fresh from an eligible runner's completed receipt applications while its checkpoint is behind", async () => {
    const areReceiptEventsApplied = vi.fn(async () => true);

    await expect(
      waitForProjectionFreshness({
        projectionGroups: [
          {
            targetContextName: "marketplace",
            projectionName: "marketplace-listing-projection",
            subscriptionRunners: [
              {
                sourceContextName: "marketplace",
                inlineApply: true,
                errorPolicy: "strict-per-stream",
                areReceiptEventsApplied,
                refreshStatus: async () => ({
                  lastGlobalPosition: "1",
                  state: "behind",
                  lastError: null,
                }),
              },
            ],
          },
        ],
        targetContextNames: ["marketplace"],
        receipt: {
          observedAtMs: 1,
          sources: [
            {
              sourceContextName: "marketplace",
              maxGlobalPosition: "5",
              eventIds: ["evt_subscribed", "evt_ignored"],
            },
          ],
        },
        timeoutMs: 0,
      }),
    ).resolves.toEqual({});
    expect(areReceiptEventsApplied).toHaveBeenCalledOnce();
    expect(areReceiptEventsApplied).toHaveBeenCalledWith(["evt_subscribed", "evt_ignored"]);
  });

  it("keeps checkpoint-only behavior for receipts without event ids and when the ledger query fails", async () => {
    const noIdsLedgerCheck = vi.fn(async () => true);
    const failedLedgerCheck = vi.fn(async () => {
      throw new Error("ledger unavailable");
    });
    const createInput = (
      eventIds: readonly string[],
      areReceiptEventsApplied: (ids: readonly string[]) => Promise<boolean>,
    ) => ({
      projectionGroups: [
        {
          targetContextName: "marketplace",
          projectionName: "marketplace-listing-projection",
          subscriptionRunners: [
            {
              sourceContextName: "marketplace",
              inlineApply: true,
              areReceiptEventsApplied,
              refreshStatus: async () => ({ lastGlobalPosition: "1", state: "behind", lastError: null }),
            },
          ],
        },
      ],
      targetContextNames: ["marketplace"],
      receipt: {
        observedAtMs: 1,
        sources: [{ sourceContextName: "marketplace", maxGlobalPosition: "5", eventIds }],
      },
      timeoutMs: 0,
      pollIntervalMs: 1,
    });

    await expect(waitForProjectionFreshness(createInput([], noIdsLedgerCheck))).rejects.toBeInstanceOf(
      ProjectionFreshnessTimeoutError,
    );
    expect(noIdsLedgerCheck).not.toHaveBeenCalled();

    await expect(waitForProjectionFreshness(createInput(["evt_5"], failedLedgerCheck))).rejects.toBeInstanceOf(
      ProjectionFreshnessTimeoutError,
    );
    expect(failedLedgerCheck).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "global-strict", group: {}, runner: { errorPolicy: "global-strict" } },
    { label: "side-effect-only", group: { sideEffectOnly: true }, runner: {} },
    { label: "reaction", group: { handlerKind: "reaction" }, runner: {} },
  ])("does not use ledger freshness for $label runner-owned work", async ({ group, runner }) => {
    const areReceiptEventsApplied = vi.fn(async () => true);

    await expect(
      waitForProjectionFreshness({
        projectionGroups: [
          {
            targetContextName: "marketplace",
            projectionName: "marketplace-listing-projection",
            ...group,
            subscriptionRunners: [
              {
                sourceContextName: "marketplace",
                inlineApply: true,
                areReceiptEventsApplied,
                ...runner,
                refreshStatus: async () => ({ lastGlobalPosition: "1", state: "behind", lastError: null }),
              },
            ],
          },
        ],
        targetContextNames: ["marketplace"],
        receipt: {
          observedAtMs: 1,
          sources: [{ sourceContextName: "marketplace", maxGlobalPosition: "5", eventIds: ["evt_5"] }],
        },
        timeoutMs: 0,
      }),
    ).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
    expect(areReceiptEventsApplied).not.toHaveBeenCalled();
  });

  it("waits only for the named dependencies", async () => {
    let checkoutRefreshCount = 0;
    let paymentsRefreshCount = 0;

    const outcome = await waitForProjectionFreshness({
      projectionGroups: [
        {
          targetContextName: "checkout",
          projectionName: "checkout.session-projection",
          subscriptionRunners: [
            {
              sourceContextName: "checkout",
              checkpointKey: "checkout.session-projection:checkout:v1",
              refreshStatus: async () => {
                checkoutRefreshCount += 1;
                return {
                  lastGlobalPosition: checkoutRefreshCount > 1 ? "5" : "1",
                  state: "behind",
                  lastError: null,
                };
              },
            },
          ],
        },
        {
          targetContextName: "payments",
          projectionName: "payments.payment-detail-projection",
          subscriptionRunners: [
            {
              sourceContextName: "payments",
              checkpointKey: "payments.payment-detail-projection:payments:v1",
              refreshStatus: async () => {
                paymentsRefreshCount += 1;
                return {
                  lastGlobalPosition: "0",
                  state: "behind",
                  lastError: null,
                };
              },
            },
          ],
        },
      ],
      targetContextNames: ["checkout", "payments"],
      dependencies: [{ targetContextName: "checkout", projectionName: "checkout.session-projection" }],
      receipt: {
        observedAtMs: 1,
        sources: [
          { sourceContextName: "checkout", maxGlobalPosition: "5", eventIds: ["evt_checkout_5"] },
          { sourceContextName: "payments", maxGlobalPosition: "5", eventIds: ["evt_payment_5"] },
        ],
      },
      timeoutMs: 100,
      pollIntervalMs: 1,
    });

    expect(outcome).toEqual({});
    expect(checkoutRefreshCount).toBe(2);
    expect(paymentsRefreshCount).toBe(0);
  });
});
