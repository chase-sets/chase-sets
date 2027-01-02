import { describe, expect, it, vi } from "vitest";
import { canonicalizeTcgplayerMarketObservationBatch } from "@chase-sets/tcgplayer-market-observations";
import { marketEvidenceSellerDigest } from "../domain/market-evidence";
import { readSellerMarketEvidence } from "../domain/market-evidence-read";
import {
  buildSellerMarketEvidenceRequest,
  parseSellerMarketEvidenceBatch,
} from "../../connector-feed/domain/seller-market-evidence";
import {
  fullMarketRead,
  newestMarketRead,
  newestSalesMarketEvidencePosture,
  sellerMarketEvidencePosture,
} from "../../connector-feed/domain/seller-market-evidence-pace";
import {
  parseMarketListingsOnly,
  parseSellerMarketEvidenceWork,
} from "../../connector-feed/domain/seller-market-evidence-work";
import { connectorPolicyDefaults } from "../../connector-feed/domain/policy";
import { assertConnectorClaim } from "../../connector-feed/domain/transport";
import { coordinatorFixture } from "./coordinator-test-support";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { createTcgplayerScheduler } from "../domain/tcgplayer-scheduler";
import { mutatedStagedImport } from "./coordinator-mutation-support";

// The exact hosts the market read targets, so a look-alike host never counts as a provider read.
const marketReadHosts = new Set(["sp-api.tcgplayer.com", "mpapi.tcgplayer.com", "mp-search-api.tcgplayer.com"]);

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
const connectionId = "conn_market_reader";
const issuedAt = "2026-12-15T12:00:00.000Z";
const request = buildSellerMarketEvidenceRequest("6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b", issuedAt, {
  products: [
    { catalogItemId: "cat_a", providerProductId: 101, skuIds: [1001] },
    { catalogItemId: "cat_b", providerProductId: 202, skuIds: [2001, 2002] },
  ],
  posture: sellerMarketEvidencePosture,
});
const sale = (overrides: Record<string, unknown> = {}) => ({
  condition: "Near Mint",
  variant: "Normal",
  language: "English",
  quantity: 1,
  title: "Synthetic card",
  listingType: "ListingWithoutPhotos",
  customListingId: "",
  purchasePrice: 3.5,
  shippingPrice: 0.99,
  orderDate: "2026-12-14T09:30:00.123+00:00",
  ...overrides,
});
const ask = (sellerKey: string, price: number, overrides: Record<string, unknown> = {}) => ({
  sellerKey,
  sellerName: "Synthetic seller " + sellerKey,
  condition: "Near Mint",
  printing: "Normal",
  language: "English",
  price,
  sellerShippingPrice: 0.99,
  quantity: 2,
  ...overrides,
});
type Route = (request: Request, body: Record<string, unknown> | null) => Response | Promise<Response>;
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function harness(
  routes: { session?: Route; sales?: Route; listings?: Route },
  permitted = async () => true,
  cooling: readonly string[] = [],
) {
  const reads: {
    url: string;
    credentials: RequestCredentials;
    redirect: RequestRedirect;
    body: Record<string, unknown> | null;
  }[] = [];
  const slots: string[] = [];
  let clock = Date.parse(issuedAt) + 5_000;
  const ports = {
    now: () => (clock += 250),
    permitted,
    // Stands in for the request budget: a cooling endpoint refuses before anything is checked or sent.
    async send(endpoint: string, signal: AbortSignal, build: () => Request, fence: () => Promise<void>) {
      slots.push(endpoint);
      if (cooling.includes(endpoint)) throw new Error("provider-cooling-down");
      await fence();
      signal.throwIfAborted();
      return ports.request(build());
    },
    async request(input: Request) {
      const text = input.method === "POST" ? await input.text() : "";
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      reads.push({ url: input.url, credentials: input.credentials, redirect: input.redirect, body });
      const route = input.url.includes("auth-detail")
        ? (routes.session ?? (() => json({ seller: { sellerKey: "own-key" } })))
        : input.url.includes("latestsales")
          ? (routes.sales ??
            (() => json({ previousPage: "", nextPage: "", resultCount: 1, totalResults: 1, data: [sale()] })))
          : (routes.listings ??
            (() =>
              json({
                errors: [],
                results: [{ totalResults: 3, results: [ask("own-key", 3), ask("rival", 4), ask("other", 5)] }],
              })));
      return route(input, body);
    },
  };
  return { ports, reads, slots, at: () => new Date(clock) };
}

