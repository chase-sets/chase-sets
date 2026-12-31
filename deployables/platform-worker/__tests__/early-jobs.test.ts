import { outboundWorkWaitingSql } from "@chase-sets/channels/server";
import type { WorkerRunner } from "@chase-sets/platform-runtime/worker";
import { describe, expect, it, vi } from "vitest";
import { startsAheadWithWork } from "../src/early-jobs";

const job = (name: string): WorkerRunner => ({
  name,
  kind: "job",
  runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
});

describe("the job that sends listing changes", () => {
  it("asks Channels whether a change waits, in every lane", async () => {
    const rows: unknown[] = [];
    const query = vi.fn(async () => ({ rows, rowCount: rows.length }));
    for (const lane of [1, 2]) {
      const runner = startsAheadWithWork(job(`job:channels.outbound-operations.lane-${lane}`), { query } as never);
      rows.length = 0;
      expect(await runner.hasWork?.()).toBe(false);
      rows.push({});
      expect(await runner.hasWork?.()).toBe(true);
    }
    expect(query.mock.calls).toEqual(Array.from({ length: 4 }, () => [outboundWorkWaitingSql]));
  });

  it("is the only one that asks", () => {
    for (const name of ["job:catalog.authoring-bulk-jobs.lane-1", "job:channels.ebay-listing-checks.lane-1"]) {
      const runner = job(name);
      expect(startsAheadWithWork(runner, { query: vi.fn() } as never)).toBe(runner);
    }
  });
});
