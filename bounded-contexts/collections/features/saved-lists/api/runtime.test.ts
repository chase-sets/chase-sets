import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createSavedListEventCodec } from "../domain/codec";
import { decideSavedList, savedListStreamId } from "../domain/domain";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import type { AccountId, CatalogItemId } from "@chase-sets/primitives/typed-ids";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type {
  SavedListCommandId,
  SavedListId,
  SavedListLineId,
  SavedListProductCatalog,
  SavedListProductSelection,
} from "../domain/contracts";
import { createSavedListRuntime, SavedListAuthorizationError, SavedListIdempotencyConflictError } from "./runtime";

const listId = "svl_test" as SavedListId;
const ownerAccountId = "acc_owner" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_owner" as never, forAccountId: ownerAccountId },
};

function commandId(value: string) {
  return `slc_${value}` as SavedListCommandId;
}

function lineId(value: string) {
  return `sll_${value}` as SavedListLineId;
}

function product(value: string): SavedListProductSelection {
  const catalogItemId = `cat_${value}` as CatalogItemId;
  return {
    catalogItemId,
    productId: `${catalogItemId}::condition:near-mint` as ProductKey,
    selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
  };
}

function activeCatalog(): SavedListProductCatalog {
  return {
    resolveProduct: vi.fn(async (selection: SavedListProductSelection) => ({
      availability: "active" as const,
      product: selection,
    })),
  };
}

async function setup(productCatalog: SavedListProductCatalog = activeCatalog()) {
  const store = createInMemoryEventStore();
  const runtime = createSavedListRuntime({
    eventStore: store.eventStore,
    productCatalog,
    clock: () => "2026-07-13T12:00:00.000Z",
  });
  const created = await runtime.createSavedList(
    { commandId: commandId("create"), listId, ownerAccountId, title: "Trade targets" },
    context,
  );
  return { ...store, runtime, created };
}

async function setupHistory(length: number) {
  const store = await setup();
  const first = store.allEvents[0]!;
  const details = createSavedListEventCodec().encode(
    decideSavedList(store.created.savedList, {
      type: "ChangeSavedListDetails",
      commandId: commandId("history"),
      title: "History",
      changedAt: "2026-07-13T12:00:00.000Z",
    })[0]!,
  );
  const events = [
    first,
    ...Array.from({ length: length - 1 }, (_, index) => ({
      ...first,
      ...details,
      eventId: `evt_history_${index + 2}` as typeof first.eventId,
      streamVersion: index + 2,
      globalPosition: String(index + 2) as typeof first.globalPosition,
      metadata: {},
    })),
  ];
  store.streams.set(savedListStreamId(listId), events);
  store.allEvents.splice(0, store.allEvents.length, ...events);
  return store;
}

