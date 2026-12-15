import { describe, expect, it, vi } from "vitest";
import { coordinatorFixture } from "./coordinator-test-support";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { readSkus, retryAfterSeconds } from "../domain/sku-read";
import type { ConnectorRequestOptions } from "../domain/connector-background-contract";

const digest = "d".repeat(64);
const work = [
  { skuId: "7001", productId: "610001", evidenceDigest: digest, claim: 3 },
  { skuId: "7002", productId: "610001", evidenceDigest: digest, claim: 4 },
];
const detail = {
  productId: 610001,
  productName: "private marker",
  skus: [{ sku: 7001, condition: "Near Mint", variant: "Holofoil", language: "English", price: 9.99 }],
};

/**
 * `answeringMs` is how long the server takes to answer the claim, stamping its reply when it is done;
 * `deliveredAfterMs` holds the reply that long after, and `monotonicMs` is how much of that the
 * monotonic clock saw (less while the browser was suspended).
 */
async function fixture(
  access: "required" | "granted",
  provider: (request: Request) => Response,
  deliveredAfterMs = 0,
  {
    answeringMs = 0,
    monotonicMs = deliveredAfterMs,
    providerWallMs = 0,
  }: { answeringMs?: number; monotonicMs?: number; providerWallMs?: number } = {},
) {
  const f = await coordinatorFixture();
  const requests: Request[] = [];
  const wait = vi.fn(async () => {});
  let monotonic = 0;
  const coordinator = createConnectorOperationCoordinator({
    ...f.ports,
    clock: { now: f.now, monotonic: () => monotonic },
    skuAccess: async () => access,
    wait,
    request: async (request) => {
      requests.push(request);
      if (request.url.endsWith("/claim")) {
        monotonic += answeringMs;
        const answeredAt = f.now() + answeringMs;
        f.setNow(answeredAt + deliveredAfterMs);
        monotonic += monotonicMs;
        return Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          {
            headers: {
              "X-Channel-Server-Time": new Date(answeredAt).toISOString(),
              "X-Channel-Sku-Reads-Access": "required",
              "X-Channel-Sku-Reads": JSON.stringify({ expiresAt: answeredAt + 120_000, items: work }),
            },
          },
        );
      }
      if (request.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
      // The provider answers at once; the wall clock may be corrected meanwhile.
      f.setNow(f.now() + providerWallMs);
      return provider(request);
    },
  });
  await coordinator.coordinate({ ...f.input, reason: "boot" });
  return { f, coordinator, requests, wait };
}

describe("paired SKU reads", () => {
  it("asks for access on an idle work poll without reading TCGplayer", async () => {
    const { f, coordinator, requests } = await fixture("required", () => {
      throw new Error("unexpected provider read");
    });
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ needsHistoryAccess: true });
    expect(await requests.at(-1)!.json()).toMatchObject({ skuReads: "required" });
    expect(requests.map((request) => new URL(request.url).pathname).filter((path) => !path.endsWith("/claim"))).toEqual(
      [],
    );
  });

  it("reads the claimed product once without the seller's session, without waiting, and posts only each SKU's facts", async () => {
    const { f, coordinator, requests, wait } = await fixture("granted", () => Response.json(detail));
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ outcome: "ok" });
    const reads = requests.filter((request) => request.url.startsWith("https://mp-search-api.tcgplayer.com/"));
    expect(reads.map((request) => [request.method, request.url, request.credentials, request.redirect])).toEqual([
      ["GET", "https://mp-search-api.tcgplayer.com/v2/product/610001/details", "omit", "error"],
    ]);
    expect(wait).not.toHaveBeenCalled();
    const ingest = requests.at(-1)!;
    expect(ingest.url).toMatch(/\/ingest$/);
    const text = await ingest.text();
    expect(text).not.toContain("private marker");
    expect(text).not.toContain("9.99");
    expect(JSON.parse(text)).toEqual({
      inboundKind: "sku-facts/v1",
      results: [
        {
          skuId: "7001",
          evidenceDigest: digest,
          claim: 3,
          outcome: {
            kind: "observed",
            facts: {
              skuId: "7001",
              productId: "610001",
              condition: "Near Mint",
              printing: "Holofoil",
              language: "English",
            },
          },
        },
        // The product's full SKU list does not name it.
        { skuId: "7002", evidenceDigest: digest, claim: 4, outcome: { kind: "sku-absent" } },
      ],
    });
  });

  it("never reads TCGplayer for a claim whose reply arrived after its deadline", async () => {
    // Answered at t0 and delivered 181 s later: past the 120 s lease and the 180 s dispatch fence.
    const { f, coordinator, requests } = await fixture("granted", () => Response.json(detail), 181_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(requests.filter((request) => request.url.startsWith("https://mp-search-api.tcgplayer.com/"))).toEqual([]);
    expect((await requests.at(-1)!.json()).results.map((result: { outcome: unknown }) => result.outcome)).toEqual([
      { kind: "incomplete" },
      { kind: "incomplete" },
    ]);
  });

  it("never reads TCGplayer for a late claim while the monotonic clock was suspended", async () => {
    // Delivered 181 s of wall-clock time later, of which the monotonic clock saw 1 s.
    const { f, coordinator, requests } = await fixture("granted", () => Response.json(detail), 181_000, {
      monotonicMs: 1_000,
    });
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(requests.filter((request) => request.url.startsWith("https://mp-search-api.tcgplayer.com/"))).toEqual([]);
  });

  it("reads a Retry-After date against server time when the claim's reply arrived", async () => {
    // The server took 20 s to answer; TCGplayer asks for 60 s from its reply, which follows at once.
    let until = "";
    const { f, coordinator, requests } = await fixture(
      "granted",
      () => new Response(null, { status: 429, headers: { "retry-after": until } }),
      0,
      { answeringMs: 20_000 },
    );
    until = new Date(f.now() + 20_000 + 60_000).toUTCString();
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(await requests.at(-1)!.json()).toMatchObject({ inboundKind: "sku-facts/v1", retryAfterSeconds: 60 });
  });

  it("keeps a Retry-After date whole when the wall clock is set forward during the read", async () => {
    // An instant read, during which the wall clock jumps 20 s ahead: the backoff stays 60 s.
    let until = "";
    const { f, coordinator, requests } = await fixture(
      "granted",
      () => new Response(null, { status: 429, headers: { "retry-after": until } }),
      0,
      { providerWallMs: 20_000 },
    );
    until = new Date(f.now() + 60_000).toUTCString();
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(await requests.at(-1)!.json()).toMatchObject({ inboundKind: "sku-facts/v1", retryAfterSeconds: 60 });
  });

  it("passes TCGplayer's Retry-After to the server with the unanswered SKUs", async () => {
    const { f, coordinator, requests } = await fixture(
      "granted",
      () => new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    );
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(await requests.at(-1)!.json()).toEqual({
      inboundKind: "sku-facts/v1",
      results: work.map(({ skuId, claim }) => ({
        skuId,
        evidenceDigest: digest,
        claim,
        outcome: { kind: "incomplete" },
      })),
      retryAfterSeconds: 120,
    });
  });
});

