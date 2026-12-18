import { describe, expect, it } from "vitest";
import { browserPayloadDigest, type OperationUnit } from "../domain/operation-protocol";
import { createTcgplayerShipWithoutTrackingExecutor } from "../domain/tcgplayer-ship-without-tracking-executor";
import type { ShipWithoutTrackingPayload } from "../../outbound-sync/domain/tracking-writeback-codec";

const payload: ShipWithoutTrackingPayload = {
  kind: "ship-without-tracking",
  version: 1,
  connectionId: "connection_synthetic",
  packageId: "package_synthetic",
  recordId: "record_synthetic",
  externalOrderReference: "order_synthetic",
  providerKey: "tcgplayer",
  labelReference: "label_synthetic",
  attemptKey: "attempt_synthetic",
  shippedMessage: null,
};

async function unit(overrides: Partial<ShipWithoutTrackingPayload> = {}): Promise<OperationUnit> {
  const next = { ...payload, ...overrides };
  const digest = await browserPayloadDigest(next);
  const now = Date.now();
  return {
    reservation: {
      schemaVersion: 1,
      connectionId: next.connectionId,
      revision: 0,
      reservationId: "reservation_synthetic",
      executorKey: "tcgplayer-ship-without-tracking",
      reservedAt: new Date(now).toISOString(),
      leaseExpiresAt: new Date(now + 600_000).toISOString(),
      memberOperationIds: ["operation_synthetic"],
      phase: "dispatched",
    },
    members: [
      {
        schemaVersion: 1,
        connectionId: next.connectionId,
        revision: 0,
        operationId: "operation_synthetic",
        attemptId: "attempt_synthetic",
        claimGeneration: 1,
        reservationId: "reservation_synthetic",
        leaseExpiresAt: new Date(now + 600_000).toISOString(),
        payloadDigest: digest,
        operationKind: "tcgplayer-ship-without-tracking",
        payload: next,
        state: "dispatched",
        preparedAt: new Date(now).toISOString(),
        dispatchedAt: new Date(now).toISOString(),
      },
    ],
  };
}

const detail = (status: string, rows: readonly object[] = []) =>
  new Response(JSON.stringify({ status, trackingNumbers: rows }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
const ready = () => detail("Ready to Ship");
const shipped = () => detail("Shipped - In Transit", [{ carrier: "Unknown", status: "No Tracking Number" }]);

async function run(current: OperationUnit, responses: { before: Response; write?: Response; after?: Response }) {
  let details = 0;
  let writes = 0;
  const executor = createTcgplayerShipWithoutTrackingExecutor({
    providerOrigin: "https://order-management-api.tcgplayer.com",
    clock: { now: () => Date.now() },
  });
  const result = await executor.dispatchOnce(current, AbortSignal.timeout(5_000), undefined, undefined, undefined, {
    detail: async () => {
      details++;
      return details === 1 ? responses.before : (responses.after ?? responses.before);
    },
    write: async (build) => {
      writes++;
      const request = build();
      expect(request.method).toBe("POST");
      expect(request.body).toBeNull();
      if (!responses.write) throw new Error("lost-response");
      return responses.write;
    },
  });
  return { result, details, writes, executor };
}

function expectLetterMessageDisabled(value: Awaited<ReturnType<typeof run>>) {
  expect(
    value.result.outcomes.some(
      ({ outcome }) => outcome.kind === "applied" && "message" in outcome && outcome.message === "sent",
    ),
  ).toBe(false);
}

describe("tcgplayer ship-without-tracking executor", () => {
  it.each([
    ["already shipped", detail("Shipped - In Transit")],
    ["tracking entry present", detail("Ready to Ship", [{ carrier: "USPS", trackingNumber: "x" }])],
  ])("reports %s without writing", async (_name, before) => {
    const value = await run(await unit(), { before });
    expect(value.writes).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "disabled" });
    expectLetterMessageDisabled(value);
  });

  it("writes once and requires the Unknown / No Tracking Number confirmation", async () => {
    const value = await run(await unit(), {
      before: ready(),
      write: new Response(null, { status: 200 }),
      after: shipped(),
    });
    expect(value.writes).toBe(1);
    expect(value.details).toBe(2);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "disabled" });
    expectLetterMessageDisabled(value);
  });

  it("keeps a successful write unknown without confirmation", async () => {
    const value = await run(await unit(), {
      before: ready(),
      write: new Response(null, { status: 200 }),
      after: ready(),
    });
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "outcome-unknown", reason: "unprovable-response" });
  });

  it("proves a 400 rejection only when the fresh detail is still ready", async () => {
    const value = await run(await unit(), {
      before: ready(),
      write: new Response(null, { status: 400 }),
      after: ready(),
    });
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "rejected", reason: "provider-rejected" });
  });

  it("treats a 400 followed by shipped detail as applied", async () => {
    const value = await run(await unit(), {
      before: ready(),
      write: new Response(null, { status: 400 }),
      after: shipped(),
    });
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "disabled" });
    expectLetterMessageDisabled(value);
  });

  it("never retries a lost response", async () => {
    const value = await run(await unit(), { before: ready() });
    expect(value.writes).toBe(1);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "outcome-unknown", reason: "unprovable-response" });
  });

  it.each([401, 403, 429, 500])("does not write when the detail read returns %s", async (status) => {
    const value = await run(await unit(), { before: new Response(null, { status }) });
    expect(value.writes).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({
      kind: "not-attempted",
      reason: status === 401 || status === 403 ? "session-unavailable" : "detail-unavailable",
    });
  });

  it("refuses the wrong operation kind", async () => {
    const executor = createTcgplayerShipWithoutTrackingExecutor({
      providerOrigin: "https://order-management-api.tcgplayer.com",
      clock: { now: () => Date.now() },
    });
    await expect(executor.prepare({ ...(await unit()), members: [] })).rejects.toThrow();
  });
});
