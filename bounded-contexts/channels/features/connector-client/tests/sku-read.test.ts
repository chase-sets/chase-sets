import { describe, expect, it, vi } from "vitest";
import { coordinatorFixture } from "./coordinator-test-support";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { admittedSkuRead, readSkus, retryAfterSeconds } from "../domain/sku-read";
import type { ConnectorRequestOptions } from "../domain/connector-background-contract";
import { createTcgplayerScheduler } from "../domain/tcgplayer-scheduler";
import { mutatedStagedImport } from "./coordinator-mutation-support";
import { changeProviderBudget } from "../integrations/connector-indexeddb";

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
 * monotonic clock saw (less while the browser was suspended). `sentAt` records when each provider
 * request left; `create` builds the coordinator (a mutant, say).
 */
async function fixture(
  access: "required" | "granted",
  provider: (request: Request) => Response,
  deliveredAfterMs = 0,
  {
    answeringMs = 0,
    monotonicMs = deliveredAfterMs,
    providerWallMs = 0,
    permissionMs = 0,
    serverBehindMs = 0,
    history = false,
    historyIngestStatus = 202,
    firstWaitMs,
    create = createConnectorOperationCoordinator,
  }: {
    answeringMs?: number;
    monotonicMs?: number;
    providerWallMs?: number;
    /** How long the transport's browser permission check takes, before its last deadline check: per request, or for each. */
    permissionMs?: number | readonly number[];
    /** How far the platform's clock is behind the browser's. */
    serverBehindMs?: number;
    /** Also issue order history work on each claim, with history access granted. */
    history?: boolean;
    /** How the server answers the history read's answer. */
    historyIngestStatus?: number;
    /** How far the first budget wait moves the clocks, standing in for one long wait for a slot. */
    firstWaitMs?: number;
    create?: typeof createConnectorOperationCoordinator;
  } = {},
) {
  const f = await coordinatorFixture();
  const requests: Request[] = [];
  const sentAt: number[] = [];
  const sent: Request[] = [];
  let leaseMs = 120_000;
  let permissionChecks = 0;
  let monotonic = 0;
  let waits = 0;
  // A wait passes time on both clocks.
  const wait = vi.fn(async (ms: number) => {
    const passed = waits++ === 0 ? (firstWaitMs ?? ms) : ms;
    f.setNow(f.now() + passed);
    monotonic += passed;
  });
  // When the server was asked for a heartbeat (a claim without the dispatch protocol), and its
  // answers in order; active once they run out.
  const heartbeats: number[] = [];
  let heartbeatAnswers: (() => Response)[] = [];
  const coordinator = create({
    ...f.ports,
    clock: { now: f.now, monotonic: () => monotonic },
    skuAccess: async () => access,
    ...(history ? { historyAccess: async () => "granted" as const } : {}),
    wait,
    request: async (request, options) => {
      if (request.url.endsWith("/claim") && request.headers.get("X-Channel-Dispatch-Protocol") !== "1") {
        heartbeats.push(f.now());
        return (heartbeatAnswers.shift() ?? active)();
      }
      requests.push(request);
      if (request.url.endsWith("/claim")) {
        monotonic += answeringMs;
        const answeredAt = f.now() + answeringMs;
        f.setNow(answeredAt + deliveredAfterMs);
        monotonic += monotonicMs;
        const serverAt = answeredAt - serverBehindMs;
        return Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          {
            headers: {
              "X-Channel-Server-Time": new Date(serverAt).toISOString(),
              "X-Channel-Sku-Reads-Access": "required",
              "X-Channel-Sku-Reads": JSON.stringify({ expiresAt: serverAt + leaseMs, items: work }),
              ...(history
                ? { "X-Channel-History": JSON.stringify({ ...historyWork, expiresAt: serverAt + 90_000 }) }
                : {}),
            },
          },
        );
      }
      if (request.url.endsWith("/ingest")) {
        const { inboundKind } = (await request.clone().json()) as { inboundKind: string };
        return Response.json({}, { status: inboundKind === "order-history/v1" ? historyIngestStatus : 202 });
      }
      const checking = typeof permissionMs === "number" ? permissionMs : (permissionMs[permissionChecks] ?? 0);
      permissionChecks += 1;
      f.setNow(f.now() + checking);
      monotonic += checking;
      if (options?.beforeSend && !(await options.beforeSend())) throw new Error("connector-transport-request-expired");
      sentAt.push(f.now());
      sent.push(request);
      // The provider answers at once; the wall clock may be corrected meanwhile.
      f.setNow(f.now() + providerWallMs);
      return provider(request);
    },
  });
  await coordinator.coordinate({ ...f.input, reason: "boot" });
  const lease = (ms: number) => {
    leaseMs = ms;
  };
  const answerHeartbeats = (...answers: (() => Response)[]) => {
    heartbeatAnswers = answers;
  };
  return { f, coordinator, requests, wait, sentAt, sent, lease, heartbeats, answerHeartbeats };
}
const historyWork = {
  scanId: "e1061977-7603-4a34-b802-76e4b52cc822",
  offset: 0,
  seller: null,
  orderNumber: null,
  lease: "5ee47683-07ef-4c59-8c36-1bab01ca197a",
};
const active = () =>
  Response.json({ reservation: null, pollWindowSeconds: 60 }, { headers: { "X-Channel-Connection-State": "active" } });
