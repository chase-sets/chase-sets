import { afterEach, describe, expect, it, vi } from "vitest";
import { connectorTransport } from "../src/adapters/connector-transport";
import { connectorExecutors } from "../src/executors";
import { connectorHostRegistry } from "../src/host-registry";
import { platformOrigin } from "../__tests__/harness/origins";

// The registered order executors and the extension's own transport were each proven alone, and the transport
// refused a request one of them sends. Here they run together: the network is a stand-in and nothing leaves.
type Executor = ReturnType<typeof connectorExecutors>[number];
type Unit = Parameters<Executor["dispatchOnce"]>[0];
type Send = NonNullable<Parameters<Executor["dispatchOnce"]>[5]>;

const orders = "https://order-management-api.tcgplayer.com";
const order = "SYNTHETIC-ORDER-1";
const trackingNumber = "9400111899223856928491";

afterEach(() => {
  vi.unstubAllGlobals();
});

function unit(kind: "tcgplayer-ship-without-tracking" | "tcgplayer-tracking-writeback", payload: object): Unit {
  const at = "2026-12-23T00:00:00.000Z";
  return {
    reservation: { reservationId: "synthetic-reservation" },
    members: [
      {
        operationId: "synthetic-operation",
        attemptId: "synthetic-attempt",
        claimGeneration: 1,
        connectionId: "connection_synthetic",
        operationKind: kind,
        payloadDigest: "a".repeat(64),
        preparedAt: at,
        payload: {
          version: 1,
          connectionId: "connection_synthetic",
          packageId: "synthetic-package",
          recordId: "synthetic-record",
          externalOrderReference: order,
          providerKey: "tcgplayer",
          labelReference: "synthetic-label",
          attemptKey: "synthetic-attempt-key",
          ...payload,
        },
      },
    ],
  } as unknown as Unit;
}

/** Runs one registered executor through the shipped host list and transport against a stand-in order. */
async function run(work: Unit) {
  let written: { carrier: string; trackingNumber?: string; status?: string } | undefined;
  const sent: string[] = [];
  vi.stubGlobal("chrome", { permissions: { contains: async () => true } });
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    sent.push(`${request.method} ${url.origin === orders ? "" : url.origin}${url.pathname}`);
    if (url.pathname.endsWith("/ship-no-tracking")) {
      expect(await request.text()).toBe("");
      written = { carrier: "Unknown", status: "No Tracking Number" };
      return new Response(null, { status: 200 });
    }
    if (url.pathname.endsWith("/tracking")) {
      written = (await request.json()) as typeof written;
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/account/auth-detail") return Response.json({ seller: { sellerKey: "synthetic-seller" } });
    if (url.pathname === "/messages/threads") return Response.json({});
    return Response.json({
      orderStatus: written ? "Shipped - In Transit" : "Ready to Ship",
      trackingNumbers: written ? [written] : [],
    });
  });
  const request = connectorTransport({
    platformOrigin,
    hostRegistry: connectorHostRegistry,
    permissionRegistry: ["identity", "storage", "alarms"],
  });
  const send = (build: () => Request) => request(build());
  const execution: Send = { detail: send, write: send, seller: send, message: send };
  const kind = work.members[0]!.operationKind;
  const executor = connectorExecutors({
    retentionStore: {},
    clock: { now: () => Date.now() },
    messageAccess: async () => "granted",
  } as unknown as Parameters<typeof connectorExecutors>[0]).find(({ accepts }) => accepts[0]?.[0] === kind)!;
  const result = await executor.dispatchOnce(
    work,
    AbortSignal.timeout(5_000),
    undefined,
    undefined,
    undefined,
    execution,
  );
  return { sent, outcome: result.outcomes[0]?.outcome };
}

describe("registered order executors through the extension's transport", () => {
  it("marks a letter order shipped without tracking and confirms it from a fresh read", async () => {
    const value = await run(
      unit("tcgplayer-ship-without-tracking", { kind: "ship-without-tracking", shippedMessage: null }),
    );
    expect(value.outcome).toEqual({ kind: "applied", message: "disabled" });
    expect(value.sent).toEqual([
      `GET /orders/${order}`,
      `POST /orders/${order}/ship-no-tracking`,
      `GET /orders/${order}`,
    ]);
  });

  it("sends a letter's buyer the link after the order shows as shipped without tracking", async () => {
    const publicUrl = "https://track.easypost.com/track/v1/trk_1";
    const value = await run(
      unit("tcgplayer-ship-without-tracking", {
        kind: "ship-without-tracking",
        version: 2,
        publicUrl,
        shippedMessage: `Track: ${publicUrl}`,
      }),
    );
    expect(value.outcome).toEqual({ kind: "applied", message: "sent" });
    expect(value.sent).toEqual([
      `GET /orders/${order}`,
      `POST /orders/${order}/ship-no-tracking`,
      `GET /orders/${order}`,
      "GET https://sp-api.tcgplayer.com/account/auth-detail",
      "POST https://messages-api.tcgplayer.com/messages/threads",
    ]);
  });

  it("writes tracking, confirms it, then sends the buyer the tracking link", async () => {
    const publicUrl = "https://track.easypost.com/track/v1/trk_1";
    const value = await run(
      unit("tcgplayer-tracking-writeback", {
        kind: "tracking-writeback",
        carrier: "USPS",
        trackingIdentifier: trackingNumber,
        publicUrl,
        shippedMessage: `Track: ${publicUrl}`,
      }),
    );
    expect(value.outcome).toEqual({ kind: "applied", message: "sent" });
    expect(value.sent).toEqual([
      `GET /orders/${order}`,
      `POST /orders/${order}/tracking`,
      `GET /orders/${order}`,
      "GET https://sp-api.tcgplayer.com/account/auth-detail",
      "POST https://messages-api.tcgplayer.com/messages/threads",
    ]);
  });
});
