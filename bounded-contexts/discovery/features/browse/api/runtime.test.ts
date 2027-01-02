import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscoveryRuntimeDeps } from "../../../support/runtime-support";
import { createDiscoveryBrowseRuntime } from "./runtime";

describe("the list of sets", () => {
  afterEach(() => vi.useRealTimers());

  function runtime() {
    const query = vi.fn(async () => ({ rows: [] as unknown[] }));
    return { query, services: createDiscoveryBrowseRuntime({ db: { query } } as unknown as DiscoveryRuntimeDeps) };
  }

  it("is counted once a minute, and told from before while it is counted again", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { query, services } = runtime();

    await Promise.all([services.listSets(), services.listSets()]);
    vi.advanceTimersByTime(59_000);
    await services.listSets();
    expect(query).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    query.mockRejectedValueOnce(new Error("no connection"));
    await expect(services.listSets()).resolves.toEqual([]);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(services.listSets()).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("is counted again after a count that failed", async () => {
    const { query, services } = runtime();
    query.mockRejectedValueOnce(new Error("no connection"));

    await expect(services.listSets()).rejects.toThrow("no connection");
    await expect(services.listSets()).resolves.toEqual([]);
  });
});
