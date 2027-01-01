import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { recordWorkerStartRows } from "../src/worker-start-rows";

const calls = vi.hoisted((): unknown[] => []);
vi.mock("@chase-sets/marketplace/server", () => ({
  createMarketplaceListingConsumer: (pool: unknown) => ({ initialize: async () => calls.push(["consumer", pool]) }),
}));
vi.mock("@chase-sets/settlement/server", () => ({
  activateMarketplaceLabelPostage: async (pool: unknown) => calls.push(["label postage", pool]),
}));

describe("the rows a worker needs before it starts", () => {
  const pools = { marketplace: "marketplace", settlement: "settlement" } as unknown as Parameters<
    typeof recordWorkerStartRows
  >[0];

  it("are written each to its own database, and not for the landing profile", async () => {
    calls.length = 0;
    await recordWorkerStartRows(pools, "landing");
    expect(calls).toEqual([]);
    await recordWorkerStartRows(pools, "public");
    expect(calls).toEqual([
      ["consumer", "marketplace"],
      ["label postage", "settlement"],
    ]);
  });

  it("are written by the bootstrap after every schema, under its lock", async () => {
    const source = await readFile(new URL("../src/bootstrap.ts", import.meta.url), "utf8");
    const lock = source.indexOf("await withSchemaBootstrapLock(");
    const schemas = source.indexOf('"seed-api-host"', lock);
    const rows = source.indexOf("recordWorkerStartRows(pools, config.runtimeProfile)", schemas);
    const end = source.indexOf('lookAtSchemaNatively("after"', lock);
    expect([lock, schemas, rows, end].every((at, index, all) => at > (all[index - 1] ?? 0))).toBe(true);
  });
});
