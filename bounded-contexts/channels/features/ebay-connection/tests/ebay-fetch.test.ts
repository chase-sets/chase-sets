import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createEbayDeletionKeyAuthority } from "../../ebay-account-deletion/api/signature";
import { createLabelTask, readLabelResult, readLabelTask, uploadLabelFile } from "../../ebay-listing-labels/api/feed";
import { readEbayOrders, tellEbayShipped } from "../../ebay-orders/api/provider";
import { changeEbayOffer, endEbayOffer, readEbayListingNow, readEbayOffer } from "../../ebay-publication/api/provider";
import { ebayFetch } from "../api/ebay-fetch";
import { postEbayJson } from "../api/legacy-discovery";
import { readEbaySetupJson } from "../api/setup-listing";
import { grant } from "./setup-fixtures";

const nodeFetch = globalThis.fetch;
const seller = grant("synthetic-token");
const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const offer = {
  offerId: "900",
  sku: "test",
  status: "PUBLISHED",
  format: "FIXED_PRICE",
  marketplaceId: "EBAY_US",
  availableQuantity: 1,
  listing: { listingId: "123", listingStatus: "ACTIVE" },
};

/** What eBay answers when it takes the request. */
const answers: Readonly<Record<string, Readonly<{ status?: number; location?: string; body?: unknown }>>> = {
  "GET /sell/inventory/v1/offer/900": { body: offer },
  "POST /sell/inventory/v1/offer/900/withdraw": { body: { listingId: "123" } },
  "POST /sell/inventory/v1/bulk_update_price_quantity": { body: { responses: [{ statusCode: 200, offerId: "900" }] } },
  "GET /sell/fulfillment/v1/order": { body: { total: 0, orders: [] } },
  "GET /sell/fulfillment/v1/order/1/shipping_fulfillment": { body: { total: 0, fulfillments: [] } },
  "POST /sell/fulfillment/v1/order/1/shipping_fulfillment": { status: 201 },
  "POST /sell/feed/v1/task": { status: 202, location: "https://api.sandbox.ebay.com/sell/feed/v1/task/task-1" },
  "POST /sell/feed/v1/task/task-1/upload_file": { status: 200 },
  "GET /sell/feed/v1/task/task-1": { body: { taskId: "task-1", status: "COMPLETED" } },
  "GET /sell/feed/v1/task/task-1/download_result_file": { body: {} },
  "POST /identity/v1/oauth2/token": { body: { access_token: "synthetic", expires_in: 7200 } },
  "GET /commerce/notification/v1/public_key/key-1": { body: { algorithm: "ECDSA", digest: "SHA1", key } },
  "GET /sell/account/v1/payment_policy/1": { body: {} },
  "POST /sell/inventory/v1/bulk_migrate_listing": { body: {} },
};

const within = () => AbortSignal.timeout(5000);
const now = new Date();
const callers: Readonly<Record<string, (transport: typeof fetch) => Promise<unknown>>> = {
  "reads an offer": (transport) => readEbayOffer(transport, seller, "900"),
  "compares a listing": (transport) => readEbayListingNow(transport, seller, "900"),
  "changes price and quantity": (transport) =>
    changeEbayOffer(
      transport,
      seller,
      { sku: "test", offerId: "900" },
      { quantity: 1, price: { amountMinor: 2800, currency: "USD" } },
    ),
  "ends a listing": (transport) => endEbayOffer(transport, seller, "900"),
  "reads orders": (transport) =>
    readEbayOrders(transport, seller, { from: now, to: now } as Parameters<typeof readEbayOrders>[2], within()),
  "marks an order shipped": (transport) =>
    tellEbayShipped(
      transport,
      seller,
      {
        orderId: "1",
        carrier: "USPS",
        trackingNumber: "9400111202555555555555",
        shippedAt: now,
        lines: [{ lineItemId: "1", quantity: 1 }],
      },
      within(),
    ),
  "asks for a label task": (transport) => createLabelTask(transport, seller),
  "hands over a label file": (transport) => uploadLabelFile(transport, seller, "task-1", "<a/>"),
  "reads a label task": (transport) => readLabelTask(transport, seller, "task-1"),
  "reads a label result": (transport) => readLabelResult(transport, seller, "task-1"),
  "reads a notification key": async (transport) => {
    const authority = createEbayDeletionKeyAuthority(
      { environment: "sandbox", clientId: "synthetic-client", clientSecret: "synthetic-secret" },
      transport,
    );
    const { tokenMint, keyFetch } = await authority.verify(
      {},
      { kid: "key-1", digest: "sha1", signature: Buffer.from("AAAA") },
    );
    if (tokenMint !== "succeeded" || keyFetch !== "succeeded") throw new Error(`${tokenMint}, ${keyFetch}`);
  },
};

