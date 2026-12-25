import { describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "@chase-sets/event-core/domain";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createBulkLifecycleOperations } from "./bulk-lifecycle";
import { CatalogDomainError } from "./common";

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_test" as never,
  },
};

type TestCommand = Readonly<{ type: "Publish" }>;
type TestState = Readonly<{ status: string }>;
type TestEvent = DomainEvent<"Published", Record<string, never>>;

describe("bulk lifecycle operations", () => {
  it("previews mixed eligibility from explicit ids in selection order", async () => {
    const bulkLifecycle = createBulkLifecycleOperations<unknown, TestCommand, TestState, TestEvent>({
      actions: [
        {
          action: "publish",
          readyStatus: "draft",
          command: { type: "Publish" },
          streamId: (id) => `test-${id}`,
          blockedReason: (status) => `Expected draft, found ${status}.`,
        },
      ],
      commandHandler: vi.fn(),
      resolveIds: async (selection) => (selection.mode === "ids" ? selection.ids : []),
      loadRows: async () => [
        { id: "one", label: "One", status: "draft" },
        { id: "two", label: "Two", status: "active" },
      ],
    });

    const preview = await bulkLifecycle.preview({ mode: "ids", ids: ["one", "two", "missing"] }, "publish");

    expect(preview).toMatchObject({
      mode: "ids",
      action: "publish",
      ids: ["one", "two", "missing"],
      total: 3,
      ready_count: 1,
      blocked_count: 2,
    });
    expect(preview.candidates.map((candidate) => candidate.outcome)).toEqual(["ready", "blocked", "blocked"]);
  });

  it("executes only ready candidates without running projectors inline", async () => {
    const commandHandler = vi.fn(async () => ({
      state: { status: "active" },
      version: 2,
      newEvents: [],
      storedEvents: [],
    }));
    const bulkLifecycle = createBulkLifecycleOperations<{ status?: string }, TestCommand, TestState, TestEvent>({
      actions: [
        {
          action: "publish",
          readyStatus: "draft",
          command: { type: "Publish" },
          streamId: (id) => `test-${id}`,
          blockedReason: (status) => `Expected draft, found ${status}.`,
        },
      ],
      commandHandler,
      resolveIds: async (selection) =>
        selection.mode === "filter" && selection.query.status === "draft" ? ["one", "two"] : [],
      loadRows: async () => [
        { id: "one", label: "One", status: "draft" },
        { id: "two", label: "Two", status: "active" },
      ],
    });

    const result = await bulkLifecycle.execute({ mode: "filter", query: { status: "draft" } }, "publish", context);

    expect(commandHandler).toHaveBeenCalledTimes(1);
    expect(commandHandler).toHaveBeenCalledWith({
      streamId: "test-one",
      command: { type: "Publish" },
      context,
    });
    expect(result).toMatchObject({
      action: "publish",
      ids: ["one", "two"],
      total: 2,
      succeeded_count: 1,
      skipped_count: 1,
      failed_count: 0,
    });
    expect(result.candidates.map((candidate) => candidate.outcome)).toEqual(["succeeded", "skipped"]);
  });

  it("gives Catalog's own reason for a refusal, and fixed words for any other failure", async () => {
    const bulkLifecycle = createBulkLifecycleOperations<unknown, TestCommand, TestState, TestEvent>({
      actions: [
        {
          action: "publish",
          readyStatus: "draft",
          command: { type: "Publish" },
          streamId: (id) => id,
          blockedReason: (status) => status,
        },
      ],
      commandHandler: async ({ streamId }) => {
        throw streamId === "one" ? new CatalogDomainError("Needs a name.") : new Error("synthetic database failure");
      },
      resolveIds: async (selection) => (selection.mode === "ids" ? selection.ids : []),
      loadRows: async (ids) => ids.map((id) => ({ id, label: id, status: "draft" })),
    });

    const result = await bulkLifecycle.execute({ mode: "ids", ids: ["one", "two"] }, "publish", context);

    expect(result.candidates.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["failed", "Needs a name."],
      ["failed", "Bulk action failed."],
    ]);
  });

  it("turns a filter into the records it matches now, and refuses one that matches none", async () => {
    const matching = [" one ", "two", "one", ""];
    const bulkLifecycle = createBulkLifecycleOperations<{ status?: string }, TestCommand, TestState, TestEvent>({
      actions: [],
      commandHandler: vi.fn(),
      resolveIds: async (selection) =>
        selection.mode === "ids" ? selection.ids : selection.query.status === "draft" ? matching : [],
      loadRows: async () => [],
    });

    await expect(bulkLifecycle.resolveSelection({ mode: "filter", query: { status: "draft" } })).resolves.toEqual({
      mode: "ids",
      ids: ["one", "two"],
    });
    await expect(bulkLifecycle.resolveSelection({ mode: "ids", ids: ["two", "one"] })).resolves.toEqual({
      mode: "ids",
      ids: ["two", "one"],
    });
    await expect(bulkLifecycle.resolveSelection({ mode: "filter", query: {} })).rejects.toThrow(
      "Choose at least one record.",
    );
  });
});
