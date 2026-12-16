import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { historyRoutes } from "../api/history-route";
import { coordinatorFixture } from "../../connector-client/tests/coordinator-test-support";
import { createConnectorOperationCoordinator } from "../../connector-client/domain/operation-coordinator";
import { changeProviderBudget } from "../../connector-client/integrations/connector-indexeddb";
import { assertHistoryResult, historicalDetail, type HistoryWork } from "../domain/history";
import { historyHeader, parseHistoryFile } from "../domain/history-file";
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
const seller = "a".repeat(64);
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
        const state = await changeProviderBudget(f.indexedDB, f.input.connectionId, (row) => ({ result: row }));
        expect(state).toEqual({
          next: f.now() + 10_000,
          served: { history: f.now() },
          retry: { [endpoint]: { failures: 1, due: f.now() + 30_000 } },
        });
      } finally {
        timeout.mockRestore();
      }
    },
  );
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
  it("runs only on a permitted idle work poll and posts a separate history result, not a sale", async () => {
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
    await coordinator.coordinate({ ...f.input, reason: "boot" });
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ needsHistoryAccess: true });
    expect(requests).toHaveLength(2);
    expect(await requests[0]!.json()).not.toHaveProperty("history");
    expect(await requests[1]!.json()).toMatchObject({ history: "required" });
    access = "granted";
    expect(await coordinator.coordinate({ ...f.input, reason: "work" })).toMatchObject({ outcome: "ok" });
    expect(requests).toHaveLength(6);
    expect(wait).toHaveBeenCalledWith(10_000, expect.any(AbortSignal));
    const last = requests[5]!;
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
  it("sends one sign-in recovery on the claim after a signed-out history read is followed by a signed-in one", async () => {
    const f = await coordinatorFixture();
    let session = 401;
    const claims: (string | null)[] = [];
    const coordinator = createConnectorOperationCoordinator({
      ...f.ports,
      historyAccess: async () => "granted",
      wait: async (ms: number) => f.setNow(f.now() + ms),
      request: async (request) => {
        if (request.url.endsWith("/claim")) {
          const recovered = request.headers.get("X-Channel-Sign-In-Recovered");
          claims.push(recovered);
          return Response.json(
            { reservation: null, pollWindowSeconds: 60 },
            {
              headers: {
                "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                "X-Channel-History": JSON.stringify({ ...work, expiresAt: f.now() + 90000 }),
                ...(recovered === "1" ? { "X-Channel-Sign-In-Recovery": "admitted" } : {}),
              },
            },
          );
        }
        if (request.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
        if (request.url.includes("auth-detail"))
          return session === 200
            ? Response.json({ seller: { sellerKey: "private marker" } })
            : new Response(null, { status: session });
        return Response.json({ orders: [detail], totalOrders: 1 });
      },
    });
    const poll = async () => {
      f.setNow(f.now() + 60_000);
      return coordinator.coordinate({ ...f.input, reason: "work" });
    };
    await poll();
    await poll();
    expect(claims).toEqual([null, null]);
    session = 200;
    await poll();
    await poll();
    await poll();
    expect(claims).toEqual([null, null, null, "1", null]);
  });
  // A coordinator whose history claims always issue work; the session read answers `session`.
  // The server acknowledges a recovery it received unless `admit` says otherwise.
  function historyPolls(options: {
    claimStatus?: () => number;
    hold?: () => string | null;
    admit?: () => boolean;
    session: () => number;
    indexedDB?: IDBFactory;
  }) {
    const claims: (string | null)[] = [];
    return {
      claims,
      async setup() {
        const f = await coordinatorFixture();
        const ports = {
          ...f.ports,
          ...(options.indexedDB ? { indexedDB: options.indexedDB } : {}),
          historyAccess: async () => "granted" as const,
          wait: async (ms: number) => f.setNow(f.now() + ms),
          request: async (request: Request) => {
            if (request.url.endsWith("/claim")) {
              const recovered = request.headers.get("X-Channel-Sign-In-Recovered");
              claims.push(recovered);
              const status = options.claimStatus?.() ?? 200;
              if (status !== 200) return new Response(null, { status });
              const hold = options.hold?.() ?? null;
              const admitted = recovered === "1" && (options.admit?.() ?? true);
              return Response.json(
                { reservation: null, pollWindowSeconds: 60 },
                {
                  headers: {
                    "X-Channel-Server-Time": new Date(f.now()).toISOString(),
                    "X-Channel-History": JSON.stringify({ ...work, expiresAt: f.now() + 90000 }),
                    ...(hold ? { "X-Channel-Inventory-Hold": hold } : {}),
                    ...(admitted ? { "X-Channel-Sign-In-Recovery": "admitted" } : {}),
                  },
                },
              );
            }
            if (request.url.endsWith("/ingest")) return Response.json({}, { status: 202 });
            if (request.url.includes("auth-detail"))
              return options.session() === 200
                ? Response.json({ seller: { sellerKey: "private marker" } })
                : new Response(null, { status: options.session() });
            return Response.json({ orders: [detail], totalOrders: 1 });
          },
        };
        return { f, ports };
      },
    };
  }
  it("keeps an undelivered recovery through a failed claim and a worker restart", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      let session = 401;
      let claimStatus = 200;
      const h = historyPolls({ session: () => session, claimStatus: () => claimStatus });
      const { f, ports } = await h.setup();
      const poll = (coordinator: ReturnType<typeof create>) => {
        f.setNow(f.now() + 60_000);
        return coordinator.coordinate({ ...f.input, reason: "work" });
      };
      let coordinator = create(ports);
      await poll(coordinator);
      session = 200;
      await poll(coordinator);
      claimStatus = 503;
      await poll(coordinator);
      // The worker restarts with the same browser storage before the recovery was delivered.
      coordinator = create(ports);
      claimStatus = 200;
      await poll(coordinator);
      await poll(coordinator);
      return h.claims;
    };
    expect(await run()).toEqual([null, null, "1", "1", null]);
    // Spent on any answer, the recovery is lost with the 503.
    const unconditional = mutatedStagedImport({
      coordinator: [['response.ok && response.headers.get("X-Channel-Sign-In-Recovery") === "admitted"', "true"]],
    });
    expect(await run(unconditional.createConnectorOperationCoordinator)).toEqual([null, null, "1", null, null]);
  });
  it("records a sign-in hold before the same claim's reads, so a signed-in read still recovers", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      let hold: string | null = "signIn:1";
      const h = historyPolls({ session: () => 200, hold: () => hold });
      const { f, ports } = await h.setup();
      const coordinator = create(ports);
      await coordinator.coordinate({ ...f.input, reason: "work" });
      hold = null;
      f.setNow(f.now() + 60_000);
      await coordinator.coordinate({ ...f.input, reason: "work" });
      return h.claims;
    };
    expect(await run()).toEqual([null, "1"]);
    const late = mutatedStagedImport({ coordinator: [["await sellerSignIn(input).held();", ""]] });
    expect(await run(late.createConnectorOperationCoordinator)).toEqual([null, null]);
  });
  it("keeps the recovery until the server acknowledges it admitted it, not on any 2xx", async () => {
    const run = async (create = createConnectorOperationCoordinator) => {
      let session = 401;
      let admit = false;
      const h = historyPolls({ session: () => session, admit: () => admit });
      const { f, ports } = await h.setup();
      const coordinator = create(ports);
      const poll = () => {
        f.setNow(f.now() + 60_000);
        return coordinator.coordinate({ ...f.input, reason: "work" });
      };
      await poll();
      session = 200;
      await poll();
      // A paused connection, or one inside the server's cooldown, answers 200 without admitting it.
      await poll();
      await poll();
      admit = true;
      await poll();
      await poll();
      return h.claims;
    };
    expect(await run()).toEqual([null, null, "1", "1", "1", null]);
    const anyOk = mutatedStagedImport({
      coordinator: [['response.headers.get("X-Channel-Sign-In-Recovery") === "admitted"', "true"]],
    });
    expect(await run(anyOk.createConnectorOperationCoordinator)).toEqual([null, null, "1", null, null, null]);
  });
  it("still sends the work claim when the sign-in storage is blocked", async () => {
    const h = historyPolls({ session: () => 200 });
    const { f, ports } = await h.setup();
    // A holder that never yields, with a deletion queued behind it: every later open of this database waits.
    const holder = await new Promise<IDBDatabase>((resolve) => {
      const open = ports.indexedDB.open("connector-seller-sign-in", 1);
      open.onsuccess = () => resolve(open.result);
    });
    const deleted = new Promise<void>((resolve) => {
      ports.indexedDB.deleteDatabase("connector-seller-sign-in").onsuccess = () => resolve();
    });
    const result = await Promise.race([
      createConnectorOperationCoordinator(ports).coordinate({ ...f.input, reason: "work" }),
      new Promise((resolve) => setTimeout(resolve, 8_000, "hung")),
    ]);
    expect(result).toMatchObject({ outcome: "ok" });
    expect(h.claims).toEqual([null]);
    holder.close();
    await deleted;
  }, 20_000);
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
    expect(await observe(readHistory, otherSeller, seller)).toEqual([]);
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
    expect(await observe(early, otherSeller, seller)).toEqual([true]);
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
