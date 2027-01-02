import { describe, expect, it } from "vitest";
import {
  assessWorkerWithoutNode,
  composeWorkerGroups,
  verifyComposeNativeDiscoveryHost,
} from "./compose-native-discovery-host.mjs";

const native = { mode: "native", fallback: false, running: true, restarts: 0 };
const reply = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });

function run(replies) {
  const queue = [...replies];
  return verifyComposeNativeDiscoveryHost({
    statusUrl: "http://localhost:18191/internal/workers/status",
    attempts: replies.length,
    delayMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
}

describe("compose native Discovery host verification", () => {
  it("waits through an unavailable worker and a starting host, then passes on a live native host", async () => {
    await expect(
      run([
        new Error("connect ECONNREFUSED"),
        reply({}, 503),
        reply({ discoveryCategoryHost: { ...native, running: false }, discoverySearchHost: native }),
        reply({ discoveryCategoryHost: native, discoverySearchHost: native }),
      ]),
    ).resolves.toBeUndefined();
  });

  it("fails at once on a TypeScript fallback", async () => {
    await expect(
      run([
        reply({ discoveryCategoryHost: { ...native, fallback: true }, discoverySearchHost: native }),
        reply({ discoveryCategoryHost: native, discoverySearchHost: native }),
      ]),
    ).rejects.toThrow("the category projection fell back to TypeScript");
    await expect(
      run([reply({ discoveryCategoryHost: { ...native, mode: "off" }, discoverySearchHost: native })]),
    ).rejects.toThrow("the category host mode is off");
  });

  it("waits for a turn of every group where the worker runs without Node", () => {
    const served = { mode: "native", confirmed: true };
    const host = { ...served, running: true, restarts: 0 };
    const status = (groups, more) => ({
      runtime: "native",
      discoveryCategoryHost: host,
      discoverySearchHost: served,
      nativeProjectionGroups: groups,
      ...more,
    });
    expect(assessWorkerWithoutNode(status({ hold: served }), ["hold"])).toEqual({ done: true });
    expect(
      assessWorkerWithoutNode(status({ hold: served, item: { mode: "native", confirmed: false } }), ["hold", "item"]),
    ).toEqual({
      done: false,
      reason: "1 of 4 groups had no turn yet, first item",
    });
    // One that it was given and doesn't name is none that had its turn.
    expect(assessWorkerWithoutNode(status({ hold: served })).done).toBe(false);
    expect(composeWorkerGroups()).toContain("hold");
    expect(composeWorkerGroups().length).toBeGreaterThan(200);
    expect(assessWorkerWithoutNode(status({ hold: served }, { runtime: undefined }))).toEqual({
      failed: "the worker runs on Node",
    });
    expect(assessWorkerWithoutNode(status({}, { discoveryCategoryHost: { ...host, restarts: 1 } })).failed).toContain(
      "restarted 1 times",
    );
  });

  it("fails when the host never starts, naming the last state without the response body", async () => {
    await expect(run([reply({ secret: "x" }, 500), new SyntaxError("bad")])).rejects.toThrow(
      "The native Discovery host did not start: worker status unreadable JSON.",
    );
  });
});
