import { describe, expect, it } from "vitest";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { stagedImportReadBound, stagedImportReadCeilingMs } from "../domain/staged-import-fit";
import { StagedImportDispatchError } from "../../connector-feed/domain/staged-import-dispatch-policy";
import { OperationProtocolError } from "../domain/operation-protocol";
import { coordinatorFixture } from "./coordinator-test-support";
import { floorFixture, stagedOrigin } from "./staged-import-floor-test-support";

/**
 * TCGplayer's Staged export has been observed to take about two minutes, and Chrome ends an idle extension
 * worker 30 seconds after its last extension API call even while a fetch is in flight. A staged reservation
 * therefore holds the worker alive throughout, and a Staged read may run past its one measured duration
 * into time the reservation can spare. Writes keep their qualified bounds.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */

type RequestKind = "read" | "mutation";

/** Counts holders the way the extension's reference-counted keepalive does. */
function keepAliveProbe() {
  let holders = 0;
  let acquired = 0;
  return {
    keepAlive: () => {
      holders += 1;
      acquired += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders -= 1;
      };
    },
    get holders() {
      return holders;
    },
    get acquired() {
      return acquired;
    },
  };
}

/** A floor fixture whose nth provider request (0-based) takes `slow[n]` ms longer than its planned duration. */
async function slowFixture(durations: number[], slow: Record<number, number>, kinds?: readonly RequestKind[]) {
  const f = await floorFixture(durations, kinds);
  const planned = f.request.getMockImplementation()!;
  let provider = 0;
  f.request.mockImplementation(async (request: Request) => {
    const response = await planned(request);
    if (new URL(request.url).origin === stagedOrigin) f.advance(slow[provider++] ?? 0);
    return response;
  });
  return f;
}

const run = (f: Awaited<ReturnType<typeof floorFixture>>) =>
  createConnectorOperationCoordinator(f.ports).coordinate(f.input);

describe("the bound of one Staged read", () => {
  it("is the qualified bound, extended by spare time up to 180 seconds and never shortened", () => {
    expect(stagedImportReadCeilingMs).toBe(180_000);
    expect(stagedImportReadBound(30_000, 0)).toBe(30_000);
    expect(stagedImportReadBound(30_000, -5_000)).toBe(30_000);
    expect(stagedImportReadBound(30_000, Number.NaN)).toBe(30_000);
    expect(stagedImportReadBound(30_000, 40_000.9)).toBe(70_000);
    expect(stagedImportReadBound(30_000, Number.POSITIVE_INFINITY)).toBe(180_000);
    expect(stagedImportReadBound(120_000, 500_000)).toBe(180_000);
    // A qualified bound above the ceiling is kept as qualified, not cut.
    expect(stagedImportReadBound(200_000, 500_000)).toBe(200_000);
    for (const qualified of [0, -1, 1.5, 600_001, Number.NaN])
      expect(() => stagedImportReadBound(qualified, 1_000)).toThrow("staged-import-fit-refused");
  });
});

describe("a slow Staged read in the bracket", () => {
  it("completes past its single measured duration when the reservation can spare the time", async () => {
    const f = await slowFixture([1_000, 1_000, 1_000], { 0: 40_000 });
    expect(await run(f)).toEqual({ outcome: "ok", pollWindowSeconds: 60 });
    // The floor still separates every start; the 41-second read ends before the next start is due.
    expect(f.starts).toEqual([60_000, 120_000, 180_000]);
    expect(f.dispatch).toHaveBeenCalledOnce();
  });

  it("is extended only as far as the remaining plan and the reserve after a long read leave room", async () => {
    // Started at 0 with a 600-second deadline, the read starts at 60 s, leaving 540 s. The remaining plan
    // costs 60 s + 200 s + 200 s + 4 ms of platform work. The reserve is a 1 ms bind round trip, a 1 ms
    // parse and the store lane's 10-second spacing after a request outlives its in-flight window: 69,994 ms.
    const fits = await slowFixture([1_000, 200_000, 200_000], { 0: 69_994 });
    expect((await run(fits)).outcome).toBe("ok");
    // Each request longer than a minute is followed by the scheduler's spacing, which the reserve covered.
    expect(fits.starts).toEqual([60_000, 140_994, 350_994]);

    const late = await slowFixture([1_000, 200_000, 200_000], { 0: 69_995 });
    expect((await run(late)).outcome).toBe("unknown");
    // Nothing was written after the read that overran.
    expect(late.starts).toEqual([60_000]);
  });

  it("stops at 180 seconds however much time the reservation could spare", async () => {
    const ceiling = await slowFixture([1_000, 1_000, 1_000], { 0: 179_000 });
    expect((await run(ceiling)).outcome).toBe("ok");
    // The read ends at 240 s; the scheduler spaces the store lane 10 s after a request outlives a minute.
    expect(ceiling.starts).toEqual([60_000, 250_000, 310_000]);

    const over = await slowFixture([1_000, 1_000, 1_000], { 0: 179_001 });
    expect((await run(over)).outcome).toBe("unknown");
    expect(over.starts).toEqual([60_000]);
  });

  it("never extends a write: a mutation one millisecond over its qualified bound stays unknown", async () => {
    const f = await slowFixture([1_000, 1_000, 1_000], { 1: 1 });
    expect((await run(f)).outcome).toBe("unknown");
    expect(f.starts).toEqual([60_000, 120_000]);
  });
});