describe("seller market evidence reader", () => {
  it("answers the issued request with sales read signed in, other sellers' asks, and no price history", async () => {
    const h = harness({});
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    expect(result.kind).toBe("submission");
    if (result.kind !== "submission") return;
    const { submission } = result;
    expect(submission).toMatchObject({
      inboundKind: "seller-market-evidence/v1",
      requestId: request.requestId,
      seller: await marketEvidenceSellerDigest(connectionId, "own-key"),
      ownListingsExcluded: true,
    });
    // The server's own admission parser accepts it, inside the request window.
    const batch = parseSellerMarketEvidenceBatch(submission, request, h.at());
    const [first] = batch.products as Extract<(typeof batch.products)[number], { sales: unknown }>[];
    expect(first.sales).toMatchObject({ status: "observed", coverage: "complete", credentialsMode: "include" });
    expect(first.listings.credentialsMode).toBe("omit");
    expect(first.sales.rows).toEqual([
      {
        condition: "Near Mint",
        variant: "Normal",
        language: "English",
        listingType: "ListingWithoutPhotos",
        quantity: 1,
        purchasePrice: "3.50",
        shippingPrice: "0.99",
        orderDate: "2026-12-14T09:30:00.123Z",
      },
    ]);
    // The seller's own ask is gone before the others are numbered.
    expect(first.listings.rows.map((row) => [row.sellerOrdinal, row.price])).toEqual([
      [1, "4.00"],
      [2, "5.00"],
    ]);
    expect(JSON.stringify(first.listings.rows)).not.toContain("own-key");
    expect(first.history).toMatchObject({ status: "not-requested", rows: [] });
    // The seller lookup and the sales carry the TCGplayer session; listings are read without it.
    expect(h.reads.map((read) => [new URL(read.url).host, read.credentials])).toEqual([
      ["sp-api.tcgplayer.com", "include"],
      ["mpapi.tcgplayer.com", "include"],
      ["mp-search-api.tcgplayer.com", "omit"],
      ["mpapi.tcgplayer.com", "include"],
      ["mp-search-api.tcgplayer.com", "omit"],
    ]);
    // Each read names its endpoint, so the request budget can pace and back off each one.
    expect(h.slots).toEqual(["session", "sales", "listings", "sales", "listings"]);
    // Neither read asks for listings with their own photo, which are often another card.
    expect(h.reads[1]!.body).toMatchObject({ listingType: "ListingWithoutPhotos", offset: 0, limit: 25 });
    expect(h.reads[2]!.body).toMatchObject({
      from: 0,
      size: 50,
      sort: { field: "price+shipping", order: "asc" },
      filters: { term: { listingType: ["standard"] } },
    });
  });

  it("reads the asks of one printing and language where the request says so, and the sales of every one", async () => {
    const h = harness({});
    const listingsOnly = { 101: { printing: "Holofoil", language: "English" }, 202: { language: "Japanese" } };
    await readSellerMarketEvidence({ request, seller: null, listingsOnly }, connectionId, h.ports);
    const terms = h.reads
      .filter((read) => read.url.endsWith("/listings"))
      .map((read) => (read.body as { filters: { term: Record<string, unknown> } }).filters.term);
    expect(terms.map(({ printing, language }) => ({ printing, language }))).toEqual([
      { printing: ["Holofoil"], language: ["English"] },
      { printing: undefined, language: ["Japanese"] },
    ]);
    for (const read of h.reads.filter((entry) => entry.url.endsWith("/latestsales")))
      expect(JSON.stringify(read.body)).not.toMatch(/Holofoil|Japanese/);
  });

  it("reads nothing past the session when another TCGplayer seller is signed in", async () => {
    const h = harness({});
    const bound = await marketEvidenceSellerDigest(connectionId, "the-connected-seller");
    expect(await readSellerMarketEvidence({ request, seller: bound }, connectionId, h.ports)).toEqual({
      kind: "wrong-seller",
    });
    expect(h.reads).toHaveLength(1);
  });

  it("asks the seller to sign in when the session is missing", async () => {
    const h = harness({ session: () => json({ code: "unauthorized" }, 401) });
    expect(await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports)).toEqual({
      kind: "sign-in",
    });
    const signedOut = harness({ session: () => json({ seller: {} }) });
    expect(await readSellerMarketEvidence({ request, seller: null }, connectionId, signedOut.ports)).toEqual({
      kind: "sign-in",
    });
    expect([...h.reads, ...signedOut.reads]).toHaveLength(2);
  });

  it("takes a redirect as a page to sign in on, without following it", async () => {
    const redirect = () => new Response(null, { status: 302, headers: { location: "https://login.example/" } });
    const signedIn = vi.fn(async () => {});
    const session = harness({ session: redirect });
    expect(
      await readSellerMarketEvidence({ request, seller: null }, connectionId, { ...session.ports, signedIn }),
    ).toEqual({ kind: "sign-in" });
    expect(signedIn.mock.calls).toEqual([[false]]);
    signedIn.mockClear();
    const sales = harness({ sales: redirect });
    expect(
      await readSellerMarketEvidence({ request, seller: null }, connectionId, { ...sales.ports, signedIn }),
    ).toEqual({ kind: "sign-in" });
    // The seller check had just answered, and nothing more is read.
    expect(signedIn.mock.calls).toEqual([[true]]);
    expect(sales.slots).toEqual(["session", "sales"]);
    expect([...session.reads, ...sales.reads].map(({ redirect: mode }) => mode)).toEqual([
      "manual",
      "manual",
      "manual",
    ]);

    // Asks are read without a sign-in, so a redirected first page is only a missing answer.
    const listings = harness({ listings: redirect });
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, listings.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    const batch = parseSellerMarketEvidenceBatch(result.submission, request, listings.at());
    expect(batch.products[0]).toMatchObject({ sales: { status: "observed" }, listings: { status: "unavailable" } });
  });

  it("reports an endpoint that failed as unavailable and still answers with what was observed", async () => {
    const h = harness({ listings: () => json({ code: "busy" }, 503) });
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    const batch = parseSellerMarketEvidenceBatch(result.submission, request, h.at());
    expect(batch.products[0]).toMatchObject({
      sales: { status: "observed" },
      listings: { status: "unavailable", httpStatusClass: "5xx", rows: [], responseObservedAt: null },
    });
  });

  it("sends nothing when no endpoint could be read", async () => {
    const h = harness({
      sales: () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }),
      listings: () => {
        throw new TypeError("network");
      },
    });
    expect(await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports)).toEqual({
      kind: "unavailable",
    });
  });

  it("follows pages within the request's budgets and records why it stopped", async () => {
    const page = (offset: number) =>
      json({
        previousPage: offset ? "Yes" : "",
        nextPage: "Yes",
        resultCount: 25,
        totalResults: 400,
        data: Array.from({ length: 25 }, (_, index) => sale({ purchasePrice: 1 + (offset + index) / 100 })),
      });
    const h = harness({
      sales: (_request, body) => page(Number(body!.offset)),
      listings: (_request, body) =>
        json({
          results: [
            {
              totalResults: 120,
              results:
                body!.from === 0
                  ? Array.from({ length: 50 }, (_, index) => ask("rival-" + index, 1 + index))
                  : [ask("rival-x", 60), ask("rival-y", 9_999.02)],
            },
          ],
        }),
    });
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    const [first] = parseSellerMarketEvidenceBatch(result.submission, request, h.at()).products as never as {
      sales: { coverage: string; pagesFetched: number; rows: unknown[]; lastNextPage: string };
      listings: { coverage: string; pagesFetched: number; rows: unknown[] };
    }[];
    // Four pages of 25 reach the request's 100-sale limit while TCGplayer still has more.
    expect(first!.sales).toMatchObject({ coverage: "request-cap-truncated", pagesFetched: 4, lastNextPage: "Yes" });
    expect(first!.sales.rows).toHaveLength(100);
    expect(h.reads.filter((read) => read.url.includes("/101/latestsales")).map((read) => read.body!.offset)).toEqual([
      0, 25, 50, 75,
    ]);
    // Asks stop at the delivered-price ceiling (10000.00) rather than reading every page.
    expect(first!.listings).toMatchObject({ coverage: "ceiling-truncated", pagesFetched: 2 });
    expect(first!.listings.rows).toHaveLength(51);
  });

  it("counts rows it cannot represent instead of guessing", async () => {
    const h = harness({
      sales: () =>
        json({
          previousPage: "",
          nextPage: "",
          resultCount: 4,
          totalResults: 4,
          data: [
            sale(),
            sale({ language: "Japanese \u65e5\u672c" }),
            sale({ purchasePrice: 1.005 }),
            sale({ quantity: 2_147_483_648 }),
          ],
        }),
      listings: () => json({ results: [{ totalResults: 2, results: [ask("rival", 4), ask("", 3)] }] }),
    });
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    const [first] = parseSellerMarketEvidenceBatch(result.submission, request, h.at()).products as never as {
      sales: { rejectedRows: number; rows: unknown[] };
      listings: { rejectedRows: number; rows: unknown[] };
    }[];
    expect(first!.sales).toMatchObject({ rejectedRows: 3 });
    expect(first!.sales.rows).toHaveLength(1);
    // An ask with no seller could be the seller's own, so it is never sent.
    expect(first!.listings).toMatchObject({ rejectedRows: 1 });
    expect(first!.listings.rows).toHaveLength(1);
  });

  it("does not call coverage complete when the rows read fall short of the reported total", async () => {
    const h = harness({
      sales: () => json({ previousPage: "", nextPage: "", resultCount: 1, totalResults: 99, data: [sale()] }),
      listings: () => json({ results: [{ totalResults: 99, results: [ask("own-key", 3), ask("rival", 4)] }] }),
    });
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    const [first] = parseSellerMarketEvidenceBatch(result.submission, request, h.at()).products as never as {
      sales: { coverage: string; returnedCount: number };
      listings: { coverage: string; returnedCount: number };
    }[];
    expect(first!.sales).toMatchObject({ coverage: "inconsistent", returnedCount: 1 });
    expect(first!.listings).toMatchObject({ coverage: "inconsistent", returnedCount: 2 });
  });

  it("the server refuses a batch that claims complete coverage for part of the reported results", async () => {
    const h = harness({});
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    expect(() => parseSellerMarketEvidenceBatch(result.submission, request, h.at())).not.toThrow();
    const forge = (
      change: (product: { sales: Record<string, unknown>; listings: Record<string, unknown> }) => void,
    ) => {
      const batch = JSON.parse(result.submission.batch);
      change(batch.products[0]);
      return { ...result.submission, batch: canonicalizeTcgplayerMarketObservationBatch(batch) };
    };
    const short = [
      forge((product) => Object.assign(product.sales, { firstReportedTotal: 99, lastReportedTotal: 99 })),
      forge((product) =>
        Object.assign(product.sales, { returnedCount: 99, firstReportedTotal: 99, lastReportedTotal: 99 }),
      ),
      forge((product) => Object.assign(product.listings, { reportedTotal: 99 })),
    ];
    for (const submission of short) expect(() => parseSellerMarketEvidenceBatch(submission, request, h.at())).toThrow();
  });

  it("reads nothing for a request dated beyond the clock tolerance in the future", async () => {
    const h = harness({});
    const future = buildSellerMarketEvidenceRequest(
      request.requestId,
      new Date(Date.parse(issuedAt) + 3_600_000).toISOString(),
      {
        products: [{ catalogItemId: "cat_a", providerProductId: 101, skuIds: [1001] }],
        posture: sellerMarketEvidencePosture,
      },
    );
    expect(await readSellerMarketEvidence({ request: future, seller: null }, connectionId, h.ports)).toEqual({
      kind: "unavailable",
    });
    expect(h.reads).toEqual([]);
    expect(h.slots).toEqual([]);
  });

  it("stops reading when the connector loses access or pairing mid-request", async () => {
    let checks = 0;
    const h = harness({}, async () => ++checks < 3);
    expect(await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports)).toEqual({
      kind: "unavailable",
    });
    expect(h.reads).toHaveLength(2);
  });

  it("reports a cooling-down endpoint as unavailable and still reads the others", async () => {
    const h = harness({}, async () => true, ["listings"]);
    const result = await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports);
    if (result.kind !== "submission") throw new Error(result.kind);
    const batch = parseSellerMarketEvidenceBatch(result.submission, request, h.at());
    expect(batch.products[0]).toMatchObject({
      sales: { status: "observed" },
      listings: { status: "unavailable", httpStatusClass: "other", rows: [] },
    });
    expect(h.reads.some((read) => read.url.includes("/listings"))).toBe(false);
  });

  it("checks access inside the send slot and sends nothing once it is gone", async () => {
    let allowed = true;
    const h = harness(
      { session: () => ((allowed = false), json({ seller: { sellerKey: "own-key" } })) },
      async () => allowed,
    );
    expect(await readSellerMarketEvidence({ request, seller: null }, connectionId, h.ports)).toEqual({
      kind: "unavailable",
    });
    // The sales slot was granted, but its fence refused, so only the session was read.
    expect(h.slots).toEqual(["session", "sales"]);
    expect(h.reads).toHaveLength(1);
  });
});

