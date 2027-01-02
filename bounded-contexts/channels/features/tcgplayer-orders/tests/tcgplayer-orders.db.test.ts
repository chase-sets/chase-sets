import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import { createConnectorOAuthService } from "@chase-sets/auth/server";
import { CHANNEL_CONNECTOR_SCOPE_FAMILY, type ResolvedActor } from "@chase-sets/auth-context";
import { bootstrapContextDatabase, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "@chase-sets/inventory";
import {
  readSoldStockCosts,
  type CancelExternalChannelSale,
  type RecordExternalChannelSale,
  type SlabCorrectionPorts,
} from "@chase-sets/inventory/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as channelsModule } from "../../../index";
import { Hono } from "hono";
import { buildChannelsApi, type ChannelsApiEnv } from "../../../api";
import { historyHeader } from "../domain/history-file";
import { createTcgplayerOrderRuntime } from "../api/runtime";
import { claimHistory, recordHistory, settleHistory } from "../read-model/history";
import { readAutomaticSalesStatus, setSaleAbsorption } from "../read-model/absorption";
import { answerOrderToCheck } from "../read-model/orders-to-check";
import { readRaiseHold } from "../read-model/raise-hold";
import { salesReadBeforeChanges } from "../read-model/sales-before-changes";
import { tcgplayerSellerPortalUrl } from "../../outbound-sync/domain/staged-hold";
import type { HistoricalOrder, OrderShipping } from "../domain/history";
import { historySummary } from "../read-model/history-summary";
import { createSaleEarnings } from "../../sale-earnings/api/runtime";
import {
  composeTcgplayerOrderInbound,
  historyAbsorptionPullId,
  type TcgplayerOrderObservation,
  type TcgplayerOrderRecord,
} from "../domain/contracts";
import { admitConnectorInbound, createConnectorInboundReader } from "../../connector-feed/read-model/inbound";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { resolveTcgplayerOrderSaleTarget } from "../../reconciliation/read-model/sale-target";
import { readConnectionAttention } from "../../connection-attention/read-model/query";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import type { ChannelSaleHolds } from "../../reconciliation/domain/contracts";
import { readRecordedTcgplayerSaleFacts } from "../read-model/recorded-facts";
import { listHeldChannelPickOrders } from "../../order-fulfillment-observations/read-model/pick-sales";
import {
  createChannelsWorkerChannelSaleHolds,
  createChannelsWorkerExternalChannelSaleCanceller,
  createChannelsWorkerExternalChannelSaleRecorder,
} from "../../../support/runtime-support/worker-jobs";
import { createChannelReconciliationRuntime } from "../../reconciliation/api/runtime";
import { CHANNEL_RECONCILIATION_POLICY_FALLBACK } from "../../reconciliation/domain/policy";
import { channelHealthPolicy } from "../../connection-health/domain/policy";
import type { ChannelSaleLineV1 } from "../../publication-port/domain/contracts";
import { tcgplayerOrdersSchemaMigrations } from "../read-model/schema";
import {
  composeChannelOrderFulfillmentInbound,
  type ChannelOrderFulfillmentObservation,
} from "../../order-fulfillment-observations/domain/contracts";
import { fulfillmentFixture } from "../../order-fulfillment-observations/tests/fixtures";
import { buildFulfillmentItemProjection } from "../../order-fulfillment-observations/read-model/item-projection";
import { createFulfillmentObservationRuntime } from "../../order-fulfillment-observations/api/runtime";
import { buildFulfillmentObservationReactions } from "../../order-fulfillment-observations/integrations/reactions";
import { createChannelActionAttentionSourceFromReadModel } from "../../connection-attention/read-model/attention-source";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import { createConnectorTransportRoutes } from "../../connector-feed/api/transport-routes";
import { createSellerConnectorRoutes } from "../../connector-feed/api/routes";
import type { ChannelSkuReadPort } from "../../connector-feed/domain/sku-reads";
import { canarySalePullId } from "../../outbound-sync/domain/ready-to-ship-canary";

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Channels DB tests in CI.");
const describeDb = baseUrl ? describe : describe.skip;
let pools: Readonly<Record<"channels" | "inventory" | "auth", PgTransactionalPool>>;
const context: EventStoreContext = {
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_orders_test" as never, forAccountId: "account-1" as never },
};
const order: TcgplayerOrderObservation = {
  version: 1,
  kind: "order",
  pullId: "synthetic-pull",
  orderNumber: "synthetic-order",
  soldAt: "2026-09-12T16:56:27.225Z",
  cancelled: false,
  lines: [{ productId: "202", skuId: "101", quantity: 2, unitPriceAmount: "10.00" }],
};

describeDb("TCGplayer connector sale interpretation", () => {
  let snapshots: MultiContextTestSnapshots<"channels" | "inventory" | "auth"> | undefined;
  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(baseUrl!, "tcgplayer_orders_7030", {
      channels: (pool) => bootstrapContextDatabase(channelsModule, pool),
      inventory: (pool) => bootstrapContextDatabase(inventoryModule, pool),
      auth: async () => {},
    });
  });
  beforeEach(async () => {
    pools = await snapshots!.restore();
    await seed();
  });
  afterAll(async () => snapshots?.close());
  it("ends a pass with visible gaps for unreadable pages, malformed details and exhausted retries", async () => {
    const scope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
    const db = pools.channels;
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);
    const claim = (seconds: number) => withPgTransaction(db, (tx) => claimHistory(tx, scope, "granted", at(seconds)));
    const finish = async (seconds: number, result: Parameters<typeof settleHistory>[3]) => {
      const work = (await claim(seconds))!;
      await withPgTransaction(db, (tx) => settleHistory(tx, scope, work.lease, result, at(seconds + 12)));
      return work;
    };
    const scan = async () => (await db.query("SELECT status FROM channel_order_history_scans")).rows[0];
    await db.query(
      "INSERT INTO channel_order_history_members(connection_id,order_number,scan_id) VALUES($1,'PRIOR',$2)",
      [scope.connectionId, crypto.randomUUID()],
    );
    const prior = async () =>
      (await db.query("SELECT order_number FROM channel_order_history_members WHERE order_number='PRIOR'")).rows;
    expect(await finish(0, { kind: "unreadable" })).toMatchObject({ offset: 0 });
    expect(await finish(23, { kind: "unreadable" })).toMatchObject({ offset: 20 });
    expect(await scan()).toEqual({ status: "gaps" });
    expect(await prior()).toHaveLength(1);
    await finish(3700, { kind: "page", seller: "a".repeat(64), references: ["A", "B"], total: 2 });
    expect(await finish(3723, { kind: "unreadable" })).toMatchObject({ orderNumber: "A" });
    for (const at of [3746, 4060, 4374])
      expect(await finish(at, { kind: "unavailable" })).toMatchObject({ orderNumber: "B" });
    expect(await scan()).toEqual({ status: "gaps" });
    expect(await prior()).toHaveLength(0);
    expect(await claim(8000)).toMatchObject({ offset: 0, orderNumber: null });
  });
  it("admits the seller file through the real Channels route and replays only its original receipt", async () => {
    const { services } = await pairedConnector();
    const app = new Hono<ChannelsApiEnv>();
    const actor = {
      accountId: "account-1",
      permissions: ["channels.view", "orders.view", "listings.view", "orders.manage"],
    };
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/api/channels", buildChannelsApi(services));
    const attempt = crypto.randomUUID();
    const body =
      historyHeader + ",Currency,Refund Amount USD\nFILE-1,2026-09-10T10:00:00Z,Completed - Paid,200,3,4.01,USD,0.25";
    const post = (csv = body, key: string = attempt) =>
      app.request("/api/channels/order-history", {
        method: "POST",
        body: csv,
        headers: { "Content-Type": "text/csv", "Idempotency-Key": key },
      });
    expect((await post()).status).toBe(403);
    actor.permissions.push("channels.manage");
    expect((await post(body + "\ninvalid")).status).toBe(400);
    for (let i = 0; i < 2; i++) expect(await (await post()).json()).toEqual({ inserted: 1, unchanged: 0 });
    expect((await post(body.replace("4.01", "3.01"))).status).toBe(409);
    expect(await (await post(body, crypto.randomUUID())).json()).toEqual({ inserted: 0, unchanged: 1 });
    expect(await (await app.request("/api/channels/order-history")).json()).toMatchObject({
      count: 1,
      items: [{ source: "file", itemTotal: "4.01", refund: "0.25" }],
    });
    expect(await historySummary(pools.channels, actor.accountId, 100)).toMatchObject({ count: 1, items: [] });
    expect(await sales()).toHaveLength(0);
  });
  it("freezes unique references across overlapping pages and age-outs, and rechecks only changed summaries", async () => {
    const scope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
    const db = pools.channels;
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);
    const claim = (seconds: number) => withPgTransaction(db, (tx) => claimHistory(tx, scope, "granted", at(seconds)));
    const seller = "a".repeat(64);
    const page = async (seconds: number, references: string[], total: number, offset: number, changed = "") => {
      const work = (await claim(seconds))!;
      expect(work).toMatchObject({ orderNumber: null, offset });
      await withPgTransaction(db, (tx) =>
        settleHistory(
          tx,
          scope,
          work.lease,
          {
            kind: "page",
            seller,
            references,
            total,
            signatures: references.map((ref) => (ref === changed ? "b" : "a").repeat(64)),
          },
          at(seconds + 12),
        ),
      );
    };
    await page(0, ["A", "B", "C"], 4, 0);
    // A has aged out; the second page overlaps C and the denominator falls.
    await page(23, ["C", "D"], 3, 2);
    expect((await db.query("SELECT checked,total FROM channel_order_history_scans")).rows).toEqual([
      { checked: 0, total: 4 },
    ]);
    for (const [index, orderNumber] of ["A", "B", "C", "D"].entries()) {
      const seconds = 46 + index * 23;
      const work = (await claim(seconds))!;
      expect(work.orderNumber).toBe(orderNumber);
      await withPgTransaction(db, (tx) =>
        settleHistory(
          tx,
          scope,
          work.lease,
          {
            kind: "detail",
            seller,
            order: {
              orderNumber,
              soldAt: order.soldAt,
              status: "completed",
              lines: order.lines,
              gross: 2000,
              fees: null,
              shipping: null,
              refund: 0,
            },
          },
          at(seconds + 12),
        ),
      );
    }
    expect(await claim(429)).toBeNull();
    await page(3800, ["D", "C", "B", "E"], 4, 0, "D");
    expect((await db.query("SELECT checked,total FROM channel_order_history_scans")).rows).toEqual([
      { checked: 2, total: 4 },
    ]);
    expect((await claim(3823))?.orderNumber).toBe("D");
    expect((await historySummary(db, scope.accountId, 0)).count).toBe(4);
  });
  describe("orders waiting to ship", () => {
    const scope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
    const seller = "a".repeat(64);
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);
    const claim = (seconds: number, newOrders = true, shipping = false) =>
      withPgTransaction(pools.channels, (tx) =>
        claimHistory(tx, scope, "granted", at(seconds), { newOrders, shipping }),
      );
    const page = (references: string[], total = references.length, signature = "a") =>
      ({ kind: "page", seller, references, total, signatures: references.map(() => signature.repeat(64)) }) as const;
    const answer = async (seconds: number, result?: Parameters<typeof settleHistory>[3], shipping = false) => {
      const work = (await claim(seconds, true, shipping))!;
      expect(work, `a read at ${seconds}`).not.toBeNull();
      const read =
        work.orderNumber === null
          ? `${work.newOrders ? "new" : "all"}@${work.offset}`
          : `${work.orderNumber}${work.shipping ? " with address" : ""}`;
      await withPgTransaction(pools.channels, (tx) =>
        settleHistory(
          tx,
          scope,
          work.lease,
          result ?? { kind: "detail", seller, order: soldOrder(work.orderNumber!, at(0)) },
          at(seconds + 2),
        ),
      );
      return read;
    };
    const scan = async () =>
      (await pools.channels.query("SELECT status,checked,total FROM channel_order_history_scans")).rows[0];

    it("reads them before the rest of a long first import, including while it is still listing", async () => {
      expect(await answer(0, page(["A", "B", "C"], 4))).toBe("all@0");
      expect(await answer(3, page(["NEW", "B"]))).toBe("new@0");
      expect(await answer(6)).toBe("B");
      expect(await answer(9)).toBe("NEW");
      expect(await scan()).toMatchObject({ status: "importing", total: null });
      expect(await answer(12, page(["C", "D"], 4))).toBe("all@2");
      // Five orders in one roster: the two new ones stay read.
      expect(await scan()).toEqual({ status: "importing", checked: 2, total: 5 });
      expect(await answer(15)).toBe("A");
      // A sale during the import is next, five minutes after the last list, not after the import.
      expect(await answer(303, page(["NEW", "LATER"]))).toBe("new@0");
      expect(await answer(306)).toBe("LATER");
      expect(await answer(309)).toBe("C");
      expect(await answer(312)).toBe("D");
      expect(await scan()).toEqual({ status: "sampled", checked: 6, total: null });
    });
    it("finds a new order between passes without moving the next pass or reading an unchanged order again", async () => {
      await answer(0, page(["A"]));
      await answer(3, page(["A"]));
      expect(await answer(6)).toBe("A");
      expect(await scan()).toMatchObject({ status: "sampled" });
      expect(await claim(9)).toBeNull();
      // An older connector never asks for new orders and waits for the next pass, as before.
      expect(await claim(304, false)).toBeNull();
      expect(await answer(304, page(["A"]))).toBe("new@0");
      expect(await claim(310)).toBeNull();
      expect(await answer(605, page(["A", "NEW"]))).toBe("new@0");
      expect(await scan()).toMatchObject({ status: "sampled", total: null });
      expect(await answer(608)).toBe("NEW");
      expect(await scan()).toEqual({ status: "sampled", checked: 2, total: null });
      // A changed summary, such as an address release or a cancellation, is read again.
      expect(await answer(906, page(["A"], 1, "b"))).toBe("new@0");
      expect(await answer(909)).toBe("A");
      expect(await claim(3600, false)).toBeNull();
      expect(await claim(3609, false)).toMatchObject({ offset: 0, orderNumber: null });
    });
    it("continues over several pages and starts again from the first at the next list", async () => {
      await answer(0, page(["A"]));
      expect(await answer(3, page(["N1", "N2", "N3"], 4))).toBe("new@0");
      expect(await answer(6, page(["N3", "N4"], 4))).toBe("new@2");
      for (const [index, next] of ["N1", "N2", "N3", "N4", "A"].entries())
        expect(await answer(9 + index * 3)).toBe(next);
      expect(await answer(320, page([]))).toBe("new@0");
      expect(await scan()).toMatchObject({ status: "sampled" });
    });
    it("keeps the pass going when the list fails, and waits out a sign-in and a lost answer", async () => {
      await answer(0, page(["A", "B"]));
      expect(await answer(3, { kind: "unreadable" })).toBe("new@0");
      expect(await answer(20)).toBe("A");
      expect(await answer(23)).toBe("B");
      expect(await scan()).toMatchObject({ status: "sampled" });
      expect(await answer(310, { kind: "sign-in" })).toBe("new@0");
      expect(await scan()).toMatchObject({ status: "sign-in" });
      expect(await claim(609)).toBeNull();
      expect(await answer(613, page(["A"]))).toBe("new@0");
      expect(await scan()).toMatchObject({ status: "sampled" });
      // The browser closed during this read. The next pass still waits for its own time.
      expect(await claim(920)).toMatchObject({ newOrders: true });
      expect(await claim(1100)).toBeNull();
      expect(await answer(1221, page(["A", "NEW"]))).toBe("new@0");
      expect(await answer(1224)).toBe("NEW");
    });
    it("reads a waiting order once more when an earlier connector could not say how it ships", async () => {
      await enableAutomaticSales(at(0));
      await answer(0, page(["A"]));
      await answer(3, page(["A"]));
      expect(await answer(6)).toBe("A");
      expect(await claim(9)).toBeNull();
      expect(await answer(304, page(["A"]), true)).toBe("new@0");
      expect(await answer(307, undefined, true)).toBe("A with address");
      expect(await answer(605, page(["A"]), true)).toBe("new@0");
      expect(await claim(608, true, true)).toBeNull();
    });
    it("starts reading again as soon as a withdrawn permission is granted", async () => {
      await answer(0, page([]));
      expect(await scan()).toMatchObject({ status: "sampled" });
      await withPgTransaction(pools.channels, (tx) => claimHistory(tx, scope, "required", at(60)));
      expect(await scan()).toMatchObject({ status: "permission" });
      expect(await claim(63, false)).toMatchObject({ offset: 0, orderNumber: null });
      expect(await scan()).toMatchObject({ status: "importing" });
    });
  });
  describe("sold orders that left TCGplayer's list", () => {
    const day = 86_400;
    const at = historyClock(200 * day * 1000);
    const listed = "a".repeat(64);
    const members = async () =>
      (
        await pools.channels.query<{ order_number: string }>(
          "SELECT order_number FROM channel_order_history_members ORDER BY order_number",
        )
      ).rows.map((row) => row.order_number);
    /** One pass that lists `references` and answers every detail it asks for. */
    const pass = async (
      start: number,
      references: readonly string[],
      details: Readonly<Record<string, HistoricalOrder | "missing" | "unavailable">> = {},
    ) => {
      const claim = (seconds: number) =>
        withPgTransaction(pools.channels, (tx) => claimHistory(tx, historyScope, "granted", at(seconds)));
      const settle = (lease: string, result: Parameters<typeof settleHistory>[3], seconds: number) =>
        withPgTransaction(pools.channels, (tx) => settleHistory(tx, historyScope, lease, result, at(seconds)));
      const page = (await claim(start))!;
      expect(page).toMatchObject({ orderNumber: null, offset: 0 });
      await settle(
        page.lease,
        {
          kind: "page",
          seller: historySeller,
          references: [...references],
          total: references.length,
          signatures: references.map(() => listed),
        },
        start + 2,
      );
      const read: string[] = [];
      let seconds = start + 3;
      for (let work = await claim(seconds); work?.orderNumber; work = await claim(seconds)) {
        const answer = details[work.orderNumber];
        read.push(work.orderNumber);
        await settle(
          work.lease,
          answer === "missing" || answer === "unavailable"
            ? { kind: answer }
            : { kind: "detail", seller: historySeller, order: answer! },
          seconds + 2,
        );
        seconds += answer === "unavailable" ? 303 : 3;
      }
      return read;
    };
    const sell = async (...orders: HistoricalOrder[]) => {
      await enableAutomaticSales(at(0));
      await pass(
        10,
        orders.map((sold) => sold.orderNumber),
        Object.fromEntries(orders.map((sold) => [sold.orderNumber, sold])),
      );
      await runtime().interpretConnection("connection-1");
    };

    it("asks for each once a day until it is delivered, completed or cancelled, and tells the seller", async () => {
      const [gone, done] = [soldOrder("GONE", at(5), { status: "shipped" }), soldOrder("DONE", at(6))];
      await sell(gone, done);
      const before = (await openOrderAttention()).length;
      const left = 95 * day;
      expect(await pass(left, [], { GONE: gone, DONE: { ...done, status: "delivered" } })).toEqual(["DONE", "GONE"]);
      expect(await pass(left + 7_200, [])).toEqual([]);
      expect(await members()).toEqual(["GONE"]);
      expect(await openOrderAttention()).toHaveLength(before);

      expect(await pass(left + day + 7_200, [], { GONE: { ...gone, status: "cancelled" } })).toEqual(["GONE"]);
      await runtime().interpretConnection("connection-1");
      expect(await openOrderAttention()).toContainEqual({
        order_reference: "GONE",
        reason: "tcgplayer-order-cancelled",
      });
      expect(await pass(left + 3 * day, [])).toEqual([]);
      expect(await members()).toEqual([]);
    });
    it("follows only orders whose sale is recorded here, for a month after the list ends", async () => {
      const before = soldOrder("BEFORE", at(-day));
      await pass(0, ["BEFORE"], { BEFORE: before });
      await enableAutomaticSales(at(3_700));
      const sold = soldOrder("SOLD", at(3_705), { status: "other" });
      await pass(7_300, ["BEFORE", "SOLD"], { BEFORE: before, SOLD: sold });
      expect(await pass(95 * day, [], { SOLD: sold })).toEqual(["SOLD"]);
      expect(await members()).toEqual(["SOLD"]);
      expect(await pass(119 * day, [], { SOLD: sold })).toEqual(["SOLD"]);
      expect(await pass(121 * day, [])).toEqual([]);
      expect(await members()).toEqual([]);
    });
    it("keeps an order a pass missed or could not read, and waits a day before it asks again", async () => {
      const sold = soldOrder("SOLD", at(5));
      await sell(sold);
      // The list moved while it was read. The order is listed again later, with nothing new to read.
      expect(await pass(2 * day, [], { SOLD: sold })).toEqual(["SOLD"]);
      expect(await pass(2 * day + 3_700, ["SOLD"])).toEqual([]);
      expect(await pass(95 * day, [], { SOLD: "unavailable" })).toEqual(["SOLD", "SOLD", "SOLD"]);
      expect(await pass(95 * day + 7_200, [])).toEqual([]);
      expect(await pass(96 * day + 7_200, [], { SOLD: "missing" })).toEqual(["SOLD"]);
      expect(await pass(98 * day, [], { SOLD: { ...sold, status: "completed" } })).toEqual(["SOLD"]);
      expect(await pass(99 * day, [])).toEqual([]);
      expect(await members()).toEqual([]);
    });
    it("asks for at most 25 in one pass, those waiting longest first", async () => {
      const orders = Array.from({ length: 30 }, (_, index) =>
        soldOrder(`S${String(index).padStart(2, "0")}`, at(5 + index), { status: "shipped" }),
      );
      const names = orders.map((sold) => sold.orderNumber);
      const details = Object.fromEntries(orders.map((sold) => [sold.orderNumber, sold]));
      await sell(...orders);
      const left = 95 * day;
      expect(await pass(left, [], details)).toEqual(names.slice(0, 25));
      expect(await pass(left + 7_200, [], details)).toEqual(names.slice(25));
      expect(await pass(left + 14_400, [], details)).toEqual([]);
      expect(await members()).toEqual(names);
    });
  });
  it("does not let an unreadable detail strand later orders or count toward observed coverage", async () => {
    const scope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
    const db = pools.channels;
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);
    const claim = (seconds: number) => withPgTransaction(db, (tx) => claimHistory(tx, scope, "granted", at(seconds)));
    const page = await claim(0);
    await withPgTransaction(db, (tx) =>
      settleHistory(
        tx,
        scope,
        page!.lease,
        { kind: "page", seller: "b".repeat(64), references: ["A", "B"], total: 2 },
        at(12),
      ),
    );
    const first = await claim(23);
    expect(first?.orderNumber).toBe("A");
    await withPgTransaction(db, (tx) => settleHistory(tx, scope, first!.lease, { kind: "unavailable" }, at(35)));
    expect(await claim(46)).toBeNull();
    const second = await claim(336);
    expect(second?.orderNumber).toBe("B");
    await withPgTransaction(db, (tx) => settleHistory(tx, scope, second!.lease, { kind: "missing" }, at(350)));
    const retry = await claim(361);
    expect(retry?.orderNumber).toBe("A");
    await withPgTransaction(db, (tx) => settleHistory(tx, scope, retry!.lease, { kind: "missing" }, at(372)));
    expect((await db.query("SELECT status,checked FROM channel_order_history_scans")).rows).toEqual([
      { status: "gaps", checked: 0 },
    ]);
    expect(await claim(3973)).toMatchObject({ offset: 0, orderNumber: null });
  });
  it("fences rolling history and immutable revisions, never creates a sale, and yields to late live intake", async () => {
    const scope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
    const seller = "a".repeat(64);
    const db = pools.channels;
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);
    const claim = (seconds: number) => withPgTransaction(db, (tx) => claimHistory(tx, scope, "granted", at(seconds)));
    const snapshot = await effects();
    const page = await claim(0);
    expect(page?.orderNumber).toBeNull();
    expect(await claim(1)).toBeNull();
    await withPgTransaction(db, (tx) =>
      settleHistory(
        tx,
        scope,
        page!.lease,
        { kind: "page", seller, references: [order.orderNumber], total: 1 },
        at(12),
      ),
    );
    // An answered read reopens the window at once; the connector's own budget paces TCGplayer.
    const work = await claim(12);
    expect(work?.orderNumber).toBe(order.orderNumber);
    expect(await claim(13)).toBeNull();
    const history = {
      orderNumber: order.orderNumber,
      soldAt: order.soldAt,
      status: "delivered" as const,
      lines: [...order.lines, ...order.lines],
      gross: 4000,
      shipping: 0,
      fees: 450,
      refund: 125,
    };
    const deliver = () =>
      withPgTransaction(db, (tx) =>
        settleHistory(tx, scope, work!.lease, { kind: "detail", seller, order: history }, at(35)),
      );
    await deliver();
    await expect(deliver()).rejects.toThrow("conflict");
    expect(await recordHistory(db, scope.accountId, history, at(40), crypto.randomUUID())).toBe(0);
    expect(
      await recordHistory(
        db,
        scope.accountId,
        { ...history, status: "cancelled", refund: 4000 },
        at(45),
        crypto.randomUUID(),
      ),
    ).toBe(1);
    expect(await recordHistory(db, scope.accountId, history, at(46), null)).toBe(0);
    expect((await db.query("SELECT revision FROM channel_order_history_revisions ORDER BY revision")).rows).toEqual([
      { revision: 1 },
      { revision: 2 },
    ]);
    expect(await historySummary(db, scope.accountId, 0)).toMatchObject({
      count: 1,
      items: [{ quantity: 4, refund: "40.00", status: "cancelled" }],
    });
    expect((await historySummary(db, "another-account", 0)).count).toBe(0);
    expect(await effects()).toEqual(snapshot);
    expect(await sales()).toHaveLength(0);
    await admit(order);
    await runtime().interpretConnection(scope.connectionId);
    expect(await sales()).toHaveLength(1);
    expect((await historySummary(db, scope.accountId, 0)).count).toBe(0);
    await recordHistory(db, scope.accountId, history, at(60), crypto.randomUUID());
    expect((await historySummary(db, scope.accountId, 0)).count).toBe(0);
    expect(await sales()).toHaveLength(1);
  });
  it("history-absorption: a never-enabled connection stays history only, then records each sale from the cutoff exactly once", async () => {
    const at = historyClock(4 * 3_600_000);
    const early = soldOrder("EARLY", at(-60));
    // Never enabled: details are history only, as before automatic sales existed.
    let { end } = await readHistory(at, 0, [early, soldOrder("FIRST", at(30))]);
    expect(await historyObservations()).toEqual([]);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(0);
    expect(await enableAutomaticSales(at(600))).toEqual({
      kind: "state",
      state: { enabled: true, absorbFrom: at(600).toISOString(), snapshotCapturedAt: null, revision: 1 },
    });
    // Sold exactly at the cutoff is absorbed; everything sold before it stays history only.
    const sold = soldOrder("SOLD", at(600));
    ({ end } = await readHistory(at, end + 3601, [early, soldOrder("FIRST", at(30)), sold]));
    expect(await historyObservations()).toEqual([{ order_reference: "SOLD", sequence: 0, state: "pending" }]);
    await runtime().interpretConnection("connection-1");
    expect((await sales()).map((sale) => sale.payload)).toMatchObject([
      { requestedQuantity: 2, soldAt: at(600).toISOString() },
    ]);
    expect(await historyObservations()).toEqual([{ order_reference: "SOLD", sequence: 0, state: "completed" }]);
    expect(await openOrderAttention()).toEqual([]);
    // The history class has no pull summary and is never reconciled as a pull.
    expect(await pulls()).toEqual([]);
    expect((await pools.channels.query("SELECT 1 FROM channel_order_history")).rows).toHaveLength(3);
    const before = await effects();
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
    // An identical re-read, even with a later lifecycle status and fees, writes nothing.
    await readHistory(at, end + 3601, [early, { ...sold, status: "shipped", fees: 250 }]);
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
    expect(await sales()).toHaveLength(1);
  });
  it("history-absorption: orders inside the snapshot capture interval raise attention and never record a sale", async () => {
    const at = historyClock(2 * 3_600_000);
    await seedLiveSnapshot(1, at(-1800), "connector-captured");
    // An ingestion clock is not capture evidence, even on the newest generation.
    await seedLiveSnapshot(2, at(-10), "ingest");
    // Before automatic sales are on, the connector reads three details as history only.
    const earlier = [
      soldOrder("BEFORE", at(-1800 - 361)),
      soldOrder("EDGE", at(-1800 - 360)),
      soldOrder("INSIDE", at(-700)),
    ];
    const unchanged = "c".repeat(64);
    const first = await readHistory(at, -600, earlier, unchanged);
    expect(first.read).toEqual(["BEFORE", "EDGE", "INSIDE"]);
    expect(await historyObservations()).toEqual([]);
    expect(await enableAutomaticSales(at(0))).toMatchObject({
      state: { absorbFrom: at(0).toISOString(), snapshotCapturedAt: at(-1800).toISOString() },
    });
    // Turning sales on sends the details already read from the interval on through one more read,
    // although their summaries did not change. The order before the interval is not read again.
    const second = await readHistory(at, first.end + 3601, [...earlier, soldOrder("AFTER", at(0))], unchanged);
    expect(second.read).toEqual(["AFTER", "EDGE", "INSIDE"]);
    expect((await historyObservations()).map((row) => row.order_reference)).toEqual(["AFTER", "EDGE", "INSIDE"]);
    await runtime().interpretConnection("connection-1");
    expect((await sales()).map((sale) => sale.payload.soldAt)).toEqual([at(0).toISOString()]);
    expect(await openOrderAttention()).toEqual([
      { order_reference: "EDGE", reason: "tcgplayer-order-in-snapshot-interval" },
      { order_reference: "INSIDE", reason: "tcgplayer-order-in-snapshot-interval" },
    ]);
    expect(
      (await readConnectionAttention(pools.channels, { accountId: "account-1" }))[0]?.orders?.items.map((item) => [
        item.externalOrderReference,
        item.reason,
      ]),
    ).toEqual([
      ["EDGE", "tcgplayer-order-in-snapshot-interval"],
      ["INSIDE", "tcgplayer-order-in-snapshot-interval"],
    ]);
    expect((await historyObservations()).every((row) => row.state === "completed")).toBe(true);
    const before = await effects();
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
    // Turning sales off and on again moves the cutoff later; the interval orders still never sell.
    await withPgTransaction(pools.channels, (tx) =>
      setSaleAbsorption(tx, { accountId: "account-1", connectionId: "connection-1", enabled: false }, at(4000)),
    );
    await enableAutomaticSales(at(4100));
    const third = await readHistory(at, second.end + 3601, [...earlier, soldOrder("AFTER", at(0))], unchanged);
    expect(third.read).toEqual(["AFTER", "EDGE", "INSIDE"]);
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
    expect(await sales()).toHaveLength(1);
  });
  it("history-absorption: a first-seen cancelled order records nothing; cancelled after its sale raises attention without restock", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    const gone = soldOrder("GONE", at(5), { status: "cancelled", refund: 2000 });
    const kept = soldOrder("KEPT", at(5));
    const { end } = await readHistory(at, 10, [gone, kept]);
    expect(await historyObservations()).toEqual([{ order_reference: "KEPT", sequence: 0, state: "pending" }]);
    // An admitted pull record that is already cancelled consumes no stock either.
    await admit({ ...order, orderNumber: "PULL-GONE", soldAt: at(5).toISOString(), cancelled: true });
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    expect(await openOrderAttention()).toEqual([]);
    const inventory = await inventoryEvents();
    await readHistory(at, end + 3601, [gone, { ...kept, status: "cancelled", refund: 2000 }]);
    expect(await historyObservations()).toEqual([
      { order_reference: "KEPT", sequence: 0, state: "completed" },
      { order_reference: "KEPT", sequence: 1, state: "pending" },
    ]);
    await runtime().interpretConnection("connection-1");
    expect(await openOrderAttention()).toEqual([{ order_reference: "KEPT", reason: "tcgplayer-order-cancelled" }]);
    // The sale stays and stock is not put back: the seller decides what to do with it. Only its Listing hears of it.
    expect((await inventoryEvents()).slice(0, -1)).toEqual(inventory);
    expect(await cancellations()).toEqual(["listing-101"]);
    expect((await historyObservations()).every((row) => row.state === "completed")).toBe(true);
    const before = await effects();
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
  });
  it("history-absorption: a changed re-read keeps the first sale behind a gap with attention; repeated SKU rows are one summed sale", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    const [line] = order.lines;
    const split = soldOrder("CHANGED", at(5), { lines: [{ ...line!, quantity: 1 }, line!] });
    let { end } = await readHistory(at, 10, [split]);
    await runtime().interpretConnection("connection-1");
    expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([3]);
    ({ end } = await readHistory(at, end + 3601, [{ ...split, lines: [{ ...line!, quantity: 4 }] }]));
    await runtime().interpretConnection("connection-1");
    expect(await historyObservations()).toEqual([
      { order_reference: "CHANGED", sequence: 0, state: "completed" },
      { order_reference: "CHANGED", sequence: 1, state: "gap" },
    ]);
    expect(await openOrderAttention()).toEqual([
      { order_reference: "CHANGED", reason: "tcgplayer-order-recording-refused" },
    ]);
    expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([3]);
    const attention = (await effects())[0]!.attention;
    await runtime().interpretConnection("connection-1");
    expect((await effects())[0]!.attention).toEqual(attention);
    // The order reads as first recorded again, now as one row: a third read that settles the gap.
    await readHistory(at, end + 3601, [{ ...split, lines: [{ ...line!, quantity: 3 }] }]);
    await runtime().interpretConnection("connection-1");
    expect((await historyObservations()).map((row) => [row.sequence, row.state])).toEqual([
      [0, "completed"],
      [1, "completed"],
      [2, "completed"],
    ]);
    expect(await openOrderAttention()).toEqual([]);
    expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([3]);
  });
  it("history-absorption: a re-read that adds a line, replaces a SKU or replaces a product records no new sale and raises one attention", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    // SKU 102 is linked, so every changed line below could be recorded if the re-read were trusted.
    await link("102", "Lightly Played");
    const [line] = order.lines;
    const { end } = await readHistory(
      at,
      10,
      ["ADDED", "PRODUCT", "SKU"].map((orderNumber) => soldOrder(orderNumber, at(5))),
    );
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(3);
    const lines = (await effects())[0]!.lines;
    expect(lines).toHaveLength(3);
    const inventory = await inventoryEvents();
    await readHistory(at, end + 3601, [
      soldOrder("ADDED", at(5), { lines: [line!, { ...line!, skuId: "102" }] }),
      soldOrder("PRODUCT", at(5), { lines: [{ ...line!, productId: "203" }] }),
      soldOrder("SKU", at(5), { lines: [{ ...line!, skuId: "102" }] }),
    ]);
    const refused = ["ADDED", "PRODUCT", "SKU"].map((order_reference) => ({
      order_reference,
      reason: "tcgplayer-order-recording-refused",
    }));
    // The gaps are retried on every pass and still record nothing.
    for (let pass = 0; pass < 2; pass++) {
      await runtime().interpretConnection("connection-1");
      expect((await effects())[0]!.lines).toEqual(lines);
      expect(await inventoryEvents()).toEqual(inventory);
      expect(await openOrderAttention()).toEqual(refused);
      expect((await historyObservations()).map((row) => [row.order_reference, row.sequence, row.state])).toEqual(
        ["ADDED", "PRODUCT", "SKU"].flatMap((reference) => [
          [reference, 0, "completed"],
          [reference, 1, "gap"],
        ]),
      );
    }
    expect((await pools.channels.query("SELECT 1 FROM channel_order_attention")).rows).toHaveLength(3);
  });
  it.each(["before-record", "after-record"] as const)(
    "history-absorption: a read that stopped %s finishes its own line and a changed re-read records nothing on top of it",
    async (window) => {
      const at = historyClock(2 * 3_600_000);
      await enableAutomaticSales(at(0));
      await link("102", "Lightly Played");
      const record = recorder();
      let crashed = false;
      const crashing: RecordExternalChannelSale = async (command) => {
        if (window === "before-record" && !crashed) {
          crashed = true;
          throw new Error("synthetic-crash");
        }
        const result = await record(command);
        if (!crashed) {
          crashed = true;
          throw new Error("synthetic-crash");
        }
        return result;
      };
      const { end } = await readHistory(at, 10, [soldOrder("STOPPED", at(5))]);
      await expect(runtime(crashing).interpretConnection("connection-1")).rejects.toThrow("synthetic-crash");
      // Inventory may hold the sale already, but Channels has no line row or outcome for it yet.
      expect(await sales()).toHaveLength(window === "after-record" ? 1 : 0);
      expect((await effects())[0]!.lines).toBeNull();
      expect((await pools.channels.query("SELECT sale_started FROM channel_order_observations")).rows).toEqual([
        { sale_started: [JSON.stringify(["202", "101"])] },
      ]);
      // The order is read again with its SKU replaced before the stopped read is retried.
      await readHistory(at, end + 3601, [
        soldOrder("STOPPED", at(5), { lines: [{ ...order.lines[0]!, skuId: "102" }] }),
      ]);
      for (let pass = 0; pass < 2; pass++) {
        await runtime().interpretConnection("connection-1");
        expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([2]);
        expect((await effects())[0]!.lines).toHaveLength(1);
        expect(await historyObservations()).toEqual([
          { order_reference: "STOPPED", sequence: 0, state: "completed" },
          { order_reference: "STOPPED", sequence: 1, state: "gap" },
        ]);
        expect(await openOrderAttention()).toEqual([
          { order_reference: "STOPPED", reason: "tcgplayer-order-recording-refused" },
        ]);
      }
    },
  );
  it.each(["settlement-first", "switch-first"] as const)(
    "history-absorption: the automatic-sales switch and a detail settlement take the connection's cutoff lock, %s",
    async (winner) => {
      const at = historyClock(2 * 3_600_000);
      const db = pools.channels;
      await seedLiveSnapshot(1, at(-1800), "connector-captured");
      const inside = soldOrder("INSIDE", at(-700));
      const unchanged = "c".repeat(64);
      const claim = (seconds: number) =>
        withPgTransaction(db, (tx) => claimHistory(tx, historyScope, "granted", at(seconds)));
      const page = (await claim(-600))!;
      await withPgTransaction(db, (tx) =>
        settleHistory(
          tx,
          historyScope,
          page.lease,
          { kind: "page", seller: historySeller, references: ["INSIDE"], total: 1, signatures: [unchanged] },
          at(-588),
        ),
      );
      const detail = (await claim(-577))!;
      expect(detail.orderNumber).toBe("INSIDE");
      const settle = (tx: Parameters<typeof settleHistory>[0]) =>
        settleHistory(
          tx,
          historyScope,
          detail.lease,
          { kind: "detail", seller: historySeller, order: inside },
          at(-565),
        );
      const enable = (tx: Parameters<typeof setSaleAbsorption>[0]) =>
        setSaleAbsorption(tx, { accountId: "account-1", connectionId: "connection-1", enabled: true }, at(-560));
      const [lead, follow] = winner === "settlement-first" ? [settle, enable] : [enable, settle];
      let entered!: () => void;
      const working = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let commit!: () => void;
      const held = new Promise<void>((resolve) => {
        commit = resolve;
      });
      // The first transaction has done all its writes and stays open, uncommitted.
      const first = withPgTransaction(db, async (tx) => {
        await lead(tx);
        entered();
        await held;
      });
      let followed = false;
      let second: Promise<void> | null = null;
      try {
        await working;
        second = withPgTransaction(db, async (tx) => {
          await follow(tx);
        }).then(() => {
          followed = true;
        });
        let waiting = 0;
        for (let attempt = 0; attempt < 100 && waiting < 1; attempt++) {
          waiting = Number(
            (
              await db.query<{ count: string }>(`SELECT count(*)::text AS count FROM pg_locks
            WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)
            ).rows[0]!.count,
          );
          if (waiting < 1) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // The second transaction is waiting on the cutoff lock: it has read and written nothing.
        expect(waiting).toBe(1);
        expect(followed).toBe(false);
      } finally {
        commit();
        await first;
        await second;
      }
      const signatures = async () =>
        (await db.query("SELECT order_number,recorded_signature FROM channel_order_history_members")).rows;
      expect((await db.query("SELECT absorb_from FROM channel_order_absorption")).rows).toEqual([
        { absorb_from: at(-560) },
      ]);
      if (winner === "settlement-first") {
        // The detail was settled as history only, and the switch then saw it and asked for it again.
        expect(await historyObservations()).toEqual([]);
        expect(await signatures()).toEqual([{ order_number: "INSIDE", recorded_signature: null }]);
        expect((await readHistory(at, -565 + 3601, [inside], unchanged)).read).toEqual(["INSIDE"]);
      } else {
        // The settlement read the committed cutoff, so the detail needs no second read.
        expect(await signatures()).toEqual([{ order_number: "INSIDE", recorded_signature: unchanged }]);
        expect((await readHistory(at, -565 + 3601, [inside], unchanged)).read).toEqual([]);
      }
      expect(await historyObservations()).toEqual([{ order_reference: "INSIDE", sequence: 0, state: "pending" }]);
      await runtime().interpretConnection("connection-1");
      expect(await sales()).toHaveLength(0);
      expect(await openOrderAttention()).toEqual([
        { order_reference: "INSIDE", reason: "tcgplayer-order-in-snapshot-interval" },
      ]);
    },
  );
  it("history-absorption: an unmapped SKU waits as a gap with attention and records once after it is linked", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    const unmapped = soldOrder("UNMAPPED", at(5), { lines: [{ ...order.lines[0]!, skuId: "103" }] });
    const { end } = await readHistory(at, 10, [unmapped]);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(0);
    expect(await historyObservations()).toEqual([{ order_reference: "UNMAPPED", sequence: 0, state: "gap" }]);
    expect(await openOrderAttention()).toEqual([{ order_reference: "UNMAPPED", reason: "tcgplayer-order-unmapped" }]);
    await link("103", "Near Mint");
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    expect(await openOrderAttention()).toEqual([]);
    await readHistory(at, end + 3601, [unmapped]);
    await runtime().interpretConnection("connection-1");
    expect(await historyObservations()).toEqual([{ order_reference: "UNMAPPED", sequence: 0, state: "completed" }]);
    expect(await sales()).toHaveLength(1);
  });
  it("history-absorption: a scan restarted after a lost detail lease resumes the unread order and a rescan records nothing twice", async () => {
    const at = historyClock(2 * 3_600_000);
    const db = pools.channels;
    await enableAutomaticSales(at(0));
    const claim = (seconds: number) =>
      withPgTransaction(db, (tx) => claimHistory(tx, historyScope, "granted", at(seconds)));
    const settle = (lease: string, seconds: number, result: Parameters<typeof settleHistory>[3]) =>
      withPgTransaction(db, (tx) => settleHistory(tx, historyScope, lease, result, at(seconds)));
    const detail = (orderNumber: string) =>
      ({ kind: "detail", seller: historySeller, order: soldOrder(orderNumber, at(5)) }) as const;
    const page = (await claim(10))!;
    await settle(page.lease, 22, { kind: "page", seller: historySeller, references: ["A", "B"], total: 2 });
    const first = (await claim(33))!;
    expect(first.orderNumber).toBe("A");
    await settle(first.lease, 45, detail("A"));
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    // The connector takes B and never reports: its lease and the provider cooldown both run out.
    const lost = (await claim(56))!;
    expect(lost.orderNumber).toBe("B");
    expect(await claim(57)).toBeNull();
    await expect(settle(lost.lease, 150, detail("B"))).rejects.toThrow("conflict");
    expect((await historyObservations()).map((row) => row.order_reference)).toEqual(["A"]);
    const resumed = (await claim(207))!;
    expect(resumed).toMatchObject({ orderNumber: "B", scanId: lost.scanId });
    await settle(resumed.lease, 219, detail("B"));
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(2);
    const before = await effects();
    // The next scan lists both orders without signatures, so both details are read again.
    await readHistory(at, 219 + 3601, [soldOrder("A", at(5)), soldOrder("B", at(5))]);
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
    expect(await sales()).toHaveLength(2);
  });
  it("history-absorption: an admitted connector record cannot claim the history class", async () => {
    await enableAutomaticSales(new Date(Date.parse(order.soldAt) - 1000));
    await admit({ ...order, pullId: historyAbsorptionPullId });
    await runtime().interpretConnection("connection-1");
    expect(await observations()).toEqual([{ state: "invalid" }]);
    expect(await sales()).toHaveLength(0);
  });
  it("history-absorption: the automatic-sales switch returns the committed cutoff through the real Channels route", async () => {
    const { services } = await pairedConnector();
    const app = new Hono<ChannelsApiEnv>();
    const actor = { accountId: "account-1", permissions: ["channels.view", "channels.manage", "orders.view"] };
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/api/channels", buildChannelsApi(services));
    const url = (connectionId: string) => `/api/channels/connections/${connectionId}/automatic-sales`;
    const post = (enabled: boolean, connectionId = "connection-1") =>
      app.request(url(connectionId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
    const off = {
      enabled: false,
      absorbFrom: null,
      snapshotCapturedAt: null,
      revision: 0,
      lastReadAt: null,
      signIn: null,
      recoveryUrl: null,
      openGaps: 0,
      toCheck: { count: 0, orders: [] },
    };
    expect(await (await app.request(url("connection-1"))).json()).toEqual(off);
    expect((await post(true)).status).toBe(403);
    actor.permissions.push("orders.manage");
    const started = Date.now();
    const on = (await (await post(true)).json()) as { absorbFrom: string };
    expect(on).toMatchObject({ enabled: true, snapshotCapturedAt: null, revision: 1 });
    expect(Date.parse(on.absorbFrom)).toBeGreaterThanOrEqual(started);
    expect(Date.parse(on.absorbFrom)).toBeLessThanOrEqual(Date.now());
    // Repeating the command returns the same committed cutoff instead of moving it forward.
    expect(await (await post(true)).json()).toEqual(on);
    expect(await (await app.request(url("connection-1"))).json()).toEqual(on);
    expect((await post(true, "connection-unknown")).status).toBe(404);
    await seedScheduledConnection("connection-2");
    await pools.channels.query(
      "UPDATE channel_connections SET status='disconnected' WHERE connection_id='connection-2'",
    );
    const refused = await post(true, "connection-2");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "connection-not-active" } });
    actor.accountId = "account-2";
    expect((await app.request(url("connection-1"))).status).toBe(404);
    expect((await post(false)).status).toBe(404);
    actor.accountId = "account-1";
    expect(await (await post(false)).json()).toEqual({ ...off, revision: 2 });
    expect((await pools.channels.query("SELECT connection_id FROM channel_order_absorption")).rows).toEqual([
      { connection_id: "connection-1" },
    ]);
  });
  it("history-absorption: the automatic-sales read shows the last order read, sign-in and open order counts", async () => {
    const scope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
    const db = pools.channels;
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);
    const settle = async (seconds: number, result: Parameters<typeof settleHistory>[3]) => {
      const work = (await withPgTransaction(db, (tx) => claimHistory(tx, scope, "granted", at(seconds))))!;
      await withPgTransaction(db, (tx) => settleHistory(tx, scope, work.lease, result, at(seconds + 12)));
    };
    const status = () => readAutomaticSalesStatus(db, { accountId: "account-1", connectionId: "connection-1" });
    await db.query(
      `INSERT INTO channel_connector_pairings
       (pairing_id,connection_id,account_id,user_id,state,revision,code_expires_at,grant_id,created_at)
       VALUES ('pair-1','connection-1','account-1','usr_orders_test','paired',1,'2099-01-01','grant-sales-status',now())`,
    );
    expect(await status()).toMatchObject({
      enabled: false,
      lastReadAt: null,
      signIn: null,
      recoveryUrl: null,
      openGaps: 0,
      toCheck: { count: 0, orders: [] },
    });
    // A failed read is not a read of the seller's orders.
    await settle(0, { kind: "unreadable" });
    expect(await status()).toMatchObject({ lastReadAt: null, signIn: null });
    await settle(23, { kind: "page", seller: "a".repeat(64), references: ["A"], total: 1 });
    expect(await status()).toMatchObject({ lastReadAt: at(35).toISOString(), signIn: null });
    // Signing out keeps the last read and asks for sign-in, with the one place to do it.
    await settle(46, { kind: "sign-in" });
    expect(await status()).toMatchObject({
      lastReadAt: at(35).toISOString(),
      signIn: "sign-in",
      recoveryUrl: tcgplayerSellerPortalUrl,
    });
    // Nothing reads a paused connection, so it asks for no sign-in.
    await db.query("UPDATE channel_connections SET status='paused' WHERE connection_id='connection-1'");
    expect(await status()).toMatchObject({ signIn: null, recoveryUrl: null });
    await db.query("UPDATE channel_connections SET status='active' WHERE connection_id='connection-1'");
    await db.query("UPDATE channel_tcgplayer_seller_bindings SET mismatch_at=now() WHERE connection_id='connection-1'");
    expect(await status()).toMatchObject({ signIn: "wrong-seller", recoveryUrl: tcgplayerSellerPortalUrl });
    // Gaps count orders that ask nothing of the seller; only this connection's open issues are to check.
    for (const [id, reference, connection] of [
      ["gap-a1", "GAP-A", "connection-1"],
      ["gap-a2", "GAP-A", "connection-1"],
      ["gap-b", "GAP-B", "connection-1"],
      ["gap-waiting", "WAITING", "connection-1"],
      ["gap-other", "GAP-C", "connection-2"],
    ])
      await db.query(
        `INSERT INTO channel_order_observations
         (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,received_at)
         VALUES ($1,$2,'account-1',0,$4,$3,NULL,'gap',now())`,
        [id, connection, reference, historyAbsorptionPullId],
      );
    for (const [reference, reason, resolved, connection] of [
      ["GAP-A", "tcgplayer-order-recording-refused", false, "connection-1"],
      ["GAP-B", "tcgplayer-order-in-snapshot-interval", false, "connection-1"],
      ["OLD", "tcgplayer-order-cancelled", true, "connection-1"],
      ["GAP-C", "tcgplayer-order-unmapped", false, "connection-2"],
    ] as const)
      await db.query(
        `INSERT INTO channel_order_attention
         (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at,resolved_at)
         VALUES ('account-1',$1,$2,$3,1,'[]',now(),CASE WHEN $4 THEN now() END)`,
        [connection, reference, reason, resolved],
      );
    expect(await status()).toMatchObject({
      openGaps: 1,
      toCheck: {
        count: 2,
        orders: [
          { orderNumber: "GAP-A", soldAt: null, reasons: ["refused"], items: [], moreItems: 0 },
          { orderNumber: "GAP-B", soldAt: null, reasons: ["in-check"], items: [], moreItems: 0 },
        ],
      },
    });
    expect(await readAutomaticSalesStatus(db, { accountId: "account-2", connectionId: "connection-1" })).toBeNull();
  });
  describe("handing orders to packing", () => {
    const address = fulfillmentFixture().shipTo;
    const standard: OrderShipping = { type: "Standard (7-10 days)", shipTo: address };
    const unlinked = [{ ...order.lines[0]!, productId: "204", skuId: "103" }];
    const pass = async () => {
      await runtime().interpretConnection("connection-1");
      await fulfillment().interpretConnection("connection-1");
    };
    const shipTo = async (orderNumber: string) =>
      (
        await fulfillment().shippingAddresses("account-1", [
          { connectionId: "connection-1", externalOrderReference: orderNumber },
        ])
      )[0];
    const reads = async () =>
      (
        await pools.channels.query<{ state: string; reason: string | null }>(
          `SELECT state,reason FROM channel_fulfillment_observations ORDER BY sequence`,
        )
      ).rows;

    it("accepts a sold order once, and gives its newest address only while it waits to ship", async () => {
      const at = historyClock(3 * 3_600_000);
      await prepareFulfillment();
      await enableAutomaticSales(at(0));
      const sold = soldOrder("SOLD", at(5), { shipping: 131 });
      const first = await readHistory(at, 10, [sold], null, { SOLD: standard });
      expect(first.asked).toEqual(["SOLD"]);
      await pass();
      const accepted = await fulfillmentEvents();
      expect(accepted.map((event) => event.payload)).toMatchObject([
        {
          externalOrderReference: "SOLD",
          status: "active",
          orderedAt: at(5).toISOString(),
          shippingOption: "standard",
          shipTo: null,
          productAmount: "20.00",
          shippingAmount: "1.31",
          lines: [{ inventoryItemId: "item-1", quantity: 2 }],
        },
      ]);
      expect(accepted[0]!.payload).not.toHaveProperty("label");
      // The address is kept with the connector's read, which expires, and in no event.
      expect(await shipTo("SOLD")).toEqual(address);
      // A correction of it is kept no longer: it is given the time that read was received.
      const read = await pools.channels.query<{ at: Date }>(
        `SELECT max(received_at) AS at FROM channel_connector_inbound_payloads
         WHERE inbound_kind='channel-order-fulfillment-observation/v1'`,
      );
      expect(
        await fulfillment().keptShippingAddress("account-1", {
          connectionId: "connection-1",
          externalOrderReference: "SOLD",
        }),
      ).toEqual({ shipTo: address, receivedAt: read.rows[0]!.at.toISOString() });
      expect(
        await fulfillment().keptShippingAddress("account-2", {
          connectionId: "connection-1",
          externalOrderReference: "SOLD",
        }),
      ).toBeNull();
      expect(
        (
          await pools.channels.query(
            `SELECT 1 FROM event_store_events WHERE payload::text LIKE '%Synthetic Recipient%'`,
          )
        ).rows,
      ).toEqual([]);

      const corrected = { ...address, line1: "456 Corrected Example St" };
      const second = await readHistory(at, first.end + 3601, [sold], null, {
        SOLD: { ...standard, shipTo: corrected },
      });
      await pass();
      expect(await shipTo("SOLD")).toEqual(corrected);
      expect(await openOrderAttention()).toEqual([]);

      await readHistory(at, second.end + 3601, [{ ...sold, status: "shipped" }], null, { SOLD: standard });
      await pass();
      expect(await shipTo("SOLD")).toBeNull();
      expect(await fulfillmentEvents()).toEqual(accepted);
    });
    it("packs an order TCGplayer has to make the label for", async () => {
      const at = historyClock(2 * 3_600_000);
      await prepareFulfillment();
      await enableAutomaticSales(at(0));
      const orders = ["ABROAD", "NO-ADDRESS", "OTHER-SERVICE"].map((name, index) => soldOrder(name, at(5 + index)));
      await readHistory(at, 10, orders, null, {
        ABROAD: { ...standard, shipTo: { ...address, state: "ON", postalCode: "M5V 2T6", country: "CA" } },
        "NO-ADDRESS": { ...standard, shipTo: null },
        "OTHER-SERVICE": { ...standard, type: "Courier" },
      });
      await pass();
      expect(
        (await fulfillmentEvents())
          .map(({ payload }) => [payload.externalOrderReference, payload.label, payload.shipTo])
          .sort(),
      ).toEqual([
        ["ABROAD", "channel", null],
        ["NO-ADDRESS", "channel", null],
        ["OTHER-SERVICE", "channel", null],
      ]);
      expect([await shipTo("ABROAD"), await shipTo("NO-ADDRESS")]).toEqual([null, null]);
    });
    it("stops waiting for an order that shipped, or that the seller settled by hand, before it was accepted", async () => {
      const at = historyClock(3 * 3_600_000);
      await prepareFulfillment();
      await enableAutomaticSales(at(0));
      const shipped = soldOrder("SHIPPED", at(5), { lines: unlinked });
      const settled = soldOrder("SETTLED", at(6), { lines: unlinked });
      const shipping = { SHIPPED: standard, SETTLED: standard };
      const { end } = await readHistory(at, 10, [shipped, settled], null, shipping);
      await pass();
      expect(await reads()).toEqual([
        { state: "awaiting-sale", reason: "unmapped" },
        { state: "awaiting-sale", reason: "unmapped" },
      ]);
      // The sale asks about the unknown item. Packing does not ask about the same order again.
      expect((await openOrderAttention()).map(({ reason }) => reason)).toEqual([
        "tcgplayer-order-unmapped",
        "tcgplayer-order-unmapped",
      ]);
      expect(await answerOrder("SETTLED", "handled")).toBe("answered");
      await readHistory(at, end + 3601, [{ ...shipped, status: "shipped" }, settled], null, shipping);
      await pass();
      const ended = await pools.channels.query(
        `SELECT order_reference,state,reason FROM channel_fulfillment_observations ORDER BY order_reference,sequence`,
      );
      expect(ended.rows).toEqual([
        { order_reference: "SETTLED", state: "refused", reason: "settled-by-seller" },
        // Reading the settled order again says only that it still waits to ship, which packs nothing.
        { order_reference: "SETTLED", state: "refused", reason: "accepted-reference-required" },
        { order_reference: "SHIPPED", state: "refused", reason: "shipped-before-acceptance" },
        { order_reference: "SHIPPED", state: "refused", reason: "shipped-before-acceptance" },
      ]);
      expect(await fulfillmentEvents()).toEqual([]);
      const before = await fulfillmentEffects();
      await pass();
      expect(await fulfillmentEffects()).toEqual(before);
    });
    it("leaves an order whose item TCGplayer does not identify to the seller", async () => {
      const at = historyClock(2 * 3_600_000);
      await prepareFulfillment();
      await enableAutomaticSales(at(0));
      const unidentified = soldOrder("UNIDENTIFIED", at(5), { lines: [{ ...order.lines[0]!, skuId: null }] });
      await readHistory(at, 10, [unidentified, soldOrder("SOLD", at(6))], null, {
        UNIDENTIFIED: standard,
        SOLD: standard,
      });
      await pass();
      expect((await fulfillmentEvents()).map(({ payload }) => payload.externalOrderReference)).toEqual(["SOLD"]);
      expect((await ordersToCheck())?.orders).toMatchObject([
        { orderNumber: "UNIDENTIFIED", reasons: ["unidentified"] },
      ]);
    });
    it("never asks how an order ships while automatic sales are off", async () => {
      const at = historyClock(2 * 3_600_000);
      const { read, asked } = await readHistory(at, 10, [soldOrder("SOLD", at(5))], null, { SOLD: standard });
      expect([read, asked]).toEqual([["SOLD"], []]);
      await pass();
      expect(await reads()).toEqual([]);
      expect((await pools.channels.query(`SELECT 1 FROM channel_connector_inbound_payloads`)).rows).toEqual([]);
    });
  });
  it("orders to check: names each item from the seller's own export and settles an order the seller handled by hand", async () => {
    const at = historyClock(2 * 3_600_000);
    // The sold-out SKU already left the newest export, so the one before it still names the item.
    await seedLiveSnapshot(1, at(-7200), "connector-captured");
    await seedLiveSnapshot(2, at(-3600), "connector-captured");
    await pools.channels.query(
      `INSERT INTO channel_inventory_snapshot_rows
        (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
         pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,
         captured_at,captured_at_source)
       VALUES ('cisn_absorption_1',1,'connection-1','tcgplayer','live','product:103','Near Mint',2,0,'10.00',1000,'USD',
         $1::jsonb,2,$2,$2,'connector-captured')`,
      [
        JSON.stringify({
          "Product Name": "Umbreon",
          "Set Name": "Neo Discovery",
          Number: "13/75",
          Condition: "Near Mint",
        }),
        at(-7200),
      ],
    );
    await enableAutomaticSales(at(0));
    const unmapped = soldOrder("UNMAPPED", at(5), {
      lines: [{ ...order.lines[0]!, productId: "204", skuId: "103" }],
    });
    let { end } = await readHistory(at, 10, [unmapped]);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(0);
    expect(await ordersToCheck()).toEqual({
      count: 1,
      orders: [
        {
          orderNumber: "UNMAPPED",
          soldAt: at(5).toISOString(),
          reasons: ["unmapped"],
          items: [
            {
              title: "Umbreon",
              description: "Neo Discovery · 13/75 · Near Mint",
              productId: "204",
              quantity: 2,
              inventoryItemId: null,
            },
          ],
          moreItems: 0,
        },
      ],
    });
    const foreign = { accountId: "account-2", connectionId: "connection-1" };
    expect(await answerOrder("UNMAPPED", "handled", foreign)).toBe("connection-not-found");
    expect((await ordersToCheck())?.count).toBe(1);
    // "Record" answers only an order sold while stock was being read.
    expect(await answerOrder("UNMAPPED", "record")).toBe("answered");
    expect((await ordersToCheck())?.count).toBe(1);
    expect(await answerOrder("UNMAPPED", "handled")).toBe("answered");
    expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });

    // Linking the item later must not take the stock a second time, and nothing opens again.
    await link("103", "Near Mint");
    const inventory = await inventoryEvents();
    for (let pass = 0; pass < 2; pass++) {
      await runtime().interpretConnection("connection-1");
      expect(await inventoryEvents()).toEqual(inventory);
      expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });
      expect((await historyObservations()).map((row) => row.state)).toEqual(["completed"]);
    }
    ({ end } = await readHistory(at, end + 3601, [unmapped]));
    await runtime().interpretConnection("connection-1");
    expect(await inventoryEvents()).toEqual(inventory);

    // Only the seller can put back stock they took out by hand, so a cancellation asks once.
    await readHistory(at, end + 3601, [{ ...unmapped, status: "cancelled", refund: 2000 }]);
    await runtime().interpretConnection("connection-1");
    expect(await inventoryEvents()).toEqual(inventory);
    expect((await ordersToCheck())?.orders).toMatchObject([{ orderNumber: "UNMAPPED", reasons: ["cancelled"] }]);
    expect(await answerOrder("UNMAPPED", "handled")).toBe("answered");
    await runtime().interpretConnection("connection-1");
    expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });
  });
  it("orders to check: a sale made while stock was being read is recorded once when the seller asks, and never when they counted it", async () => {
    const at = historyClock(12 * 3_600_000);
    await seedLiveSnapshot(1, at(-1800), "connector-captured");
    await enableAutomaticSales(at(0));
    const inside = [soldOrder("COUNTED", at(-700)), soldOrder("MISSED", at(-600))];
    const { end } = await readHistory(at, 10, inside);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(0);
    // Newest first, with what the matched stock is.
    expect((await ordersToCheck())?.orders).toMatchObject([
      { orderNumber: "MISSED", reasons: ["in-check"], items: [{ inventoryItemId: "item-1", quantity: 2 }] },
      { orderNumber: "COUNTED", reasons: ["in-check"], items: [{ inventoryItemId: "item-1", quantity: 2 }] },
    ]);
    expect(await answerOrder("COUNTED", "handled")).toBe("answered");
    expect(await answerOrder("MISSED", "record")).toBe("answered");
    // A repeated tap asks for nothing more.
    expect(await answerOrder("MISSED", "record")).toBe("answered");
    for (let pass = 0; pass < 2; pass++) {
      await runtime().interpretConnection("connection-1");
      expect((await sales()).map((sale) => sale.payload.soldAt)).toEqual([at(-600).toISOString()]);
      // Recorded long after it was sold, because the seller asked: that is not a second question.
      expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });
    }
    await readHistory(at, end + 3601, inside);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    expect(await openOrderAttention()).toEqual([]);
  });
  it("stock counted after a sale: leaves the counted units, asks when the count is too close, and records the rest", async () => {
    const at = historyClock(4 * 3_600_000);
    await enableAutomaticSales(at(0));
    const orders = [
      soldOrder("COUNTED", at(100)),
      soldOrder("CLOSE", at(5_000)),
      soldOrder("CORRECTED", at(8_100)),
      soldOrder("LATER", at(9_000)),
    ];
    const { end } = await readHistory(at, 9_100, orders);
    const asked: unknown[] = [];
    // A file set the stock at 8000 seconds, and the seller corrected it at 8500.
    const readStockCount: ChannelSkuReadPort["stockCount"] = async (input) => {
      asked.push(input);
      return { countedAt: at(8_000).toISOString(), correctedAt: at(8_500).toISOString() };
    };
    const interpret = () => runtime(recorder(), undefined, readStockCount).interpretConnection("connection-1");
    await interpret();
    expect(asked[0]).toEqual({ accountId: "account-1", inventoryItemId: "item-1" });
    expect((await sales()).map((sale) => sale.payload.soldAt)).toEqual([at(9_000).toISOString()]);
    expect((await ordersToCheck())?.orders).toMatchObject([
      { orderNumber: "CORRECTED", reasons: ["in-check"], items: [{ inventoryItemId: "item-1" }] },
      { orderNumber: "CLOSE", reasons: ["in-check"], items: [{ inventoryItemId: "item-1" }] },
    ]);
    expect((await historyObservations()).map((row) => row.state)).toEqual(Array(4).fill("completed"));

    // The seller says which sales the count missed.
    expect(await answerOrder("CLOSE", "record")).toBe("answered");
    expect(await answerOrder("CORRECTED", "handled")).toBe("answered");
    for (let pass = 0; pass < 2; pass++) {
      await interpret();
      expect((await sales()).map((sale) => sale.payload.soldAt)).toEqual([
        at(9_000).toISOString(),
        at(5_000).toISOString(),
      ]);
      expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });
    }
    await readHistory(at, end + 3601, orders);
    await interpret();
    expect(await sales()).toHaveLength(2);
    expect(await openOrderAttention()).toEqual([]);
  });
  it("stock counted after a sale: an order that waited for its item to be linked takes nothing out of the stock that file set", async () => {
    const soldAt = new Date(Date.now() - 6 * 3_600_000).toISOString();
    await admit({ ...order, soldAt, lines: [{ ...order.lines[0]!, skuId: "103" }] });
    const count = { countedAt: new Date(Date.now() - 3_600_000).toISOString(), correctedAt: null };
    const interpret = () => runtime(recorder(), undefined, async () => count).interpretConnection("connection-1");
    await interpret();
    expect(await openOrderAttention()).toMatchObject([{ reason: "tcgplayer-order-unmapped" }]);
    const inventory = await inventoryEvents();
    await link("103", "Near Mint");
    for (let pass = 0; pass < 2; pass++) {
      await interpret();
      expect(await inventoryEvents()).toEqual(inventory);
      expect(await openOrderAttention()).toEqual([]);
      expect(await observations()).toEqual([{ state: "completed" }]);
    }
  });
  it("stock counted after a sale: a seller correcting a slab's grade since is no count, so its sale takes the corrected slab off sale", async () => {
    const { services, correct } = await seedSlab();
    await link("303", "Near Mint", "303", "slab-1");
    const soldAt = new Date().toISOString();
    const corrected = await correct();
    await drainLocalProjectionHandlerSets("inventory", pools.inventory, services.projectors);
    await admit({ ...order, soldAt, lines: [{ ...order.lines[0]!, skuId: "303", quantity: 1 }] });
    const interpret = () =>
      runtime(recorder(), undefined, services.channelSales.stockCount).interpretConnection("connection-1");
    for (let pass = 0; pass < 2; pass++) {
      await interpret();
      expect(await openOrderAttention()).toEqual([]);
      expect(await observations()).toEqual([{ state: "completed" }]);
      expect(await sales()).toMatchObject([{ payload: { inventoryItemId: "slab-1", requestedQuantity: 1 } }]);
    }
    const { rows } = await pools.inventory.query(
      "SELECT payload FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
      ["inventory.item-" + corrected],
    );
    expect(rows).toMatchObject([
      { payload: { totalQuantity: 1 } },
      { payload: { quantityDelta: -1, reasonCode: "sold-external-channel" } },
    ]);
  });
  it("stock counted after a sale: waits quietly for an item Inventory does not show yet, and finishes a sale it began", async () => {
    await admit(order);
    await runtime(recorder(), undefined, async () => null).interpretConnection("connection-1");
    expect(await sales()).toHaveLength(0);
    expect(await observations()).toEqual([{ state: "gap" }]);
    expect(await openOrderAttention()).toEqual([]);

    const lost: RecordExternalChannelSale = async (command) => {
      await recorder()(command);
      throw new Error("synthetic-crash");
    };
    const uncounted = async () => ({ countedAt: "2026-09-01T00:00:00.000Z", correctedAt: null });
    await expect(runtime(lost, undefined, uncounted).interpretConnection("connection-1")).rejects.toThrow(
      "synthetic-crash",
    );
    // Inventory already holds this sale, so a count that arrives since does not leave it half recorded.
    await runtime(recorder(), undefined, async () => ({
      countedAt: new Date().toISOString(),
      correctedAt: null,
    })).interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    expect(await observations()).toEqual([{ state: "completed" }]);
    expect((await pools.channels.query(`SELECT 1 FROM channel_recorded_sale_receipts`)).rows).toHaveLength(1);
  });
  it.each([
    ["after Inventory kept it", "linked to another item"],
    ["after Inventory kept it", "no longer linked"],
    ["before Inventory kept it", "linked to another item"],
  ] as const)(
    "a sale that stopped %s is finished once on its first item when its listing is %s",
    async (stopped, change) => {
      await seedItem("item-2");
      await admit(order);
      await expect(
        runtime(async (command) => {
          if (stopped === "after Inventory kept it") await recorder()(command);
          throw new Error("synthetic-crash");
        }).interpretConnection("connection-1"),
      ).rejects.toThrow("synthetic-crash");
      await pools.channels.query(
        change === "linked to another item"
          ? "UPDATE channels_listing_publication_facts SET inventory_item_id='item-2' WHERE listing_id='listing-101'"
          : "UPDATE channels_channel_listing_links SET external_listing_id=NULL WHERE listing_id='listing-101'",
      );
      for (let pass = 0; pass < 2; pass++) {
        await runtime().interpretConnection("connection-1");
        expect(await sales()).toMatchObject([{ payload: { inventoryItemId: "item-1", requestedQuantity: 2 } }]);
        expect(await soldFrom()).toEqual(["listing-101"]);
        expect(await observations()).toEqual([{ state: "completed" }]);
        // Only the note that this months-old sale was recorded late; nothing asks the seller to match it.
        expect(await openOrderAttention()).toEqual([{ order_reference: "synthetic-order", reason: "backdated-sale" }]);
        expect((await pools.channels.query("SELECT 1 FROM channel_order_lines")).rows).toHaveLength(1);
      }
    },
  );
  it("a sale read after its listing gave the row to a newer one comes out of the item it was sold from", async () => {
    await seedItem("item-2");
    await pools.channels.query(
      "UPDATE channels_channel_listing_links SET external_listing_id=NULL WHERE listing_id='listing-101'",
    );
    await link("101", "Near Mint", "newer");
    await pools.channels.query(
      "UPDATE channels_listing_publication_facts SET inventory_item_id='item-2' WHERE listing_id='listing-newer'",
    );
    await pools.channels.query(
      `INSERT INTO channel_tcgplayer_row_handovers (connection_id,sku_id,handed_over_at,listing_id)
       VALUES ('connection-1','101','2026-09-13T00:00:00Z','listing-101')`,
    );
    const later = "2026-09-13T00:00:01.000Z";
    await admit(order);
    await admit({ ...order, orderNumber: "later-order", soldAt: later });
    await runtime().interpretConnection("connection-1");
    expect((await sales()).map(({ payload }) => payload)).toMatchObject([
      { soldAt: order.soldAt, inventoryItemId: "item-1" },
      { soldAt: later, inventoryItemId: "item-2" },
    ]);
    expect(await soldFrom()).toEqual(["listing-101", "listing-newer"]);
    // Packing checks the order against the same item.
    expect(await resolve()).toMatchObject({ kind: "mapped", inventoryItemId: "item-1" });
  });
  it("orders to check: an order whose sale is being recorded takes no answer until that finishes", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    await readHistory(at, 10, [
      soldOrder("BUSY", at(5), { lines: [order.lines[0]!, { ...order.lines[0]!, skuId: "103" }] }),
    ]);
    await runtime().interpretConnection("connection-1");
    // The item with matched stock was recorded; only the other one is the seller's to settle.
    expect(await sales()).toHaveLength(1);
    expect(await ordersToCheck()).toMatchObject({ count: 1, orders: [{ items: [{ inventoryItemId: null }] }] });
    await link("103", "Near Mint");
    const record = recorder();
    const answers: string[] = [];
    await runtime(async (command) => {
      answers.push(await answerOrder("BUSY", "handled"));
      return record(command);
    }).interpretConnection("connection-1");
    expect(answers).toEqual(["busy"]);
    // The refused answer left nothing behind: the sale was recorded and settled the issue.
    expect(await sales()).toHaveLength(2);
    expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });
    expect((await pools.channels.query("SELECT answer FROM channel_order_attention")).rows).toEqual([{ answer: null }]);
  });
  it("sale earnings: joins the recorded sale to its stock's corrected cost and leaves cancelled and older orders out", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    await readHistory(at, 10, [
      soldOrder("SOLD", at(5), { fees: 250, refund: 0 }),
      soldOrder("GONE", at(6), { status: "cancelled" }),
      soldOrder("OLDER", at(-40 * 86_400), { status: "completed", fees: 250 }),
    ]);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    const earnings = createSaleEarnings(
      pools.channels,
      {
        readSoldStockCosts: (accountId, sold) => readSoldStockCosts(pools.inventory, accountId, sold),
        readOrderPostage: async ({ orders }) => orders.map(() => 501),
      },
      { read: async () => null },
    );
    const read = (days: 30 | 90, accountId = "account-1") =>
      earnings.read({ tenantId: context.tenantId, accountId, days, offset: 0 });

    // The stock came in without a cost, so the sale is named as incomplete and left out of the total.
    expect(await read(30)).toMatchObject({
      orderCount: 1,
      completeCount: 0,
      missing: { total: 0, fees: 0, postage: 0, cost: 1 },
      earned: "0.00",
      items: [{ orderNumber: "SOLD", cost: null, earned: "12.49", missing: ["cost"], uncostedItemId: "item-1" }],
    });

    const store = createPostgresEventStore({ pool: pools.inventory });
    const [received] = await store.readStream({ streamId: "inventory.item-item-1" });
    const receipt = (unitCents: string) => ({
      quantity: 10,
      status: "actual",
      currencyCode: "USD",
      totalCents: String(Number(unitCents) * 10),
      allocation: [{ quantity: 10, unitCents }],
    });
    await store.appendToStream({
      streamId: "inventory.receipt-cost-item-1",
      expectedVersion: "no_stream",
      context,
      events: ["900", "300"].map((unitCents) => ({
        eventType: "inventory.receipt.cost-corrected",
        payload: { itemId: "item-1", receiptId: received!.eventId, reason: "invoice", receipt: receipt(unitCents) },
      })),
    });
    // Two cards at the last corrected cost of $3.00 each.
    expect(await read(30)).toMatchObject({
      completeCount: 1,
      gross: "20.00",
      fees: "2.50",
      postage: "5.01",
      cost: "6.00",
      earned: "6.49",
      estimated: false,
    });
    // An order from before automatic sales took no stock here, so there is no cost to record for it.
    expect((await read(90)).items).toMatchObject([
      { orderNumber: "SOLD", missing: [] },
      { orderNumber: "OLDER", missing: ["cost"], uncostedItemId: null },
    ]);
    expect(await read(90, "account-2")).toMatchObject({ orderCount: 0, items: [] });
  });
  it("retired canary: an installed extension that still offers it gets no canary, and one stored earlier still ends", async () => {
    const { services, pair } = await pairedConnector();
    const { pairingId, token } = await pair();
    const transport = (action: string, value: unknown) =>
      createConnectorTransportRoutes(services.connectorFeed, pools.channels).request(
        `/connections/connection-1/${action}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(action === "claim" ? { "X-Channel-Dispatch-Protocol": "1" } : {}),
          },
          body: JSON.stringify(value),
        },
      );
    const armed = await createSellerConnectorRoutes(services.connectorFeed).request(
      "/connection-1/connector-pairing/ready-to-ship-canary",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    expect(armed.status).toBe(404);

    // Rows an earlier release could have left: one posted, one waiting to be claimed, one claimed by this pairing.
    const page = (last: number) => `00000000-0000-4000-8000-00000000005${last}`;
    const sale = (last: number) => ({ ...order, orderNumber: `canary-${last}`, pullId: canarySalePullId(page(last)) });
    const store = async (last: number, state: "posted" | "armed" | "claimed", expiresInMs: number) => {
      const { externalReference } = await composeTcgplayerOrderInbound(sale(last));
      const claimed = state === "claimed";
      await pools.channels.query(
        `INSERT INTO channel_ready_to_ship_canaries
         (page_claim,seal_digest,connection_id,pairing_id,grant_id,state,expires_at,handoff,reservation_id,
          operation_id,attempt_id,pull_id,payload_digest,members,admitted)
         VALUES ($1,$2,'connection-1',$3,'grant',$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$12)`,
        [
          page(last),
          String(last).repeat(64),
          pairingId,
          state,
          new Date(Date.now() + expiresInMs).toISOString(),
          state === "armed" ? "{}" : null,
          claimed ? canaryReservationId : null,
          claimed ? "cop_canary" : null,
          claimed ? "coa_canary" : null,
          claimed ? canaryPullId : null,
          claimed ? "f".repeat(64) : null,
          [externalReference],
        ],
      );
    };
    const canaryReservationId = `cor_canary_${crypto.randomUUID()}`;
    const canaryPullId = `copl_${"a".repeat(40)}`;
    const states = async () =>
      (await pools.channels.query("SELECT state FROM channel_ready_to_ship_canaries ORDER BY page_claim")).rows.map(
        ({ state }) => state,
      );

    await store(1, "posted", -1);
    await store(2, "armed", 60_000);
    const claim = await transport("claim", { readyToShipCanary: true });
    expect(claim.status).toBe(200);
    expect(await claim.json()).toMatchObject({ reservation: null });
    expect(await states()).toEqual(["posted", "armed"]);

    // A sale of it is refused with and without its reservation, so nothing new can be sold through it.
    const late = await composeTcgplayerOrderInbound(sale(2));
    expect((await transport("ingest", late)).status).toBe(403);
    expect((await transport("ingest", { ...late, canaryReservationId })).status).toBe(403);

    // One whose sale was admitted before is still recorded.
    await admit(sale(1));
    await services.tcgplayerOrders.interpretConnection("connection-1");
    expect(await observations()).toEqual([{ state: "completed" }]);
    expect(await sales()).toHaveLength(1);

    await pools.channels.query(
      "UPDATE channel_ready_to_ship_canaries SET expires_at=now()-interval '1 second' WHERE state='armed'",
    );
    await services.outboundSync.recoverExpiredClaimedOperations();
    expect(await states()).toEqual(["posted", "expired"]);

    // And one already claimed can still be reported.
    await store(3, "claimed", 60_000);
    const report = {
      reservationId: canaryReservationId,
      outcomes: [
        {
          operationId: "cop_canary",
          attemptId: "coa_canary",
          claimGeneration: 1,
          operationKind: "tcgplayer-order-pull",
          pullId: canaryPullId,
          payloadDigest: "f".repeat(64),
          outcome: { kind: "canary-posted" },
        },
      ],
    };
    const reported = await transport("report", report);
    expect(reported.status, await reported.clone().text()).toBe(200);
    expect(await states()).toEqual(["posted", "expired", "posted"]);
  });
  it("tcgplayer-order-scheduling: interprets due connections sequentially and rotates inert work", async () => {
    await seedScheduledConnection("connection-2");
    await admit(order);
    const recordSale = recorder();
    let saleCompleted = false;
    const read = createConnectorInboundReader(pools.channels);
    const readAdmittedConnectorInboundEvents = vi.fn(async (input: Parameters<typeof read>[0]) => {
      if (input.connectionId === "connection-2") expect(saleCompleted).toBe(true);
      return read(input);
    });
    const scheduled = createTcgplayerOrderRuntime({
      db: pools.channels,
      channelSaleRecorder: async (command) => {
        const result = await recordSale(command);
        saleCompleted = true;
        return result;
      },
      channelSaleCanceller: canceller(),
      channelSaleHolds: holds(),
      readAdmittedConnectorInboundEvents,
      backdatingAttentionAfterMs: async () => 21600000,
    });

    expect(await scheduled.interpretDueConnections()).toBe(1);
    expect(await sales()).toHaveLength(1);
    expect(readAdmittedConnectorInboundEvents.mock.calls.map(([input]) => input.connectionId)).toEqual([
      "connection-1",
      "connection-2",
    ]);
    expect(
      (
        await pools.channels.query(`SELECT connection_id FROM channel_order_consumer
        WHERE last_scanned_at IS NOT NULL ORDER BY connection_id`)
      ).rows,
    ).toEqual([{ connection_id: "connection-1" }, { connection_id: "connection-2" }]);
    const before = await effects();
    expect(await scheduled.interpretDueConnections()).toBe(0);
    expect(await effects()).toEqual(before);
    expect(await sales()).toHaveLength(1);
  });

  it("tcgplayer-order-scheduling: selects only TCGplayer, never-scanned first, oldest first, and at most 20", async () => {
    await seedScheduledConnection("000-synthetic-other-provider", "synthetic-other");
    await seedScheduledConnection("synthetic-never-scanned-b");
    await seedScheduledConnection("synthetic-never-scanned-a");
    const scannedIds = Array.from({ length: 20 }, (_, index) => `synthetic-scanned-${String(index).padStart(2, "0")}`);
    for (const [index, connectionId] of scannedIds.entries()) {
      await seedScheduledConnection(connectionId);
      await pools.channels.query(
        `INSERT INTO channel_order_consumer (connection_id,last_scanned_at)
        VALUES ($1,timestamptz '2026-01-01T00:00:00Z' - $2::integer * interval '1 minute')`,
        [connectionId, index],
      );
    }
    const read = vi.fn(createConnectorInboundReader(pools.channels));
    const scheduled = createTcgplayerOrderRuntime({
      db: pools.channels,
      channelSaleRecorder: recorder(),
      channelSaleCanceller: canceller(),
      channelSaleHolds: holds(),
      readAdmittedConnectorInboundEvents: read,
      backdatingAttentionAfterMs: async () => 21600000,
    });
    expect(await scheduled.interpretDueConnections()).toBe(0);
    expect(read.mock.calls.map(([input]) => input.connectionId)).toEqual([
      "connection-1",
      "synthetic-never-scanned-a",
      "synthetic-never-scanned-b",
      ...[...scannedIds].reverse().slice(0, 17),
    ]);
    expect(
      (
        await pools.channels.query(`SELECT connection_id FROM channel_order_consumer
        WHERE connection_id='000-synthetic-other-provider'`)
      ).rows,
    ).toEqual([]);
  });

  it("tcgplayer-order-unmapped: bounded attention counts survive an empty later page", async () => {
    await pools.channels.query(`INSERT INTO channel_order_attention
      (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at)
      SELECT 'account-1','connection-1','synthetic-'||n,'tcgplayer-order-unmapped',1,'[]',now() FROM generate_series(1,101) n`);
    const first = (
      await readConnectionAttention(pools.channels, { accountId: "account-1", connectionId: "connection-1" })
    )[0]!.orders!;
    expect(first).toMatchObject({ count: 100, hasMore: true });
    expect(first.items).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
    const empty = (
      await readConnectionAttention(pools.channels, {
        accountId: "account-1",
        connectionId: "connection-1",
        orderCursor: Buffer.from(JSON.stringify(["zzzz", "zzzz"])).toString("base64url"),
      })
    )[0]!.orders!;
    expect(empty).toEqual({ count: 100, hasMore: true, nextCursor: null, items: [] });
  });

  it("tcgplayer-order-target-resolution: ledgered index includes Links that predate its creation", async () => {
    await pools.channels.query(`DROP INDEX channel_tcgplayer_sku_idx`);
    const statement = tcgplayerOrdersSchemaMigrations[0]!.statements.find((sql) =>
      sql.includes("INDEX CONCURRENTLY IF NOT EXISTS channel_tcgplayer_sku_idx"),
    );
    expect(statement).toBeDefined();
    await pools.channels.query(statement!);
    await withPgTransaction(pools.channels, async (db) => {
      await db.query(`SET LOCAL enable_seqscan=off`);
      expect(
        await resolveTcgplayerOrderSaleTarget(db, {
          accountId: "account-1",
          connectionId: "connection-1",
          skuId: "101",
          soldAt: order.soldAt,
        }),
      ).toMatchObject({ kind: "mapped" });
    });
    expect(
      (
        await pools.channels.query(
          `SELECT 1 FROM bounded_context_schema_migrations WHERE migration_id='20261008_channels_tcgplayer_orders'`,
        )
      ).rows,
    ).toHaveLength(1);
  });

  it("tcgplayer-order-target-resolution: an upgrade indexes the links TCGplayer's own row keys made", async () => {
    // The earlier decoder read only bare SKUs, so the index it built holds nothing for these links.
    await pools.channels.query(`CREATE OR REPLACE FUNCTION channel_tcgplayer_listing_sku(identity text) RETURNS text
      LANGUAGE sql IMMUTABLE STRICT AS $fn$ SELECT substring(identity FROM '^tcgplayer:[0-9]+:([0-9]+):') $fn$`);
    await pools.channels.query(`REINDEX INDEX channel_tcgplayer_sku_idx`);
    expect(await resolve()).toEqual({ kind: "unmappable", reason: "link-not-found" });
    await pools.channels.query(`DELETE FROM bounded_context_schema_migrations WHERE migration_id=$1`, [
      "20261228_channels_tcgplayer_listing_sku_keys",
    ]);
    await bootstrapContextDatabase(channelsModule, pools.channels);
    await withPgTransaction(pools.channels, async (db) => {
      await db.query(`SET LOCAL enable_seqscan=off`);
      expect(
        await resolveTcgplayerOrderSaleTarget(db, {
          accountId: "account-1",
          connectionId: "connection-1",
          skuId: "101",
          soldAt: order.soldAt,
        }),
      ).toMatchObject({ kind: "mapped", inventoryItemId: "item-1" });
    });
  });

  it("tcgplayer-order-target-resolution: Condition-dependent and first-candidate-wins mutants fail the governing assertions", async () => {
    await pools.channels.query(`UPDATE channels_channel_listing_links SET external_listing_id=$1`, [
      tcgplayerExternalListingId("101", "Damaged"),
    ]);
    const assertion = async (db: import("@chase-sets/event-core-postgres").PgQueryable, expected: object) =>
      expect(
        await resolveTcgplayerOrderSaleTarget(db, {
          accountId: "account-1",
          connectionId: "connection-1",
          skuId: "101",
          soldAt: order.soldAt,
        }),
      ).toMatchObject(expected);
    await assertion(pools.channels, { kind: "mapped" });
    const conditionMutant: import("@chase-sets/event-core-postgres").PgQueryable = {
      query: <Row>(sql: string, values?: readonly unknown[]) =>
        pools.channels.query<Row>(
          sql.includes("channel_tcgplayer_listing_sku")
            ? sql.replace(
                "ORDER BY channel_listing_id",
                "AND external_listing_id LIKE '%Near Mint' ORDER BY channel_listing_id",
              )
            : sql,
          values,
        ),
    };
    await expect(assertion(conditionMutant, { kind: "mapped" })).rejects.toThrow();
    await link("101", "Near Mint", "duplicate");
    await assertion(pools.channels, { kind: "unmappable", reason: "duplicate-link" });
    const firstMutant: import("@chase-sets/event-core-postgres").PgQueryable = {
      query: <Row>(sql: string, values?: readonly unknown[]) =>
        pools.channels.query<Row>(
          sql.includes("channel_tcgplayer_listing_sku") ? sql.replace("LIMIT 2", "LIMIT 1") : sql,
          values,
        ),
    };
    await expect(assertion(firstMutant, { kind: "unmappable", reason: "duplicate-link" })).rejects.toThrow();
  });

  it("tcgplayer-order-target-resolution: wrong-family mutant fails the SKU-only assertion", async () => {
    await pools.channels.query(`UPDATE channels_channel_listing_links SET external_listing_id=$1`, [
      tcgplayerExternalListingId("202", "Near Mint"),
    ]);
    const assertion = async (db: import("@chase-sets/event-core-postgres").PgQueryable) =>
      expect(
        await resolveTcgplayerOrderSaleTarget(db, {
          accountId: "account-1",
          connectionId: "connection-1",
          skuId: "101",
          soldAt: order.soldAt,
        }),
      ).toEqual({ kind: "unmappable", reason: "link-not-found" });
    await assertion(pools.channels);
    const wrongFamily: import("@chase-sets/event-core-postgres").PgQueryable = {
      query: <Row>(sql: string, values?: readonly unknown[]) =>
        pools.channels.query<Row>(
          sql,
          sql.includes("channel_tcgplayer_listing_sku") ? ["connection-1", "202"] : values,
        ),
    };
    await expect(assertion(wrongFamily)).rejects.toThrow();
  });

  it.each(["connector", "inline-control", "drift-writer-mutant"])(
    "tcgplayer-order-unmapped: real health authority isolates connector attention, mode=%s",
    async (mode) => {
      const inlineControl = mode === "inline-control";
      const poisoned = mode !== "connector";
      await admit({ ...order, orderNumber: "unmapped", lines: [{ ...order.lines[0]!, skuId: "103" }] });
      await admit(order);
      await runtime().interpretConnection("connection-1");
      expect(await sales()).toHaveLength(1);
      if (mode === "drift-writer-mutant") {
        // Inject the forbidden connector finding effect into the disposable DB, then exercise real health.
        await pools.channels.query(
          `INSERT INTO channel_reconciliation_findings
          (connection_id,finding_id,run_generation,kind,fingerprint,open,safe_reason,updated_at,revision)
          VALUES ('connection-1','synthetic-connector-mutant',1,'unmappable-sale',$1,true,'link-not-found',now(),1)`,
          ["a".repeat(64)],
        );
      }
      // An empty, fully observed listing set isolates the only governing difference: the sale finding sink.
      await pools.channels.query(`DELETE FROM channels_channel_listing_links`);
      const services = channelsModule.createServices(pools.channels, { channelSaleRecorder: recorder() });
      const connection = { accountId: "account-1", connectionId: "connection-1" };
      const inlineSales: readonly ChannelSaleLineV1[] = inlineControl
        ? [
            {
              saleKey: {
                version: "v1",
                providerKey: "tcgplayer",
                sellerEnvironmentLineage: "synthetic-inline",
                orderLineIdentity: "synthetic-inline-line",
              },
              externalListingId: "unmapped",
              externalOfferId: null,
              requestedQuantity: 1,
            },
          ]
        : [];
      const registry = createChannelProviderRegistry([
        {
          identity: { providerKey: "tcgplayer", environment: "sandbox" },
          setup: {
            providerKey: "tcgplayer",
            environment: "sandbox",
            requirements: { credential: "not-required", requiredPolicyKeys: [], binding: "one-or-more-current" },
          },
          publication: {
            execution: "inline",
            publishListing: async () => ({ kind: "succeeded", externalListingId: "unused" }),
            updatePriceQuantity: async () => ({ kind: "succeeded", externalListingId: "unused" }),
            delistListing: async () => ({ kind: "succeeded", externalListingId: "unused" }),
            fetchChannelState: async () => ({
              kind: "complete",
              items: [],
              collectedCount: 0,
              authorityTotal: 0,
              pageCount: 1,
            }),
            fetchSales: async () => ({
              kind: "complete",
              lines: inlineSales,
              collectedCount: inlineSales.length,
              authorityTotal: inlineSales.length,
              pageCount: 1,
            }),
          },
        },
      ]);
      const reconcile = createChannelReconciliationRuntime({
        db: pools.channels,
        eventStore: createPostgresEventStore({ pool: pools.channels }),
        outboundSync: {
          enqueueReconciliationRepair: async () => null,
          enqueueRepush: async () => null,
          readOutboundOperationsByIds: async () => [],
        },
        channelSaleRecorder: recorder(),
        resolvePolicy: async () => ({ value: CHANNEL_RECONCILIATION_POLICY_FALLBACK, revision: 0 }),
        resolveKillSwitch: async () => ({ heldProviderKeys: [], heldConnectionIds: [] }),
      });
      for (let pass = 0; pass < channelHealthPolicy.defaultValue.consecutiveFailureThreshold; pass++) {
        const healthAuthority = (await services.connectionHealth.readConnectionHealth(connection)).health;
        const result = await reconcile.reconcileConnection(
          { connectionId: "connection-1", registry, sourceAttempt: 1, healthAuthority },
          context,
        );
        expect(result.clean).toBe(!poisoned);
        if (mode === "drift-writer-mutant") expect(() => expect(result.clean).toBe(true)).toThrow();
        await reconcile.deliverHealthObservations(services.connectionHealth, () => context);
      }
      const health = await services.connectionHealth.readConnectionHealth(connection);
      expect(health.systemPaused).toBe(poisoned);
      expect(health.health.state === "failing").toBe(poisoned);
      const contributions = await readConnectionAttention(pools.channels, connection);
      expect(contributions[0]?.orders?.items.some((item) => item.externalOrderReference === "unmapped")).toBe(true);
    },
  );

  it("tcgplayer-order-dedupe: overlapping reordered pulls and two lines commit once per immutable line", async () => {
    const two = { ...order, lines: [...order.lines, { ...order.lines[0]!, skuId: "102" }] };
    await link("102", "Lightly Played");
    await admit({ ...two, pullId: "second" });
    await admit(two);
    await Promise.all([runtime().interpretConnection("connection-1"), runtime().interpretConnection("connection-1")]);
    expect(await sales()).toHaveLength(2);
    expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([2, 2]);
  });

  it.each(["before-record", "after-record"] as const)(
    "tcgplayer-order-dedupe: recovers crash %s with the exact sale key",
    async (window) => {
      const record = recorder();
      let crashed = false;
      await admit(order);
      const crashing: RecordExternalChannelSale = async (command) => {
        if (window === "before-record" && !crashed) {
          crashed = true;
          throw new Error("synthetic-crash");
        }
        const result = await record(command);
        if (!crashed) {
          crashed = true;
          throw new Error("synthetic-crash");
        }
        return result;
      };
      await expect(runtime(crashing).interpretConnection("connection-1")).rejects.toThrow("synthetic-crash");
      await runtime().interpretConnection("connection-1");
      expect(await sales()).toHaveLength(1);
      expect((await observations())[0]?.state).toBe("completed");
    },
  );

  it.each([
    ["product:101", "Near Mint"],
    ["product:101", "Unicode 😀: condition"],
    ["101", "Near Mint"],
    ["101", "Damaged"],
    ["101", "Unicode 😀: condition"],
  ])(
    "tcgplayer-order-target-resolution: key %s matches its SKU without Condition predicate %s",
    async (externalKey, condition) => {
      await pools.channels.query(`UPDATE channels_channel_listing_links SET external_listing_id=$1`, [
        tcgplayerExternalListingId(externalKey, condition),
      ]);
      await expect(resolve()).resolves.toMatchObject({ kind: "mapped", inventoryItemId: "item-1" });
    },
  );

  it("tcgplayer-order-target-resolution: ambiguity precedes target joins and retired links are excluded", async () => {
    await link("101", "Damaged", "second");
    await pools.channels.query(`DELETE FROM channels_listing_publication_facts WHERE listing_id='listing-second'`);
    expect(await resolve()).toEqual({ kind: "unmappable", reason: "duplicate-link" });
    await pools.channels.query(
      `UPDATE channels_channel_listing_links SET last_desired_intent='delist',publish_state='delisted' WHERE channel_listing_id='link-second'`,
    );
    expect(await resolve()).toMatchObject({ kind: "mapped" });
  });

  it.each([
    "tcgplayer:3:202:9:Near Mint",
    "tcgplayer:2:101:9:Near Mint",
    "tcgplayer:3:101:8:Near Mint",
    "tcgplayer:3:101:9:Near Mintjunk",
    "tcgplayer:11:product:202:9:Near Mint",
    "tcgplayer:3:product:101:9:Near Mint",
    "tcgplayer:11:product:101:8:Near Mint",
    "tcgplayer:11:product:101:9:Near Mintjunk",
    "tcgplayer:12:product:0101:9:Near Mint",
    "tcgplayer:19:product:product:101:9:Near Mint",
    "tcgplayer:7:sku:101:9:Near Mint",
    "tcgplayer:8:product::9:Near Mint",
  ])("tcgplayer-order-target-resolution: wrong family or malformed encoding refuses %s", async (identity) => {
    await pools.channels.query(`UPDATE channels_channel_listing_links SET external_listing_id=$1`, [identity]);
    expect(await resolve()).toEqual({ kind: "unmappable", reason: "link-not-found" });
  });

  it("tcgplayer-order-unmapped: mapping repair after payload expiry resolves only that order gap", async () => {
    await admit({ ...order, orderNumber: "unmapped", lines: [{ ...order.lines[0]!, skuId: "103" }] });
    await admit({ ...order, orderNumber: "other", lines: [{ ...order.lines[0]!, skuId: "104" }] });
    await admit(order);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    expect(
      (await readConnectionAttention(pools.channels, { accountId: "account-1" }))[0]?.orders?.items.map(
        (item) => item.externalOrderReference,
      ),
    ).toContain("unmapped");
    await pools.channels.query(`DELETE FROM channel_connector_inbound_payloads`);
    await link("103", "Near Mint");
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(2);
    const open = await pools.channels.query<{
      order_reference: string;
    }>(`SELECT order_reference FROM channel_order_attention
      WHERE reason='tcgplayer-order-unmapped' AND resolved_at IS NULL`);
    expect(open.rows).toEqual([{ order_reference: "other" }]);
    expect((await pools.channels.query(`SELECT 1 FROM channel_reconciliation_findings`)).rows).toHaveLength(0);
  });

  it.each([1000, 30000])(
    "tcgplayer-sale-backdating records sold-at at age %s without drift or replay churn",
    async (age) => {
      const soldAt = new Date(Date.now() - age).toISOString();
      await admit({ ...order, soldAt });
      await runtime(undefined, 10000).interpretConnection("connection-1");
      const [sale] = await sales();
      expect(sale?.payload.soldAt).toBe(soldAt);
      const attention = await pools.channels.query(
        `SELECT * FROM channel_order_attention WHERE reason='backdated-sale'`,
      );
      expect(attention.rows).toHaveLength(age >= 10000 ? 1 : 0);
      const before = await effects();
      await runtime(undefined, 10000).interpretConnection("connection-1");
      expect(await effects()).toEqual(before);
      expect((await pools.channels.query(`SELECT 1 FROM channel_reconciliation_findings`)).rows).toHaveLength(0);
    },
  );

  it.each([true, false])(
    "tcgplayer-order-completeness: summary-first=%s converges without assuming detail atomicity",
    async (summaryFirst) => {
      const summary = {
        version: 1,
        kind: "summary",
        pullId: order.pullId,
        totalOrders: 1,
        pages: [{ offset: 0, count: 1, totalOrders: 1 }],
        range: { from: "2026-09-01T00:00:00Z", to: "2026-10-01T00:00:00Z" },
        filter: "all",
        completion: "complete",
        unknownReason: null,
      } as const;
      await admit(summaryFirst ? summary : order);
      await runtime().interpretConnection("connection-1");
      expect((await pulls())[0]?.state).toBe("unknown");
      await admit(summaryFirst ? order : summary);
      await runtime().interpretConnection("connection-1");
      expect((await pulls())[0]).toMatchObject({
        state: "complete",
        order_count: 1,
        line_count: 1,
        sale_count: 1,
        gap_count: 0,
      });
      const before = await effects();
      await runtime().interpretConnection("connection-1");
      expect(await effects()).toEqual(before);
    },
  );

  it("tcgplayer-order-steady-state: uninterpreted expired content records no sale; expired claim resumes", async () => {
    await admit(order);
    await pools.channels.query(`DELETE FROM channel_connector_inbound_payloads`);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(0);
    expect((await observations())[0]?.state).toBe("expired");
    await admit({ ...order, pullId: "new-pull" });
    await pools.channels.query(`UPDATE channel_order_consumer SET owner='dead',lease_until=now()-interval '1 minute'`);
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
  });

  it("tcgplayer-order-steady-state: a stale processor cannot erase the replacement owner's completion", async () => {
    await admit(order);
    let signal!: () => void;
    const entered = new Promise<void>((resolve) => {
      signal = resolve;
    });
    let resume!: () => void;
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const record = recorder();
    const first = runtime(async (command) => {
      const result = await record(command);
      signal();
      await released;
      return result;
    }).interpretConnection("connection-1");
    const firstOutcome = first.catch((error: unknown) => error);
    await entered;
    await pools.channels.query(`UPDATE channel_order_consumer SET lease_until=now()-interval '1 second'`);
    await runtime().interpretConnection("connection-1");
    const before = await effects();
    resume();
    expect(await firstOutcome).toMatchObject({ message: "tcgplayer-order-claim-lost" });
    expect(await effects()).toEqual(before);
    expect(await sales()).toHaveLength(1);
  });

  describe("an order whose sale cannot be recorded", () => {
    const refused = "synthetic refusal";
    /** Fails for these orders the way an item whose stock history can't be read does. */
    function failingFor(failing: ReadonlySet<string>, tried: string[] = []): RecordExternalChannelSale {
      const record = recorder();
      return async (command) => {
        const orderNumber = String(JSON.parse(command.saleKey.orderLineIdentity)[1]);
        tried.push(orderNumber);
        if (failing.has(orderNumber)) throw new Error(refused);
        return record(command);
      };
    }
    const numbered = (orderNumber: string, quantity = 1) => ({
      ...order,
      orderNumber,
      lines: [{ ...order.lines[0]!, quantity }],
    });
    const reads = async () =>
      (
        await pools.channels.query<{ order_reference: string; state: string }>(
          `SELECT order_reference,state FROM channel_order_observations ORDER BY sequence`,
        )
      ).rows.map((row) => `${row.order_reference} ${row.state}`);

    it("does not hold back the orders after it, and is tried again after them", async () => {
      await admit(numbered("BROKEN"));
      await admit(numbered("NEXT"));
      const failing = new Set(["BROKEN"]);
      const tried: string[] = [];
      const orders = runtime(failingFor(failing, tried));
      const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(warned.mock.calls).toEqual([
        [
          "[channels] a TCGplayer order could not be interpreted",
          { connectionId: "connection-1", providerEventId: expect.any(String), errorName: "Error", errorCode: null },
        ],
      ]);
      expect(JSON.stringify(warned.mock.calls)).not.toMatch(/BROKEN|synthetic refusal/);
      warned.mockRestore();
      expect(await reads()).toEqual(["BROKEN processing", "NEXT completed"]);
      expect(await sales()).toHaveLength(1);

      await admit(numbered("NEWER"));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(tried).toEqual(["BROKEN", "NEXT", "NEWER", "BROKEN"]);
      expect(await sales()).toHaveLength(2);

      failing.clear();
      await orders.interpretConnection("connection-1");
      expect(await reads()).toEqual(["BROKEN completed", "NEXT completed", "NEWER completed"]);
      expect(await sales()).toHaveLength(3);
    });

    it("keeps that order's later reads behind it, also one that arrives after it failed", async () => {
      await admit(numbered("BROKEN", 2));
      await admit({ ...numbered("BROKEN", 1), pullId: "second-pull" });
      const failing = new Set(["BROKEN"]);
      const tried: string[] = [];
      const orders = runtime(failingFor(failing, tried));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(tried).toEqual(["BROKEN"]);

      await admit({ ...numbered("BROKEN"), pullId: "third-pull", cancelled: true });
      failing.clear();
      await orders.interpretConnection("connection-1");
      // The first read is the sale. What the later ones say is the seller's to check.
      expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([2]);
      expect(await openOrderAttention()).toEqual([
        { order_reference: "BROKEN", reason: "backdated-sale" },
        { order_reference: "BROKEN", reason: "tcgplayer-order-cancelled" },
        { order_reference: "BROKEN", reason: "tcgplayer-order-recording-refused" },
      ]);
    });

    it("ends a pass after five failures, and starts the next one with the orders it did not reach", async () => {
      const broken = Array.from({ length: 7 }, (_, index) => `BROKEN-${index + 1}`);
      for (const orderNumber of broken) await admit(numbered(orderNumber));
      await admit(numbered("NEXT"));
      const tried: string[] = [];
      const orders = runtime(failingFor(new Set(broken), tried));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(tried).toEqual(broken.slice(0, 5));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(tried.slice(5)).toEqual(["BROKEN-6", "BROKEN-7", "NEXT", "BROKEN-1", "BROKEN-2", "BROKEN-3"]);
      expect(await sales()).toHaveLength(1);
    });

    it("does not end the pass for other connections, which still reports it", async () => {
      await seedScheduledConnection("connection-2");
      await admit(numbered("BROKEN"));
      const read = vi.fn(createConnectorInboundReader(pools.channels));
      const scheduled = createTcgplayerOrderRuntime({
        db: pools.channels,
        channelSaleRecorder: failingFor(new Set(["BROKEN"])),
        channelSaleCanceller: canceller(),
        channelSaleHolds: holds(),
        readAdmittedConnectorInboundEvents: read,
        backdatingAttentionAfterMs: async () => 21600000,
      });
      await expect(scheduled.interpretDueConnections()).rejects.toThrow(refused);
      expect(read.mock.calls.map(([input]) => input.connectionId)).toEqual(["connection-1", "connection-2"]);
    });

    it("is tried again although new orders fill every pass", async () => {
      await admit(numbered("BROKEN"));
      const failing = new Set(["BROKEN"]);
      const orders = runtime(failingFor(failing));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      // A pass leaves a read without a record as it is, so these stay ahead of it as new orders would.
      await pools.channels.query(
        `INSERT INTO channel_order_observations (provider_event_id,connection_id,account_id,sequence,state,received_at)
         SELECT 'new-'||n,'connection-1','account-1',1000+n,'pending',now() FROM generate_series(1,150) AS n`,
      );

      failing.clear();
      expect(await orders.interpretConnection("connection-1")).toBe(100);
      expect(await sales()).toHaveLength(1);
    });

    it("leaves an order's reads in their order for the previous release, also one admitted later", async () => {
      await admit(numbered("BROKEN", 2));
      await admit({ ...numbered("BROKEN", 1), pullId: "second-pull" });
      const orders = runtime(failingFor(new Set(["BROKEN"])));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      await admit({ ...numbered("BROKEN"), pullId: "third-pull", cancelled: true });
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);

      // The statement the previous release takes observations by.
      const previous = await pools.channels.query<{ sequence: string; state: string }>(
        `SELECT provider_event_id,account_id,record,state,revision::text,received_at,sequence::text,line_outcomes,
          sale_started,sale_targets
        FROM channel_order_observations WHERE connection_id=$1 AND state IN ('pending','processing','gap')
        ORDER BY attempted_at,channel_order_observations.sequence LIMIT 100`,
        ["connection-1"],
      );
      expect(previous.rows.map((row) => row.state)).toEqual(["processing", "pending", "pending"]);
      const sequences = previous.rows.map((row) => Number(row.sequence));
      expect(sequences).toEqual([...sequences].sort((left, right) => left - right));
    });

    it("holds only its own SKU's higher quantities, and other listing changes for ten minutes", async () => {
      const db = pools.channels;
      await link("102", "Lightly Played");
      // Automatic sales are on, and the orders waiting to ship were read. Neither list is due while this runs.
      await db.query(
        `INSERT INTO channel_order_absorption (connection_id,account_id,absorb_from,updated_at)
         VALUES ('connection-1','account-1',now(),now())`,
      );
      await db.query(
        `INSERT INTO channel_order_history_scans
           (connection_id,account_id,scan_id,listing,total,status,due_at,last_attempt,new_orders_due_at,new_orders_read)
         VALUES ('connection-1','account-1',$1,false,0,'complete',now()+interval '1 day',now(),now()+interval '1 day',true)`,
        [crypto.randomUUID()],
      );
      await admit(numbered("BROKEN"));
      await admit({ ...order, orderNumber: "NEXT", lines: [{ ...order.lines[0]!, skuId: "102", quantity: 1 }] });
      const failing = new Set(["BROKEN"]);
      const orders = runtime(failingFor(failing));
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(await reads()).toEqual(["BROKEN processing", "NEXT completed"]);
      const { rows } = await db.query<{ received_at: Date }>(
        "SELECT max(received_at) AS received_at FROM channel_order_observations",
      );
      const after = (seconds: number) => new Date(rows[0]!.received_at.getTime() + seconds * 1000);
      const held = () => readRaiseHold(db, "connection-1", after(601));
      expect(await held()).toEqual({ reason: "sale-unrecorded", skus: ["101"] });
      expect(await salesReadBeforeChanges(db, "connection-1", after(590))).toBe(true);
      expect(await salesReadBeforeChanges(db, "connection-1", after(601))).toBe(false);

      // Trying it again does not start the ten minutes anew, and once it is recorded nothing is held.
      await expect(orders.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(await salesReadBeforeChanges(db, "connection-1", after(601))).toBe(false);
      failing.clear();
      await orders.interpretConnection("connection-1");
      expect(await held()).toBeNull();
      expect(await salesReadBeforeChanges(db, "connection-1", after(0))).toBe(false);
    });

    it("changes nothing more once another worker has taken the connection over", async () => {
      await admit(numbered("BROKEN"));
      await admit(numbered("NEXT"));
      const taken = runtime(async () => {
        await pools.channels.query(
          `UPDATE channel_order_consumer SET owner='other',revision=revision+1 WHERE connection_id='connection-1'`,
        );
        throw new Error(refused);
      });
      await expect(taken.interpretConnection("connection-1")).rejects.toThrow(refused);
      expect(await reads()).toEqual(["BROKEN processing", "NEXT pending"]);
      expect(await sales()).toHaveLength(0);
      const { rows } = await pools.channels.query(
        `SELECT 1 FROM channel_order_observations WHERE failed_at IS NOT NULL`,
      );
      expect(rows).toHaveLength(0);
    });
  });

  it("tcgplayer-order-unmapped: one repaired line cannot clear another line and repeated gaps do not churn attention", async () => {
    await admit({
      ...order,
      lines: [
        { ...order.lines[0]!, skuId: "103" },
        { ...order.lines[0]!, skuId: "104" },
      ],
    });
    await runtime().interpretConnection("connection-1");
    await link("103", "Near Mint");
    await runtime().interpretConnection("connection-1");
    const before = (
      await pools.channels.query(`SELECT * FROM channel_order_attention WHERE resolved_at IS NULL ORDER BY reason`)
    ).rows;
    expect(before).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: "tcgplayer-order-unmapped",
          affected_lines: [{ identity: '["202","104"]', detail: "link-not-found" }],
        }),
      ]),
    );
    await runtime().interpretConnection("connection-1");
    expect(
      (await pools.channels.query(`SELECT * FROM channel_order_attention WHERE resolved_at IS NULL ORDER BY reason`))
        .rows,
    ).toEqual(before);
  });

  it("tcgplayer-order-steady-state: cancellation attention stays open without reversal or replay writes", async () => {
    await admit({ ...order, cancelled: true, lines: [] });
    await runtime().interpretConnection("connection-1");
    const before = await effects();
    expect(
      (
        await pools.channels.query(
          `SELECT 1 FROM channel_order_attention WHERE reason='tcgplayer-order-cancelled' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toHaveLength(1);
    await runtime().interpretConnection("connection-1");
    expect(await effects()).toEqual(before);
    expect(await sales()).toHaveLength(0);
  });

  describe("a card listed with its photo under the SKU that sold", () => {
    const one = [{ ...order.lines[0]!, quantity: 1 }];
    const pass = (saleHolds?: ChannelSaleHolds) =>
      runtime(undefined, undefined, undefined, undefined, saleHolds).interpretConnection("connection-1");
    const soldItems = async () =>
      (await sales()).map((sale) => (sale.payload as unknown as { inventoryItemId: string }).inventoryItemId);
    async function soldOne() {
      const at = historyClock(5 * 3_600_000);
      await enableAutomaticSales(at(0));
      const sold = soldOrder("SOLD", at(5), { lines: one });
      const { end } = await readHistory(at, 10, [sold]);
      return { at, end, sold };
    }

    const choosable = async () =>
      (await ordersToCheck())?.orders.flatMap(
        (sold) => sold.cards?.flatMap(({ choices }) => choices.filter((choice) => choice.canChoose)) ?? [],
      );

    it("holds every card it could be, records nothing and asks once", async () => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const { at } = await soldOne();
      const ask = vi.fn(holds().hold);
      for (let time = 0; time < 2; time++) {
        await pass({ ...holds(), hold: ask });
        expect(await sales()).toEqual([]);
        expect(await heldStock()).toEqual({ "item-1": 1, "slab-1": 1 });
        expect(await openOrderAttention()).toEqual([
          { order_reference: "SOLD", reason: "tcgplayer-order-card-unclear" },
        ]);
      }
      expect(ask).toHaveBeenCalledTimes(2);
      expect((await ordersToCheck())?.orders).toMatchObject([
        {
          orderNumber: "SOLD",
          soldAt: at(5).toISOString(),
          reasons: ["which-card"],
          cards: [
            {
              productId: "202",
              skuId: "101",
              choices: [
                { inventoryItemId: "slab-1", title: "Synthetic slab", grade: "PSA 10", photo: true, canChoose: true },
                { inventoryItemId: "item-1", grade: null, photo: false, canChoose: true },
              ],
            },
          ],
        },
      ]);
    });

    it.each(["slab-1", "item-1"])(
      "records the sale on %s when the seller says so, and frees the other",
      async (chosen) => {
        await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
        const { at, end, sold } = await soldOne();
        await pass();
        expect(await chooseCard("SOLD", "item-of-nobody")).toBe("answered");
        expect((await ordersToCheck())?.count).toBe(1);
        expect(await chooseCard("SOLD", chosen)).toBe("answered");
        expect(await ordersToCheck()).toEqual({ count: 0, orders: [] });
        // The first answer stands.
        expect(await chooseCard("SOLD", chosen === "slab-1" ? "item-1" : "slab-1")).toBe("answered");
        for (let time = 0; time < 2; time++) {
          await pass();
          expect(await soldItems()).toEqual([chosen]);
          expect(await heldStock()).toEqual({});
          expect(await openOrderAttention()).toEqual([]);
        }
        expect(await soldFrom()).toEqual([chosen === "slab-1" ? "listing-slab-1" : "listing-101"]);
        await readHistory(at, end + 3601, [sold]);
        await pass();
        expect(await soldItems()).toEqual([chosen]);
        // Only the ordinary card was on the SKU's own row, whose quantity the sale explains.
        const facts = await readRecordedTcgplayerSaleFacts(pools.channels, {
          ...orderScope,
          from: at(0).toISOString(),
          to: at(60).toISOString(),
          maxLines: 10,
        });
        expect(facts).toEqual({
          kind: "known",
          quantities: chosen === "item-1" ? [{ skuId: "101", quantity: 1 }] : [],
        });
      },
    );

    it("finishes a choice whose recording stopped before the other card was free", async () => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      await soldOne();
      await pass();
      await chooseCard("SOLD", "slab-1");
      const stopped = new Error("synthetic stop");
      await expect(
        pass({
          ...holds(),
          release: async () => {
            throw stopped;
          },
        }),
      ).rejects.toThrow(stopped);
      expect(await soldItems()).toEqual(["slab-1"]);
      expect(await heldStock()).toEqual({ "item-1": 1 });
      await pass();
      expect(await soldItems()).toEqual(["slab-1"]);
      expect(await heldStock()).toEqual({});
      expect(await historyObservations()).toMatchObject([{ state: "completed" }]);
    });

    it.each([false, true])(
      "trusts no card again when a release stopped halfway and the line came back (answered: %s)",
      async (answered) => {
        await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
        const at = historyClock(5 * 3_600_000);
        await enableAutomaticSales(at(0));
        const sold = soldOrder("SOLD", at(5), { lines: [{ ...one[0]!, quantity: 2 }] });
        const { end } = await readHistory(at, 10, [sold]);
        await pass();
        if (answered) await chooseCard("SOLD", "item-1");
        await readHistory(at, end + 3601, [{ ...sold, lines: [] }]);
        const stopped = new Error("synthetic stop");
        await expect(
          pass({
            ...holds(),
            release: async (command) => {
              await holds().release(command);
              throw stopped;
            },
          }),
        ).rejects.toThrow(stopped);
        await readHistory(at, end + 9000, [sold]);
        for (let time = 0; time < 2; time++) {
          await pass();
          expect(await sales()).toEqual([]);
          expect(await heldStock()).toEqual({});
          expect(await choosable()).toEqual([]);
          expect(await openOrderAttention()).toMatchObject([{ reason: "tcgplayer-order-card-unclear" }]);
        }
      },
    );

    it("frees them all when TCGplayer cancels or the seller settles the stock by hand", async () => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const { at, end, sold } = await soldOne();
      const other = {
        ...sold,
        orderNumber: "HANDLED",
        soldAt: at(6).toISOString(),
        lines: [{ ...one[0]!, quantity: 3 }],
      };
      await readHistory(at, end + 3601, [sold, other]);
      await pass();
      // One slab can't be held twice; the ordinary copies cover both orders.
      expect((await ordersToCheck())?.count).toBe(2);
      expect(await answerOrder("HANDLED", "handled")).toBe("answered");
      await pass();
      expect(await heldStock()).toEqual({ "item-1": 1, "slab-1": 1 });
      await readHistory(at, end + 9000, [{ ...sold, status: "cancelled", refund: 1000 }, other]);
      for (let time = 0; time < 2; time++) {
        await pass();
        expect(await heldStock()).toEqual({});
        expect(await sales()).toEqual([]);
        expect(await openOrderAttention()).toEqual([]);
      }
    });

    it("never records two copies on the one card that has its own photo", async () => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const at = historyClock(5 * 3_600_000);
      await enableAutomaticSales(at(0));
      await readHistory(at, 10, [soldOrder("SOLD", at(5), { lines: [{ ...one[0]!, quantity: 2 }] })]);
      await pass();
      expect(await heldStock()).toEqual({ "item-1": 2, "slab-1": 1 });
      expect(await choosable()).toMatchObject([{ inventoryItemId: "item-1" }]);
      await chooseCard("SOLD", "slab-1");
      expect((await ordersToCheck())?.count).toBe(1);
      await chooseCard("SOLD", "item-1");
      await pass();
      expect(await soldItems()).toEqual(["item-1"]);
      expect(await heldStock()).toEqual({});
    });

    it.each([
      ["before the seller answers", false],
      ["after the seller answered", true],
    ])("leaves a line that grew %s to the seller", async (_name, answered) => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const { at, end, sold } = await soldOne();
      await pass();
      if (answered) await chooseCard("SOLD", "slab-1");
      await readHistory(at, end + 3601, [{ ...sold, lines: [{ ...one[0]!, quantity: 2 }] }]);
      await pass();
      expect(await sales()).toEqual([]);
      expect(await heldStock()).toEqual({ "item-1": 1, "slab-1": 1 });
      expect(await openOrderAttention()).toMatchObject([{ reason: "tcgplayer-order-card-unclear" }]);
      expect(await choosable()).toEqual([]);
      await answerOrder("SOLD", "handled");
      await pass();
      expect(await sales()).toEqual([]);
      expect(await heldStock()).toEqual({});
      expect(await openOrderAttention()).toEqual([]);
    });

    it("offers no card for several copies when Inventory could not hold them all", async () => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const at = historyClock(5 * 3_600_000);
      await enableAutomaticSales(at(0));
      await readHistory(at, 10, [soldOrder("SOLD", at(5), { lines: [{ ...one[0]!, quantity: 5_000 }] })]);
      await pass();
      expect(Object.keys(await heldStock())).toEqual(["item-1", "slab-1"]);
      expect(await choosable()).toEqual([]);
    });

    it.each([
      ["before the seller answers", false],
      ["after the seller answered", true],
    ])("offers no card of a line that left the order %s and came back", async (_name, answered) => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const { at, end, sold } = await soldOne();
      await pass();
      if (answered) await chooseCard("SOLD", "slab-1");
      await readHistory(at, end + 3601, [{ ...sold, lines: [] }]);
      await pass();
      await readHistory(at, end + 9000, [sold]);
      await pass();
      expect(await heldStock()).toEqual({});
      expect(await openOrderAttention()).toMatchObject([{ reason: "tcgplayer-order-card-unclear" }]);
      expect(await choosable()).toEqual([]);
      await chooseCard("SOLD", "slab-1");
      await pass();
      expect(await sales()).toEqual([]);
    });

    it.each([
      ["no longer names a line", []],
      ["names another card instead", [{ ...one[0]!, productId: "204", skuId: "103" }]],
    ])("frees them when a later read of the order %s", async (_name, lines) => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const { at, end, sold } = await soldOne();
      await pass();
      expect(await heldStock()).toEqual({ "item-1": 1, "slab-1": 1 });
      await readHistory(at, end + 3601, [{ ...sold, lines }]);
      await pass();
      expect(await heldStock()).toEqual({});
      expect(await sales()).toEqual([]);
    });

    it.each([
      ["the card with the photo", "channels_inventory_item_facts WHERE item_id='slab-1'"],
      ["the ordinary listing", "channels_listing_publication_facts WHERE listing_id='listing-101'"],
    ])("still asks about both when the facts of %s arrive late", async (_name, missing) => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const [table, where] = missing.split(" WHERE ");
      await pools.channels.query(`CREATE TABLE late_facts AS SELECT * FROM ${table} WHERE ${where}`);
      await pools.channels.query(`DELETE FROM ${table} WHERE ${where}`);
      await soldOne();
      await pass();
      expect(await sales()).toEqual([]);
      expect(await heldStock()).toMatchObject({ "slab-1": 1 });
      expect(await openOrderAttention()).toMatchObject([{ reason: "tcgplayer-order-card-unclear" }]);
      await pools.channels.query(`INSERT INTO ${table} SELECT * FROM late_facts`);
      await pools.channels.query("DROP TABLE late_facts");
      await pass();
      expect(await heldStock()).toEqual({ "item-1": 1, "slab-1": 1 });
      await chooseCard("SOLD", "slab-1");
      await pass();
      expect(await soldItems()).toEqual(["slab-1"]);
      expect(await heldStock()).toEqual({});
    });

    it("records at once when the photo listing is all that was for sale, and asks when the export shows more", async () => {
      const before = historyClock(6 * 3_600_000);
      await photoListing("slab-1", "103", before(0));
      await photoListing("slab-2", "104", before(0));
      await photoListing("slab-gone", "101", before(0), before(60));
      await photoListing("slab-later", "101", new Date());
      await seedLiveSnapshot(1, before(0), "connector-captured");
      await pools.channels.query(
        `INSERT INTO channel_inventory_snapshot_rows
          (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
           pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,
           captured_at,captured_at_source)
         VALUES ('cisn_absorption_1',1,'connection-1','tcgplayer','live','product:104','Near Mint',2,0,'10.00',1000,'USD',
           '{}',2,$1,$1,'connector-captured')`,
        [before(0)],
      );
      const at = historyClock(5 * 3_600_000);
      await enableAutomaticSales(at(0));
      const sku = (skuId: string) => ({ lines: [{ ...one[0]!, skuId }] });
      await readHistory(at, 10, [
        soldOrder("ONLY", at(5), sku("103")),
        soldOrder("EXPORTED", at(6), sku("104")),
        soldOrder("ORDINARY", at(7), sku("101")),
      ]);
      await pass();
      expect((await soldItems()).sort()).toEqual(["item-1", "slab-1"]);
      expect(await openOrderAttention()).toEqual([
        { order_reference: "EXPORTED", reason: "tcgplayer-order-card-unclear" },
      ]);
      expect(await heldStock()).toEqual({ "slab-2": 1 });
      // The seller looked this order up, so a count of the stock made since does not ask a second time.
      await chooseCard("EXPORTED", "slab-2", "104");
      await runtime(recorder(), undefined, async () => ({
        countedAt: at(0).toISOString(),
        correctedAt: at(60).toISOString(),
      })).interpretConnection("connection-1");
      expect(await soldItems()).toContain("slab-2");
      expect(await heldStock()).toEqual({});
      expect(await openOrderAttention()).toEqual([]);
    });

    it("packs nothing until the seller says which card, and then that one", async () => {
      await photoListing("slab-1", "101", historyClock(6 * 3_600_000)(0));
      const at = historyClock(5 * 3_600_000);
      await prepareFulfillment();
      await enableAutomaticSales(at(0));
      await readHistory(at, 10, [soldOrder("SOLD", at(5), { lines: one })], null, {
        SOLD: { type: "Standard (7-10 days)", shipTo: fulfillmentFixture().shipTo },
      });
      // Read hours ago, so it would be packed without a recorded sale, were it not for the question.
      // Packing may look first, before anyone asked, and the recording may stop between its steps.
      await fulfillment().interpretDueConnections();
      const stopped = new Error("synthetic stop");
      const stop = async () => {
        throw stopped;
      };
      await expect(pass({ ...holds(), hold: stop })).rejects.toThrow(stopped);
      await fulfillment().interpretDueConnections();
      expect(await fulfillmentEvents()).toEqual([]);
      await pass();
      for (let time = 0; time < 2; time++) await fulfillment().interpretDueConnections();
      expect(await fulfillmentEvents()).toEqual([]);
      expect(await listHeldChannelPickOrders(pools.channels, "account-1")).toEqual([
        { externalOrderReference: "SOLD", reason: "which-card" },
      ]);
      await chooseCard("SOLD", "slab-1");
      for (const event of await createPostgresEventStore({ pool: pools.inventory }).readStream({
        streamId: "inventory.item-slab-1",
      }))
        if (event.eventType === "inventory.item.created")
          await buildFulfillmentItemProjection(pools.channels)["inventory.item.created"]!(toTransportEvent(event));
      await pass();
      await fulfillment().interpretConnection("connection-1");
      expect(await listHeldChannelPickOrders(pools.channels, "account-1")).toEqual([]);
      expect((await fulfillmentEvents()).map((event) => event.payload)).toMatchObject([
        { externalOrderReference: "SOLD", lines: [{ inventoryItemId: "slab-1", itemTitle: "Synthetic item" }] },
      ]);
    });
  });
  describe("tells Inventory when TCGplayer cancels", () => {
    const cancelled = { ...order, pullId: "later-pull", cancelled: true };
    const pass = (cancel?: CancelExternalChannelSale, record?: RecordExternalChannelSale) =>
      runtime(record, undefined, undefined, cancel).interpretConnection("connection-1");

    it.each([
      ["with its lines", order.lines],
      ["without them", []],
    ])("a recorded sale once, from a read %s", async (_name, lines) => {
      await admit(order);
      await pass();
      expect(await cancellations()).toEqual([]);
      const cancel = vi.fn(canceller());
      await admit({ ...cancelled, lines });
      await pass(cancel);
      expect(await cancellations()).toEqual(["listing-101"]);
      await admit({ ...cancelled, pullId: "last-pull", lines });
      await pass(cancel);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await soldFrom()).toEqual(["listing-101"]);
    });

    it("again when a pass stopped before the read was done", async () => {
      await admit(order);
      await pass();
      await admit(cancelled);
      await expect(
        pass(async (command) => {
          await canceller()(command);
          throw new Error("stopped");
        }),
      ).rejects.toThrow("stopped");
      expect((await observations()).map(({ state }) => state)).toEqual(["completed", "processing"]);
      await pass();
      expect(await cancellations()).toEqual(["listing-101"]);
      expect((await observations()).every(({ state }) => state === "completed")).toBe(true);
    });

    it("about a sale whose own read finishes after the one that cancels it", async () => {
      await admit(order);
      const refuse = vi.fn(async () => ({ code: "external-channel-sale-conflict" }) as never);
      await pass(undefined, refuse);
      expect(await observations()).toEqual([{ state: "gap" }]);
      await admit(cancelled);
      const told: string[] = [];
      await pass(
        async (command) => {
          told.push(`cancel after ${(await sales()).length}`);
          await canceller()(command);
        },
        async (command) => {
          told.push("record");
          return recorder()(command);
        },
      );
      expect(told).toEqual(["cancel after 0", "record", "cancel after 1"]);
      expect(await cancellations()).toEqual(["listing-101"]);
    });

    it("nothing about a cancellation an earlier release has read", async () => {
      await admit(order);
      await pass();
      await admit(cancelled);
      // What an earlier release did with that read.
      await pass(async () => {});
      await admit({ ...cancelled, pullId: "last-pull" });
      await pass();
      expect(await cancellations()).toEqual([]);
    });

    it("each sale once, however many reads the order has and whichever began it", async () => {
      const second = { ...order.lines[0]!, skuId: "102" };
      const many = (first: number, last: number, record: unknown, started: readonly string[]) =>
        pools.channels.query(
          `INSERT INTO channel_order_observations
             (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,sale_started,received_at)
           SELECT 'many-'||n,'connection-1','account-1',n,'pull-'||n,$1,$2::jsonb,'completed',$3::jsonb,now()
           FROM generate_series($4::int,$5::int) AS n`,
          [order.orderNumber, JSON.stringify(record), JSON.stringify(started), first, last],
        );
      const identity = (line: (typeof order.lines)[number]) => JSON.stringify([line.productId, line.skuId]);
      // Only the oldest read has the second line.
      await many(1000, 1000, { ...order, lines: [order.lines[0], second] }, [identity(second)]);
      await many(1001, 1600, order, [identity(order.lines[0]!)]);
      await many(1601, 2200, order, []);
      await admit(cancelled);
      const cancel = vi.fn<CancelExternalChannelSale>(async () => {});
      await pass(cancel);
      expect(
        cancel.mock.calls.map(([{ saleKey }]) => (JSON.parse(saleKey.orderLineIdentity) as string[]).slice(1)).sort(),
      ).toEqual([
        [order.orderNumber, order.lines[0]!.productId, order.lines[0]!.skuId],
        [order.orderNumber, order.lines[0]!.productId, "102"],
      ]);
    });
  });

  it("tcgplayer-order-steady-state: conflicting facts keep first committed sale and an independent gap", async () => {
    await admit(order);
    await runtime().interpretConnection("connection-1");
    await admit({ ...order, pullId: "new-pull", lines: [{ ...order.lines[0]!, quantity: 9 }] });
    await runtime().interpretConnection("connection-1");
    expect(await sales()).toHaveLength(1);
    expect((await sales())[0]?.payload.requestedQuantity).toBe(2);
    expect(
      (
        await pools.channels.query(
          `SELECT 1 FROM channel_order_attention WHERE reason='tcgplayer-order-recording-refused' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toHaveLength(1);
  });
  it("tcgplayer-order-steady-state: reads waiting together are handled in the order they arrived, past 99 and past 999", async () => {
    const waiting = async (first: number, reads: readonly TcgplayerOrderRecord[]) => {
      await pools.channels.query(
        `ALTER TABLE channel_connector_inbound_events ALTER COLUMN admitted_sequence RESTART WITH ${first}`,
      );
      for (const read of reads) await admit(read);
    };
    const bought = { ...order, orderNumber: "CANCELLED-LATER" };
    await waiting(99, [bought, { ...bought, pullId: "later-pull", cancelled: true }]);
    const changed = { ...order, orderNumber: "CHANGED-LATER" };
    await waiting(999, [changed, { ...changed, pullId: "later-pull", lines: [{ ...order.lines[0]!, quantity: 1 }] }]);
    await runtime().interpretConnection("connection-1");
    // Each order's first read is the sale; what a later read says is the seller's to check.
    expect((await sales()).map((sale) => sale.payload.requestedQuantity)).toEqual([2, 2]);
    expect(await openOrderAttention()).toEqual([
      { order_reference: "CANCELLED-LATER", reason: "backdated-sale" },
      { order_reference: "CANCELLED-LATER", reason: "tcgplayer-order-cancelled" },
      { order_reference: "CHANGED-LATER", reason: "backdated-sale" },
      { order_reference: "CHANGED-LATER", reason: "tcgplayer-order-recording-refused" },
    ]);
  });
  it("history-absorption: a read of an order with very many reads still sees the newest one", async () => {
    const at = historyClock(2 * 3_600_000);
    await enableAutomaticSales(at(0));
    const record = {
      ...order,
      pullId: historyAbsorptionPullId,
      orderNumber: "MANY",
      soldAt: at(5).toISOString(),
    };
    await pools.channels.query(
      `INSERT INTO channel_order_observations
         (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,received_at)
       SELECT 'many-'||n,'connection-1','account-1',n,$1,'MANY',$2::jsonb,
         CASE n WHEN 999 THEN 'pending' ELSE 'completed' END,now() FROM generate_series(0,1000) AS n`,
      [historyAbsorptionPullId, JSON.stringify(record)],
    );
    await runtime().interpretConnection("connection-1");
    // Read 1000 replaced read 999, so read 999 has nothing left to do or to ask.
    expect((await historyObservations()).filter((row) => row.state !== "completed")).toEqual([]);
    expect(await openOrderAttention()).toEqual([]);
    expect(await sales()).toHaveLength(0);
  });
  it("channel-order-observation-idempotency: admission crash, concurrent interpretation and changed cancellation publish once", async () => {
    await prepareFulfillment();
    await admit(order);
    await runtime().interpretConnection("connection-1");
    await admitFulfillment(fulfillmentFixture());
    expect(await fulfillmentEvents()).toHaveLength(0);
    const lock = await pools.channels.connect();
    await lock.query("BEGIN");
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["channels.fulfillment:connection-1"]);
    const workers = Promise.all([
      fulfillment().interpretConnection("connection-1"),
      fulfillment().interpretConnection("connection-1"),
    ]);
    try {
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting < 2; attempt++) {
        waiting = Number(
          (
            await pools.channels.query<{ count: string }>(`SELECT count(*)::text AS count FROM pg_locks
          WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)
          ).rows[0]!.count,
        );
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBeGreaterThanOrEqual(2);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    await workers;
    expect(await fulfillmentEvents()).toHaveLength(1);
    const before = await fulfillmentEffects();
    await admitFulfillment(fulfillmentFixture());
    expect(await fulfillment().interpretConnection("connection-1")).toBe(0);
    expect(await fulfillmentEffects()).toEqual(before);
    const cancelled: ChannelOrderFulfillmentObservation = {
      version: 1,
      variant: "status-only",
      providerKey: "tcgplayer",
      externalOrderReference: order.orderNumber,
      providerOrderStatus: { surface: "list", value: "Canceled" },
      revision: "synthetic-cancelled-revision",
    };
    await admitFulfillment(cancelled);
    await Promise.all([
      fulfillment().interpretConnection("connection-1"),
      fulfillment().interpretConnection("connection-1"),
    ]);
    const events = await fulfillmentEvents();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      event_type: "channels.order-fulfillment-observation.status-changed",
      payload: { status: "cancelled" },
    });
    expect(Object.keys(events[1]!.payload).sort()).toEqual([
      "accountId",
      "connectionId",
      "externalOrderReference",
      "providerKey",
      "status",
    ]);
  });

  it("channel-order-observation-await-and-unmapped: #7030 and fulfillment attention writers interleave on one order without lost update", async () => {
    await prepareFulfillment();
    await pools.channels.query(`DELETE FROM channels_channel_listing_links`);
    await admit(order);
    await admitFulfillment(fulfillmentFixture());
    const lock = await pools.channels.connect();
    await lock.query("BEGIN");
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      JSON.stringify(["channels.order-attention", "connection-1", order.orderNumber]),
    ]);
    const writers = Promise.all([
      runtime().interpretConnection("connection-1"),
      fulfillment().interpretConnection("connection-1"),
    ]);
    try {
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting < 2; attempt++) {
        waiting = Number(
          (
            await pools.channels.query<{ count: string }>(`SELECT count(*)::text AS count FROM pg_locks
          WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)
          ).rows[0]!.count,
        );
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBeGreaterThanOrEqual(2);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    await writers;
    expect(
      (
        await pools.channels.query(
          `SELECT reason FROM channel_order_attention WHERE order_reference=$1 AND resolved_at IS NULL ORDER BY reason`,
          [order.orderNumber],
        )
      ).rows,
    ).toEqual([{ reason: "tcgplayer-order-unmapped" }]);
  });

  it("channel-order-observation-sale-key-equality: live sale source is required, storage comes from the committed sale", async () => {
    await prepareFulfillment();
    await admit(order);
    await admitFulfillment(fulfillmentFixture());
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toHaveLength(0); // Omission control: admission is not a committed sale.
    await runtime().interpretConnection("connection-1");
    await pools.channels.query(`UPDATE channels_inventory_item_facts SET storage_location_id='location-moved'`);
    await pools.channels.query(
      `UPDATE channel_connections SET bindings='[{"storageLocationId":"location-moved","revision":1}]'`,
    );
    const saleStream = (
      await pools.channels.query<{ stream_id: string }>(
        `SELECT committed_sale->>'saleStreamId' AS stream_id FROM channel_order_lines`,
      )
    ).rows[0]!.stream_id;
    const saleEvent = (
      await createPostgresEventStore({ pool: pools.inventory }).readStream({ streamId: saleStream })
    ).find((event) => event.eventType === "inventory.external-channel-sale.recorded");
    expect(saleEvent).toBeDefined();
    await buildFulfillmentObservationReactions(fulfillment())["inventory.external-channel-sale.recorded"]!(
      toTransportEvent(saleEvent!),
    );
    const accepted = (await fulfillmentEvents())[0]!.payload;
    const committed = (
      await pools.channels.query<{ committed_sale: { saleKey: unknown } }>(
        `SELECT committed_sale FROM channel_order_lines`,
      )
    ).rows[0]!.committed_sale;
    expect(accepted.lines).toEqual([
      expect.objectContaining({
        saleKey: committed.saleKey,
        storageLocationId: "location-1",
        inventoryItemId: "item-1",
        productId: "catalog-1::raw",
      }),
    ]);
    const changed = fulfillmentFixture("another-order");
    await admitFulfillment({
      ...changed,
      lines: [{ ...changed.lines[0]!, providerOrderLineIdentity: changed.lines[0]!.providerOrderLineIdentity + "x" }],
    });
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toHaveLength(1);
    expect(
      (
        await pools.channels.query(
          `SELECT state,reason FROM channel_fulfillment_observations WHERE order_reference='another-order'`,
        )
      ).rows,
    ).toEqual([{ state: "awaiting-sale", reason: "sale-not-found" }]);
  });

  it("channel-order-observation-await-and-unmapped: bad orders stay local, mapping repair preserves unrelated work", async () => {
    await prepareFulfillment();
    await pools.channels.query(`DELETE FROM channels_channel_listing_links`);
    await admitFulfillment(fulfillmentFixture());
    await admitFulfillment(
      fulfillmentFixture("unrelated-bad-order"),
      new Date(Date.now() - 25 * 3600000).toISOString(),
    );
    await fulfillment().interpretConnection("connection-1");
    expect(
      (
        await pools.channels.query(
          `SELECT order_reference,reason FROM channel_order_attention
          WHERE resolved_at IS NULL AND reason LIKE 'channel-order-%' ORDER BY order_reference,reason`,
        )
      ).rows,
    ).toEqual([
      { order_reference: "synthetic-order", reason: "channel-order-unmapped" },
      { order_reference: "unrelated-bad-order", reason: "channel-order-unmapped" },
    ]);
    const snapshot = await fulfillmentEffects();
    for (let index = 0; index < 3; index++) await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEffects()).toEqual(snapshot);
    const healthBefore = await pools.channels.query(`SELECT * FROM channel_connection_health`);
    await pools.channels.query(
      `INSERT INTO channel_order_attention VALUES ('account-1','connection-1','manual-order','backdated-sale',1,'[]',now(),NULL)`,
    );
    await pools.channels.query(`DELETE FROM channels_listing_publication_facts`);
    await link("101", "Near Mint");
    await pools.channels.query(`UPDATE channels_listing_publication_facts SET item_title='Synthetic item'`);
    await admit(order);
    await runtime().interpretConnection("connection-1");
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toHaveLength(1);
    expect(
      (
        await pools.channels.query(
          `SELECT reason FROM channel_order_attention WHERE order_reference='synthetic-order' AND resolved_at IS NULL`,
        )
      ).rows,
    ).not.toContainEqual({ reason: "channel-order-unmapped" });
    expect(
      (await pools.channels.query(`SELECT order_reference FROM channel_order_attention WHERE resolved_at IS NULL`))
        .rows,
    ).toEqual(
      expect.arrayContaining([{ order_reference: "unrelated-bad-order" }, { order_reference: "manual-order" }]),
    );
    expect((await pools.channels.query(`SELECT * FROM channel_connection_health`)).rows).toEqual(healthBefore.rows);
    expect((await pools.channels.query(`SELECT status FROM channel_connections`)).rows).toEqual([{ status: "active" }]);
    const source = createChannelActionAttentionSourceFromReadModel(pools.channels);
    const visible = await source.load({ accountId: "account-1", now: new Date().toISOString() });
    expect(visible).toHaveLength(1);
    expect(visible[0]!.source).toBe("channel-action");
  });

  it("channel-order-observation-sale-absent: day-after is inert, late exact sale recovers both waiting states", async () => {
    await prepareFulfillment();
    await admitFulfillment(fulfillmentFixture(), new Date(Date.now() - 25 * 3600000).toISOString());
    await fulfillment().interpretConnection("connection-1");
    expect(
      (
        await pools.channels.query(
          `SELECT order_reference,generation::int AS generation FROM channel_order_attention
          WHERE reason='channel-order-sale-absent' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toEqual([{ order_reference: "synthetic-order", generation: 1 }]);
    expect((await pools.channels.query(`SELECT state FROM channel_fulfillment_observations`)).rows).toEqual([
      { state: "sale-absent" },
    ]);
    const before = await fulfillmentEffects();
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEffects()).toEqual(before);
    await admit(order);
    await runtime().interpretConnection("connection-1");
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toHaveLength(1);
    expect(
      (
        await pools.channels.query(
          `SELECT 1 FROM channel_order_attention WHERE reason='channel-order-sale-absent' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toEqual([]);
  });

  it("channel-order-observation-closed-schema: malformed admitted bytes write no domain/event state", async () => {
    const envelope = await composeChannelOrderFulfillmentInbound(fulfillmentFixture());
    const before = await fulfillmentEffects();
    await withPgTransaction(pools.channels, (db) =>
      admitConnectorInbound(
        db,
        "connection-1",
        {
          ...envelope,
          payload: {
            version: 1,
            records: [{ ...fulfillmentFixture(), currency: { code: "USD" }, extra: "synthetic-sensitive-sentinel" }],
          },
        },
        new Date().toISOString(),
      ),
    );
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEffects()).toEqual(before);
    expect(await fulfillmentEvents()).toEqual([]);
  });

  it("channel-order-observation-steady-state: changed full content cannot replace what was accepted", async () => {
    await prepareFulfillment();
    await admit(order);
    await runtime().interpretConnection("connection-1");
    await admitFulfillment(fulfillmentFixture());
    await fulfillment().interpretConnection("connection-1");
    const original = await fulfillmentEvents();
    await admitFulfillment({ ...fulfillmentFixture(), shippingAmount: "4.00" });
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toEqual(original);
    expect(
      (
        await pools.channels.query(
          `SELECT reason FROM channel_order_attention WHERE reason='tcgplayer-order-recording-refused' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toHaveLength(1);
    const before = await fulfillmentEffects();
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEffects()).toEqual(before);
  });

  it("channel-order-observation-steady-state: cancellation before acceptance resolves waiting attention without publishing", async () => {
    await prepareFulfillment();
    await admitFulfillment(fulfillmentFixture(), new Date(Date.now() - 25 * 3600000).toISOString());
    await fulfillment().interpretConnection("connection-1");
    expect(
      (
        await pools.channels.query(
          `SELECT order_reference,generation::int AS generation FROM channel_order_attention
          WHERE reason='channel-order-sale-absent' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toEqual([{ order_reference: "synthetic-order", generation: 1 }]);
    await admitFulfillment({ ...fulfillmentFixture(), providerOrderStatus: { surface: "list", value: "Canceled" } });
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toEqual([]);
    expect(
      (
        await pools.channels.query(
          `SELECT 1 FROM channel_order_attention WHERE reason='channel-order-sale-absent' AND resolved_at IS NULL`,
        )
      ).rows,
    ).toEqual([]);
    const before = await fulfillmentEffects();
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEffects()).toEqual(before);
  });

  it("channel-order-observation-idempotency: publication failure rolls back and pending input resumes", async () => {
    await prepareFulfillment();
    await admit(order);
    await runtime().interpretConnection("connection-1");
    await admitFulfillment(fulfillmentFixture());
    const store = createPostgresEventStore({ pool: pools.channels });
    vi.spyOn(store, "appendToStreamInTransaction").mockRejectedValueOnce(new Error("synthetic-projector-crash"));
    const crashed = createFulfillmentObservationRuntime({
      db: pools.channels,
      eventStore: store,
      readAdmittedConnectorInboundEvents: createConnectorInboundReader(pools.channels),
      askShipTo: async () => [],
    });
    await expect(crashed.interpretConnection("connection-1")).rejects.toThrow("synthetic-projector-crash");
    expect(await fulfillmentEvents()).toEqual([]);
    expect((await pools.channels.query(`SELECT * FROM channel_fulfillment_orders`)).rows).toEqual([]);
    await fulfillment().interpretConnection("connection-1");
    expect(await fulfillmentEvents()).toHaveLength(1);
  });

  it("channel-order-observation-retention: deletes 91-day payload and candidates, retains 89-day bytes and dedupe", async () => {
    const old = fulfillmentFixture("old-order"),
      young = fulfillmentFixture("young-order");
    await admitFulfillment(old, new Date(Date.now() - 91 * 86400000).toISOString());
    await admitFulfillment(young, new Date(Date.now() - 89 * 86400000).toISOString());
    const envelope = await composeChannelOrderFulfillmentInbound(old);
    await pools.channels.query(`INSERT INTO channel_fulfillment_observations
      (provider_event_id,connection_id,account_id,order_reference,digest,sequence,state,received_at,changed_at)
      VALUES ('synthetic-expired-candidate','connection-1','account-1','old-order','digest',0,'refused',now()-interval '91 days',now())`);
    for (const sweep of channelsModule.retentionSweeps ?? []) await executeRetentionSweepBatch(pools.channels, sweep);
    const rows = (await pools.channels.query(`SELECT payload FROM channel_connector_inbound_payloads`)).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).toContain("young-order");
    expect((await pools.channels.query(`SELECT * FROM channel_fulfillment_observations`)).rows).toEqual([]);
    await admitFulfillment(old);
    expect((await pools.channels.query(`SELECT * FROM channel_connector_inbound_payloads`)).rows).toHaveLength(1);
    const read = await createConnectorInboundReader(pools.channels)({
      connectionId: "connection-1",
      inboundKind: envelope.inboundKind,
    });
    expect(read.events.find((event) => event.externalReference === envelope.externalReference)?.content).toEqual({
      state: "expired",
    });
  });
});

function fulfillment() {
  return channelsModule.createServices(pools.channels, { channelSaleRecorder: recorder() }).fulfillmentObservations;
}
async function prepareFulfillment() {
  await pools.channels.query(`UPDATE channels_listing_publication_facts SET item_title='Synthetic item'`);
  const events = await createPostgresEventStore({ pool: pools.inventory }).readStream({
    streamId: "inventory.item-item-1",
  });
  for (const event of events)
    await buildFulfillmentItemProjection(pools.channels)["inventory.item.created"]!(toTransportEvent(event));
}
async function admitFulfillment(
  observation: ChannelOrderFulfillmentObservation,
  receivedAt = new Date().toISOString(),
) {
  const envelope = await composeChannelOrderFulfillmentInbound(observation);
  await withPgTransaction(pools.channels, (db) => admitConnectorInbound(db, "connection-1", envelope, receivedAt));
}
async function fulfillmentEvents() {
  return (
    await pools.channels.query<{
      event_type: string;
      payload: Record<string, unknown>;
    }>(`SELECT event_type,payload FROM event_store_events
    WHERE event_type LIKE 'channels.order-fulfillment-observation.%' ORDER BY global_position`)
  ).rows;
}
async function fulfillmentEffects() {
  return (
    await pools.channels.query(`SELECT
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_fulfillment_observations t) AS observations,
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_fulfillment_orders t) AS orders,
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_order_attention t) AS attention,
    (SELECT count(*) FROM event_store_events) AS events`)
  ).rows;
}

async function pairedConnector() {
  await bootstrapContextDatabase(authModule, pools.auth);
  const actor = {
    userId: context.audit.performedByUserId!,
    accountId: context.audit.forAccountId!,
    tenantId: context.tenantId,
    sessionId: "ses_synthetic_connector",
    membershipId: "mem_synthetic_connector",
    roleKey: "owner" as ResolvedActor["roleKey"],
    permissions: ["channels.view", "channels.manage"],
  } satisfies ResolvedActor;
  await pools.auth.query(
    `INSERT INTO auth_identity_accounts (account_id,name,display_name,account_type,status,updated_at)
      VALUES ($1,'','Synthetic connector','personal','active',now())`,
    [actor.accountId],
  );
  await pools.auth.query(
    `INSERT INTO auth_identity_user_memberships (membership_id,user_id,account_id,role_key,role_permissions,status)
      VALUES ($1,$2,$3,'owner','["channels.manage","channels.view"]','active')`,
    [actor.membershipId, actor.userId, actor.accountId],
  );
  const auth = authModule.createServices(pools.auth, {});
  const redirectUri = "https://connector-loopback.invalid/callback";
  const oauth = createConnectorOAuthService(() => auth, { connectorRedirectUris: [redirectUri] });
  const services = channelsModule.createServices(pools.channels, {
    connectorOAuth: { ...oauth, resolveSeller: async () => actor },
    readChannelHealthHold: async () => false,
    channelSaleRecorder: recorder(),
  });
  async function pair() {
    const verifier = "synthetic-connector-pkce-verifier-" + "v".repeat(40);
    const client = await oauth.register({
      redirect_uri: redirectUri,
      scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
      token_endpoint_auth_method: "none",
    });
    const pairing = await services.connectorFeed.createPairingCode(
      { accountId: actor.accountId, connectionId: "connection-1" },
      actor,
    );
    const authorized = await services.connectorFeed.authorizePairing(
      {
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      },
      actor,
    );
    const exchanged = await services.connectorFeed.exchange({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code: authorized.code,
      code_verifier: verifier,
    });
    return {
      pairingId: pairing.pairingId,
      token: exchanged.access_token,
    };
  }
  return { services, pair };
}

const historyScope = { accountId: "account-1", connectionId: "connection-1", pairingId: "pair-1" };
const historySeller = "a".repeat(64);
/** Scan seconds on a clock that starts in the recent past, so absorbed sales are not backdated. */
function historyClock(agoMs: number) {
  const base = Math.floor((Date.now() - agoMs) / 1000) * 1000;
  return (seconds: number) => new Date(base + seconds * 1000);
}
function soldOrder(orderNumber: string, soldAt: Date, overrides: Partial<HistoricalOrder> = {}): HistoricalOrder {
  return {
    orderNumber,
    soldAt: soldAt.toISOString(),
    status: "ready",
    lines: order.lines,
    gross: 2000,
    fees: null,
    shipping: null,
    refund: null,
    ...overrides,
  };
}
function enableAutomaticSales(now: Date) {
  return withPgTransaction(pools.channels, (tx) =>
    setSaleAbsorption(tx, { accountId: "account-1", connectionId: "connection-1", enabled: true }, now),
  );
}
/**
 * One whole order-history scan: the roster page, then every detail the scan asks for. A summary
 * signature lets the scan skip details it already read, as the seller's connector reports them.
 */
async function readHistory(
  at: (seconds: number) => Date,
  start: number,
  orders: readonly HistoricalOrder[],
  signature: string | null = null,
  shipping?: Readonly<Record<string, OrderShipping>>,
) {
  const db = pools.channels;
  const claim = (seconds: number) =>
    withPgTransaction(db, (tx) =>
      claimHistory(tx, historyScope, "granted", at(seconds), { shipping: shipping !== undefined }),
    );
  const page = (await claim(start))!;
  expect(page).toMatchObject({ orderNumber: null, offset: 0 });
  await withPgTransaction(db, (tx) =>
    settleHistory(
      tx,
      historyScope,
      page.lease,
      {
        kind: "page",
        seller: historySeller,
        references: orders.map((detail) => detail.orderNumber),
        total: orders.length,
        ...(signature === null ? {} : { signatures: orders.map(() => signature) }),
      },
      at(start + 12),
    ),
  );
  const read: string[] = [];
  const asked: string[] = [];
  let seconds = start;
  for (let work = await claim(seconds + 23); work; work = await claim(seconds + 23)) {
    seconds += 23;
    const { lease, orderNumber } = work;
    const detail = orders.find((candidate) => candidate.orderNumber === orderNumber)!;
    await withPgTransaction(db, (tx) =>
      settleHistory(
        tx,
        historyScope,
        lease,
        {
          kind: "detail",
          seller: historySeller,
          order: detail,
          ...(work.shipping
            ? { shipping: detail.status === "ready" ? (shipping?.[detail.orderNumber] ?? null) : null }
            : {}),
        },
        at(seconds + 12),
      ),
    );
    read.push(detail.orderNumber);
    if (work.shipping) asked.push(detail.orderNumber);
  }
  expect((await db.query("SELECT status FROM channel_order_history_scans")).rows).toEqual([{ status: "sampled" }]);
  return { end: seconds + 12, read, asked };
}
async function historyObservations() {
  return (
    await pools.channels.query<{ order_reference: string; sequence: number; state: string }>(
      `SELECT order_reference,sequence::integer AS sequence,state FROM channel_order_observations
       WHERE pull_id=$1 ORDER BY order_reference,sequence`,
      [historyAbsorptionPullId],
    )
  ).rows;
}
async function openOrderAttention() {
  return (
    await pools.channels.query<{ order_reference: string; reason: string }>(
      `SELECT order_reference,reason FROM channel_order_attention WHERE resolved_at IS NULL
       ORDER BY order_reference,reason`,
    )
  ).rows;
}
const orderScope = { accountId: "account-1", connectionId: "connection-1" };
async function ordersToCheck() {
  return (await readAutomaticSalesStatus(pools.channels, orderScope))?.toCheck;
}
function answerOrder(orderNumber: string, outcome: "handled" | "record", scope = orderScope) {
  return withPgTransaction(pools.channels, (tx) => answerOrderToCheck(tx, scope, { orderNumber, outcome }, new Date()));
}
async function inventoryEvents() {
  return (
    await pools.inventory.query<{ event_type: string; payload: unknown }>(
      `SELECT event_type,payload FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
async function seedLiveSnapshot(generation: number, capturedAt: Date, source: "connector-captured" | "ingest") {
  await pools.channels.query(
    `INSERT INTO channel_inventory_snapshots
      (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,
        ingested_at,captured_at,captured_at_source)
     VALUES ($1,$2,'connection-1','tcgplayer','live',1,'unverified',$3,$3,$4)`,
    [`cisn_absorption_${generation}`, generation, capturedAt, source],
  );
}

/** The deployed worker's recorder, over an item its seller added. */
function recorder() {
  return createChannelsWorkerExternalChannelSaleRecorder(pools.inventory);
}
function canceller() {
  return createChannelsWorkerExternalChannelSaleCanceller(pools.inventory);
}
function holds() {
  return createChannelsWorkerChannelSaleHolds(pools.inventory);
}
/** One graded card, for sale on TCGplayer as a listing with photos under this SKU. */
async function photoListing(name: string, skuId: string, offeredFrom: Date, endedAt: Date | null = null) {
  await seedItem(name, { totalQuantity: 1 });
  await pools.channels.query(
    `INSERT INTO channels_listing_publication_facts
      (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
       selected_options,selected_option_key,listing_status,item_title,graded_card,updated_at,listing_stream_version)
     VALUES ($1,'account-1',$2,'catalog-1','10.00','USD',1,'[]','key','active','Synthetic slab',
       '{"gradingCompany":"PSA","grade":"10"}',now(),1)`,
    [`listing-${name}`, name],
  );
  await pools.channels.query(
    `INSERT INTO channel_tcgplayer_photo_listings
      (connection_id,listing_id,offered_from,account_id,inventory_item_id,sku_id,ended_at)
     VALUES ('connection-1',$1,$2,'account-1',$3,$4,$5)`,
    [`listing-${name}`, offeredFrom, name, skuId, endedAt],
  );
}
/** What is held for sales nobody decided yet, by item. */
async function heldStock() {
  const events = (await inventoryEvents()) as readonly {
    event_type: string;
    payload: { holdId: string; itemId: string; quantity: number };
  }[];
  const held = new Map<string, readonly [string, number]>();
  for (const { event_type, payload } of events)
    if (event_type === "inventory.hold.placed") held.set(payload.holdId, [payload.itemId, payload.quantity]);
    else if (event_type.startsWith("inventory.hold.")) held.delete(payload.holdId);
  return Object.fromEntries([...held.values()].sort(([a], [b]) => a.localeCompare(b)));
}
function chooseCard(orderNumber: string, inventoryItemId: string, skuId = "101", productId = "202") {
  return withPgTransaction(pools.channels, (tx) =>
    answerOrderToCheck(tx, orderScope, { orderNumber, outcome: "card", productId, skuId, inventoryItemId }, new Date()),
  );
}
async function seedScheduledConnection(connectionId: string, providerKey = "tcgplayer") {
  await pools.channels.query(
    `INSERT INTO channel_connections
    (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
    VALUES ($1,'account-1',$2,'sandbox','active',now(),now(),'[]',now(),1)`,
    [connectionId, providerKey],
  );
}
function runtime(
  record: RecordExternalChannelSale = recorder(),
  threshold = 21600000,
  readStockCount?: ChannelSkuReadPort["stockCount"],
  cancel: CancelExternalChannelSale = canceller(),
  saleHolds: ChannelSaleHolds = holds(),
) {
  return createTcgplayerOrderRuntime({
    db: pools.channels,
    channelSaleRecorder: record,
    channelSaleCanceller: cancel,
    channelSaleHolds: saleHolds,
    ...(readStockCount ? { readStockCount } : {}),
    readAdmittedConnectorInboundEvents: createConnectorInboundReader(pools.channels),
    backdatingAttentionAfterMs: async () => threshold,
  });
}
async function admit(record: TcgplayerOrderRecord) {
  const envelope = await composeTcgplayerOrderInbound(record);
  await withPgTransaction(pools.channels, (db) =>
    admitConnectorInbound(db, "connection-1", envelope, new Date().toISOString()),
  );
}
function resolve() {
  return resolveTcgplayerOrderSaleTarget(pools.channels, {
    accountId: "account-1",
    connectionId: "connection-1",
    skuId: "101",
    soldAt: order.soldAt,
  });
}
async function sales() {
  return (
    await pools.inventory.query<{ payload: { requestedQuantity: number; soldAt: string } }>(
      `SELECT payload FROM event_store_events WHERE event_type='inventory.external-channel-sale.recorded' ORDER BY global_position`,
    )
  ).rows;
}
/** The Listing each stock change names, which Marketplace takes the units off. */
async function soldFrom() {
  return (
    await pools.inventory.query<{ listing: string | null }>(
      `SELECT payload->'channelSale'->>'listingId' AS listing FROM event_store_events
       WHERE event_type='inventory.item.adjusted' ORDER BY global_position`,
    )
  ).rows.map((row) => row.listing);
}
/** The Listing of each sale Inventory was told its channel cancelled. */
async function cancellations() {
  return (await inventoryEvents()).flatMap(({ event_type, payload }) =>
    event_type === "inventory.external-channel-sale.cancelled" ? [(payload as { listingId: string }).listingId] : [],
  );
}
async function observations() {
  return (
    await pools.channels.query<{ state: string }>(`SELECT state FROM channel_order_observations ORDER BY sequence`)
  ).rows;
}
async function pulls() {
  return (await pools.channels.query<{ state: string }>(`SELECT * FROM channel_order_pulls`)).rows;
}
async function effects() {
  return (
    await pools.channels.query(`SELECT
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_order_attention t) AS attention,
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_order_lines t) AS lines,
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_order_pulls t) AS pulls,
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_recorded_sale_receipts t) AS receipts,
    (SELECT jsonb_agg(row_to_json(t)) FROM channel_order_observations t) AS observations`)
  ).rows;
}
async function seed() {
  await createPostgresEventStore({ pool: pools.channels }).appendToStream({
    streamId: "channels.connection-connection-1",
    expectedVersion: "no_stream",
    context,
    events: [
      {
        eventType: "channels.connection.connected",
        payload: {
          connectionId: "connection-1",
          accountId: "account-1",
          providerKey: "tcgplayer",
          environment: "sandbox",
          createdAt: "2026-09-12T05:00:00Z",
        },
      },
      {
        eventType: "channels.connection.activated",
        payload: {
          connectionId: "connection-1",
          credentialReference: null,
          bindings: [{ storageLocationId: "location-1", revision: 1 }],
        },
      },
    ],
  });
  await pools.channels.query(`INSERT INTO channel_connections
    (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
    VALUES ('connection-1','account-1','tcgplayer','sandbox','active','2026-09-12T05:00:00Z','2026-09-12T05:00:00Z',
      '[{"storageLocationId":"location-1","revision":1}]',now(),2)`);
  await pools.channels.query(`INSERT INTO channels_connection_facts
    (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
    VALUES ('connection-1','account-1','tcgplayer','sandbox','active',now(),2)`);
  await seedItem("item-1");
  await link("101", "Near Mint");
}
async function seedItem(itemId: string, details: object = {}) {
  await pools.channels.query(
    `INSERT INTO channels_inventory_item_facts
    (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
    VALUES ($1,'account-1','catalog-1','location-1',10,now(),1)`,
    [itemId],
  );
  await createPostgresEventStore({ pool: pools.inventory }).appendToStream({
    streamId: `inventory.item-${itemId}`,
    expectedVersion: "no_stream",
    context,
    events: [
      {
        eventType: "inventory.item.created",
        payload: {
          itemId,
          accountId: "account-1",
          catalogItemId: "catalog-1",
          productId: "catalog-1::raw",
          selectedOptions: [],
          gradedCard: null,
          storageLocationId: "location-1",
          totalQuantity: 10,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
          acquisitionOccurrence: { kind: "unknown" },
          ...details,
        },
      },
    ],
  });
}
/** One graded card in stock as a 9.5, which its seller can correct to a 10. */
async function seedSlab() {
  const dimensions = [
    ["form", ["graded"]],
    ["company", ["cgc"]],
    ["grade", ["9.5", "10"]],
  ].map(([name, options]) => ({
    dimensionId: name as string,
    dimensionName: { form: "Form", company: "Grading Company", grade: "Grade" }[name as "form" | "company" | "grade"],
    required: true,
    appliesWhen: [],
    allowedOptions: (options as string[]).map((code) => ({
      optionId: code,
      code,
      label: { graded: "Graded", cgc: "CGC" }[code] ?? code,
    })),
  }));
  await pools.inventory.query(
    `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code)
     VALUES ('location-1','account-1','Shelf','US')`,
  );
  await pools.inventory.query(
    `INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema) VALUES ('catalog-1','Card','active',$1)`,
    [
      JSON.stringify({
        canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
        dimensions,
      }),
    ],
  );
  await seedItem("slab-1", {
    totalQuantity: 1,
    productId: "catalog-1::slab",
    selectedOptions: [
      { dimensionId: "form", optionId: "graded" },
      { dimensionId: "company", optionId: "cgc" },
      { dimensionId: "grade", optionId: "9.5" },
    ],
    gradedCard: {
      gradingCompany: "CGC",
      grade: "9.5",
      certificationNumber: null,
      population: null,
      conditionDescriptors: [],
    },
  });
  const free = { refusal: null, ownListing: false, ebayConnectionId: null };
  const slabCorrection: SlabCorrectionPorts = {
    listings: {
      readListing: async () => ({ listingId: null, unfinished: false }),
      withdrawListings: async () => [],
      remakeDraft: async () => ({ listingId: null, unfinished: false }),
    },
    channels: {
      readChannels: async () => free,
      prepareItem: async () => null,
      readEarlierItems: async () => ({ behind: false }),
      moveAddedListing: async () => ({ behind: false }),
    },
  };
  const services = inventoryModule.createServices(pools.inventory, { slabCorrection });
  const correct = async () => {
    const result = await services.slabCorrections!.correctSlab(
      {
        accountId: "account-1",
        itemId: "slab-1",
        companyOptionId: "cgc",
        gradeOptionId: "10",
        certificationNumber: null,
      },
      context,
    );
    if (result?.outcome !== "corrected") throw new Error(JSON.stringify(result));
    return result.itemId;
  };
  return { services, correct };
}
/** Links a listing by the key TCGplayer's exports give its SKU. */
async function link(sku: string, condition: string, id = sku, itemId = "item-1") {
  await pools.channels.query(
    `INSERT INTO channels_listing_publication_facts
    (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
      selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
    VALUES ($1,'account-1',$2,'catalog-1','10.00','USD',10,'[]','key','active',now(),1)`,
    [`listing-${id}`, itemId],
  );
  await pools.channels.query(
    `INSERT INTO channels_channel_listing_links
    (connection_id,listing_id,channel_listing_id,external_listing_id,last_desired_state_sequence,last_desired_listing_revision,
      last_desired_state_hash,last_desired_intent,last_desired_payload,publish_state,updated_at,last_stream_version)
    VALUES ('connection-1',$1,$2,$3,1,1,$4,'update','{}','published',now(),1)`,
    [`listing-${id}`, `link-${id}`, tcgplayerExternalListingId(`product:${sku}`, condition), "1".repeat(64)],
  );
}
