import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { historyRoutes } from "../api/history-route";
import { coordinatorFixture } from "../../connector-client/tests/coordinator-test-support";
import { createConnectorOperationCoordinator } from "../../connector-client/domain/operation-coordinator";
import { assertHistoryResult, historicalDetail, orderShipping, type HistoryWork } from "../domain/history";
import { HistoryFileError, historyHeader, parseHistoryFile } from "../domain/history-file";
import { historicalRow, historyProgress } from "../read-model/history-summary";
import { readHistory, parseHistoryWork } from "../../connector-client/domain/history-read";
import { assertConnectorClaim, assertConnectorInbound } from "../../connector-feed/domain/transport";
import { connectorPolicyDefaults } from "../../connector-feed/domain/policy";
import { readFileSync } from "node:fs";
import * as historyDomain from "../domain/history";
import * as connectionValidation from "../../connections/domain/validation";
import { evaluate, mutatedStagedImport } from "../../connector-client/tests/coordinator-mutation-support";

const detail = {
  orderNumber: "SHOP-101",
  createdAt: "2026-09-01T10:00:00Z",
  status: "Shipped - Delivered",
  products: [
    { quantity: 1, skuId: 55, unitPrice: 5.25, productId: 33 },
    { quantity: 2, skuId: 55, unitPrice: 4, productId: 33 },
    { quantity: 1, unitPrice: 0.25 },
  ],
  shippingAddress: { name: "private marker" },
  buyerName: "private marker",
  refunds: [{ amount: 1.25, note: "private marker" }],
  transaction: { grossAmount: 15, feeAmount: 2, shippingAmount: 1.5 },
};
const order = historicalDetail(detail);
const waiting = {
  ...detail,
  status: "Ready to Ship",
  shippingType: "Standard (7-10 days)",
  shippingAddress: {
    recipientName: "Synthetic Recipient",
    addressOne: "123  Example St",
    addressTwo: "",
    city: "Austin",
    territory: "TX",
    postalCode: "78701",
    country: "US",
  },
};
const shipTo = {
  name: "Synthetic Recipient",
  line1: "123 Example St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const seller = "a".repeat(64);
async function sellerDigest(connectionId: string, sellerKey: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([connectionId, sellerKey])),
  );
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
const work: HistoryWork = {
  scanId: "e1061977-7603-4a34-b802-76e4b52cc822",
  offset: 0,
  seller: null,
  orderNumber: null,
  lease: "5ee47683-07ef-4c59-8c36-1bab01ca197a",
  expiresAt: 90_000,
};
const csv = [
  historyHeader,
  "SHOP-1,2026-08-02T20:30:40Z,completed,101,1,1.01",
  "SHOP-1,2026-08-02T20:30:40Z,completed,101,2,4.04",
  "SHOP-2,2026-07-01T10:00:00Z,cancelled,,1,4.25",
].join("\r\n");
describe("address-free history", () => {
  it("mounts one upload route and rejects oversized files before storage", async () => {
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "seller", permissions: ["orders.view", "orders.manage", "listings.view"] });
      await next();
    });
    app.route("/order-history", historyRoutes({} as never));
    expect(app.routes.filter(({ method }) => method === "POST")).toHaveLength(1);
    const response = await app.request("/order-history", {
      method: "POST",
      headers: { "Content-Type": "text/csv", "Content-Length": "262145" },
      body: "x".repeat(262145),
    });
    expect(response.status).toBe(413);
  });
  it("preserves sold-out and duplicate SKU rows, refund evidence and exact item totals without adding stock instructions", () => {
    expect(JSON.stringify(order)).not.toContain("private marker");
    expect(order.lines[2]).toMatchObject({ productId: null, skuId: null });
    expect(historicalRow(order, 2)).toMatchObject({
      quantity: 4,
      itemTotal: "13.50",
      gross: "15.00",
      fees: "2.00",
      shipping: "1.50",
      refund: "1.25",
      revision: 2,
    });
    expect(historicalDetail({ ...detail, status: "Canceled", refunds: [{ amount: 15 }] })).toMatchObject({
      status: "cancelled",
      refund: 1500,
      lines: order.lines,
    });
    expect(() =>
      assertConnectorInbound(
        { inboundKind: "order-history/v1", lease: work.lease, result: { kind: "detail", seller, order } },
        connectorPolicyDefaults,
      ),
    ).toThrow();
  });
  it("refuses unreviewed fields and bounds history at both ends of the wire", () => {
    for (const result of [
      { kind: "detail", seller, order: { ...order, address: "bad" } },
      { kind: "detail", seller, order: { ...order, lines: [{ ...order.lines[0], buyer: "bad" }] } },
      { kind: "page", seller, total: 30, references: Array(26).fill("ORDER") },
      { kind: "page", seller, total: 1, references: ["../other"] },
      { kind: "sign-in", error: "raw error" },
    ])
      expect(() => assertHistoryResult(result)).toThrow();
    expect(() => parseHistoryWork({ ...work, orderNumber: "a/b" })).toThrow();
    expect(() => assertConnectorClaim({ history: true })).toThrow();
    assertConnectorClaim({ history: "granted", newOrders: true, shipping: true });
    for (const claim of [
      { shipping: true },
      { history: "required", shipping: true },
      { history: "granted", shipping: false },
      { newOrders: true },
      { history: "required", newOrders: true },
      { history: "granted", newOrders: false },
    ])
      expect(() => assertConnectorClaim(claim)).toThrow();
    expect(parseHistoryWork({ ...work, newOrders: true })).toEqual({ ...work, newOrders: true });
    expect(parseHistoryWork(work)).not.toHaveProperty("newOrders");
    for (const newOrders of [false, null, "yes"]) expect(() => parseHistoryWork({ ...work, newOrders })).toThrow();
    expect(() => parseHistoryWork({ ...work, newOrders: true, orderNumber: "ORDER" })).toThrow();
    const one = { ...work, orderNumber: "ORDER", shipping: true };
    expect(parseHistoryWork(one)).toEqual(one);
    // Only one order's own read can carry an address, never a list.
    expect(() => parseHistoryWork({ ...work, shipping: true })).toThrow();
    for (const shipping of [false, null, "yes"]) expect(() => parseHistoryWork({ ...one, shipping })).toThrow();
  });
  it("accepts how an order ships only while it waits to ship, and nothing else about its buyer", () => {
    const ready = historicalDetail(waiting);
    const shipping = { type: "Standard (7-10 days)", shipTo };
    const result = { kind: "detail", seller, order: ready, shipping };
    for (const accepted of [
      result,
      { ...result, shipping: null },
      { ...result, shipping: { ...shipping, shipTo: null } },
    ])
      assertHistoryResult(accepted);
    for (const refused of [
      { ...result, order },
      { ...result, shipping: { ...shipping, email: "private marker" } },
      { ...result, shipping: { ...shipping, shipTo: { ...shipTo, email: "private marker" } } },
      { ...result, shipping: { ...shipping, shipTo: { ...shipTo, city: "" } } },
      { ...result, shipping: { ...shipping, type: "" } },
      { kind: "page", seller, total: 1, references: ["ORDER"], shipping },
      { kind: "missing", shipping },
    ])
      expect(() => assertHistoryResult(refused)).toThrow();
  });
  it("reads an address as it is written, and says so when no label can be made from it", () => {
    expect(orderShipping(waiting)).toEqual({ type: "Standard (7-10 days)", shipTo });
    const at = (address: Record<string, unknown>, type: unknown = waiting.shippingType) =>
      orderShipping({ ...waiting, shippingType: type, shippingAddress: { ...waiting.shippingAddress, ...address } });
    expect(at({ addressTwo: "Unit 4", country: undefined })?.shipTo).toEqual({ ...shipTo, line2: "Unit 4" });
    expect(at({ territory: "ON", postalCode: "M5V 2T6", country: "ca" })?.shipTo).toMatchObject({ country: "CA" });
    for (const address of [{ recipientName: " " }, { addressOne: null }, { country: "Canada" }])
      expect(at(address)).toEqual({ type: "Standard (7-10 days)", shipTo: null });
    expect(at({}, null)?.type).toBe("Unrecognized");
    expect(orderShipping({ ...waiting, shippingAddress: undefined })?.shipTo).toBeNull();
    expect(orderShipping({ ...waiting, status: "Processing" })).toBeNull();
  });
  it("takes files as whole orders and refuses mixed status, unknown columns, unzoned dates and fractional cents", () => {
    const proceeds = parseHistoryFile(
      historyHeader +
        ",Currency,Product ID,Product Name,Refund Amount USD\nORD,2026-07-01T10:00:00Z,Completed - Paid,87,3,4.01,USD,8,discarded,0.50",
    );
    expect(historicalRow(proceeds[0]!, 1)).toMatchObject({ quantity: 3, itemTotal: "4.01", refund: "0.50" });
    expect(JSON.stringify(proceeds)).not.toContain("discarded");
    expect(() =>
      parseHistoryFile(historyHeader + ",Currency\nORD,2026-07-01T10:00:00Z,Completed - Paid,87,3,4.01,EUR"),
    ).toThrow();
    const orders = parseHistoryFile(csv);
    expect(orders).toHaveLength(2);
    expect(historicalRow(orders[0]!, 1)).toMatchObject({ quantity: 3, itemTotal: "5.05", gross: null });
    expect(orders[1]).toMatchObject({ status: "cancelled", lines: [{ skuId: null }] });
    for (const value of [
      csv.replace("completed", "shipped"),
      csv.replace("USD", "USD,Buyer"),
      csv.replace("40Z", "40"),
      csv.replace("2026-08-02", "2026-02-30"),
      csv.replace("4.04", "4.049"),
      csv.replace("1.01", "-1.01"),
    ])
      expect(() => parseHistoryFile(value)).toThrow();
  });
  it("names what is wrong with a file, and the row and column it is in", async () => {
    const problem = (value: string) => {
      try {
        parseHistoryFile(value);
      } catch (error) {
        if (error instanceof HistoryFileError) return error.problem;
        throw error;
      }
      return null;
    };
    const row = "SHOP-1,2026-08-02T20:30:40Z,completed,101,1,1.01";
    const one = (line: string) => `${historyHeader}\n${line}`;
    const cases: [string, unknown][] = [
      [csv, null],
      ["", { reason: "empty" }],
      [historyHeader, { reason: "empty" }],
      [`${historyHeader}\n"SHOP-1"x`, { reason: "unreadable" }],
      [[historyHeader, ...Array.from({ length: 501 }, () => row)].join("\n"), { reason: "too-many-lines" }],
      [
        [historyHeader, ...Array.from({ length: 101 }, (_, n) => row.replace("SHOP-1", `SHOP-${n}`))].join("\n"),
        { reason: "too-many-orders" },
      ],
      [csv.replace("Order Time,", ""), { reason: "missing-column", column: "Order Time" }],
      [csv.replace("USD", "USD,Buyer"), { reason: "unknown-column", column: "Buyer" }],
      [csv.replace("USD", "USD,Status"), { reason: "repeated-column", column: "Status" }],
      [one(`${row},9`), { reason: "row-length", row: 2 }],
      [one(row.replace("SHOP-1", "")), { reason: "order-number", row: 2 }],
      [one(row.replace("2026-08-02T20:30:40Z", "9/1/2026")), { reason: "order-time", row: 2 }],
      [csv.replace("2026-07-01", "2026-02-30"), { reason: "order-time", row: 4 }],
      [one(row.replace("completed", "sold")), { reason: "status", row: 2 }],
      [one(row.replace(",1,", ",0,")), { reason: "quantity", row: 2 }],
      [`${historyHeader},Currency\n${row},EUR`, { reason: "currency", row: 2 }],
      [csv.replace("4.04", "4.049"), { reason: "amount", row: 3, column: "Gross Item Proceeds USD" }],
      [`${historyHeader},Refund Amount USD\n${row},some`, { reason: "amount", row: 2, column: "Refund Amount USD" }],
      [one(row.replace("101", "SV-1")), { reason: "item-id", row: 2, column: "SKU ID" }],
      [csv.replace("completed", "shipped"), { reason: "order-mismatch", row: 3 }],
    ];
    for (const [value, expected] of cases) expect(problem(value)).toEqual(expected);
    // The upload answers with the same, so the page can say it.
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "seller", permissions: ["orders.view", "orders.manage", "listings.view"] });
      await next();
    });
    app.route("/order-history", historyRoutes({} as never));
    const response = await app.request("/order-history", {
      method: "POST",
      headers: { "Content-Type": "text/csv" },
      body: one(row.replace("completed", "sold")),
    });
    expect([response.status, await response.json()]).toEqual([
      400,
      { error: { code: "invalid-history-file", reason: "status", row: 2 } },
    ]);
  });
  it("does not claim a percentage when the denominator is unknown, drifting or stale", () => {
    const scan = { status: "importing", checked: 31, total: 50, last_attempt: null };
    expect(historyProgress(scan).percent).toBe(62);
    for (const mutation of [{ total: null }, { total: 0 }, { total: 29 }, { status: "drift" }, { status: "waiting" }])
      expect(historyProgress({ ...scan, ...mutation }).percent).toBeNull();
    expect(historyProgress({ ...scan, status: "permission" }).nextAction).toBe("allow");
  });
});
describe("paired history reads", () => {
  it.each(["session", "search", "detail"] as const)(
    "limits only the failing history %s endpoint and starts its timeout inside the slot",
    async (endpoint) => {
      const f = await coordinatorFixture();
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const calls: number[] = [];
      try {
        const coordinator = createConnectorOperationCoordinator({
          ...f.ports,
          historyAccess: async () => "granted",
          wait: async (ms) => f.setNow(f.now() + ms),
          request: async (req) => {
            if (req.url.endsWith("/claim"))
              return Response.json(
                { reservation: null, pollWindowSeconds: 60 },
                {
                  headers: {
                    "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                    "X-Channel-History": JSON.stringify({
                      ...work,
                      expiresAt: f.now() + 90_000,
                      orderNumber: endpoint === "detail" ? detail.orderNumber : null,
                    }),
                  },
                },
              );
            if (req.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
            calls.push(timeout.mock.calls.at(-1)![0]);
            if (endpoint !== "session" && req.url.includes("auth-detail"))
              return Response.json({ seller: { sellerKey: "private marker" } });
            return new Response(null, { status: 503 });
          },
        });
        await coordinator.coordinate({ ...f.input, reason: "work" });
        expect(calls).toEqual(endpoint === "session" ? [10_000] : [10_000, 10_000]);
      } finally {
        timeout.mockRestore();
      }
    },
  );
  it("rechecks pairing after a server check and sends no history read once the connector paused during it", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      const f = await coordinatorFixture();
      const reads: string[] = [];
      const coordinator = create({
        ...f.ports,
        historyAccess: async () => "granted",
        wait: async (ms) => f.setNow(f.now() + ms),
        request: async (req) => {
          // The heartbeat answers active, but the seller paused the connector while it was in flight.
          if (req.url.endsWith("/claim") && req.headers.get("X-Channel-Dispatch-Protocol") !== "1") {
            f.setAuthority("report-only");
            return Response.json(
              { reservation: null, pollWindowSeconds: 60 },
              { headers: { "X-Channel-Connection-State": "active" } },
            );
          }
          if (req.url.endsWith("/claim")) {
            const answered = Response.json(
              { reservation: null, pollWindowSeconds: 60 },
              {
                headers: {
                  "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                  "X-Channel-History": JSON.stringify({ ...work, expiresAt: f.now() + 90_000 }),
                },
              },
            );
            // The reply took 25 s, so the first read confirms with the server again.
            f.setNow(f.now() + 25_000);
            return answered;
          }
          if (req.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
          reads.push(new URL(req.url).pathname);
          return Response.json({ seller: { sellerKey: "private marker" } });
        },
      });
      await coordinator.coordinate({ ...f.input, reason: "work" });
      return reads;
    };
    expect(await run()).toEqual([]);
    // Checked with the server inside the slot, after the local checks: the read goes out paused.
    const inSlot = mutatedStagedImport({
      coordinator: [
        [
          "serverAuthority.run(input.connectionId, () => serverActive(input), slot)",
          "slot(() => serverAuthority.run(input.connectionId, () => serverActive(input), (fresh) => fresh()))",
        ],
      ],
    });
    expect(await run(inSlot.createConnectorOperationCoordinator)).toContain("/account/auth-detail");
  });
  it("treats bad history control and a failed admission independently of the stock hold", async () => {
    for (const header of ["not-json", JSON.stringify({ ...work, expiresAt: Date.now() + 90_000 })]) {
      const f = await coordinatorFixture();
      const coordinator = createConnectorOperationCoordinator({
        ...f.ports,
        historyAccess: async () => "granted",
        wait: async (ms) => f.setNow(f.now() + ms),
        request: async (req) =>
          req.url.endsWith("/claim")
            ? Response.json(
                { reservation: null, pollWindowSeconds: 60 },
                {
                  headers: {
                    "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                    "X-Channel-History": header,
                    "X-Channel-Inventory-Hold": "none",
                  },
                },
              )
            : new Response(null, { status: 503 }),
      });
      expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ inventoryClear: true });
    }
  });
  it("runs only on a permitted idle poll and posts a separate history result, not a sale", async () => {
    const f = await coordinatorFixture();
    let access: "required" | "granted" = "required";
    const requests: Request[] = [];
    const wait = vi.fn(async (ms: number) => f.setNow(f.now() + ms));
    const coordinator = createConnectorOperationCoordinator({
      ...f.ports,
      historyAccess: async () => access,
      wait,
      request: async (request) => {
        requests.push(request);
        if (request.url.endsWith("/claim")) {
          return Response.json(
            { reservation: null, pollWindowSeconds: 60 },
            {
              headers: {
                "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                "X-Channel-History-Access": "required",
                "X-Channel-History": JSON.stringify({ ...work, expiresAt: f.now() + 90000 }),
              },
            },
          );
        }
        if (request.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
        return request.url.includes("auth-detail")
          ? Response.json({ seller: { sellerKey: "private marker" } })
          : Response.json({ orders: [detail], totalOrders: 1 });
      },
    });
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ needsHistoryAccess: true });
    expect(requests).toHaveLength(1);
    const asked = await requests[0]!.json();
    expect(asked).toMatchObject({ history: "required" });
    expect(asked).not.toHaveProperty("newOrders");
    expect(asked).not.toHaveProperty("shipping");
    access = "granted";
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ outcome: "ok" });
    expect(await requests[1]!.json()).toMatchObject({
      history: "granted",
      newOrders: true,
      shipping: true,
    });
    expect(requests).toHaveLength(5);
    const last = requests[4]!;
    expect(last.url).toMatch(/\/ingest$/);
    const body = await last.json();
    expect(body).toMatchObject({
      inboundKind: "order-history/v1",
      lease: work.lease,
      result: { kind: "page", references: [detail.orderNumber] },
    });
    expect(JSON.stringify(body)).not.toContain("private marker");
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });
  // A coordinator whose work claims always issue history work; the session read answers `session`.
  // Each claim answers with a distinct server time, one minute after the last.
  function historyPolls(options: { session: () => number; sellerKey?: () => string; bound?: boolean }) {
    const claims: (string | null)[] = [];
    const times: string[] = [];
    return {
      claims,
      times,
      async setup() {
        const f = await coordinatorFixture();
        // Bound to the seller whose session answers "private marker", when `bound`.
        const boundSeller = options.bound ? await sellerDigest(f.input.connectionId, "private marker") : null;
        const ports = {
          ...f.ports,
          historyAccess: async () => "granted" as const,
          wait: async (ms: number) => f.setNow(f.now() + ms),
          request: async (request: Request) => {
            if (request.url.endsWith("/claim")) {
              claims.push(request.headers.get("X-Channel-Seller-Sign-In"));
              const time = new Date(f.now()).toISOString();
              times.push(time);
              return Response.json(
                { reservation: null, pollWindowSeconds: 60 },
                {
                  headers: {
                    "X-Channel-Server-Time": time,
                    // A new scan each claim, so each claim reads the session again.
                    "X-Channel-History": JSON.stringify({
                      ...work,
                      seller: boundSeller,
                      scanId: crypto.randomUUID(),
                      expiresAt: f.now() + 90000,
                    }),
                  },
                },
              );
            }
            if (request.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
            if (request.url.includes("auth-detail"))
              return options.session() === 200
                ? Response.json({ seller: { sellerKey: options.sellerKey?.() ?? "private marker" } })
                : new Response(null, { status: options.session() });
            return Response.json({ orders: [detail], totalOrders: 1 });
          },
        };
        const poll = (coordinator: ReturnType<typeof createConnectorOperationCoordinator>, pairing?: number) => {
          f.setNow(f.now() + 60_000);
          return coordinator.coordinate({ ...f.input, reason: "work", ...(pairing === undefined ? {} : { pairing }) });
        };
        return { f, ports, poll };
      },
    };
  }
  it("reports the latest observation on every work claim, stamped with the server time of the claim it read under", async () => {
    let session = 401;
    const h = historyPolls({ session: () => session });
    const { ports, poll } = await h.setup();
    const coordinator = createConnectorOperationCoordinator(ports);
    await poll(coordinator);
    await poll(coordinator);
    session = 200;
    await poll(coordinator);
    await poll(coordinator);
    await poll(coordinator);
    const [t1, t2, t3, t4] = h.times;
    // Nothing is cleared on a response: each claim carries the latest observation until a newer one replaces it.
    expect(h.claims).toEqual([null, `signed-out ${t1}`, `signed-out ${t2}`, `signed-in ${t3}`, `signed-in ${t4}`]);
  });
  it("replaces a signed-in observation once the session belongs to another seller", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      let sellerKey = "private marker";
      const h = historyPolls({ session: () => 200, sellerKey: () => sellerKey, bound: true });
      const { ports, poll } = await h.setup();
      const coordinator = create(ports);
      await poll(coordinator);
      sellerKey = "another seller";
      await poll(coordinator);
      await poll(coordinator);
      return h.claims.map((claim) => claim?.split(" ")[0] ?? null);
    };
    // Signed out is never a release, so another seller's session cannot carry the bound seller's recovery.
    expect(await run()).toEqual([null, "signed-in", "signed-out"]);
    // Control: returning `wrong-seller` without replacing the observation keeps sending the old positive.
    const control = mutatedStagedImport({
      history: [
        [
          '    await ports.signedIn?.(false);\n    return { kind: "wrong-seller" } as const;',
          '    return { kind: "wrong-seller" } as const;',
        ],
      ],
    });
    expect(await run(control.createConnectorOperationCoordinator)).toEqual([null, "signed-in", "signed-in"]);
  });
  it("sends nothing after a worker restart or a new pairing until a fresh read observes", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      let session = 200;
      const h = historyPolls({ session: () => session });
      const { ports, poll } = await h.setup();
      const before = create(ports);
      await poll(before, 1);
      await poll(before, 1);
      // A restarted worker, then the same worker after a new pairing, each while signed out.
      session = 401;
      await poll(create(ports), 1);
      await poll(before, 2);
      return h.claims.map((claim) => claim?.split(" ")[0] ?? null);
    };
    expect(await run()).toEqual([null, "signed-in", null, null]);
    // Control: ignoring the pairing number carries the old pairing's observation into the new one.
    const shared = mutatedStagedImport({
      coordinator: [["signIn.begin(input.connectionId, input.pairing)", "signIn.begin(input.connectionId)"]],
    });
    expect(await run(shared.createConnectorOperationCoordinator)).toEqual([null, "signed-in", null, "signed-in"]);
  });
  it("reports signed in only once the session decodes to the bound seller", async () => {
    const observe = async (read: typeof readHistory, session: () => Response, bound: string | null) => {
      const observed: boolean[] = [];
      await read({ ...work, seller: bound }, "connection", {
        request: async (req) =>
          req.url.includes("auth-detail") ? session() : Response.json({ orders: [detail], totalOrders: 1 }),
        now: () => 0,
        permitted: async () => true,
        signedIn: (value) => {
          observed.push(value);
        },
      });
      return observed;
    };
    const malformed = () => new Response("{not json", { headers: { "content-type": "application/json" } });
    const otherSeller = () => Response.json({ seller: { sellerKey: "another seller" } });
    const own = () => Response.json({ seller: { sellerKey: "private marker" } });
    expect(await observe(readHistory, malformed, null)).toEqual([]);
    // Another seller's session replaces any earlier positive with signed out.
    expect(await observe(readHistory, otherSeller, seller)).toEqual([false]);
    expect(await observe(readHistory, own, null)).toEqual([true]);
    // Marked on any 200 JSON response, a body that never decoded or another seller recovers.
    const early = evaluate(
      readFileSync(new URL("../../connector-client/domain/history-read.ts", import.meta.url), "utf8")
        .replace(
          "    const reader = response.body.getReader();",
          "    await ports.signedIn?.(true);\n    const reader = response.body.getReader();",
        )
        .replace("      await ports.signedIn?.(true);\n", ""),
      {
        "../../connections/domain/validation": connectionValidation,
        "../../tcgplayer-orders/domain/history": historyDomain,
      },
    ).readHistory as typeof readHistory;
    expect(await observe(early, malformed, null)).toEqual([true]);
    expect(await observe(early, otherSeller, seller)).toEqual([true, false]);
  });
  function fixture(next: unknown) {
    const request = vi.fn(async (req: Request) =>
      req.url.includes("auth-detail")
        ? Response.json({ seller: { sellerKey: "private marker" } })
        : Response.json(next),
    );
    return { request, now: () => 0, permitted: async () => true };
  }
  it("caches only for this scan, excludes buyer fields from signatures and distinguishes a missing detail from an outage", async () => {
    const summary = {
      orderNumber: detail.orderNumber,
      orderDate: detail.createdAt,
      orderStatus: detail.status,
      productAmount: 1,
      shippingAmount: 2,
      totalAmount: 3,
    };
    const ports = fixture({ totalOrders: 1, orders: [{ ...summary, buyerName: "private" }] });
    const cache = {};
    const first = await readHistory(work, "connection", ports, cache);
    const replay = await readHistory(work, "connection", fixture({ totalOrders: 1, orders: [summary] }), cache);
    expect(first).toEqual(replay);
    expect(first).toMatchObject({ signatures: [expect.stringMatching(/^[a-f0-9]{64}$/)] });
    await readHistory(work, "connection", ports, cache);
    expect(ports.request).toHaveBeenCalledTimes(3);
    await readHistory({ ...work, scanId: crypto.randomUUID() }, "connection", ports, cache);
    expect(ports.request.mock.calls.filter(([request]) => request.url.includes("auth-detail"))).toHaveLength(2);
    for (const status of [404, 429, 500, 503, 0]) {
      const failing = fixture(detail);
      failing.request.mockImplementation(async (req) => {
        if (req.url.includes("auth-detail")) return Response.json({ seller: { sellerKey: "synthetic" } });
        if (!status) throw new DOMException("timeout", "TimeoutError");
        return new Response(null, { status });
      });
      expect(await readHistory({ ...work, orderNumber: detail.orderNumber }, "connection", failing)).toEqual({
        kind: status === 404 ? "missing" : "unavailable",
      });
    }
  });
  it("only sends the seller key to the browser's list read, strips addresses and sends no platform bearer", async () => {
    const ports = fixture({ orders: [{ ...detail }], totalOrders: 1 });
    const page = await readHistory(work, "connection", ports);
    expect(page).toMatchObject({ kind: "page", references: ["SHOP-101"], total: 1 });
    expect(JSON.stringify(page)).not.toContain("private marker");
    const search = ports.request.mock.calls[1]![0];
    expect(search.method).toBe("POST");
    expect(await search.json()).toMatchObject({
      searchRange: "LastThreeMonths",
      filters: { sellerKey: "private marker" },
      size: 25,
      from: 0,
    });
    for (const [req] of ports.request.mock.calls) {
      expect(req.credentials).toBe("include");
      expect(req.redirect).toBe("error");
      expect(req.headers.has("authorization")).toBe(false);
    }
    if (page.kind !== "page") throw new Error();
    const result = await readHistory(
      { ...work, orderNumber: detail.orderNumber, seller: page.seller },
      "connection",
      fixture(detail),
    );
    expect(result).toEqual({ kind: "detail", seller: page.seller, order });
    expect(JSON.stringify(result)).not.toContain("private marker");
  });
  it("sends an address only for the order the server asks how to ship, while it waits to ship", async () => {
    const read = (body: unknown, shipping?: true) =>
      readHistory(
        { ...work, orderNumber: detail.orderNumber, ...(shipping ? { shipping } : {}) },
        "connection",
        fixture(body),
      );
    expect(JSON.stringify(await read(waiting))).not.toContain("Example St");
    const answered = await read(waiting, true);
    expect(answered).toMatchObject({ kind: "detail", shipping: { type: "Standard (7-10 days)", shipTo } });
    expect(JSON.stringify(answered)).not.toContain("private marker");
    expect(await read(detail, true)).toMatchObject({ kind: "detail", shipping: null });
  });
  it("lists only the orders waiting to ship when the server asks for new orders", async () => {
    const filters = async (item: HistoryWork) => {
      const ports = fixture({ orders: [detail], totalOrders: 1 });
      expect(await readHistory(item, "connection", ports)).toMatchObject({ kind: "page", references: ["SHOP-101"] });
      return (await ports.request.mock.calls[1]![0].json()).filters;
    };
    expect(await filters({ ...work, newOrders: true })).toEqual({
      sellerKey: "private marker",
      orderStatuses: ["ReadyToShip"],
    });
    expect(await filters(work)).toEqual({ sellerKey: "private marker" });
  });
  it("stops on lost permission, changed seller, mixed identity and login failures", async () => {
    const ports = fixture(detail);
    await readHistory(work, "connection", { ...ports, permitted: async () => false });
    expect(ports.request).not.toHaveBeenCalled();
    expect(await readHistory({ ...work, seller }, "connection", ports)).toEqual({ kind: "wrong-seller" });
    expect(ports.request).toHaveBeenCalledTimes(1);
    expect(await readHistory({ ...work, orderNumber: "OTHER" }, "connection", ports)).toEqual({ kind: "unreadable" });
    expect(await readHistory(work, "connection", fixture({ orders: [{}], totalOrders: 1 }))).toEqual({
      kind: "unreadable",
    });
    expect(
      await readHistory(
        { ...work, orderNumber: detail.orderNumber },
        "connection",
        fixture({ ...detail, products: undefined }),
      ),
    ).toEqual({ kind: "unreadable" });
    ports.request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await readHistory(work, "connection", ports)).toEqual({ kind: "sign-in" });
  });
});
