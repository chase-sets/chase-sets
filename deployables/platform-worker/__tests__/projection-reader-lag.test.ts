import { describe, expect, it, vi } from "vitest";
import { createProjectionReaderLagReader } from "../src/projection-reader-lag";

type Runtime = Parameters<typeof createProjectionReaderLagReader>[0];

const active = { active_generation: "1", rebuilding_generation: null, state: "active" };

/** A source database whose last committed event is at this position. */
function source(head: string) {
  return { query: vi.fn(async () => ({ rows: [{ last: head }] })) };
}

function runner(
  sourceContextName: string,
  checkpoint: string,
  sourcePool: ReturnType<typeof source>,
  recoveryRequired = false,
) {
  return {
    sourceContextName,
    refreshStatus: vi.fn(async () => ({ lastGlobalPosition: checkpoint, recoveryRequired })),
    getSourcePool: () => sourcePool,
  };
}

/** The reader's own database, which keeps the state of its read model. */
function target(generation: Readonly<Record<string, unknown>> | null = active) {
  return { query: vi.fn(async () => ({ rows: generation ? [generation] : [] })) };
}

describe("projection reader lag", () => {
  const search = { targetContextName: "discovery", projectionName: "search" };
  const pages = { targetContextName: "discovery", projectionName: "pages" };

  it("reads each reader's checkpoint against the last event committed in the one source asked for", async () => {
    const catalog = source("1000");
    const marketplace = source("90000");
    const fromCatalog = runner("catalog", "400", catalog);
    const fromMarketplace = runner("marketplace", "5", marketplace);
    const runtime = {
      projectionGroups: [
        { ...search, targetPool: target(), subscriptionRunners: [fromMarketplace, fromCatalog] },
        { ...pages, targetPool: target(), subscriptionRunners: [runner("catalog", "990", catalog)] },
        { ...pages, targetContextName: "catalog", subscriptionRunners: [runner("catalog", "0", catalog)] },
      ],
    } as unknown as Runtime;

    expect(await createProjectionReaderLagReader(runtime, "catalog", [search, pages])()).toEqual([
      { ...search, eventsBehind: 600n, checkpoint: "400", rebuilding: false },
      { ...pages, eventsBehind: 10n, checkpoint: "990", rebuilding: false },
    ]);
    // The stored checkpoint alone, which leaves the runner's status as it is.
    expect(fromCatalog.refreshStatus).toHaveBeenCalledExactlyOnceWith({ sourceHead: false });
    expect(fromMarketplace.refreshStatus).not.toHaveBeenCalled();
    expect(marketplace.query).not.toHaveBeenCalled();
    // One read of the source for all its readers, and one that takes no append fence.
    expect(catalog.query.mock.calls).toEqual([
      ["SELECT COALESCE(max(global_position), 0)::text AS last FROM event_store_events"],
    ]);
  });

  it("reads the source after the readers, so none is shown further along than it is", async () => {
    const order: string[] = [];
    const catalog = source("1000");
    catalog.query.mockImplementation(async () => {
      order.push("source");
      return { rows: [{ last: "1000" }] };
    });
    const reader = runner("catalog", "400", catalog);
    reader.refreshStatus.mockImplementation(async () => {
      order.push("checkpoint");
      return { lastGlobalPosition: "400", recoveryRequired: false };
    });
    const runtime = {
      projectionGroups: [
        { ...search, targetPool: target(), subscriptionRunners: [reader] },
        { ...pages, targetPool: target(), subscriptionRunners: [reader] },
      ],
    } as unknown as Runtime;

    await createProjectionReaderLagReader(runtime, "catalog", [search, pages])();

    expect(order).toEqual(["checkpoint", "checkpoint", "source"]);
  });

  it("says which readers are being rebuilt or have to be", async () => {
    const catalog = source("250000");
    const admin = { targetContextName: "catalog", projectionName: "admin" };
    const failed = { targetContextName: "catalog", projectionName: "failed" };
    const fresh = { targetContextName: "catalog", projectionName: "fresh" };
    const rebuilding = { active_generation: "1", rebuilding_generation: "2", state: "rebuilding" };
    const runtime = {
      projectionGroups: [
        { ...search, targetPool: target(rebuilding), subscriptionRunners: [runner("catalog", "249000", catalog)] },
        { ...pages, targetPool: target(), subscriptionRunners: [runner("catalog", "0", catalog, true)] },
        {
          ...failed,
          targetPool: target({ ...active, state: "failed" }),
          subscriptionRunners: [runner("catalog", "5", catalog)],
        },
        // No state stored yet, and no database of its own handed over: both read as not rebuilding.
        { ...fresh, targetPool: target(null), subscriptionRunners: [runner("catalog", "250000", catalog)] },
        { ...admin, subscriptionRunners: [runner("catalog", "250010", catalog)] },
      ],
    } as unknown as Runtime;

    expect(await createProjectionReaderLagReader(runtime, "catalog", [search, pages, failed, fresh, admin])()).toEqual([
      { ...search, eventsBehind: 1_000n, checkpoint: "249000", rebuilding: true },
      { ...pages, eventsBehind: 250_000n, checkpoint: "0", rebuilding: true },
      { ...failed, eventsBehind: 249_995n, checkpoint: "5", rebuilding: true },
      { ...fresh, eventsBehind: 0n, checkpoint: "250000", rebuilding: false },
      // Ahead of the read of the source: level.
      { ...admin, eventsBehind: 0n, checkpoint: "250010", rebuilding: false },
    ]);
  });

  it("reads null for a reader this process does not mount or that does not read the source", async () => {
    const marketplace = source("2");
    const runtime = {
      projectionGroups: [
        { ...pages, targetPool: target(), subscriptionRunners: [runner("marketplace", "1", marketplace)] },
      ],
    } as unknown as Runtime;

    expect(await createProjectionReaderLagReader(runtime, "catalog", [search, pages])()).toEqual([
      { ...search, eventsBehind: null, checkpoint: null, rebuilding: false },
      { ...pages, eventsBehind: null, checkpoint: null, rebuilding: false },
    ]);
    expect(marketplace.query).not.toHaveBeenCalled();
  });

  it("looks the readers up at each read, and lets a failed read fail", async () => {
    const groups: unknown[] = [];
    const read = createProjectionReaderLagReader({ projectionGroups: groups } as unknown as Runtime, "catalog", [
      search,
    ]);
    expect(await read()).toEqual([{ ...search, eventsBehind: null, checkpoint: null, rebuilding: false }]);

    const broken = runner("catalog", "1", source("2"));
    broken.refreshStatus.mockRejectedValue(new Error("connection refused"));
    groups.push({ ...search, targetPool: target(), subscriptionRunners: [broken] });
    await expect(read()).rejects.toThrow("connection refused");
  });
});
