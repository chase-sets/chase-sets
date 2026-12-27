import { describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createRepricingPolicyRuntime, PolicyControlValidationError } from "./runtime";
import type { CatalogCategoryAncestryReader } from "../domain/category-labels";
import { RepricingPolicyValidationError, type ReviseRepricingPolicyCommand } from "../domain/domain";
import {
  createMemoryRepricingConfigurationWriter,
  createConfigurationPoolFixture,
  withMemoryConfigurationTransactions,
} from "../tests/configuration-fixture";
import { createRepricingConfigurationWriter } from "./configuration";

const context: EventStoreContext = {
  tenantId: "ten_1" as never,
  audit: {
    performedByUserId: "usr_1" as never,
    forAccountId: "acc_seller" as never,
  },
};

function createMemoryEventStore() {
  const streams = new Map<string, StoredEvent[]>();
  const allEvents: StoredEvent[] = [];

  const store: EventStore = {
    appendToStream: async (input: AppendToStreamInput) => {
      const existing = streams.get(input.streamId) ?? [];
      const stored = input.events.map((event, index) => {
        const streamVersion = existing.length + index + 1;
        return {
          eventId: `evt_${allEvents.length + index + 1}` as never,
          streamId: input.streamId,
          streamVersion,
          globalPosition: String(allEvents.length + index + 1) as never,
          tenantId: input.context.tenantId,
          eventType: event.eventType,
          payload: event.payload,
          metadata: event.metadata ?? {},
          occurredAt: new Date().toISOString() as never,
          recordedAt: new Date().toISOString() as never,
          performedByUserId: input.context.audit.performedByUserId,
          forAccountId: input.context.audit.forAccountId,
        } satisfies StoredEvent;
      });
      streams.set(input.streamId, [...existing, ...stored]);
      allEvents.push(...stored);
      return stored;
    },
    readStream: async ({ streamId }) => streams.get(streamId) ?? [],
    readAll: async () => allEvents,
  };

  return { store: withMemoryConfigurationTransactions(store), allEvents };
}

function queryStub(rows: readonly Record<string, unknown>[] = []): PgQueryable {
  return { query: async <T>() => ({ rows: rows as T[] }) };
}

function createRuntime(db: PgQueryable = queryStub(), catalogCategoryAncestry?: CatalogCategoryAncestryReader) {
  const eventStore = createMemoryEventStore();
  return {
    services: createRepricingPolicyRuntime({
      eventStore: eventStore.store,
      db,
      configuration: createMemoryRepricingConfigurationWriter(eventStore.store),
      goalAdoptions: async () => [],
      ...(catalogCategoryAncestry ? { catalogCategoryAncestry } : {}),
    }),
    events: eventStore.allEvents,
  };
}

const rule = {
  conditions: [],
  directive: {
    currencyCode: "USD",
    anchorChain: [{ source: "market-estimate" as const }],
    offset: { mode: "percent" as const, percent: -1 },
    floor: { mode: "absolute" as const, amount: "5.00" },
    ceiling: null,
    tolerance: { mode: "percent" as const, percent: 2 },
    rounding: { mode: "none" as const },
    maxMovePercent: 10,
    terminal: { kind: "hold" as const },
  },
};

