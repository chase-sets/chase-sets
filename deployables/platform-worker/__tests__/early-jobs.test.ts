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
      const runner = startsAheadWithWork(job(`job:channels.outbound-operations.lane-${lane}`), {
        channels: { query } as never,
      });
      rows.length = 0;
      expect(await runner.hasWork?.()).toBe(false);
      rows.push({});
      expect(await runner.hasWork?.()).toBe(true);
    }
    expect(query.mock.calls).toEqual(Array.from({ length: 4 }, () => [outboundWorkWaitingSql]));
  });

  it("is the only one that asks, and only where this worker has Channels", () => {
    const channels = { query: vi.fn() } as never;
    for (const [name, pools] of [
      ["job:catalog.authoring-bulk-jobs.lane-1", { channels }],
      ["job:channels.ebay-listing-checks.lane-1", { channels }],
      ["job:channels.outbound-operations.lane-1", {}],
    ] as const) {
      const runner = job(name);
      expect(startsAheadWithWork(runner, pools)).toBe(runner);
    }
  });
});
