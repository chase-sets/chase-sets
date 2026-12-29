import { afterEach, describe, expect, it, vi } from "vitest";
import { browserPayloadDigest } from "../domain/operation-protocol";
import { createTcgplayerTrackingWriteBackExecutor } from "../domain/tcgplayer-tracking-writeback-executor";
import type {
  ClaimedOperationReservation,
  ClaimedTrackingWriteBackOperation,
} from "../../outbound-sync/domain/contracts";
import { createTcgplayerShipWithoutTrackingExecutor } from "../domain/tcgplayer-ship-without-tracking-executor";
import type {
  ShipWithoutTrackingPayload,
  TrackingWriteBackPayload,
} from "../../outbound-sync/domain/tracking-writeback-codec";
import { coordinatorFixture } from "./coordinator-test-support";

const trackingPayload: TrackingWriteBackPayload = {
  kind: "tracking-writeback",
  version: 1,
  connectionId: "connection-1",
  packageId: "package-1",
  recordId: "record-1",
  externalOrderReference: "order-1",
  providerKey: "tcgplayer",
  carrier: "USPS",
  trackingIdentifier: "9400111899223856928491",
  labelReference: "label-1",
  attemptKey: "attempt-key-1",
  publicUrl: null,
  shippedMessage: null,
};

async function trackingSetup(withMessage = false) {
  const fixture = await coordinatorFixture();
  const at = fixture.now();
  const effectivePayload = withMessage
    ? {
        ...trackingPayload,
        publicUrl: "https://track.easypost.com/track/v1/trk_1",
        shippedMessage: "Track: https://track.easypost.com/track/v1/trk_1",
      }
    : trackingPayload;
  const operation: ClaimedTrackingWriteBackOperation = {
    operationId: "tracking-operation-1",
    attemptId: "tracking-attempt-1",
    claimGeneration: 1,
    connectionId: effectivePayload.connectionId,
    providerIdentity: fixture.claim.providerIdentity,
    subject: { kind: "connection" as const, connectionId: trackingPayload.connectionId },
    operationKind: "tcgplayer-tracking-writeback" as const,
    packageId: effectivePayload.packageId,
    recordId: effectivePayload.recordId,
    externalOrderReference: effectivePayload.externalOrderReference,
    payload: effectivePayload,
    payloadDigest: await browserPayloadDigest(effectivePayload),
    enqueuedAt: new Date(at).toISOString(),
  };
  const reservation: ClaimedOperationReservation<ClaimedTrackingWriteBackOperation> = {
    ...fixture.claim,
    operations: [operation],
  };
  fixture.claims[0] = reservation;
  const executor = createTcgplayerTrackingWriteBackExecutor({
    clock: { now: fixture.now },
    providerOrigin: "https://order-management-api.tcgplayer.com",
    sellerOrigin: "https://sp-api.tcgplayer.com",
    messageOrigin: withMessage ? "https://messages-api.tcgplayer.com" : undefined,
  });
  fixture.ports.executors.splice(0, fixture.ports.executors.length, executor);
  const platform = fixture.request.getMockImplementation()!;
  const writes: Request[] = [];
  let detailCount = 0;
  fixture.request.mockImplementation(async (request) => {
    if (new URL(request.url).origin === "https://messages-api.tcgplayer.com") {
      writes.push(request);
      throw new Error("lost-message-response");
    }
    if (new URL(request.url).origin === "https://sp-api.tcgplayer.com") {
      return Response.json({ seller: { sellerKey: "seller_synthetic" } });
    }
    if (new URL(request.url).origin === "https://order-management-api.tcgplayer.com") {
      if (request.method === "POST") {
        writes.push(request);
        return new Response(null, { status: 200 });
      }
      detailCount++;
      fixture.setNow(fixture.now() + 10_001);
      return Response.json(
        detailCount > 1
          ? { trackingNumbers: [{ carrier: "USPS", trackingNumber: trackingPayload.trackingIdentifier }] }
          : { trackingNumbers: [] },
      );
    }
    return platform(request);
  });
  return { fixture, writes };
}

afterEach(() => vi.restoreAllMocks());

