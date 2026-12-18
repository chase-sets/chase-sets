import { describe, expect, it } from "vitest";
import { createTcgplayerTrackingWriteBackExecutor } from "../domain/tcgplayer-tracking-writeback-executor";
import { browserPayloadDigest, type OperationUnit } from "../domain/operation-protocol";
import type { TrackingWriteBackPayload } from "../../outbound-sync/domain/tracking-writeback-codec";

const payload: TrackingWriteBackPayload = {
  kind: "tracking-writeback",
  version: 1,
  connectionId: "connection_synthetic",
  packageId: "package_synthetic",
  recordId: "record_synthetic",
  externalOrderReference: "order_synthetic",
  providerKey: "tcgplayer",
  carrier: "USPS",
  trackingIdentifier: "9400111899223856928491",
  labelReference: "label_synthetic",
  attemptKey: "attempt_synthetic",
  publicUrl: null,
  shippedMessage: null,
};

async function unit(overrides: Partial<TrackingWriteBackPayload> = {}): Promise<OperationUnit> {
  const next = { ...payload, ...overrides };
  const digest = await browserPayloadDigest(next);
  const now = Date.now();
  return {
    reservation: {
      schemaVersion: 1,
      connectionId: next.connectionId,
      revision: 0,
      reservationId: "reservation_synthetic",
      executorKey: "tcgplayer-tracking-writeback",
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
        operationKind: "tcgplayer-tracking-writeback",
        payload: next,
        state: "dispatched",
        preparedAt: new Date(now).toISOString(),
        dispatchedAt: new Date(now).toISOString(),
      },
    ],
  };
}

