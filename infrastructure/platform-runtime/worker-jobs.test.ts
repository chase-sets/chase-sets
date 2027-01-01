import { describe, expect, it, vi } from "vitest";
import { createProjectionReaderLagReader } from "./worker-jobs";

type Runtime = Parameters<typeof createProjectionReaderLagReader>[0];

function runner(sourceContextName: string, checkpoint: string, head: string) {
  return {
    sourceContextName,
    refreshStatus: vi.fn(async () => ({ lastGlobalPosition: checkpoint })),
    readSharedSourceHead: vi.fn(async () => head),
  };
}

describe("projection reader lag", () => {
  const search = { targetContextName: "discovery", projectionName: "search" };
  const pages = { targetContextName: "discovery", projectionName: "pages" };

  it("reads each reader's checkpoint against the head of the one source asked for", async () => {
    const fromCatalog = runner("catalog", "400", "1000");
    const fromMarketplace = runner("marketplace", "5", "90000");
    const runtime = {
      projectionGroups: [
        { ...search, subscriptionRunners: [fromMarketplace, fromCatalog] },
        { ...pages, targetContextName: "catalog", subscriptionRunners: [runner("catalog", "0", "1000")] },
      ],
    } as unknown as Runtime;

    expect(await createProjectionReaderLagReader(runtime, "catalog", [search])()).toEqual([
      { ...search, eventsBehind: 600n },
    ]);
    // The stored checkpoint alone: the read neither takes the source's append fence nor changes the runner's status.
    expect(fromCatalog.refreshStatus).toHaveBeenCalledExactlyOnceWith({ sourceHead: false });
    expect(fromMarketplace.refreshStatus).not.toHaveBeenCalled();
    expect(fromMarketplace.readSharedSourceHead).not.toHaveBeenCalled();
  });

  it("counts a reader that has to be rebuilt from the start, and one ahead of a stale head as level", async () => {
    const runtime = {
      projectionGroups: [
        { ...search, subscriptionRunners: [runner("catalog", "0", "250000")] },
        { ...pages, subscriptionRunners: [runner("catalog", "1010", "1000")] },
      ],
    } as unknown as Runtime;

    expect(await createProjectionReaderLagReader(runtime, "catalog", [search, pages])()).toEqual([
      { ...search, eventsBehind: 250_000n },
      { ...pages, eventsBehind: 0n },
    ]);
  });

  it("reads null for a reader this process does not mount or that does not read the source", async () => {
    const runtime = {
      projectionGroups: [{ ...pages, subscriptionRunners: [runner("marketplace", "1", "2")] }],
    } as unknown as Runtime;

    expect(await createProjectionReaderLagReader(runtime, "catalog", [search, pages])()).toEqual([
      { ...search, eventsBehind: null },
      { ...pages, eventsBehind: null },
    ]);
  });

  it("looks the readers up at each read, and lets a failed read fail", async () => {
    const groups: unknown[] = [];
    const read = createProjectionReaderLagReader({ projectionGroups: groups } as unknown as Runtime, "catalog", [
      search,
    ]);
    expect(await read()).toEqual([{ ...search, eventsBehind: null }]);

    const broken = runner("catalog", "1", "2");
    broken.refreshStatus.mockRejectedValue(new Error("connection refused"));
    groups.push({ ...search, subscriptionRunners: [broken] });
    await expect(read()).rejects.toThrow("connection refused");
  });
});