describe("seller market evidence claim", () => {
  it("accepts only an explicit access state", () => {
    for (const marketEvidence of ["required", "granted"])
      expect(() => assertConnectorClaim({ marketEvidence, capabilities: ["publish"] })).not.toThrow();
    for (const marketEvidence of [true, "always", null])
      expect(() => assertConnectorClaim({ marketEvidence })).toThrow();
    for (const buyerMessages of ["required", "granted"])
      expect(() => assertConnectorClaim({ buyerMessages, capabilities: ["publish"] })).not.toThrow();
    for (const buyerMessages of [true, "always", null]) expect(() => assertConnectorClaim({ buyerMessages })).toThrow();
  });
});

describe("buyer messaging access claim", () => {
  it("asks an already-paired seller for buyer messaging access on an idle poll", async () => {
    const f = await coordinatorFixture();
    const requests: Request[] = [];
    const coordinator = createConnectorOperationCoordinator({
      ...f.ports,
      buyerMessagesAccess: async () => "required",
      request: async (input) => {
        requests.push(input);
        return Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          {
            headers: {
              "X-Channel-Server-Time": new Date(f.now()).toISOString(),
              "X-Channel-Buyer-Messages-Access": "required",
            },
          },
        );
      },
    });
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ needsHistoryAccess: true });
    expect(await requests.at(-1)!.json()).toMatchObject({ buyerMessages: "required" });
  });
});