// A mocked fetch shows only what the caller passes. What Node adds to a request takes a real one.
describe("the language eBay is asked in", () => {
  let server: Server;
  const asked: string[] = [];
  beforeAll(async () => {
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        const what = `${request.method} ${request.url!.split("?")[0]}`;
        const language = request.headers["accept-language"];
        asked.push(what);
        response.setHeader("content-type", "application/json");
        if (language !== "en-US") {
          response.statusCode = 400;
          response.end(
            JSON.stringify({ errors: [{ errorId: 25709, message: "Invalid value for header Accept-Language." }] }),
          );
          return;
        }
        const answer = answers[what];
        response.statusCode = answer ? (answer.status ?? 200) : 404;
        if (answer?.location) response.setHeader("location", answer.location);
        response.end(answer?.body === undefined ? undefined : JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    const { port } = server.address() as AddressInfo;
    vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
      const { pathname, search } = new URL(String(input));
      return nodeFetch(`http://127.0.0.1:${port}${pathname}${search}`, init);
    });
  });
  beforeEach(() => void asked.splice(0));
  afterAll(async () => {
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
  });

  it.each(Object.entries(callers))("is named by what %s", async (_what, ask) => {
    await ask(ebayFetch);
    expect(asked.length).toBeGreaterThan(0);
    await expect(ask((...request) => globalThis.fetch(...request))).rejects.toThrow();
  });

  it("is named by the calls that go out on their own", async () => {
    const host = "https://api.sandbox.ebay.com";
    await readEbaySetupJson(`${host}/sell/account/v1/payment_policy/1`, "synthetic-token", within());
    expect(
      await postEbayJson(`${host}/sell/inventory/v1/bulk_migrate_listing`, "synthetic-token", {}, within()),
    ).toEqual({ status: 200, body: {} });
  });

  it("keeps the headers and the form a caller sends", async () => {
    const sent = vi.fn<typeof fetch>(async () => new Response());
    const redirected = globalThis.fetch;
    vi.stubGlobal("fetch", sent);
    try {
      const body = new FormData();
      await ebayFetch("https://api.sandbox.ebay.com/", {
        method: "POST",
        body,
        headers: { Authorization: "Bearer x" },
      });
      await ebayFetch("https://api.sandbox.ebay.com/", { headers: { "Accept-Language": "de-DE" } });
      expect(sent.mock.calls.map(([, init]) => init)).toEqual([
        { method: "POST", body, headers: { "accept-language": "en-US", authorization: "Bearer x" } },
        { headers: { "accept-language": "de-DE" } },
      ]);
    } finally {
      vi.stubGlobal("fetch", redirected);
    }
  });

  it("is used by everything here that calls eBay", async () => {
    const services = await readFile(new URL("../../../index.ts", import.meta.url), "utf8");
    for (const factory of [
      "createEbayPublicationRuntime",
      "createEbayOrderRuntime",
      "createEbayOutsideChanges",
      "createEbayNewListings",
      "createEbayListingLabels",
    ]) {
      const [, made] = services.split(`${factory}({`);
      expect(made?.slice(0, made.indexOf("})")), factory).toContain("transport: ebayFetch,");
    }
    const [, authority] = services.split("createEbayDeletionKeyAuthority(");
    expect(authority?.slice(0, authority.indexOf("),"))).toContain("ebayFetch,");
  });
});