const detail = (rows: readonly object[]) =>
  new Response(JSON.stringify({ trackingNumbers: rows }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
const empty = () => detail([]);
const matching = () => detail([{ carrier: "USPS", trackingNumber: payload.trackingIdentifier, status: "Verifying" }]);
const seller = () => Response.json({ seller: { sellerKey: "seller_synthetic" } });

async function run(
  current: OperationUnit,
  responses: {
    before: Response;
    write?: Response;
    after?: Response;
    seller?: Response;
    message?: Response;
    messageThrows?: boolean;
  },
  options: { messageOrigin?: string; messageAccess?: () => Promise<"granted" | "required" | undefined> } = {},
) {
  let details = 0;
  let writes = 0;
  let messages = 0;
  const executor = createTcgplayerTrackingWriteBackExecutor({
    providerOrigin: "https://order-management-api.tcgplayer.com",
    sellerOrigin: "https://sp-api.tcgplayer.com",
    messageOrigin: Object.hasOwn(options, "messageOrigin")
      ? options.messageOrigin
      : "https://messages-api.tcgplayer.com",
    clock: { now: () => Date.now() },
    messageAccess: options.messageAccess,
  });
  const result = await executor.dispatchOnce(current, AbortSignal.timeout(5_000), undefined, undefined, undefined, {
    detail: async () => {
      details++;
      return details === 1 ? responses.before : (responses.after ?? responses.before);
    },
    write: async () => {
      writes++;
      if (!responses.write) throw new Error("lost-response");
      return responses.write;
    },
    seller: async () => responses.seller ?? seller(),
    message: async () => {
      messages++;
      if (responses.messageThrows) throw new Error("lost-message-response");
      return responses.message ?? new Response(null, { status: 200 });
    },
  });
  return { result, details, writes, messages, executor };
}

describe("tcgplayer tracking write-back executor", () => {
  it("treats an existing matching carrier and identifier as applied without writing", async () => {
    const value = await run(await unit(), { before: matching() });
    expect(value.writes).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "tracking-url-unavailable" });
  });

  it("writes once and requires a fresh matching detail read", async () => {
    const value = await run(await unit({ carrier: "FedEx" }), {
      before: empty(),
      write: new Response(null, { status: 200 }),
      after: detail([{ carrier: "FEDEX", trackingNumber: payload.trackingIdentifier }]),
    });
    expect(value.writes).toBe(1);
    expect(value.details).toBe(2);
    expect(value.result.outcomes[0]?.outcome.kind).toBe("applied");
  });

  it("sends the rendered message once after an already-applied tracking read", async () => {
    const url = "https://track.easypost.com/track/v1/trk_1";
    const value = await run(await unit({ publicUrl: url, shippedMessage: `Track: ${url}` }), {
      before: matching(),
    });
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "sent" });
  });

  it("reports disabled and unavailable messages without posting", async () => {
    const disabled = await run(await unit({ publicUrl: "https://track.easypost.com/track/v1/trk_1" }), {
      before: matching(),
    });
    expect(disabled.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "disabled" });
    const unavailable = await run(await unit({ shippedMessage: null }), {
      before: matching(),
    });
    expect(unavailable.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "tracking-url-unavailable" });
  });

  it("does not send a message when the messages host is undeclared", async () => {
    const value = await run(
      await unit({
        publicUrl: "https://track.easypost.com/track/v1/trk_1",
        shippedMessage: "Track: https://track.easypost.com/track/v1/trk_1",
      }),
      { before: matching() },
      { messageOrigin: undefined },
    );
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "message-not-sent" });
  });

  it("does not send a message when its optional permission is refused", async () => {
    const url = "https://track.easypost.com/track/v1/trk_1";
    const value = await run(
      await unit({ publicUrl: url, shippedMessage: `Track: ${url}` }),
      { before: matching() },
      { messageAccess: async () => "required" },
    );
    expect(value.messages).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "message-not-sent" });
  });

  it("keeps tracking applied when the message response is non-2xx or lost", async () => {
    const url = "https://track.easypost.com/track/v1/trk_1";
    const failed = await run(await unit({ publicUrl: url, shippedMessage: `Track: ${url}` }), {
      before: matching(),
      message: new Response(null, { status: 503 }),
    });
    expect(failed.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "message-unconfirmed" });
    const lost = await run(await unit({ publicUrl: url, shippedMessage: `Track: ${url}` }), {
      before: matching(),
      messageThrows: true,
    });
    expect(lost.result.outcomes[0]?.outcome).toEqual({ kind: "applied", message: "message-unconfirmed" });
  });

  it("proves a provider rejection only after a 400 and a fresh mismatch", async () => {
    const value = await run(await unit(), {
      before: empty(),
      write: new Response(null, { status: 400 }),
      after: empty(),
    });
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "rejected", reason: "provider-rejected" });
  });

  it("keeps a throttled write unknown because the request was already sent", async () => {
    const value = await run(await unit(), {
      before: empty(),
      write: new Response(null, { status: 429 }),
    });
    expect(value.writes).toBe(1);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "outcome-unknown", reason: "unprovable-response" });
  });

  it("does not retry when the write response is lost", async () => {
    const value = await run(await unit(), { before: empty() });
    expect(value.writes).toBe(1);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "outcome-unknown", reason: "unprovable-response" });
    expect(value.executor.reconcileAmbiguous).toBeUndefined();
  });

  it("keeps a session loss unknown and never sends the write", async () => {
    const value = await run(await unit(), { before: new Response(null, { status: 401 }) });
    expect(value.writes).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "not-attempted", reason: "session-unavailable" });
  });

  it("keeps an unavailable detail read retryable and never sends the write", async () => {
    const value = await run(await unit(), { before: new Response("not-json", { status: 500 }) });
    expect(value.writes).toBe(0);
    expect(value.result.outcomes[0]?.outcome).toEqual({ kind: "not-attempted", reason: "detail-unavailable" });
  });

  it("refuses an unsupported carrier before any provider request", async () => {
    const current = await unit({ carrier: "DHL" as TrackingWriteBackPayload["carrier"] });
    const executor = createTcgplayerTrackingWriteBackExecutor({
      clock: { now: () => Date.now() },
      providerOrigin: "https://order-management-api.tcgplayer.com",
    });
    const prepared = await executor.prepare(current);
    expect(prepared.ready).toBe(false);
    if (prepared.ready) throw new Error("unsupported carrier unexpectedly admitted");
    expect(prepared.result?.outcomes[0]?.outcome).toEqual({ kind: "rejected", reason: "invalid-tracking" });
  });
});
