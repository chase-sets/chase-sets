import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  createSocialSignInProjectionFreshnessWaiter,
  SOCIAL_SIGN_IN_PROJECTIONS,
} from "./social-sign-in-projection-freshness";

const RECEIPT = {
  observedAtMs: 1,
  sources: [{ sourceContextName: "identity", maxGlobalPosition: "5", eventIds: ["evt_5"] }],
};

describe("social sign-in projection freshness waiter", () => {
  // A checkpoint nobody writes reads as position 0, so every first sign-in would wait out the bound.
  it("waits on checkpoints Auth's manifest declares", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../context.json", import.meta.url), "utf8")) as {
      eventSubscriptions: readonly Record<string, unknown>[];
    };
    for (const projectionName of SOCIAL_SIGN_IN_PROJECTIONS) {
      expect(manifest.eventSubscriptions).toContainEqual(
        expect.objectContaining({ projectionName, sourceContextName: "identity", subscriptionVersion: 1 }),
      );
    }
  });

  it.each(SOCIAL_SIGN_IN_PROJECTIONS)("is behind while only %s is, and wakes just that one", async (lagging) => {
    const positions = new Map<string, string>(SOCIAL_SIGN_IN_PROJECTIONS.map((name) => [name, "5"]));
    positions.set(lagging, "4");
    const requestWake = vi.fn(async (_input: Readonly<{ requests: readonly unknown[] }>) => 1);
    const wait = createSocialSignInProjectionFreshnessWaiter({
      readProjectionPosition: async (projectionName) => positions.get(projectionName) ?? "0",
      workSignalGateway: { requestWake },
      timeoutMs: 20,
      pollIntervalMs: 1,
    });

    await expect(wait(RECEIPT)).resolves.toBe("behind");
    expect(requestWake).toHaveBeenCalledTimes(1);
    expect(requestWake.mock.calls[0][0].requests).toEqual([
      expect.objectContaining({ projectionName: lagging, targetContextName: "auth", requiredPosition: "5" }),
    ]);

    positions.set(lagging, "5");
    await expect(wait(RECEIPT)).resolves.toBe("fresh");
  });
});