describe("keeping the extension worker alive", () => {
  async function observed() {
    const f = await floorFixture();
    const probe = keepAliveProbe();
    Object.assign(f.ports, { keepAlive: probe.keepAlive });
    const seen: Record<"wait" | "provider" | "report", number[]> = { wait: [], provider: [], report: [] };
    const wait = f.ports.wait;
    f.ports.wait = async (ms: number) => {
      seen.wait.push(probe.holders);
      await wait(ms);
    };
    const planned = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (request: Request) => {
      const url = new URL(request.url);
      if (url.origin === stagedOrigin) seen.provider.push(probe.holders);
      else if (url.pathname.endsWith("/report")) seen.report.push(probe.holders);
      return planned(request);
    });
    return { f, probe, seen };
  }

  it("holds it through every floor wait, every hop and the report, then releases it", async () => {
    const { f, probe, seen } = await observed();
    expect((await run(f)).outcome).toBe("ok");
    expect(seen.wait).toHaveLength(3);
    expect(seen.provider).toHaveLength(3);
    expect(seen.report.length).toBeGreaterThan(0);
    for (const holders of [...seen.wait, ...seen.provider, ...seen.report]) expect(holders).toBeGreaterThan(0);
    expect(probe.acquired).toBeGreaterThan(0);
    expect(probe.holders).toBe(0);
  });

  it("releases it when the dispatch fails", async () => {
    const { f, probe } = await observed();
    f.dispatch.mockRejectedValueOnce(new Error("synthetic-dispatch-failure"));
    expect((await run(f)).outcome).toBe("unknown");
    expect(probe.acquired).toBeGreaterThan(0);
    expect(probe.holders).toBe(0);
  });

  it("releases it when a floor wait is aborted", async () => {
    const { f, probe, seen } = await observed();
    f.ports.wait = async () => {
      seen.wait.push(probe.holders);
      throw new StagedImportDispatchError("staged-import-authority-refused");
    };
    expect((await run(f)).outcome).toBe("unknown");
    expect(seen.wait).toEqual([1]);
    expect(f.starts).toEqual([]);
    expect(probe.holders).toBe(0);
  });

  it("releases it when preparation throws", async () => {
    const { f, probe } = await observed();
    f.ports.executors = [
      {
        ...f.executor,
        prepare: async () => {
          throw new OperationProtocolError("stale-fence");
        },
      },
    ];
    expect((await run(f)).outcome).toBe("unknown");
    expect(f.starts).toEqual([]);
    expect(probe.acquired).toBeGreaterThan(0);
    expect(probe.holders).toBe(0);
  });

  it("holds it for other work too: an export upload or a seller read can also outlast an idle worker", async () => {
    const f = await coordinatorFixture("reservation");
    const probe = keepAliveProbe();
    const during: number[] = [];
    const result = await createConnectorOperationCoordinator({
      ...f.ports,
      keepAlive: probe.keepAlive,
      request: async (request) => {
        during.push(probe.holders);
        return f.request(request);
      },
      executors: [
        {
          ...f.executor,
          dispatchOnce: async (work) => {
            during.push(probe.holders);
            return f.result(work);
          },
        },
      ],
    }).coordinate(f.input);
    expect(result.outcome).toBe("ok");
    expect(during.length).toBeGreaterThan(2);
    expect(new Set(during)).toEqual(new Set([1]));
    expect(probe.holders).toBe(0);
  });
});