describe("tracking write-back coordinator fences", () => {
  it("does not resend after a lost write response across a worker restart", async () => {
    const { fixture, writes } = await trackingSetup();
    const original = fixture.request.getMockImplementation()!;
    fixture.request.mockImplementation(async (request) => {
      if (request.method === "POST" && new URL(request.url).origin === "https://order-management-api.tcgplayer.com") {
        writes.push(request);
        throw new Error("lost-provider-response");
      }
      return original(request);
    });
    const first = await fixture.coordinator().coordinate(fixture.input);
    expect(first.outcome).toBe("ok");
    expect(writes).toHaveLength(1);
    const second = await fixture.coordinator().coordinate(fixture.input);
    expect(second.outcome).toBe("ok");
    expect(writes).toHaveLength(1);
  });

  it("says it can message a letter's buyer, and never repeats a message whose answer was lost", async () => {
    const { fixture, writes } = await trackingSetup();
    const publicUrl = "https://track.easypost.com/track/v1/trk_1";
    const { carrier: _carrier, trackingIdentifier: _identifier, ...shared } = trackingPayload;
    const letter: ShipWithoutTrackingPayload = {
      ...shared,
      kind: "ship-without-tracking",
      version: 2,
      publicUrl,
      shippedMessage: `Track: ${publicUrl}`,
    };
    const [first] = fixture.claims as ClaimedOperationReservation<ClaimedTrackingWriteBackOperation>[];
    fixture.claims[0] = {
      ...first!,
      operations: [
        {
          ...first!.operations[0]!,
          operationKind: "tcgplayer-ship-without-tracking",
          payload: letter,
          payloadDigest: await browserPayloadDigest(letter),
        },
      ],
    } as never;
    fixture.ports.executors.splice(
      0,
      fixture.ports.executors.length,
      createTcgplayerShipWithoutTrackingExecutor({
        clock: { now: fixture.now },
        providerOrigin: "https://order-management-api.tcgplayer.com",
        sellerOrigin: "https://sp-api.tcgplayer.com",
        messageOrigin: "https://messages-api.tcgplayer.com",
      }),
    );
    const original = fixture.request.getMockImplementation()!;
    const asked: unknown[] = [];
    fixture.request.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/claim")) asked.push((await request.clone().json()).letterMessages);
      if (url.origin === "https://order-management-api.tcgplayer.com" && request.method === "GET")
        return Response.json(
          writes.length
            ? {
                status: "Shipped - In Transit",
                trackingNumbers: [{ carrier: "Unknown", status: "No Tracking Number" }],
              }
            : { status: "Ready to Ship", trackingNumbers: [] },
        );
      return original(request);
    });
    for (let wake = 0; wake < 2; wake++)
      expect((await fixture.coordinator().coordinate(fixture.input)).outcome).toBe("ok");
    expect(asked[0]).toBe(true);
    expect(writes.map((request) => new URL(request.url).pathname)).toEqual([
      "/orders/order-1/ship-no-tracking",
      "/messages/threads",
    ]);
    expect(fixture.reports.map((report) => JSON.parse(report).outcomes[0].outcome)).toEqual([
      { kind: "applied", message: "message-unconfirmed" },
    ]);
  });

  it.each(["TCGplayer would not show the order", "its lease was too short to start"] as const)(
    "sends an update later when %s, and lets other work go first meanwhile",
    async (reason) => {
      const { fixture, writes } = await trackingSetup();
      fixture.ports.executors.push(fixture.executor);
      const [first] = fixture.claims as ClaimedOperationReservation<ClaimedTrackingWriteBackOperation>[];
      const short = reason === "its lease was too short to start";
      if (short) fixture.claims[0] = { ...first!, leaseExpiresAt: new Date(fixture.now() + 60_000).toISOString() };
      const original = fixture.request.getMockImplementation()!;
      let signedOut = !short;
      const asked: unknown[] = [];
      fixture.request.mockImplementation(async (request) => {
        const url = new URL(request.url);
        if (signedOut && url.origin === "https://order-management-api.tcgplayer.com")
          return new Response(null, { status: 401 });
        const body = url.pathname.endsWith("/claim") ? await request.clone().json() : {};
        if (body.capabilities) asked.push(body.capabilities);
        return original(request);
      });
      expect((await fixture.coordinator().coordinate(fixture.input)).outcome).toBe("ok");
      expect(writes).toHaveLength(0);
      expect(asked).toEqual([["tcgplayer-tracking-writeback", "publish"], ["publish"]]);

      signedOut = false;
      fixture.setNow(fixture.now() + 60_000);
      fixture.claims.push({
        ...first!,
        reservationId: "reservation-2",
        reservedAt: new Date(fixture.now()).toISOString(),
        leaseExpiresAt: new Date(fixture.now() + 1_800_000).toISOString(),
        operations: [{ ...first!.operations[0]!, attemptId: "tracking-attempt-2", claimGeneration: 2 }],
      });
      expect((await fixture.coordinator().coordinate(fixture.input)).outcome).toBe("ok");
      expect(writes).toHaveLength(1);
      expect(fixture.reports.map((report) => JSON.parse(report).outcomes[0].outcome)).toEqual([
        { kind: "not-attempted", reason: short ? "not-ready" : "session-unavailable" },
        { kind: "applied", message: "tracking-url-unavailable" },
      ]);
    },
  );

  it("blocks a write when authority pauses between detail and write", async () => {
    const { fixture, writes } = await trackingSetup();
    const original = fixture.request.getMockImplementation()!;
    fixture.request.mockImplementation(async (request) => {
      const result = await original(request);
      if (new URL(request.url).origin === "https://order-management-api.tcgplayer.com" && request.method === "GET")
        fixture.setAuthority("report-only");
      return result;
    });
    await fixture.coordinator().coordinate(fixture.input);
    expect(writes).toHaveLength(0);
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/13508
  it.each([true, false])("asks again after the pause only when it sent an update itself: %s", async (sends) => {
    const { fixture } = await trackingSetup();
    const [first] = fixture.claims as ClaimedOperationReservation<ClaimedTrackingWriteBackOperation>[];
    const payload = {
      ...trackingPayload,
      packageId: "package-2",
      recordId: "record-2",
      externalOrderReference: "order-2",
    };
    fixture.claims.push({
      ...first!,
      reservationId: "reservation-2",
      operations: [
        {
          ...first!.operations[0]!,
          operationId: "tracking-operation-2",
          attemptId: "tracking-attempt-2",
          packageId: payload.packageId,
          recordId: payload.recordId,
          externalOrderReference: payload.externalOrderReference,
          payload,
          payloadDigest: await browserPayloadDigest(payload),
        },
      ],
    });
    const original = fixture.request.getMockImplementation()!;
    const sent: string[] = [];
    let opensAt = sends ? 0 : fixture.now() + 10_000;
    fixture.request.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.origin === "https://order-management-api.tcgplayer.com") {
        const order = /order-\d/.exec(url.pathname)![0];
        if (request.method === "POST") {
          sent.push(order);
          return new Response(null, { status: 200 });
        }
        fixture.setNow(fixture.now() + 10_001);
        const { carrier, trackingIdentifier: trackingNumber } = trackingPayload;
        return Response.json({ trackingNumbers: sent.includes(order) ? [{ carrier, trackingNumber }] : [] });
      }
      const window = url.pathname.endsWith("/claim") ? (await request.clone().json()).providerWindow : undefined;
      if (window?.phase === "complete") opensAt = fixture.now() + window.cooldownMs;
      if (window?.phase === "begin" && fixture.now() < opensAt)
        return Response.json({ reservation: null, pollWindowSeconds: 60 });
      return original(request);
    });
    const waiting = await fixture.coordinator().coordinate(fixture.input);
    expect(waiting).toEqual({ outcome: "ok", waitingForWindow: true, ...(sends ? { resumeAfterMs: 10_500 } : {}) });
    expect(sent).toEqual(sends ? ["order-1"] : []);
    if (!sends) return;

    // A turn that sent nothing leaves the rest to the next wake, so this never becomes a loop.
    expect(await fixture.coordinator().coordinate(fixture.input)).toEqual({ outcome: "ok", waitingForWindow: true });
    fixture.setNow(fixture.now() + 10_500);
    expect(await fixture.coordinator().coordinate(fixture.input)).toEqual({ outcome: "ok", pollWindowSeconds: 60 });
    expect(sent).toEqual(["order-1", "order-2"]);
  });

  it("refuses a tracking claim when no executor advertises the capability", async () => {
    const fixture = await coordinatorFixture();
    const operation = {
      ...fixture.claim.operations[0],
      operationId: "tracking-operation-missing",
      operationKind: "tcgplayer-tracking-writeback" as const,
      payload: trackingPayload,
      payloadDigest: await browserPayloadDigest(trackingPayload),
      subject: { kind: "connection" as const, connectionId: fixture.claim.connectionId },
      packageId: trackingPayload.packageId,
      recordId: trackingPayload.recordId,
      externalOrderReference: trackingPayload.externalOrderReference,
    };
    const claim = { ...fixture.claim, operations: [operation] } as unknown as ClaimedOperationReservation;
    fixture.claims[0] = claim;
    const result = await fixture.coordinator().coordinate(fixture.input);
    expect(result.outcome).toBe("protocol-violation");
    expect(fixture.reports).toHaveLength(0);
  });
});
