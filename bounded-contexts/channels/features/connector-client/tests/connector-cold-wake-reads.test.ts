import { describe, expect, it, vi } from "vitest";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { backgroundFixture } from "./connector-background-test-support";
import { coordinatorFixture } from "./coordinator-test-support";

const instant = Date.parse("2026-10-07T12:00:00.000Z");

/**
 * Chrome ends an idle extension service worker after 30 seconds, so a 60 second work alarm normally starts a new
 * worker: the module runs `boot()` and Chrome then delivers the alarm that woke it.
 * Issue: https://github.com/chase-sets/chase-sets/issues/13325
 */
async function coldWakes(state: "paired-idle" | "paused") {
  const f = await coordinatorFixture("operation", {
    connectionId: "connection_A",
    pairingId: "pairing-1",
    at: instant,
  });
  f.claims.length = 0;
  const access = async () => "granted" as const;
  const coordinator = createConnectorOperationCoordinator({
    ...f.ports,
    historyAccess: access,
    skuAccess: access,
    marketEvidenceAccess: access,
    buyerMessagesAccess: access,
  });
  const background = backgroundFixture(state, { coordinate: vi.fn(coordinator.coordinate) });
  const claims = async () =>
    Promise.all(
      f.request.mock.calls
        .filter(([request]) => request.url.endsWith("/claim"))
        .map(([request]) => request.clone().json()),
    );
  return { background, claims };
}

describe("a work alarm that starts the worker", () => {
  it("asks for order, card, market and message reads on every wake", async () => {
    const { background, claims } = await coldWakes("paired-idle");
    for (let wake = 1; wake <= 3; wake++) {
      const before = (await claims()).length;
      await Promise.all([background.background.boot(), background.alarm("connector-work")]);
      expect((await claims()).slice(before)).toContainEqual(
        expect.objectContaining({
          history: "granted",
          skuReads: "granted",
          marketEvidence: "granted",
          buyerMessages: "granted",
        }),
      );
    }
  });

  it("asks for nothing while the seller has paused it", async () => {
    const { background, claims } = await coldWakes("paused");
    await Promise.all([background.background.boot(), background.alarm("connector-work")]);
    expect(await claims()).toEqual([]);
  });
});