describe("product reads", () => {
  const permitted = async () => true;
  const now = () => Date.parse("2026-12-15T12:00:00Z");
  const retryNow = now;
  const claim = (items: typeof work) => ({ expiresAt: now() + 120_000, items });
  it("reports a throttle's Retry-After and every unread SKU as incomplete", async () => {
    const request = vi.fn(async () => new Response(null, { status: 503, headers: { "retry-after": "30" } }));
    const read = await readSkus(claim(work), { request, permitted, now, retryNow });
    expect(request).toHaveBeenCalledOnce();
    expect(read).toEqual({
      results: work.map(({ skuId, claim }) => ({
        skuId,
        evidenceDigest: digest,
        claim,
        outcome: { kind: "incomplete" },
      })),
      retryAfterSeconds: 30,
    });
  });
  it("reads Retry-After as seconds or a date, and backs off a minute when it is missing or unusable", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(retryAfterSeconds("45", now)).toBe(45);
    expect(retryAfterSeconds("Tue, 15 Dec 2026 12:05:00 GMT", now)).toBe(300);
    expect(retryAfterSeconds(null, now)).toBe(60);
    expect(retryAfterSeconds("0", now)).toBe(60);
    expect(retryAfterSeconds("soon", now)).toBe(60);
    expect(retryAfterSeconds("999999999", now)).toBe(86_400);
  });
  it("reads nothing once access is withdrawn or the work names more than one product", async () => {
    const none = vi.fn(async () => Response.json(detail));
    const kinds = async (items: typeof work, allowed = permitted) =>
      (await readSkus(claim(items), { request: none, permitted: allowed, now, retryNow })).results.map(
        (result) => result.outcome.kind,
      );
    expect(await kinds(work, async () => false)).toEqual(["incomplete", "incomplete"]);
    expect(await kinds([work[0]!, { ...work[1]!, productId: "620001" }])).toEqual(["incomplete", "incomplete"]);
    expect(none).not.toHaveBeenCalled();
  });
  it("checks the deadline after any wait, immediately before the request", async () => {
    const request = vi.fn(async () => Response.json(detail));
    let clock = now();
    // The permission check (or a scheduler turn) takes long enough to leave too little of the lease.
    const waited = async () => {
      clock += 109_000;
      return true;
    };
    const read = await readSkus(claim(work), { request, permitted: waited, now: () => clock, retryNow });
    expect(request).not.toHaveBeenCalled();
    expect(read.results.map((result) => result.outcome.kind)).toEqual(["incomplete", "incomplete"]);
    clock = now();
    const inTime = await readSkus(claim(work), { request, permitted, now: () => clock + 107_000, retryNow });
    expect(request).toHaveBeenCalledOnce();
    expect(inTime.results.map((result) => result.outcome.kind)).toEqual(["observed", "sku-absent"]);
  });
  it("has the transport check the deadline again after its own waits, directly before the request leaves", async () => {
    const network = vi.fn<(request: Request) => Promise<Response>>(async () => Response.json(detail));
    let clock = now() + 107_000;
    // The transport's browser permission check takes 2 s, leaving less than the margin when it sends.
    const request = async (sent: Request, options?: ConnectorRequestOptions) => {
      clock += 2_000;
      if (options?.beforeSend && !options.beforeSend()) throw new Error("connector-transport-request-expired");
      return network(sent);
    };
    const read = await readSkus(claim(work), { request, permitted, now: () => clock, retryNow });
    expect(network).not.toHaveBeenCalled();
    expect(read.results.map((result) => result.outcome.kind)).toEqual(["incomplete", "incomplete"]);
  });
  it("treats a failure as no answer, and a bad body or another product's detail as unreadable", async () => {
    const outcome = async (response: Response) =>
      (await readSkus(claim(work), { request: async () => response, permitted, now, retryNow })).results.map(
        (result) => result.outcome.kind,
      );
    expect(await outcome(new Response(null, { status: 500 }))).toEqual(["incomplete", "incomplete"]);
    expect(await outcome(new Response("<html>", { headers: { "content-type": "text/html" } }))).toEqual([
      "unreadable",
      "unreadable",
    ]);
    expect(await outcome(Response.json({ ...detail, productId: 999999 }))).toEqual(["unreadable", "unreadable"]);
  });
});