describe("seller market evidence work", () => {
  it("accepts one issued secondary request and the bound seller", () => {
    expect(parseSellerMarketEvidenceWork(JSON.parse(JSON.stringify({ request, seller: null })))).toEqual({
      request,
      seller: null,
    });
    const seller = "a".repeat(64);
    expect(parseSellerMarketEvidenceWork({ request, seller }).seller).toBe(seller);
  });

  it("refuses anything else", () => {
    for (const value of [
      null,
      { request },
      { request, seller: "A".repeat(64) },
      { request, seller: null, extra: true },
      { request: { ...request, phase: "price-points", posture: null }, seller: null },
      { request: { ...request, products: [] }, seller: null },
    ])
      expect(() => parseSellerMarketEvidenceWork(value)).toThrow();
  });
});

describe("the limits of a request's asks", () => {
  it("reads only names TCGplayer writes, and no limit from anything else", () => {
    const limits = { 101: { printing: "1st Edition Holofoil", language: "English" }, 202: { language: "Japanese" } };
    expect(parseMarketListingsOnly(JSON.stringify(limits))).toEqual(limits);
    for (const header of [null, "", "null", "7", '"text"', "{"]) expect(parseMarketListingsOnly(header)).toEqual({});
    expect(
      parseMarketListingsOnly(JSON.stringify({ 101: { printing: "<b>", language: 7 }, 202: null, 303: [] })),
    ).toEqual({ 101: {}, 202: {}, 303: {} });
  });
});

