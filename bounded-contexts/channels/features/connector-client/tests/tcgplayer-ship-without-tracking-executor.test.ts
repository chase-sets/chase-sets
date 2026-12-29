import { describe, expect, it } from "vitest";
import { browserPayloadDigest, type OperationUnit } from "../domain/operation-protocol";
import { createTcgplayerShipWithoutTrackingExecutor } from "../domain/tcgplayer-ship-without-tracking-executor";
import type { ShipWithoutTrackingPayload } from "../../outbound-sync/domain/tracking-writeback-codec";

const payload = {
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
} as const satisfies ShipWithoutTrackingPayload;
const publicUrl = "https://track.easypost.com/track/v1/trk_1";
const withMessage: ShipWithoutTrackingPayload = {
  ...payload,
  version: 2,
  publicUrl,
  shippedMessage: `Track: ${publicUrl}`,
};

async function unit(next: ShipWithoutTrackingPayload = payload): Promise<OperationUnit> {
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

async function run(
  current: OperationUnit,
  responses: { before: Response; write?: Response; after?: Response; seller?: Response; message?: Response },
  messageAccess: "granted" | "required" = "granted",
) {
  let details = 0;
  let writes = 0;
  const messages: unknown[] = [];
  const executor = createTcgplayerShipWithoutTrackingExecutor({
    providerOrigin: "https://order-management-api.tcgplayer.com",
    sellerOrigin: "https://sp-api.tcgplayer.com",
    messageOrigin: "https://messages-api.tcgplayer.com",
    messageAccess: async () => messageAccess,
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
    seller: async () => responses.seller ?? Response.json({ seller: { sellerKey: "seller_synthetic" } }),
    message: async (build) => {
      messages.push(await build().json());
      if (!responses.message) throw new Error("lost-response");
      return responses.message;
    },
  });
  return { result, details, writes, messages, executor };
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

  it("sends the buyer the message once, after the letter shows as shipped without tracking", async () => {
    const value = await run(await unit(withMessage), {
      before: ready(),
      write: new Response(null, { status: 200 }),
      after: shipped(),
      message: new Response(null, { status: 200 }),
    });
    expect(value.writes).toBe(1);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "sent" });
    expect(value.messages).toEqual([
      {
        sellerKey: "seller_synthetic",
        subjectId: 2,
        messageBody: `Track: ${publicUrl}`,
        associationType: "SellerOrder",
        associationValue: "order_synthetic",
      },
    ]);
  });

  it.each([
    ["the letter already shows as shipped without tracking", shipped(), "sent", 1],
    ["the order shipped another way", detail("Shipped - In Transit", [{ carrier: "USPS" }]), "message-not-sent", 0],
    ["the order shows a tracking entry only", detail("Ready to Ship", [{ carrier: "USPS" }]), "message-not-sent", 0],
  ])("without writing, when %s", async (_name, before, message, sent) => {
    const value = await run(await unit(withMessage), { before, message: new Response(null, { status: 200 }) });
    expect(value.writes).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message });
    expect(value.messages).toHaveLength(sent);
  });

  it("sends no message when the letter is not confirmed, refused or never answered", async () => {
    for (const responses of [
      { before: ready(), write: new Response(null, { status: 200 }), after: ready() },
      { before: ready(), write: new Response(null, { status: 400 }), after: ready() },
      { before: ready(), write: new Response(null, { status: 500 }) },
      { before: ready() },
    ]) {
      const value = await run(await unit(withMessage), { ...responses, message: new Response(null, { status: 200 }) });
      expect(value.result.outcomes[0]?.outcome.kind).not.toBe("applied");
      expect(value.messages).toEqual([]);
    }
  });

  it("keeps the letter shipped whatever happens to its message, and sends that once at most", async () => {
    const applied = () => ({ before: ready(), write: new Response(null, { status: 200 }), after: shipped() });
    const result = async (
      letter: ShipWithoutTrackingPayload,
      more: { seller?: Response; message?: Response } = {},
      access: "granted" | "required" = "granted",
    ) => {
      const value = await run(await unit(letter), { ...applied(), ...more }, access);
      return [value.result.outcomes[0]?.outcome, value.messages.length];
    };
    const outcome = (message: string) => ({ kind: "applied", message });
    expect(await result(withMessage)).toEqual([outcome("message-unconfirmed"), 1]);
    expect(await result(withMessage, { message: new Response(null, { status: 500 }) })).toEqual([
      outcome("message-unconfirmed"),
      1,
    ]);
    expect(await result(withMessage, { seller: new Response(null, { status: 401 }) })).toEqual([
      outcome("message-not-sent"),
      0,
    ]);
    expect(await result(withMessage, {}, "required")).toEqual([outcome("message-not-sent"), 0]);
    expect(await result({ ...withMessage, shippedMessage: null } as ShipWithoutTrackingPayload)).toEqual([
      outcome("disabled"),
      0,
    ]);
    expect(
      await result({ ...withMessage, publicUrl: null, shippedMessage: null } as ShipWithoutTrackingPayload),
    ).toEqual([outcome("tracking-url-unavailable"), 0]);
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