describe("createRepricingPolicyRuntime", () => {
  describe("listCategories", () => {
    const singles = (id: string) => ({ id, name: "Singles", status: "active", listingCount: 1 });
    const db = queryStub([singles("p"), singles("m")]);
    const unplaced = [
      { ...singles("m"), path: null, label: "Singles" },
      { ...singles("p"), path: null, label: "Singles" },
    ];

    it("asks Catalog once for the categories it lists and labels each with its game", async () => {
      const ancestry = vi.fn<CatalogCategoryAncestryReader>(async () => [
        { id: "p", name: "Singles", parentId: "pokemon", status: "active" },
        { id: "pokemon", name: "Pokemon TCG", parentId: null, status: "active" },
        { id: "m", name: "Singles", parentId: "magic", status: "active" },
        { id: "magic", name: "Magic: The Gathering", parentId: null, status: "archived" },
      ]);
      await expect(createRuntime(db, ancestry).services.listCategories("acc_seller")).resolves.toEqual([
        { ...singles("m"), path: ["Magic: The Gathering"], label: "Magic: The Gathering Singles" },
        { ...singles("p"), path: ["Pokemon TCG"], label: "Pokemon TCG Singles" },
      ]);
      expect(ancestry).toHaveBeenCalledExactlyOnceWith(["p", "m"]);
    });

    it("still lists them by bare name when Catalog cannot be read, and logs no message", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const failing = async () => {
        throw Object.assign(new Error("connection to catalog.internal refused"), { code: "ECONNREFUSED" });
      };
      await expect(createRuntime(db, failing).services.listCategories("acc_seller")).resolves.toEqual(unplaced);
      expect(warn.mock.calls).toEqual([
        [
          "pricing.repricing-categories.ancestry-read-failed",
          { status: "failed", name: "Error", code: "ECONNREFUSED" },
        ],
      ]);
      warn.mockRestore();
    });

    it("does not wait on a Catalog read that never answers", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const listed = createRuntime(db, () => new Promise(() => undefined)).services.listCategories("acc_seller");
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(listed).resolves.toEqual(unplaced);
        expect(warn.mock.calls).toEqual([
          [
            "pricing.repricing-categories.ancestry-read-failed",
            { status: "timeout", name: undefined, code: undefined },
          ],
        ]);
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("lists them by bare name where the host supplies no Catalog read", async () => {
      await expect(createRuntime(db).services.listCategories("acc_seller")).resolves.toEqual(unplaced);
    });
  });

  it("accepts and installs halt and lifecycle writes with only the owner connection available", async () => {
    let leased = false;
    const oneSlotPool: PgTransactionalPool = {
      async query() {
        if (leased) throw new Error("The only owner connection is leased.");
        return { rows: [] };
      },
      async connect() {
        if (leased) throw new Error("The only owner connection is leased.");
        leased = true;
        return {
          ...queryStub(),
          release: () => {
            leased = false;
          },
        };
      },
    };
    const memory = createMemoryEventStore();
    const fixture = createConfigurationPoolFixture(oneSlotPool);
    const runtime = createRepricingPolicyRuntime({
      eventStore: {
        ...memory.store,
        async readStream(input) {
          await fixture.pool.query("SELECT synthetic_event_stream");
          return memory.store.readStream(input);
        },
        async readStreamInTransaction(client, input) {
          expect(leased).toBe(true);
          await client.query("SELECT synthetic_event_stream");
          return memory.store.readStream(input);
        },
      },
      configuration: createRepricingConfigurationWriter({ ...fixture, eventStore: memory.store }),
      db: fixture.pool,
      goalAdoptions: async () => [],
    });
    const accountId = "acc_seller";
    const policyId = "rpp_one_slot";
    await runtime.commandHandler({
      streamId: runtime.streamIdForPolicy(policyId),
      context,
      command: {
        type: "CreateRepricingPolicy",
        policyId,
        accountId,
        name: "Synthetic",
        scope: { kind: "all-listings" },
        rules: [rule],
        maxChangesPerDay: 25,
        createdAt: "2026-11-17T00:00:00Z",
      },
    });
    expect(await runtime.setHalt(accountId, true, context, "synthetic-one-slot-halt")).toMatchObject({
      status: "applied",
      installedRevision: 1,
      state: { engaged: true },
    });
    expect(
      await runtime.executeOwnedRepricingPolicy({
        policyId,
        accountId,
        context,
        requestKey: "synthetic-one-slot-pause",
        command: { type: "PauseRepricingPolicy", pausedAt: "2026-11-17T00:01:00Z" },
      }),
    ).toMatchObject({ status: "applied", installedRevision: 2, state: { status: "paused" } });
    expect(memory.allEvents.map((event) => event.eventType)).toEqual([
      "pricing.repricing-policy.created",
      "pricing.repricing-halt.engaged",
      "pricing.repricing-policy.paused",
    ]);
    expect(leased).toBe(false);
  });

  it("blocks a pending Apply Goal under the installed halt but replays the terminal receipt without a halt read", async () => {
    const { store, allEvents } = createMemoryEventStore();
    const fixture = createConfigurationPoolFixture();
    let transactionalReads = 0;
    const runtime = createRepricingPolicyRuntime({
      eventStore: {
        ...store,
        readStreamInTransaction(client, input) {
          transactionalReads++;
          return store.readStreamInTransaction(client, input);
        },
      },
      configuration: createRepricingConfigurationWriter({ ...fixture, eventStore: store }),
      db: fixture.pool,
      goalAdoptions: async () => [],
    });
    const accountId = "acc_seller";
    const policyId = "rpp_guarded";
    const body = { scope: { kind: "all-listings" as const }, rules: [rule], maxChangesPerDay: 25 };
    await runtime.commandHandler({
      streamId: runtime.streamIdForPolicy(policyId),
      context,
      command: {
        ...body,
        type: "CreateRepricingPolicy",
        policyId,
        accountId,
        name: "Installed",
        createdAt: "2026-11-17T00:00:00Z",
      },
    });
    const requestKey = "synthetic-guarded-goal";
    const fingerprint = "synthetic-apply-goal-fingerprint";
    const retry = () => runtime.retryPolicyConfiguration(accountId, policyId, requestKey, fingerprint);
    fixture.control.pending = true;
    const pending = await runtime.executeOwnedRepricingPolicy({
      policyId,
      accountId,
      context,
      requestKey,
      requestFingerprint: fingerprint,
      requireReleasedHalt: true,
      command: { ...body, type: "ReviseRepricingPolicy", name: "Revised", revisedAt: "2026-11-17T00:01:00Z" },
    });
    expect(pending).toEqual({ status: "accepted-pending", requestKey, requestedRevision: 2 });
    fixture.control.pending = false;
    await runtime.setHalt(accountId, true, context, "synthetic-engage");
    expect(await retry()).toEqual(pending);
    expect(await runtime.getPolicyConfigurationStatus(accountId, policyId)).toMatchObject({
      installedRevision: 1,
      requestedRevision: 2,
      installedState: { name: "Installed" },
      request: pending,
    });
    const reviseEvents = () => allEvents.filter((event) => event.eventType === "pricing.repricing-policy.revised");
    expect(reviseEvents()).toHaveLength(0);
    await runtime.setHalt(accountId, false, context, "synthetic-release");
    const applied = await retry();
    expect(applied).toMatchObject({ status: "applied", requestKey, installedRevision: 2, state: { name: "Revised" } });
    await runtime.setHalt(accountId, true, context, "synthetic-engage-again");
    const readsBeforeReplay = transactionalReads;
    expect(await retry()).toEqual(applied);
    expect(transactionalReads).toBe(readsBeforeReplay);
    expect(reviseEvents()).toHaveLength(1);
  });

  it("keeps pending lifecycle and revision requests out of installed policy and replays only their own outcome", async () => {
    const memory = createMemoryEventStore();
    const fixture = createConfigurationPoolFixture();
    const runtime = () =>
      createRepricingPolicyRuntime({
        eventStore: memory.store,
        db: queryStub(),
        goalAdoptions: async () => [],
        configuration: createRepricingConfigurationWriter({
          ...fixture,
          eventStore: {
            appendToStreamInTransaction: async (_: unknown, input: AppendToStreamInput) =>
              memory.store.appendToStream(input),
          },
        }),
      });
    await runtime().commandHandler({
      streamId: runtime().streamIdForPolicy("rpp_pending"),
      context,
      command: {
        type: "CreateRepricingPolicy",
        policyId: "rpp_pending",
        accountId: "acc_seller",
        name: "Installed",
        scope: { kind: "all-listings" },
        rules: [rule],
        maxChangesPerDay: 25,
        createdAt: "2026-11-17T00:00:00Z",
      },
    });
    fixture.control.pending = true;
    const pause = () =>
      runtime().executeOwnedRepricingPolicy({
        policyId: "rpp_pending",
        accountId: "acc_seller",
        context,
        requestKey: "synthetic-pause",
        command: { type: "PauseRepricingPolicy", pausedAt: "2026-11-17T00:01:00Z" },
      });
    expect(await pause()).toMatchObject({ status: "accepted-pending", requestedRevision: 2 });
    expect((await runtime().loadOwnedRepricingPolicy("rpp_pending", "acc_seller"))!.state).toMatchObject({
      name: "Installed",
      status: "active",
    });
    const revise = () =>
      runtime().executeOwnedRepricingPolicy({
        policyId: "rpp_pending",
        accountId: "acc_seller",
        context,
        requestKey: "synthetic-revise",
        command: {
          type: "ReviseRepricingPolicy",
          name: "Replacement",
          scope: { kind: "all-listings" },
          rules: [rule],
          maxChangesPerDay: 25,
          revisedAt: "2026-11-17T00:02:00Z",
        },
      });
    expect(await revise()).toMatchObject({ status: "accepted-pending", requestedRevision: 3 });
    expect(await pause()).toMatchObject({
      status: "superseded-by-revision",
      requestedRevision: 2,
      replacingRevision: 3,
    });
    expect(await runtime().listConfigurationRequests("acc_seller")).toEqual([
      { status: "accepted-pending", requestKey: "synthetic-revise", requestedRevision: 3 },
    ]);
    fixture.control.pending = false;
    const applied = await revise();
    expect(applied).toMatchObject({
      status: "applied",
      installedRevision: 3,
      state: { name: "Replacement", status: "active" },
    });
    expect(await revise()).toEqual(applied);
    expect((await runtime().loadOwnedRepricingPolicy("rpp_pending", "acc_seller"))!.state).toMatchObject({
      name: "Replacement",
      status: "active",
    });
    expect(memory.allEvents.map((event) => event.eventType)).toEqual([
      "pricing.repricing-policy.created",
      "pricing.repricing-policy.revised",
    ]);
  });
  it("keeps an installed halt engaged through pending release, restart, supersession and original-key replay", async () => {
    const memory = createMemoryEventStore();
    const fixture = createConfigurationPoolFixture();
    const store = {
      appendToStreamInTransaction: async (_: unknown, input: AppendToStreamInput) => memory.store.appendToStream(input),
    };
    const runtime = () =>
      createRepricingPolicyRuntime({
        eventStore: memory.store,
        db: queryStub(),
        goalAdoptions: async () => [],
        configuration: createRepricingConfigurationWriter({ ...fixture, eventStore: store }),
      });
    const engaged = await runtime().setHalt("acc_seller", true, context, "engage");
    expect(engaged).toMatchObject({ status: "applied", installedRevision: 1, state: { engaged: true } });
    fixture.control.pending = true;
    const released = await runtime().setHalt("acc_seller", false, context, "release");
    expect(released).toEqual({ status: "accepted-pending", requestedRevision: 2, requestKey: "release" });
    expect(await runtime().getHalt("acc_seller")).toMatchObject({ engaged: true });
    expect(await runtime().getHaltConfigurationStatus("acc_seller")).toEqual({
      installedRevision: 1,
      installedState: expect.objectContaining({ engaged: true }),
      requestedRevision: 2,
      request: released,
    });
    expect(await runtime().setHalt("acc_seller", false, context, "release")).toEqual(released);
    await expect(runtime().setHalt("acc_seller", true, context, "release")).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    const replacement = await runtime().setHalt("acc_seller", true, context, "replacement");
    expect(replacement).toMatchObject({ status: "accepted-pending", requestedRevision: 3 });
    const superseded = await runtime().setHalt("acc_seller", false, context, "release");
    expect(superseded).toEqual({
      status: "superseded-by-revision",
      requestKey: "release",
      requestedRevision: 2,
      replacingRevision: 3,
    });
    fixture.control.pending = false;
    expect(await runtime().setHalt("acc_seller", true, context, "replacement")).toMatchObject({
      status: "applied",
      installedRevision: 3,
      state: { engaged: true },
    });
    expect(await runtime().setHalt("acc_seller", true, context, "engage")).toEqual(engaged);
    expect(await runtime().setHalt("acc_seller", false, context, "release")).toEqual(superseded);
    expect(await runtime().getHalt("acc_seller")).toMatchObject({ engaged: true });
    expect(memory.allEvents.map((event) => event.eventType)).toEqual(["pricing.repricing-halt.engaged"]);
    const releaseRow = [...fixture.rows.values()].find((row) => row.request_key === "release")!;
    releaseRow.receipt = { ...superseded, replacingRevision: 200 };
    await expect(runtime().setHalt("acc_seller", false, context, "release")).rejects.toThrow(
      "Corrupt Pricing configuration supersession",
    );
    expect(await runtime().getHaltConfigurationStatus("acc_seller")).toMatchObject({
      installedRevision: 3,
      requestedRevision: 3,
      installedState: { engaged: true },
    });
    expect(memory.allEvents.map((event) => event.eventType)).toEqual(["pricing.repricing-halt.engaged"]);
  });
  it("rejects a supersession receipt pointing anywhere but its direct successor in the verified history", async () => {
    const memory = createMemoryEventStore();
    const fixture = createConfigurationPoolFixture();
    const services = createRepricingPolicyRuntime({
      eventStore: memory.store,
      db: fixture.pool,
      goalAdoptions: async () => [],
      configuration: createRepricingConfigurationWriter({ ...fixture, eventStore: memory.store }),
    });
    const first = () => services.setHalt("acc_seller", true, context, "synthetic-first");
    const second = () => services.setHalt("acc_seller", false, context, "synthetic-second");
    const third = () => services.setHalt("acc_seller", true, context, "synthetic-third");

    fixture.control.pending = true;
    expect(await first()).toMatchObject({ status: "accepted-pending", requestedRevision: 1 });
    expect(await second()).toMatchObject({ status: "accepted-pending", requestedRevision: 2 });
    fixture.control.pending = false;
    const installed = await third();
    expect(installed).toMatchObject({ status: "applied", installedRevision: 3, state: { engaged: true } });
    expect(await third()).toEqual(installed);

    const firstReceipt = await first();
    expect(firstReceipt).toEqual({
      status: "superseded-by-revision",
      requestKey: "synthetic-first",
      requestedRevision: 1,
      replacingRevision: 2,
    });
    expect(await second()).toEqual({
      status: "superseded-by-revision",
      requestKey: "synthetic-second",
      requestedRevision: 2,
      replacingRevision: 3,
    });

    const status = await services.getHaltConfigurationStatus("acc_seller");
    expect(status).toMatchObject({ installedRevision: 3, requestedRevision: 3, installedState: { engaged: true } });
    expect(memory.allEvents.map((event) => event.eventType)).toEqual(["pricing.repricing-halt.engaged"]);
    const events = [...memory.allEvents];
    const firstRow = [...fixture.rows.values()].find((row) => row.request_key === "synthetic-first")!;
    for (const replacingRevision of [200, 3]) {
      firstRow.receipt = { ...firstReceipt, replacingRevision };
      await expect(first()).rejects.toThrow("Corrupt Pricing configuration supersession");
      expect(await services.getHaltConfigurationStatus("acc_seller")).toEqual(status);
      expect(memory.allEvents).toEqual(events);
    }
  });
  it("rejects partial or corrupt durable receipts rather than reporting installation", async () => {
    const memory = createMemoryEventStore();
    const fixture = createConfigurationPoolFixture();
    const configuration = createRepricingConfigurationWriter({
      ...fixture,
      eventStore: {
        appendToStreamInTransaction: async (_: unknown, input: AppendToStreamInput) =>
          memory.store.appendToStream(input),
      },
    });
    const services = createRepricingPolicyRuntime({
      eventStore: memory.store,
      db: queryStub(),
      goalAdoptions: async () => [],
      configuration,
    });
    await services.setHalt("acc_seller", true, context, "synthetic-corrupt");
    const row = [...fixture.rows.values()][0]!;
    const original = row.receipt;
    for (const receipt of [
      { requestKey: "synthetic-corrupt", requestedRevision: Number.MAX_SAFE_INTEGER, status: "accepted-pending" },
      {
        requestKey: "synthetic-corrupt",
        requestedRevision: 1,
        installedRevision: 1,
        status: "applied",
        state: { engaged: "false" },
      },
      {
        requestKey: "synthetic-corrupt",
        requestedRevision: 1,
        installedRevision: 1,
        status: "applied",
        state: { engaged: false, engagedAt: null, releasedAt: null },
      },
    ]) {
      row.receipt = receipt;
      await expect(services.setHalt("acc_seller", true, context, "synthetic-corrupt")).rejects.toThrow();
      expect(await services.getHalt("acc_seller")).toMatchObject({ engaged: true });
    }
    row.receipt = original;
    row.prepared += " ";
    await expect(services.setHalt("acc_seller", true, context, "synthetic-corrupt")).rejects.toThrow(
      "Corrupt Pricing configuration request",
    );
    fixture.rows.clear();
    await expect(services.getHaltConfigurationStatus("acc_seller")).rejects.toThrow(
      "Partial Pricing configuration history",
    );
  });
  it("domain validation details keep the intentional tag as cause without rewrapping raw messages", async () => {
    const { services } = createRuntime();
    await services.commandHandler({
      streamId: services.streamIdForPolicy("rpp_validation"),
      context,
      command: {
        type: "CreateRepricingPolicy",
        policyId: "rpp_validation",
        accountId: "acc_seller",
        name: "Synthetic",
        scope: { kind: "all-listings" },
        rules: [rule],
        maxChangesPerDay: 25,
        createdAt: "2026-09-27T00:00:00Z",
      },
    });
    const command: ReviseRepricingPolicyCommand = {
      type: "ReviseRepricingPolicy",
      name: "Synthetic",
      scope: { kind: "all-listings" },
      rules: [],
      maxChangesPerDay: 25,
      revisedAt: "2026-09-27T00:00:01Z",
    };
    await expect(
      services.executeOwnedRepricingPolicy({ policyId: "rpp_validation", accountId: "acc_seller", context, command }),
    ).rejects.toMatchObject({
      message: "Invalid policy command.",
      cause: expect.any(RepricingPolicyValidationError),
    });
    const malformed = {
      ...command,
      scope: { kind: "synthetic-internal-sentinel" },
    } as unknown as ReviseRepricingPolicyCommand;
    let caught: unknown;
    try {
      await services.executeOwnedRepricingPolicy({
        policyId: "rpp_validation",
        accountId: "acc_seller",
        context,
        command: malformed,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PolicyControlValidationError);
    expect((caught as PolicyControlValidationError).message).toBe("Invalid policy command.");
    expect((caught as PolicyControlValidationError).cause).not.toBeInstanceOf(RepricingPolicyValidationError);
  });
  it("dispatches lifecycle commands through the command handler onto a per-policy stream", async () => {
    const { services, events } = createRuntime();
    const streamId = services.streamIdForPolicy("rpp_1");

    const created = await services.commandHandler({
      streamId,
      command: {
        type: "CreateRepricingPolicy",
        policyId: "rpp_1" as never,
        accountId: "acc_seller" as never,
        name: "Base policy",
        scope: { kind: "all-listings" },
        rules: [rule],
        maxChangesPerDay: 25,
        createdAt: "2026-07-11T00:00:00.000Z",
      },
      context,
    });
    expect(created.newEvents).toHaveLength(1);
    expect(created.state.status).toBe("active");

    await services.commandHandler({
      streamId,
      command: { type: "PauseRepricingPolicy", pausedAt: "2026-07-12T00:00:00.000Z" },
      context,
    });
    const resumed = await services.commandHandler({
      streamId,
      command: { type: "ResumeRepricingPolicy", resumedAt: "2026-07-13T00:00:00.000Z" },
      context,
    });
    expect(resumed.state.status).toBe("active");

    const deleted = await services.commandHandler({
      streamId,
      command: { type: "DeleteRepricingPolicy", deletedAt: "2026-07-14T00:00:00.000Z" },
      context,
    });
    expect(deleted.state.status).toBe("deleted");

    expect(events.map((event) => event.eventType)).toEqual([
      "pricing.repricing-policy.created",
      "pricing.repricing-policy.paused",
      "pricing.repricing-policy.resumed",
      "pricing.repricing-policy.deleted",
    ]);
    expect(events.every((event) => event.streamId === streamId)).toBe(true);
  });

  it("exposes policy and halt projectors", () => {
    const { services } = createRuntime();
    expect(services.projectors).toHaveLength(2);
    expect(services.projectors[0]?.projectionName).toBe("pricing-repricing-policy-projection");
  });

  it("delegates read-model queries to the injected database", async () => {
    const db = queryStub([
      {
        policy_id: "rpp_1",
        seller_account_id: "acc_seller",
        name: "Base policy",
        status: "active",
        scope_kind: "all-listings",
        scope_category_ids: null,
        scope_listing_ids: null,
        excluded_listing_ids: [],
        rules: [rule],
        max_changes_per_day: 25,
        created_at: "2026-07-11T00:00:00.000Z",
        updated_at: "2026-07-11T00:00:00.000Z",
      },
    ]);
    const { services } = createRuntime(db);
    const policies = await services.listAccountRepricingPolicies({ accountId: "acc_seller" });
    expect(policies).toEqual([
      {
        authoringIntent: null,
        policyId: "rpp_1",
        sellerAccountId: "acc_seller",
        name: "Base policy",
        status: "active",
        scope: { kind: "all-listings" },
        excludedListingIds: [],
        rules: [rule],
        maxChangesPerDay: 25,
        createdAt: "2026-07-11T00:00:00.000Z",
        updatedAt: "2026-07-11T00:00:00.000Z",
      },
    ]);
  });
});