describe("paired market evidence reads", () => {
  it("asks for access, then answers the issued request on an idle work poll without the seller's key", async () => {
    const f = await coordinatorFixture();
    const issued = buildSellerMarketEvidenceRequest(crypto.randomUUID(), new Date(f.now()).toISOString(), {
      products: [{ catalogItemId: "cat_a", providerProductId: 101, skuIds: [1001] }],
      posture: sellerMarketEvidencePosture,
    });
    let access: "required" | "granted" = "required";
    const requests: Request[] = [];
    const wait = vi.fn(async (ms: number) => f.setNow(f.now() + ms));
    const coordinator = createConnectorOperationCoordinator({
      ...f.ports,
      marketEvidenceAccess: async () => access,
      wait,
      request: async (input) => {
        requests.push(input);
        if (input.url.endsWith("/claim"))
          return Response.json(
            { reservation: null, pollWindowSeconds: 60 },
            {
              headers: {
                "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                "X-Channel-Market-Evidence-Access": "required",
                "X-Channel-Market-Evidence": JSON.stringify({ request: issued, seller: null }),
              },
            },
          );
        if (input.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
        if (input.url.includes("auth-detail")) return json({ seller: { sellerKey: "private-seller-key" } });
        if (input.url.includes("latestsales"))
          return json({ previousPage: "", nextPage: "", resultCount: 1, totalResults: 1, data: [sale()] });
        return json({ results: [{ totalResults: 2, results: [ask("private-seller-key", 3), ask("rival", 4)] }] });
      },
    });
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ needsHistoryAccess: true });
    expect(requests).toHaveLength(1);
    expect(await requests[0]!.json()).toMatchObject({ marketEvidence: "required" });
    access = "granted";
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ outcome: "ok" });
    expect(requests.slice(1).map((input) => new URL(input.url).pathname)).toEqual([
      expect.stringMatching(/\/claim$/),
      "/account/auth-detail",
      "/v2/product/101/latestsales",
      "/v1/product/101/listings",
      expect.stringMatching(/\/ingest$/),
    ]);
    const body = await requests.at(-1)!.json();
    expect(body).toMatchObject({ inboundKind: "seller-market-evidence/v1", requestId: issued.requestId });
    expect(JSON.stringify(body)).not.toContain("private-seller-key");
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    // Each provider host has an independent lane; these three reads do not share spacing.
    expect(wait).not.toHaveBeenCalled();
  });

  async function grantedMarketFixture(
    provider: (input: Request) => Response,
    create = createConnectorOperationCoordinator,
    options: Readonly<{
      /** How far the first budget wait moves the clock, standing in for one long wait for a slot. */
      firstWaitMs?: number;
      /** How long the claim's reply takes to arrive after the server answered it. */
      claimDelayMs?: number;
      /** The server's answer to a heartbeat (a claim without the dispatch protocol). */
      heartbeat?: (f: Awaited<ReturnType<typeof coordinatorFixture>>) => Response;
      access?: () => "granted" | "required";
      issuedOffsetMs?: number;
      /** What the server asks for; one card's full read when unset. */
      read?: Parameters<typeof buildSellerMarketEvidenceRequest>[2];
      /** The seller the issued request is bound to; null before the first binding. */
      seller?: string | null;
    }> = {},
  ) {
    const f = await coordinatorFixture();
    const issued = buildSellerMarketEvidenceRequest(
      crypto.randomUUID(),
      new Date(f.now() + (options.issuedOffsetMs ?? 0)).toISOString(),
      options.read ?? {
        products: [{ catalogItemId: "cat_a", providerProductId: 101, skuIds: [1001] }],
        posture: sellerMarketEvidencePosture,
      },
    );
    const platform: Request[] = [];
    const reads: Request[] = [];
    const sentAt: number[] = [];
    // The server time each work claim answered with, in order.
    const claimTimes: string[] = [];
    let waits = 0;
    const coordinator = create({
      ...f.ports,
      marketEvidenceAccess: async () => options.access?.() ?? "granted",
      wait: async (ms) => f.setNow(f.now() + (waits++ === 0 ? (options.firstWaitMs ?? ms) : ms)),
      request: async (input) => {
        if (marketReadHosts.has(new URL(input.url).hostname)) {
          reads.push(input);
          sentAt.push(f.now());
          return provider(input);
        }
        platform.push(input);
        if (input.url.endsWith("/claim") && input.headers.get("X-Channel-Dispatch-Protocol") !== "1")
          return (
            options.heartbeat?.(f) ??
            Response.json(
              { reservation: null, pollWindowSeconds: 60 },
              { headers: { "X-Channel-Connection-State": "active" } },
            )
          );
        if (input.url.endsWith("/claim")) {
          claimTimes.push(new Date(f.now()).toISOString());
          const answered = Response.json(
            { reservation: null, pollWindowSeconds: 60 },
            {
              headers: {
                "X-Channel-Server-Time": claimTimes.at(-1)!,
                "X-Channel-Market-Evidence": JSON.stringify({ request: issued, seller: options.seller ?? null }),
                "X-Channel-Market-Evidence-Listings": JSON.stringify({ 101: { printing: "Holofoil" } }),
              },
            },
          );
          f.setNow(f.now() + (options.claimDelayMs ?? 0));
          return answered;
        }
        return Response.json({}, { status: 202 });
      },
    });
    const budget = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: async () => {} });
    const ready = (endpoints: Parameters<typeof budget.ready>[1]) => budget.ready(f.input.connectionId, endpoints);
    return { f, issued, coordinator, platform, reads, sentAt, claimTimes, ready };
  }

  it("claims no market request for a day after TCGplayer limits one read, and says so", async () => {
    let limited = true;
    const m = await grantedMarketFixture((input) =>
      input.url.includes("auth-detail") || input.url.includes("latestsales") || !limited
        ? healthy(input)
        : new Response(null, { status: 429 }),
    );
    const events: string[] = [];
    const observe = (event: string) => events.push(event);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work", observe });
    expect(m.reads.map((input) => new URL(input.url).pathname)).toEqual([
      "/account/auth-detail",
      "/v2/product/101/latestsales",
      "/v1/product/101/listings",
    ]);
    expect(await m.reads.at(-1)!.json()).toMatchObject({ filters: { term: { printing: ["Holofoil"] } } });
    // What was observed is still answered; the limited listings read is reported unavailable.
    const ingest = m.platform.at(-1)!;
    expect(ingest.url).toMatch(/\/ingest$/);
    const [product] = parseSellerMarketEvidenceBatch(await ingest.json(), m.issued, new Date(m.f.now()))
      .products as Extract<ReturnType<typeof parseSellerMarketEvidenceBatch>["products"][number], { sales: unknown }>[];
    expect(product.sales).toMatchObject({ status: "observed" });
    expect(product.listings).toMatchObject({ status: "unavailable", httpStatusClass: "4xx" });
    // The 429 cools the whole market search origin, which product lookups share, but not sales.
    expect(await m.ready(["listings"])).toBe(false);
    expect(await m.ready(["product"])).toBe(false);
    expect(await m.ready(["sales"])).toBe(true);
    expect(events.at(-1)).toBe("market-refused");
    limited = false;
    // Everything else goes on: the connector still asks for work on every visit.
    for (const wait of [0, 86_400_000 - 60_000]) {
      m.f.setNow(m.f.now() + wait);
      const before = m.platform.length;
      events.length = 0;
      await m.coordinator.coordinate({ ...m.f.input, reason: "work", observe });
      expect(await m.platform[before]!.json()).not.toHaveProperty("marketEvidence");
      expect(m.reads).toHaveLength(3);
      expect(events.filter((event) => event !== "answered")).toEqual(["market-refused"]);
    }
    m.f.setNow(m.f.now() + 60_000);
    const before = m.platform.length;
    events.length = 0;
    await m.coordinator.coordinate({ ...m.f.input, reason: "work", observe });
    expect(await m.platform[before]!.json()).toMatchObject({ marketEvidence: "granted" });
    expect(events).toContain("market-open");
  });

  it.each([
    ["the sales read", "latestsales", 403, {}, ["signed-in", "market-refused"]],
    ["the seller check", "auth-detail", 429, {}, ["market-refused"]],
    ["the seller check with a challenge", "auth-detail", 403, { "cf-mitigated": "challenge" }, ["market-refused"]],
  ] as const)("reads nothing more and says so at once when %s is turned away", async (_, at, status, headers, said) => {
    const m = await grantedMarketFixture((input) =>
      input.url.includes(at) ? new Response(null, { status, headers }) : healthy(input),
    );
    const events: string[] = [];
    await m.coordinator.coordinate({ ...m.f.input, reason: "work", observe: (event) => events.push(event) });
    expect(m.reads.at(-1)!.url).toContain(at);
    // Nothing was observed, so there is no answer. A refusal is not reported as a seller who signed out.
    expect(paths(m.platform)).toEqual([expect.stringMatching(/\/claim$/)]);
    expect(events.filter((event) => event !== "answered" && event !== "market-open")).toEqual(said);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(reported(m.platform).at(-1) ?? "").not.toContain("signed-out");
  });

  // A listing change or an order that arrives meanwhile waits for this read, then for the next visit.
  it.each([
    ["a full read", { products: fullMarketRead.products, posture: sellerMarketEvidencePosture }],
    ["a later read", { products: newestMarketRead.products, posture: newestSalesMarketEvidencePosture }],
  ])("finishes the longest %s before the connector's next visit is due", async (_name, { products, posture }) => {
    const m = await grantedMarketFixture(
      (input) =>
        input.url.includes("auth-detail")
          ? json({ seller: { sellerKey: "private-seller-key" } })
          : input.url.includes("latestsales")
            ? json({
                previousPage: "",
                nextPage: "Yes",
                resultCount: 25,
                totalResults: 400,
                data: Array.from({ length: 25 }, () => sale()),
              })
            : json({
                results: [{ totalResults: 400, results: Array.from({ length: 50 }, (_, at) => ask("rival-" + at, 4)) }],
              }),
      createConnectorOperationCoordinator,
      {
        read: {
          products: Array.from({ length: products }, (_, at) => ({
            catalogItemId: "cat_" + at,
            providerProductId: 101 + at,
            skuIds: [1001 + at],
          })),
          posture,
        },
      },
    );
    const started = m.f.now();
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(m.platform.at(-1)!.url).toMatch(/\/ingest$/);
    expect(m.reads.filter((input) => input.url.includes("latestsales"))).toHaveLength(
      products * posture.salesPageBudget,
    );
    expect(m.f.now() - started).toBeLessThan(connectorPolicyDefaults.pollWindowSeconds * 1000);
  });

  it("never sends a market read outside a budget slot", async () => {
    const provider = vi.fn(() => json({ seller: { sellerKey: "private-seller-key" } }));
    const raw = mutatedStagedImport({ coordinator: [["(send) => send(build(), {", "() => ports.request(build(), {"]] });
    const m = await grantedMarketFixture(provider, raw.createConnectorOperationCoordinator);
    // A raw request is a wiring error: the coordinator fails the pass rather than report a result.
    await expect(m.coordinator.coordinate({ ...m.f.input, reason: "work" })).rejects.toThrow(
      "unbudgeted-provider-request",
    );
    expect(provider).not.toHaveBeenCalled();
    expect(m.platform.map((input) => new URL(input.url).pathname)).toEqual([expect.stringMatching(/\/claim$/)]);
  });

  const healthy = (input: Request) =>
    input.url.includes("auth-detail")
      ? json({ seller: { sellerKey: "private-seller-key" } })
      : input.url.includes("latestsales")
        ? json({ previousPage: "", nextPage: "", resultCount: 1, totalResults: 1, data: [sale()] })
        : json({ results: [{ totalResults: 2, results: [ask("private-seller-key", 3), ask("rival", 4)] }] });
  const paths = (requests: Request[]) => requests.map((input) => new URL(input.url).pathname);
  // The sign-in observation each work claim (not a heartbeat) reported.
  const reported = (platform: Request[]) =>
    platform
      .filter((input) => input.url.endsWith("/claim") && input.headers.get("X-Channel-Dispatch-Protocol") === "1")
      .map((input) => input.headers.get("X-Channel-Seller-Sign-In"));

  it("reports the market session check as seller-local sign-in evidence on the next work claim", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      let session = 200;
      const m = await grantedMarketFixture(
        (input) =>
          input.url.includes("auth-detail") && session !== 200
            ? new Response(null, { status: session })
            : healthy(input),
        create,
      );
      await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
      session = 401;
      await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
      await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
      return { claims: reported(m.platform), times: m.claimTimes };
    };
    const { claims, times } = await run();
    // Stamped with the server time of the claim the read ran under, like history and staged reads.
    expect(claims).toEqual([null, `signed-in ${times[0]}`, `signed-out ${times[1]}`]);
    // Control: without the coordinator's observer, a market read never reaches the claim header.
    const unwired = mutatedStagedImport({
      coordinator: [
        [
          "                  // Like history: these reads run under this claim, so its server time stamps the observation.\n                  signedIn: (value) => observeSignIn(input, value, time),\n",
          "",
        ],
      ],
    });
    expect((await run(unwired.createConnectorOperationCoordinator)).claims).toEqual([null, null, null]);
  });

  it("replaces a signed-in market observation once the session belongs to another seller", async () => {
    let sellerKey = "private-seller-key";
    const m = await grantedMarketFixture(
      (input) => (input.url.includes("auth-detail") ? json({ seller: { sellerKey } }) : healthy(input)),
      createConnectorOperationCoordinator,
      // The fixture's connection; the request is bound to the seller first signed in.
      { seller: await marketEvidenceSellerDigest("connection-1", "private-seller-key") },
    );
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    sellerKey = "another-seller-key";
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    // Signed out is never a release, so another seller's session cannot carry the bound seller's recovery.
    expect(reported(m.platform).map((claim) => claim?.split(" ")[0] ?? null)).toEqual([
      null,
      "signed-in",
      "signed-out",
    ]);
    // After the wrong seller, nothing past the session was read.
    expect(paths(m.reads).slice(-1)).toEqual(["/account/auth-detail"]);
  });

  it("says the seller is signed in before saying the market read after it failed", async () => {
    const observed = async (session: number) => {
      const m = await grantedMarketFixture((input) =>
        !input.url.includes("auth-detail")
          ? new Response(null, { status: 503 })
          : session === 200
            ? healthy(input)
            : new Response(null, { status: session }),
      );
      const events: string[] = [];
      await m.coordinator.coordinate({ ...m.f.input, reason: "work", observe: (event) => events.push(event) });
      return events.filter((event) => event !== "answered" && event !== "market-open");
    };
    expect(await observed(200)).toEqual(["signed-in", "read-failed"]);
    expect(await observed(401)).toEqual(["sign-in"]);
  });

  it("stops every read once the server no longer authorizes the connection after a long budget wait", async () => {
    const revoked = {
      firstWaitMs: 40_000,
      heartbeat: () => Response.json({ code: "invalid-credential" }, { status: 401 }),
    };
    const m = await grantedMarketFixture(healthy, createConnectorOperationCoordinator, revoked);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    // Each provider host is independent, so no cross-host wait makes the confirmation stale.
    expect(paths(m.reads)).toEqual(["/account/auth-detail", "/v2/product/101/latestsales", "/v1/product/101/listings"]);
    expect(paths(m.platform)).toEqual([expect.stringMatching(/\/claim$/), expect.stringMatching(/\/ingest$/)]);
    // Without the server check in the slot, the local state alone lets both reads through.
    const unfenced = mutatedStagedImport({
      coordinator: [
        [
          ".run(input.connectionId, () => serverActive(input), slot)",
          ".run(input.connectionId, async () => true, slot)",
        ],
      ],
    });
    const control = await grantedMarketFixture(healthy, unfenced.createConnectorOperationCoordinator, revoked);
    await control.coordinator.coordinate({ ...control.f.input, reason: "work" });
    expect(paths(control.reads)).toEqual([
      "/account/auth-detail",
      "/v2/product/101/latestsales",
      "/v1/product/101/listings",
    ]);
  });

  it("keeps reading after a stale confirmation when the server answers active, and checks only when stale", async () => {
    const m = await grantedMarketFixture(healthy, createConnectorOperationCoordinator, { firstWaitMs: 40_000 });
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(paths(m.reads)).toEqual(["/account/auth-detail", "/v2/product/101/latestsales", "/v1/product/101/listings"]);
    const heartbeats = m.platform.filter((input) => input.url.endsWith("/claim")).slice(1);
    expect(heartbeats).toHaveLength(0);
    expect(m.platform.at(-1)!.url).toMatch(/\/ingest$/);
    // Within the bound no check is made.
    const quick = await grantedMarketFixture(healthy);
    await quick.coordinator.coordinate({ ...quick.f.input, reason: "work" });
    expect(paths(quick.platform)).toEqual([expect.stringMatching(/\/claim$/), expect.stringMatching(/\/ingest$/)]);
  });

  it("does not answer when market access is withdrawn while the last page is read", async () => {
    let read = 0;
    const provider = (input: Request) => {
      read++;
      return healthy(input);
    };
    const options = { access: () => (read >= 3 ? ("required" as const) : ("granted" as const)) };
    const m = await grantedMarketFixture(provider, createConnectorOperationCoordinator, options);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(m.reads).toHaveLength(3);
    expect(paths(m.platform)).toEqual([expect.stringMatching(/\/claim$/)]);
    read = 0;
    const unchecked = mutatedStagedImport({
      coordinator: [['result.kind === "submission" && (await answerable())', 'result.kind === "submission"']],
    });
    const control = await grantedMarketFixture(provider, unchecked.createConnectorOperationCoordinator, options);
    await control.coordinator.coordinate({ ...control.f.input, reason: "work" });
    expect(control.platform.at(-1)!.url).toMatch(/\/ingest$/);
  });

  // The check made inside the budget slot, as before: after the local checks and charged to the slot.
  const heartbeatInSlot = () =>
    mutatedStagedImport({
      coordinator: [
        [
          "serverAuthority.run(input.connectionId, () => serverActive(input), slot)",
          "slot(() => serverAuthority.run(input.connectionId, () => serverActive(input), (fresh) => fresh()))",
        ],
      ],
    });
  const active = () =>
    Response.json(
      { reservation: null, pollWindowSeconds: 60 },
      { headers: { "X-Channel-Connection-State": "active" } },
    );

  it("checks with the server before asking for a slot, so a slow check never shortens provider spacing", async () => {
    // The first slot opens 25 s after the claim, so the listings read needs a check that takes 9 s.
    const options = {
      firstWaitMs: 25_000,
      heartbeat: (f: { now(): number; setNow(value: number): void }) => {
        f.setNow(f.now() + 9_000);
        return active();
      },
    };
    const gaps = (sentAt: number[]) => sentAt.slice(1).map((at, index) => at - sentAt[index]!);
    const m = await grantedMarketFixture(healthy, createConnectorOperationCoordinator, options);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(paths(m.reads)).toEqual(["/account/auth-detail", "/v2/product/101/latestsales", "/v1/product/101/listings"]);
    expect(m.platform.filter((input) => input.url.endsWith("/claim"))).toHaveLength(1);
    const control = await grantedMarketFixture(healthy, heartbeatInSlot().createConnectorOperationCoordinator, options);
    await control.coordinator.coordinate({ ...control.f.input, reason: "work" });
    expect(control.reads).toHaveLength(3);
    // The budget spaces reads from their actual sends, so a check made inside the slot can no longer
    // shorten spacing; it only holds the read back for the check's duration.
    expect(gaps(control.sentAt)).toEqual(gaps(m.sentAt));
  });

  it("rechecks pairing after the server check and reads nothing once the connector paused during it", async () => {
    // A claim reply that took 25 s needs a check before the first read; the seller pauses meanwhile.
    const options = {
      claimDelayMs: 25_000,
      heartbeat: (f: { setAuthority(value: "report-only"): void }) => {
        f.setAuthority("report-only");
        return active();
      },
    };
    const m = await grantedMarketFixture(healthy, createConnectorOperationCoordinator, options);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(m.reads).toEqual([]);
    expect(paths(m.platform)).toEqual([expect.stringMatching(/\/claim$/), expect.stringMatching(/\/claim$/)]);
    const control = await grantedMarketFixture(healthy, heartbeatInSlot().createConnectorOperationCoordinator, options);
    await control.coordinator.coordinate({ ...control.f.input, reason: "work" });
    expect(paths(control.reads)).toContain("/account/auth-detail");
  });

  it("dates a claim's confirmation from when it was sent, not when its reply arrived", async () => {
    const options = {
      claimDelayMs: 40_000,
      heartbeat: () => Response.json({ code: "invalid-credential" }, { status: 401 }),
    };
    const m = await grantedMarketFixture(healthy, createConnectorOperationCoordinator, options);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    // The reply was 40 s old: the connector checked again before the credentialed session read.
    expect(m.reads).toEqual([]);
    expect(paths(m.platform)).toEqual([expect.stringMatching(/\/claim$/), expect.stringMatching(/\/claim$/)]);
    const atReceipt = mutatedStagedImport({
      coordinator: [
        [
          "serverAuthority.confirmed(input.connectionId, claimStarted)",
          "serverAuthority.confirmed(input.connectionId)",
        ],
      ],
    });
    const control = await grantedMarketFixture(healthy, atReceipt.createConnectorOperationCoordinator, options);
    await control.coordinator.coordinate({ ...control.f.input, reason: "work" });
    expect(paths(control.reads)).toContain("/account/auth-detail");
  });

  it("takes only a 200 heartbeat as the server's active answer", async () => {
    const options = {
      claimDelayMs: 40_000,
      heartbeat: () =>
        Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          { status: 201, headers: { "X-Channel-Connection-State": "active" } },
        ),
    };
    const m = await grantedMarketFixture(healthy, createConnectorOperationCoordinator, options);
    await m.coordinator.coordinate({ ...m.f.input, reason: "work" });
    expect(m.reads).toEqual([]);
    const anyOk = mutatedStagedImport({ coordinator: [["if (response.status !== 200) {", "if (!response.ok) {"]] });
    const control = await grantedMarketFixture(healthy, anyOk.createConnectorOperationCoordinator, options);
    await control.coordinator.coordinate({ ...control.f.input, reason: "work" });
    expect(control.reads).toHaveLength(3);
  });
});