describe("Saved List command runtime", () => {
  it("recovery-append-expiry-atomicity merges JSONB option key order without accepting changed selection", async () => {
    const { runtime, streams, allEvents } = await setup();
    const input = {
      listId,
      ownerAccountId,
      operations: [
        { operationId: "one", kind: "add", lineId: lineId("one"), product: product("one"), trackedQuantity: 2 },
      ],
    } as const;
    const first = await runtime.applyLineChanges(
      { ...input, commandId: commandId("jsonb-first"), expectedVersion: 1 },
      context,
    );
    const events = streams.get(savedListStreamId(listId))!;
    const added = events.at(-1)!;
    const selection = product("one");
    events[events.length - 1] = {
      ...added,
      payload: {
        ...added.payload,
        product: {
          ...selection,
          selectedOptions: selection.selectedOptions.map(({ dimensionId, optionId }) => ({ optionId, dimensionId })),
        },
      },
    };
    const merged = await runtime.applyLineChanges(
      {
        ...input,
        commandId: commandId("jsonb-next"),
        expectedVersion: first.savedList.version,
        operations: [{ ...input.operations[0], trackedQuantity: 3 }],
      },
      context,
    );
    expect(merged.receipt.lineResults).toMatchObject([{ status: "merged" }]);
    expect(merged.savedList.lines[0]?.trackedQuantity).toBe(5);
    const count = allEvents.length;
    const changed = await runtime.applyLineChanges(
      {
        ...input,
        commandId: commandId("jsonb-poison"),
        expectedVersion: merged.savedList.version,
        operations: [
          {
            ...input.operations[0],
            product: { ...selection, selectedOptions: [{ dimensionId: "condition", optionId: "damaged" }] },
          },
        ],
      },
      context,
    );
    expect(changed.receipt.lineResults).toMatchObject([{ status: "rejected", error: { code: "invalid-line" } }]);
    expect(changed.savedList.lines[0]?.trackedQuantity).toBe(5);
    expect(allEvents).toHaveLength(count);
  });

  it("saved-list-per-line-recovery", async () => {
    const { runtime, allEvents } = await setup();
    const input = {
      commandId: commandId("recover"),
      listId,
      ownerAccountId,
      expectedVersion: 1,
      operations: [
        { operationId: "one", kind: "add", lineId: lineId("one"), product: product("one"), trackedQuantity: 2 },
        { operationId: "poison", kind: "add", lineId: lineId("bad"), product: product("bad"), trackedQuantity: 0 },
      ],
    } as const;
    const result = await runtime.applyLineChanges(input, context);
    expect(result.receipt.lineResults.map((line) => line.status)).toEqual(["added", "rejected"]);
    const count = allEvents.length;
    await expect(runtime.applyLineChanges({ ...input, expectedVersion: 99 }, context)).resolves.toMatchObject({
      receipt: { replayed: true, lineResults: result.receipt.lineResults },
    });
    await expect(
      runtime.applyLineChanges({ ...input, operations: [input.operations[0]] }, context),
    ).rejects.toBeInstanceOf(SavedListIdempotencyConflictError);
    expect(allEvents).toHaveLength(count);
  });

  it("legacy-receipt-replay", async () => {
    const { runtime, streams, allEvents } = await setup();
    const input = {
      commandId: commandId("legacy"),
      listId,
      ownerAccountId,
      expectedVersion: 1,
      operations: [
        { operationId: "one", kind: "add", lineId: lineId("one"), product: product("one"), trackedQuantity: 2 },
      ],
    } as const;
    await runtime.applyLineChanges(input, context);
    const stable = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
      if (value && typeof value === "object")
        return `{${Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`)
          .join(",")}}`;
      return JSON.stringify(value);
    };
    const events = streams.get(savedListStreamId(listId))!;
    const last = events.at(-1)!;
    const receipt = last.metadata.savedListCommandReceipt as Record<string, unknown>;
    const { fingerprintScheme: _scheme, ...legacy } = receipt;
    const fingerprint = `sha256:${createHash("sha256")
      .update(stable({ kind: "apply-line-changes", input }))
      .digest("hex")}`;
    events[events.length - 1] = { ...last, metadata: { savedListCommandReceipt: { ...legacy, fingerprint } as never } };
    const count = allEvents.length;
    await expect(runtime.applyLineChanges({ ...input, expectedVersion: 77 }, context)).resolves.toMatchObject({
      receipt: { replayed: true },
    });
    await expect(
      runtime.applyLineChanges(
        { ...input, expectedVersion: 77, operations: [{ ...input.operations[0], trackedQuantity: 3 }] },
        context,
      ),
    ).rejects.toBeInstanceOf(SavedListIdempotencyConflictError);
    expect(allEvents).toHaveLength(count);
  });

  it("receipt-only-recovery-poison", async () => {
    const { runtime, streams, eventStore, allEvents } = await setup();
    const input = {
      commandId: commandId("receipt"),
      listId,
      ownerAccountId,
      expectedVersion: 1,
      operations: [
        { operationId: "one", kind: "add", lineId: lineId("one"), product: product("one"), trackedQuantity: 2 },
      ],
    } as const;
    const append = vi.spyOn(eventStore, "appendToStream");
    await expect(runtime.readLineChangesReceipt(input, context)).resolves.toBeNull();
    await runtime.applyLineChanges(input, context);
    append.mockClear();
    await expect(runtime.readLineChangesReceipt({ ...input, expectedVersion: 99 }, context)).resolves.toMatchObject({
      receipt: { replayed: true },
    });
    const events = streams.get(savedListStreamId(listId))!;
    const last = events.at(-1)!;
    events[events.length - 1] = { ...last, metadata: {} };
    await expect(runtime.readLineChangesReceipt(input, context)).rejects.toThrow();
    for (const poison of [
      {},
      { commandId: input.commandId, schemaVersion: 1 },
      { ...(last.metadata.savedListCommandReceipt as object), committedVersion: 999 },
      { ...(last.metadata.savedListCommandReceipt as object), fingerprint: "sha256:forged" },
    ]) {
      events[events.length - 1] = { ...last, metadata: { savedListCommandReceipt: poison as never } };
      await expect(runtime.readLineChangesReceipt(input, context)).rejects.toThrow();
    }
    events[events.length - 1] = { ...last, payload: { ...last.payload, trackedQuantity: 999 } };
    await expect(runtime.readLineChangesReceipt(input, context)).rejects.toThrow();
    expect(append).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(2);
  });
  it("saved-list-history-bound-exact-and-over", async () => {
    const { runtime, allEvents, streams, eventStore } = await setupHistory(50_000);
    const append = vi.spyOn(eventStore, "appendToStream");
    const input = { commandId: commandId("create"), listId, ownerAccountId, title: "Trade targets" } as const;
    await expect(runtime.getOwnerSnapshot({ listId, ownerAccountId }, context)).resolves.toMatchObject({
      version: 50_000,
    });
    await expect(runtime.createSavedList(input, context)).resolves.toMatchObject({
      receipt: { replayed: true, committedVersion: 1 },
      savedList: { version: 50_000 },
    });
    await expect(
      runtime.changeDetails(
        { ...input, commandId: commandId("cross-cap"), expectedVersion: 50_000, title: "Crossing append" },
        context,
      ),
    ).rejects.toMatchObject({ code: "saved-list-history-limit-reached" });
    expect(allEvents).toHaveLength(50_000);
    expect(append).not.toHaveBeenCalled();
    const overflow = { ...allEvents.at(-1)!, streamVersion: 50_001 };
    streams.get(savedListStreamId(listId))!.push(overflow);
    for (const read of [
      () => runtime.getOwnerSnapshot({ listId, ownerAccountId }, context),
      () => runtime.createSavedList(input, context),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: "saved-list-history-limit-reached" });
    }
    expect(append).not.toHaveBeenCalled();
  });

  it("saved-list-complete-receipt-history", async () => {
    const { runtime, eventStore, allEvents } = await setupHistory(501);
    const read = vi.spyOn(eventStore, "readStream");
    const append = vi.spyOn(eventStore, "appendToStream");
    const input = { commandId: commandId("create"), listId, ownerAccountId, title: "Trade targets" } as const;
    await expect(runtime.createSavedList(input, context)).resolves.toMatchObject({
      receipt: { replayed: true },
      savedList: { version: 501 },
    });
    expect(read).toHaveBeenNthCalledWith(1, { streamId: savedListStreamId(listId), fromVersion: 1, limit: 500 });
    expect(read).toHaveBeenNthCalledWith(2, { streamId: savedListStreamId(listId), fromVersion: 501, limit: 500 });
    expect(append).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(501);
  });

  it("saved-list-history-bound-exact-and-over batch-atomic", async () => {
    const { runtime, eventStore, allEvents } = await setupHistory(49_999);
    const append = vi.spyOn(eventStore, "appendToStream");
    await expect(
      runtime.applyLineChanges(
        {
          commandId: commandId("crossing-batch"),
          listId,
          ownerAccountId,
          expectedVersion: 49_999,
          operations: ["one", "two"].map((value) => ({
            operationId: value,
            kind: "add" as const,
            lineId: lineId(value),
            product: product(value),
            trackedQuantity: 1,
          })),
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "saved-list-history-limit-reached" });
    expect(append).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(49_999);
    const input = {
      commandId: commandId("exact-append"),
      listId,
      ownerAccountId,
      expectedVersion: 49_999,
      title: "Exact append",
    } as const;
    await expect(runtime.changeDetails(input, context)).resolves.toMatchObject({
      receipt: { committedVersion: 50_000, replayed: false },
      savedList: { version: 50_000 },
    });
    await expect(runtime.changeDetails(input, context)).resolves.toMatchObject({
      receipt: { committedVersion: 50_000, replayed: true },
      savedList: { version: 50_000 },
    });
    expect(append).toHaveBeenCalledTimes(1);
    expect(allEvents).toHaveLength(50_000);
  });

  it("saved-list-complete-receipt-history partial-history poison", async () => {
    const { runtime, eventStore, allEvents } = await setupHistory(501);
    const read = vi.spyOn(eventStore, "readStream");
    const append = vi.spyOn(eventStore, "appendToStream");
    const input = { commandId: commandId("create"), listId, ownerAccountId, title: "Trade targets" } as const;
    read.mockImplementation(async ({ fromVersion = 1 }) =>
      fromVersion === 1
        ? allEvents.slice(0, 500)
        : [
            {
              ...allEvents[500]!,
              streamVersion: 502,
            },
          ],
    );
    await expect(runtime.createSavedList(input, context)).rejects.toThrow("inclusive read expected 501");
    read.mockImplementation(async () => allEvents.slice(1, 501));
    await expect(runtime.createSavedList(input, context)).rejects.toThrow("inclusive read expected 1");
    expect(append).not.toHaveBeenCalled();
  });

  it("returns authoritative snapshots and durable idempotent receipts", async () => {
    const store = createInMemoryEventStore();
    const runtime = createSavedListRuntime({
      eventStore: store.eventStore,
      productCatalog: activeCatalog(),
      clock: () => "2026-07-13T12:00:00.000Z",
    });
    const input = { commandId: commandId("create"), listId, ownerAccountId, title: "Trade targets" } as const;

    const first = await runtime.createSavedList(input, context);
    const replay = await runtime.createSavedList(input, context);

    expect(first).toMatchObject({
      receipt: {
        schemaVersion: "collections.saved-list-command-receipt.v1",
        outcome: "created",
        previousVersion: 0,
        committedVersion: 1,
        replayed: false,
      },
      savedList: { version: 1, visibility: "private", identity: { listId, ownerAccountId } },
    });
    expect(replay.receipt).toMatchObject({ outcome: "created", committedVersion: 1, replayed: true });
    expect(store.allEvents).toHaveLength(1);
    expect(store.allEvents[0]?.metadata.savedListCommandReceipt).toMatchObject({
      commandId: commandId("create"),
      fingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });

    await expect(runtime.createSavedList({ ...input, title: "Different" }, context)).rejects.toBeInstanceOf(
      SavedListIdempotencyConflictError,
    );
  });

  it("merges duplicate Products, preserves stable lines, and returns deterministic partial batch errors", async () => {
    const catalog: SavedListProductCatalog = {
      resolveProduct: vi.fn(async (selection: SavedListProductSelection) => {
        if (selection.catalogItemId === "cat_retired") {
          return { availability: "retired" as const, product: selection };
        }
        if (selection.catalogItemId === "cat_missing") {
          return { availability: "missing" as const, product: null };
        }
        return { availability: "active" as const, product: selection };
      }),
    };
    const { runtime, allEvents } = await setup(catalog);
    const result = await runtime.applyLineChanges(
      {
        commandId: commandId("batch"),
        listId,
        ownerAccountId,
        expectedVersion: 1,
        operations: [
          {
            operationId: "one",
            kind: "add",
            lineId: lineId("one"),
            product: product("one"),
            trackedQuantity: 2,
            privateNotes: "private acquisition target",
          },
          { operationId: "two", kind: "add", lineId: lineId("ignored"), product: product("one"), trackedQuantity: 3 },
          {
            operationId: "retired",
            kind: "add",
            lineId: lineId("retired"),
            product: product("retired"),
            trackedQuantity: 1,
          },
          {
            operationId: "missing",
            kind: "add",
            lineId: lineId("missing"),
            product: product("missing"),
            trackedQuantity: 1,
          },
          { operationId: "missing-line", kind: "remove", lineId: lineId("absent") },
        ],
      },
      context,
    );

    expect(result.receipt).toMatchObject({
      outcome: "line-changes-applied",
      previousVersion: 1,
      committedVersion: 3,
      lineResults: [
        { operationId: "one", status: "added", lineId: lineId("one"), error: null },
        { operationId: "two", status: "merged", lineId: lineId("one"), error: null },
        { operationId: "retired", status: "rejected", error: { code: "product-retired" } },
        { operationId: "missing", status: "rejected", error: { code: "product-not-found" } },
        { operationId: "missing-line", status: "rejected", error: { code: "line-not-found" } },
      ],
    });
    expect(result.savedList.lines).toHaveLength(1);
    expect(result.savedList.lines[0]).toMatchObject({ lineId: lineId("one"), trackedQuantity: 5 });
    expect(allEvents).toHaveLength(3);
    expect(JSON.stringify(allEvents.slice(1).map((event) => event.metadata))).not.toContain(
      "private acquisition target",
    );

    const replay = await runtime.applyLineChanges(
      {
        commandId: commandId("batch"),
        listId,
        ownerAccountId,
        expectedVersion: 1,
        operations: [
          {
            operationId: "one",
            kind: "add",
            lineId: lineId("one"),
            product: product("one"),
            trackedQuantity: 2,
            privateNotes: "private acquisition target",
          },
          { operationId: "two", kind: "add", lineId: lineId("ignored"), product: product("one"), trackedQuantity: 3 },
          {
            operationId: "retired",
            kind: "add",
            lineId: lineId("retired"),
            product: product("retired"),
            trackedQuantity: 1,
          },
          {
            operationId: "missing",
            kind: "add",
            lineId: lineId("missing"),
            product: product("missing"),
            trackedQuantity: 1,
          },
          { operationId: "missing-line", kind: "remove", lineId: lineId("absent") },
        ],
      },
      context,
    );
    expect(replay.receipt.replayed).toBe(true);
    expect(allEvents).toHaveLength(3);
  });

  it("returns a recoverable concurrency conflict with the authoritative current snapshot", async () => {
    const { runtime } = await setup();
    await expect(
      runtime.changeDetails(
        {
          commandId: commandId("stale"),
          listId,
          ownerAccountId,
          expectedVersion: 0,
          title: "Stale title",
        },
        context,
      ),
    ).rejects.toMatchObject({
      name: "SavedListConcurrencyConflictError",
      expectedVersion: 0,
      currentVersion: 1,
      savedList: { version: 1, title: "Trade targets" },
    });
  });

  it("keeps one line per line id within a List", async () => {
    const { runtime, allEvents } = await setup();
    const add = (operationId: string, line: string, card: string) => ({
      operationId,
      kind: "add" as const,
      lineId: lineId(line),
      product: product(card),
      trackedQuantity: 1,
    });
    const batch = {
      commandId: commandId("batch"),
      listId,
      ownerAccountId,
      expectedVersion: 1,
      operations: [add("one", "a", "one"), add("two", "a", "two"), add("three", "b", "three")],
    };
    const first = await runtime.applyLineChanges(batch, context);
    expect(first.receipt.lineResults).toMatchObject([
      { status: "added" },
      { status: "rejected", error: { code: "invalid-line" } },
      { status: "added" },
    ]);
    const count = allEvents.length;
    const later = await runtime.applyLineChanges(
      {
        ...batch,
        commandId: commandId("later"),
        expectedVersion: first.savedList.version,
        operations: [add("four", "a", "four")],
      },
      context,
    );
    expect(later.receipt.lineResults).toMatchObject([{ status: "rejected", error: { code: "invalid-line" } }]);
    expect(later.savedList.lines.map((line) => line.lineId)).toEqual([lineId("a"), lineId("b")]);
    expect(allEvents).toHaveLength(count);
    await expect(runtime.applyLineChanges(batch, context)).resolves.toMatchObject({
      receipt: { replayed: true, lineResults: first.receipt.lineResults },
    });

    // The same Product still merges into its line, and a removed line's id is free again.
    const merged = await runtime.applyLineChanges(
      {
        ...batch,
        commandId: commandId("merge"),
        expectedVersion: first.savedList.version,
        operations: [add("five", "a", "one")],
      },
      context,
    );
    expect(merged.receipt.lineResults).toMatchObject([{ status: "merged" }]);
    const replaced = await runtime.applyLineChanges(
      {
        ...batch,
        commandId: commandId("replace"),
        expectedVersion: merged.savedList.version,
        operations: [{ operationId: "six", kind: "remove", lineId: lineId("a") }, add("seven", "a", "seven")],
      },
      context,
    );
    expect(replaced.receipt.lineResults).toMatchObject([{ status: "removed" }, { status: "added" }]);
  });

  it("conceals cross-account lists and requires audit account authority", async () => {
    const { runtime } = await setup();
    const otherAccountId = "acc_other" as AccountId;
    const otherContext = {
      ...context,
      audit: { ...context.audit, forAccountId: otherAccountId },
    };

    await expect(
      runtime.getOwnerSnapshot({ listId, ownerAccountId: otherAccountId }, otherContext),
    ).rejects.toBeInstanceOf(SavedListAuthorizationError);
    await expect(
      runtime.changeVisibility(
        {
          commandId: commandId("unauthorized"),
          listId,
          ownerAccountId,
          expectedVersion: 1,
          visibility: "public",
        },
        otherContext,
      ),
    ).rejects.toBeInstanceOf(SavedListAuthorizationError);
    await expect(
      runtime.createSavedList(
        { commandId: commandId("create"), listId, ownerAccountId: otherAccountId, title: "Probe" },
        otherContext,
      ),
    ).rejects.toBeInstanceOf(SavedListAuthorizationError);
  });

  it("allows safe changes and removal after a Product retires without revalidating Catalog", async () => {
    let retired = false;
    const catalog: SavedListProductCatalog = {
      resolveProduct: vi.fn(async (selection: SavedListProductSelection) => ({
        availability: retired ? ("retired" as const) : ("active" as const),
        product: selection,
      })),
    };
    const { runtime } = await setup(catalog);
    const added = await runtime.applyLineChanges(
      {
        commandId: commandId("add"),
        listId,
        ownerAccountId,
        expectedVersion: 1,
        operations: [
          {
            operationId: "add",
            kind: "add",
            lineId: lineId("one"),
            product: product("one"),
            trackedQuantity: 1,
            privateNotes: "keep this note",
            privateTags: ["keep"],
          },
        ],
      },
      context,
    );
    retired = true;
    const changed = await runtime.applyLineChanges(
      {
        commandId: commandId("change-retired"),
        listId,
        ownerAccountId,
        expectedVersion: added.savedList.version,
        operations: [{ operationId: "change", kind: "change", lineId: lineId("one"), trackedQuantity: 2 }],
      },
      context,
    );

    expect(changed.receipt.lineResults.map((result) => result.status)).toEqual(["changed"]);
    expect(changed.savedList.lines[0]).toMatchObject({
      trackedQuantity: 2,
      privateNotes: "keep this note",
      privateTags: ["keep"],
    });
    expect(catalog.resolveProduct).toHaveBeenCalledTimes(1);

    const removed = await runtime.applyLineChanges(
      {
        commandId: commandId("remove-retired"),
        listId,
        ownerAccountId,
        expectedVersion: changed.savedList.version,
        operations: [{ operationId: "remove", kind: "remove", lineId: lineId("one") }],
      },
      context,
    );
    expect(removed.savedList.lines).toEqual([]);
    expect(catalog.resolveProduct).toHaveBeenCalledTimes(1);
  });

  it("rejects every archived-list operation before consulting Catalog", async () => {
    const catalog = activeCatalog();
    const { runtime } = await setup(catalog);
    const archived = await runtime.archiveSavedList(
      { commandId: commandId("archive"), listId, ownerAccountId, expectedVersion: 1 },
      context,
    );
    vi.mocked(catalog.resolveProduct).mockClear();

    const result = await runtime.applyLineChanges(
      {
        commandId: commandId("archived-batch"),
        listId,
        ownerAccountId,
        expectedVersion: archived.savedList.version,
        operations: [
          { operationId: "add", kind: "add", lineId: lineId("one"), product: product("one"), trackedQuantity: 1 },
          { operationId: "remove", kind: "remove", lineId: lineId("missing") },
        ],
      },
      context,
    );

    expect(result.receipt).toMatchObject({
      outcome: "no-change",
      lineResults: [
        { operationId: "add", status: "rejected", error: { code: "list-archived" } },
        { operationId: "remove", status: "rejected", error: { code: "list-archived" } },
      ],
    });
    expect(catalog.resolveProduct).not.toHaveBeenCalled();
  });

  it("bounds batch size before Catalog or event-store work", async () => {
    const { runtime } = await setup();
    await expect(
      runtime.applyLineChanges(
        {
          commandId: commandId("too-many"),
          listId,
          ownerAccountId,
          expectedVersion: 1,
          operations: Array.from({ length: 101 }, (_, index) => ({
            operationId: String(index),
            kind: "remove" as const,
            lineId: lineId(String(index)),
          })),
        },
        context,
      ),
    ).rejects.toThrow("between 1 and 100 operations");
  });

  it("does not report another version when its own change may be stored", async () => {
    const { runtime, eventStore, allEvents } = await setup();
    const rename = () =>
      runtime.changeDetails(
        { commandId: commandId("rename"), listId, ownerAccountId, expectedVersion: 1, title: "Renamed" },
        context,
      );
    vi.spyOn(eventStore, "appendToStream").mockRejectedValueOnce(await lostCommitAnswer());
    await expect(rename()).rejects.toThrow("Retryable Postgres conflict.");
    expect(await rename()).toMatchObject({ savedList: { version: 2, title: "Renamed" } });
    expect(allEvents).toHaveLength(2);
  });
});