const refused = () => Response.json({ code: "invalid-credential" }, { status: 401 });
const providerReads = (requests: Request[]) =>
  requests.filter((request) => request.url.startsWith("https://mp-search-api.tcgplayer.com/"));
const lastClaim = async (requests: Request[]) =>
  requests
    .filter((request) => request.url.endsWith("/claim"))
    .at(-1)!
    .clone()
    .json();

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

  it("spaces SKU reads through the connection's shared provider budget", async () => {
    const { f, coordinator, requests, wait, sentAt } = await fixture("granted", () => Response.json(detail));
    await coordinator.coordinate({ ...f.input, reason: "work" });
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(providerReads(requests)).toHaveLength(2);
    // The second read waited for the budget's next slot, ten seconds after the first.
    expect(sentAt[1]! - sentAt[0]!).toBe(10_000);
    expect(wait).toHaveBeenCalledWith(10_000, expect.any(AbortSignal));
  });

  it("never sends a claim whose deadline passed while it waited for the budget's slot", async () => {
    const { f, coordinator, requests, wait, lease } = await fixture("granted", () => Response.json(detail));
    await coordinator.coordinate({ ...f.input, reason: "work" });
    // In time when claimed, but the next slot is ten seconds away and the claim must be sent within eight.
    lease(20_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(wait).toHaveBeenCalledWith(10_000, expect.any(AbortSignal));
    // Refused in the slot, before the transport is even asked.
    expect(providerReads(requests)).toHaveLength(1);
    expect((await requests.at(-1)!.json()).results.map((result: { outcome: unknown }) => result.outcome)).toEqual([
      { kind: "incomplete" },
      { kind: "incomplete" },
    ]);
  });

  it("has the transport check the deadline through the budget, after its permission check", async () => {
    // Sent from the slot at once, but the permission check takes 9 s of a claim that must leave within 8.
    const { f, coordinator, sentAt, lease, requests } = await fixture("granted", () => Response.json(detail), 0, {
      permissionMs: 9_000,
    });
    lease(20_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(sentAt).toEqual([]);
    expect((await requests.at(-1)!.json()).results.map((result: { outcome: unknown }) => result.outcome)).toEqual([
      { kind: "incomplete" },
      { kind: "incomplete" },
    ]);
  });

  it("takes issued SKU work as the server's confirmation, so a prompt reply is read without another check", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      const h = await fixture("granted", () => Response.json(detail), 0, { create });
      await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
      return h;
    };
    const prompt = await run();
    expect(prompt.heartbeats).toEqual([]);
    expect(prompt.sentAt).toHaveLength(1);
    const unconfirmed = mutatedStagedImport({
      coordinator: [["            skuHeader ||\n", ""]],
    }).createConnectorOperationCoordinator;
    expect((await run(unconfirmed)).heartbeats).toHaveLength(1);
  });

  it("checks with the server before reading a claim whose reply took long, and reads nothing when it refuses", async () => {
    // Answered at once, delivered 25 s later: in time for its 120 s lease, but the confirmation is old.
    const late = await fixture("granted", () => Response.json(detail), 25_000);
    late.answerHeartbeats(refused);
    await late.coordinator.coordinate({ ...late.f.input, reason: "work" });
    expect(late.heartbeats).toHaveLength(1);
    expect(providerReads(late.requests)).toEqual([]);
    // A refusal stops the answer too: the unread SKUs are claimed again after their lease.
    expect(late.requests.filter((request) => request.url.endsWith("/ingest"))).toEqual([]);
    const confirmed = await fixture("granted", () => Response.json(detail), 25_000);
    await confirmed.coordinator.coordinate({ ...confirmed.f.input, reason: "work" });
    expect(confirmed.heartbeats).toHaveLength(1);
    expect(confirmed.sentAt).toHaveLength(1);
    expect(confirmed.heartbeats[0]!).toBeLessThanOrEqual(confirmed.sentAt[0]!);
  });

  it("stops the SKU read after a refusal earlier in the same claim, even if the server then answers active", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      // The reply took 25 s, so the history read checks first and is refused; a second check would pass.
      const h = await fixture("granted", () => Response.json(detail), 25_000, { history: true, create });
      h.answerHeartbeats(refused, active);
      await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
      return h;
    };
    const stopped = await run();
    expect(stopped.heartbeats).toHaveLength(1);
    expect(stopped.sentAt).toEqual([]);
    const unstopped = mutatedStagedImport({
      coordinator: [
        ["                  !serverRefused &&\n                  trusted &&\n", "                  trusted &&\n"],
      ],
    }).createConnectorOperationCoordinator;
    expect(providerReads((await run(unstopped)).requests)).toHaveLength(1);
  });

  it("confirms again when the confirmation went stale while the read waited for its slot", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      // The second read's slot opens 35 s after its claim: past the 30 s a confirmation is trusted.
      const h = await fixture("granted", () => Response.json(detail), 0, { firstWaitMs: 35_000, create });
      await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
      h.answerHeartbeats(refused);
      await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
      return h;
    };
    const fenced = await run();
    expect(fenced.heartbeats).toHaveLength(1);
    expect(fenced.sentAt).toHaveLength(1);
    // Refused in the slot's guard: the transport is never asked.
    expect(providerReads(fenced.requests)).toHaveLength(1);
    // Without the slot's check the transport is asked, and its last check still sends nothing.
    const slotUnchecked = await run(
      mutatedStagedImport({ coordinator: [["\n                        await fresh();\n", "\n"]] })
        .createConnectorOperationCoordinator,
    );
    expect(providerReads(slotUnchecked.requests)).toHaveLength(2);
    expect(slotUnchecked.sentAt).toHaveLength(1);
    expect(slotUnchecked.heartbeats).toHaveLength(1);
    // Checked only before the slot (neither in its guard nor before fetch), the stale confirmation is read.
    const unchecked = mutatedStagedImport({
      coordinator: [
        ["\n                        await fresh();\n", "\n"],
        ["inTime() && (await lastly(fresh)())", "inTime()"],
      ],
    }).createConnectorOperationCoordinator;
    const stale = await run(unchecked);
    expect(stale.heartbeats).toEqual([]);
    expect(stale.sentAt).toHaveLength(2);
  });

  it("checks the confirmation again after the transport's own waits, directly before the request leaves", async () => {
    // The second read's slot opens 29 s after its claim, in bound; the permission check then takes 2 s.
    const h = await fixture("granted", () => Response.json(detail), 0, {
      firstWaitMs: 29_000,
      permissionMs: [0, 2_000],
    });
    await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
    h.answerHeartbeats(refused);
    await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
    // Stale at 31 s: nothing sent, and the server, asked again, refused.
    expect(h.sentAt).toHaveLength(1);
    expect(h.heartbeats).toHaveLength(1);
    // A local refusal is not a provider failure: no cooldown, and the next claim reads.
    const state = await changeProviderBudget(h.f.indexedDB, h.f.input.connectionId, (row) => ({ result: row }));
    const { retry, limited } = state as { retry: object; limited?: object };
    expect(retry).toEqual({});
    expect(limited ?? {}).toEqual({});
    await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
    expect(h.sentAt).toHaveLength(2);
    // Checked only in the slot, before the permission wait: sent at 31 s without asking.
    const slotOnly = mutatedStagedImport({
      coordinator: [["inTime() && (await lastly(fresh)())", "inTime()"]],
    }).createConnectorOperationCoordinator;
    const late = await fixture("granted", () => Response.json(detail), 0, {
      firstWaitMs: 29_000,
      permissionMs: [0, 2_000],
      create: slotOnly,
    });
    await late.coordinator.coordinate({ ...late.f.input, reason: "work" });
    late.answerHeartbeats(refused);
    await late.coordinator.coordinate({ ...late.f.input, reason: "work" });
    expect(late.heartbeats).toEqual([]);
    expect(late.sentAt[1]! - late.sentAt[0]!).toBe(31_000);
  });

  it("sends a history search once after its confirmation went stale before fetch and was confirmed again", async () => {
    const provider = (request: Request) =>
      request.url.includes("/account/auth-detail")
        ? Response.json({ seller: { sellerKey: "private marker" } })
        : request.url.includes("/orders/search")
          ? Response.json({ orders: [], totalOrders: 0 })
          : Response.json(detail);
    // Delivered 19 s late; the search's slot opens at 29 s and its permission check takes 2 s, so the
    // confirmation is stale before fetch. The server, asked again, answers active.
    const h = await fixture("granted", provider, 19_000, { history: true, permissionMs: [0, 2_000] });
    await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
    expect(h.heartbeats).toHaveLength(1);
    const searches = h.sent.filter((request) => request.url.includes("/orders/search"));
    expect(searches).toHaveLength(1);
    expect(await searches[0]!.json()).toMatchObject({ searchRange: "LastThreeMonths", from: 0 });
    const state = await changeProviderBudget(h.f.indexedDB, h.f.input.connectionId, (row) => ({ result: row }));
    expect((state as { retry: object }).retry).toEqual({});
    const history = await Promise.all(
      h.requests
        .filter((request) => request.url.endsWith("/ingest"))
        .map(async (request) => (await request.clone().json()) as { inboundKind: string; result?: { kind: string } }),
    );
    expect(history.find((body) => body.inboundKind === "order-history/v1")?.result?.kind).toBe("page");
  });

  it("checks with the server after a suspension the monotonic clock did not see", async () => {
    // Delivered 45 s of wall-clock time later, of which the monotonic clock saw 1 s: in time for the
    // lease, but the confirmation is 45 s old.
    const h = await fixture("granted", () => Response.json(detail), 45_000, { monotonicMs: 1_000 });
    h.answerHeartbeats(refused);
    await h.coordinator.coordinate({ ...h.f.input, reason: "work" });
    expect(h.heartbeats).toHaveLength(1);
    expect(h.sentAt).toEqual([]);
  });

  it("stops the claim's SKU work when the server refuses authorization for the history answer", async () => {
    const h = await fixture("granted", () => Response.json(detail), 0, { history: true, historyIngestStatus: 403 });
    expect(await h.coordinator.coordinate({ ...h.f.input, reason: "work" })).toMatchObject({
      outcome: "authorization-refused",
    });
    expect(providerReads(h.requests)).toEqual([]);
    const kinds = await Promise.all(
      h.requests
        .filter((request) => request.url.endsWith("/ingest"))
        .map(async (request) => ((await request.clone().json()) as { inboundKind: string }).inboundKind),
    );
    expect(kinds).toEqual(["order-history/v1"]);
  });

  it("never reads a claim that outlives the lease the server grants", async () => {
    const { f, coordinator, requests, lease } = await fixture("granted", () => Response.json(detail));
    lease(121_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(providerReads(requests)).toEqual([]);
    expect((await requests.at(-1)!.json()).results.map((result: { outcome: unknown }) => result.outcome)).toEqual([
      { kind: "incomplete" },
      { kind: "incomplete" },
    ]);
  });

  it("spaces reads from when the last one was sent, not when its slot was granted", async () => {
    // The first read's permission check takes 9 s; the next has none.
    const { f, coordinator, sentAt } = await fixture("granted", () => Response.json(detail), 0, {
      permissionMs: [9_000, 0],
    });
    await coordinator.coordinate({ ...f.input, reason: "work" });
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(sentAt).toHaveLength(2);
    expect(sentAt[1]! - sentAt[0]!).toBe(10_000);
  });

  it("holds a throttle's HTTP-date Retry-After by the platform's clock, not a browser clock running ahead", async () => {
    // The browser runs a minute ahead; TCGplayer asks for ten minutes by date.
    let until = "";
    let throttle = true;
    const { f, coordinator, requests } = await fixture(
      "granted",
      () => (throttle ? new Response(null, { status: 429, headers: { "retry-after": until } }) : Response.json(detail)),
      0,
      { serverBehindMs: 60_000 },
    );
    until = new Date(f.now() - 60_000 + 600_000).toUTCString();
    await coordinator.coordinate({ ...f.input, reason: "work" });
    // The server is told the same ten minutes the connector keeps.
    expect(await requests.at(-1)!.json()).toMatchObject({ inboundKind: "sku-facts/v1", retryAfterSeconds: 600 });
    throttle = false;
    f.setNow(f.now() + 541_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(await lastClaim(requests)).not.toHaveProperty("skuReads");
    expect(providerReads(requests)).toHaveLength(1);
    f.setNow(f.now() + 60_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(providerReads(requests)).toHaveLength(2);
  });

  it("neither claims nor reads SKUs while a throttle cools down, and resumes after it", async () => {
    let throttle = true;
    const { f, coordinator, requests } = await fixture("granted", () =>
      throttle ? new Response(null, { status: 429, headers: { "retry-after": "120" } }) : Response.json(detail),
    );
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(providerReads(requests)).toHaveLength(1);
    throttle = false;
    f.setNow(f.now() + 60_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    // No SKUs are leased only to come back unanswered, and nothing reaches TCGplayer.
    expect(await lastClaim(requests)).not.toHaveProperty("skuReads");
    expect(providerReads(requests)).toHaveLength(1);
    f.setNow(f.now() + 61_000);
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(await lastClaim(requests)).toMatchObject({ skuReads: "granted" });
    expect(providerReads(requests)).toHaveLength(2);
  });

  it("holds SKU reads while another read of the same TCGplayer host cools down", async () => {
    const { f, coordinator, requests } = await fixture("granted", () => Response.json(detail));
    // Market listings share the product detail's host; a throttle there limits the host.
    await createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: async () => {} }).run(
      f.input.connectionId,
      "market",
      "listings",
      new AbortController().signal,
      async () => new Response(null, { status: 429, headers: { "retry-after": "300" } }),
    );
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(await lastClaim(requests)).not.toHaveProperty("skuReads");
    expect(providerReads(requests)).toEqual([]);
  });

  it("surfaces a raw product read as a wiring error, even from inside the budget's slot", async () => {
    const bypass = mutatedStagedImport({
      coordinator: [["request(admittedSkuRead(build()), {", "ports.request(admittedSkuRead(build()), {"]],
    });
    const { f, coordinator, requests } = await fixture("granted", () => Response.json(detail), 0, {
      create: bypass.createConnectorOperationCoordinator,
    });
    // The reader absorbs network errors, so the coordinator itself must fail rather than report.
    await expect(coordinator.coordinate({ ...f.input, reason: "work" })).rejects.toThrow("unbudgeted-provider-request");
    expect(providerReads(requests)).toEqual([]);
    expect(requests.filter((request) => request.url.endsWith("/ingest"))).toEqual([]);
  });

  it.each([
    [
      "another TCGplayer host, on the product detail path",
      'origin + productId + "/details"',
      '"https://store.tcgplayer.com/v2/product/" + productId + "/details"',
    ],
    ["another path on the product host", 'origin + productId + "/details"', 'origin + productId + "/listings"'],
    ["a followed redirect", 'redirect: "error",', 'redirect: "follow",'],
    ["a write", 'redirect: "error",', 'method: "POST",\n          redirect: "error",'],
    ["the seller's cookies", 'credentials: "omit",', 'credentials: "include",'],
    ["a query", 'origin + productId + "/details"', 'origin + productId + "/details?expand=listings"'],
  ])("refuses to send a product read built for %s", async (_, before, after) => {
    const changed = mutatedStagedImport({ sku: [[before, after]] });
    const { f, coordinator, requests } = await fixture("granted", () => Response.json(detail), 0, {
      create: changed.createConnectorOperationCoordinator,
    });
    await coordinator.coordinate({ ...f.input, reason: "work" });
    expect(requests.filter((request) => new URL(request.url).hostname.endsWith(".tcgplayer.com"))).toEqual([]);
    expect((await requests.at(-1)!.json()).results.map((result: { outcome: unknown }) => result.outcome)).toEqual([
      { kind: "incomplete" },
      { kind: "incomplete" },
    ]);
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

describe("the admitted product read", () => {
  const read = (url: string) => new Request(url, { redirect: "error", credentials: "omit" });
  it("admits only the product detail on the product host", () => {
    expect(admittedSkuRead(read("https://mp-search-api.tcgplayer.com/v2/product/610001/details")).url).toBe(
      "https://mp-search-api.tcgplayer.com/v2/product/610001/details",
    );
  });
  // The budget binds the product endpoint to this host too; this guard holds on its own.
  it.each([
    "https://store.tcgplayer.com/v2/product/610001/details",
    "https://mpapi.tcgplayer.com/v2/product/610001/details",
    "http://mp-search-api.tcgplayer.com/v2/product/610001/details",
    "https://mp-search-api.tcgplayer.com:8443/v2/product/610001/details",
  ])("refuses the detail path on %s", (url) => {
    expect(() => admittedSkuRead(read(url))).toThrow("sku-read-refused");
  });
});
describe("product reads", () => {
  const permitted = async () => true;
  const now = () => Date.parse("2026-12-15T12:00:00Z");
  const retryNow = now;
  const claim = (items: typeof work) => ({ expiresAt: now() + 120_000, items });
  /** The budget's slot as the coordinator gives it: build, then send with the deadline as `beforeSend`. */
  const via =
    (request: (request: Request, options?: ConnectorRequestOptions) => Promise<Response>) =>
    (build: () => Request, inTime: () => boolean) =>
      request(build(), { beforeSend: inTime });
  it("reports a throttle's Retry-After and every unread SKU as incomplete", async () => {
    const request = vi.fn(async () => new Response(null, { status: 503, headers: { "retry-after": "30" } }));
    const read = await readSkus(claim(work), { send: via(request), permitted, now, retryNow });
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
      (await readSkus(claim(items), { send: via(none), permitted: allowed, now, retryNow })).results.map(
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
    const read = await readSkus(claim(work), { send: via(request), permitted: waited, now: () => clock, retryNow });
    expect(request).not.toHaveBeenCalled();
    expect(read.results.map((result) => result.outcome.kind)).toEqual(["incomplete", "incomplete"]);
    clock = now();
    const inTime = await readSkus(claim(work), {
      send: via(request),
      permitted,
      now: () => clock + 107_000,
      retryNow,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(inTime.results.map((result) => result.outcome.kind)).toEqual(["observed", "sku-absent"]);
  });
  it("has the transport check the deadline again after its own waits, directly before the request leaves", async () => {
    const network = vi.fn<(request: Request) => Promise<Response>>(async () => Response.json(detail));
    let clock = now() + 107_000;
    // The transport's browser permission check takes 2 s, leaving less than the margin when it sends.
    const request = async (sent: Request, options?: ConnectorRequestOptions) => {
      clock += 2_000;
      if (options?.beforeSend && !(await options.beforeSend())) throw new Error("connector-transport-request-expired");
      return network(sent);
    };
    const read = await readSkus(claim(work), { send: via(request), permitted, now: () => clock, retryNow });
    expect(network).not.toHaveBeenCalled();
    expect(read.results.map((result) => result.outcome.kind)).toEqual(["incomplete", "incomplete"]);
  });
  it("treats a failure as no answer, and a bad body or another product's detail as unreadable", async () => {
    const outcome = async (response: Response) =>
      (await readSkus(claim(work), { send: async () => response, permitted, now, retryNow })).results.map(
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
