import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executorFixture, standInProvider } from "./staged-import-executor-test-support";

/**
 * The real executor and coordinator against the loopback stand-in. The synthetic qualification measured
 * every hop at 30 seconds; TCGplayer's Staged export has been seen to take about two minutes.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
const provider = standInProvider();
let origin: string;
beforeAll(async () => {
  origin = await provider.start();
});
afterAll(() => provider.stop());
beforeEach(() => {
  Object.assign(provider.state, standInProvider().state);
});

const readPath = "/Admin/Pricing/DownloadStagedInventoryExportCSV";
const read = `GET ${readPath}`;
const bracket = [
  read,
  read,
  "POST /admin/pricing/initializeexportcsv",
  "POST /admin/pricing/uploadexportcsv",
  "POST /admin/pricing/finalizeexportcsv",
  read,
];

/** Each Staged read (1-based, counting the basis read) that takes this much longer, and the holders it saw. */
async function slowReads(slow: Record<number, number>) {
  const f = await executorFixture(origin, provider);
  let holders = 0;
  Object.assign(f.ports, {
    keepAlive: () => {
      holders += 1;
      let released = false;
      return () => {
        if (!released) holders -= 1;
        released = true;
      };
    },
  });
  const seen: number[] = [];
  f.settings.beforeSend.set(readPath, () => {
    seen.push(holders);
    f.advance(slow[seen.length] ?? 0);
  });
  return { f, seen, holders: () => holders };
}

describe("a slow Staged read in the seller's staged import", () => {
  it("proves the bracket when the final read takes 100 seconds against a 30-second measurement", async () => {
    const { f, seen, holders } = await slowReads({ 3: 100_000 });
    expect((await f.run()).outcome).toBe("ok");
    expect(provider.state.log).toEqual(bracket);
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
    // The worker was held for every read, and released once the pass ended.
    expect(seen).toHaveLength(3);
    expect(seen.every((count) => count > 0)).toBe(true);
    expect(holders()).toBe(0);
  });

  it("proves an unknown bracket with one reconciliation read that takes 100 seconds", async () => {
    const { f, seen, holders } = await slowReads({ 4: 100_000 });
    // The final read arrives without a declared length, so one reconciliation read has to prove the bracket.
    provider.state.framing.set(3, "no-length");
    expect((await f.run()).outcome).toBe("unknown");
    expect(holders()).toBe(0);
    const result = await f.restart();
    expect(result.outcome).toBe("ok");
    expect(provider.state.log).toEqual([...bracket, read]);
    expect(f.decisions.map((decision) => decision.kind)).toEqual(["staged"]);
    expect(seen).toHaveLength(4);
    expect(seen.every((count) => count > 0)).toBe(true);
    expect(holders()).toBe(0);
  });

  it("still stops a read that outlasts 180 seconds as unknown", async () => {
    const { f } = await slowReads({ 3: 180_001 });
    expect((await f.run()).outcome).toBe("unknown");
    expect(f.decisions).toEqual([]);
  });
});
