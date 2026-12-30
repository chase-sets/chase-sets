import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { automaticSalesRoutes } from "../api/absorption-route";
import {
  absorbedLineFacts,
  absorbedSaleFacts,
  classifySaleAbsorption,
  classifyStockCount,
  composeAbsorbedOrder,
  mergeRepeatedSaleLines,
  orderLevelOutcomes,
  saleAbsorptionCutoff,
  saleLineStep,
  snapshotIntervalLeadMs,
  stockCountLeadMs,
} from "../domain/absorption";
import {
  ambiguousLineIndexes,
  historyAbsorptionPullId,
  isHistoryAbsorptionPull,
  type TcgplayerOrderObservation,
} from "../domain/contracts";
import type { HistoricalOrder } from "../domain/history";
import { orderCheckReason, sellerOrderAnswer } from "../domain/order-check";
import { absorbHistoricalOrder, setSaleAbsorption } from "../read-model/absorption";
import { tcgplayerSellerPortalUrl } from "../../outbound-sync/domain/staged-hold";

const captured = new Date("2026-12-01T10:00:00.000Z");
const enabled = new Date("2026-12-01T12:00:00.000Z");
const line = { productId: "33", skuId: "55", quantity: 1, unitPriceAmount: "5.25" };
const sold: HistoricalOrder = {
  orderNumber: "SHOP-101",
  soldAt: "2026-12-01T12:30:00Z",
  status: "ready",
  lines: [line],
  gross: 525,
  fees: null,
  shipping: null,
  refund: null,
};

type StoredObservation = {
  provider_event_id: string;
  sequence: number;
  pull_id: string;
  order_reference: string;
  record: TcgplayerOrderObservation;
  state: string;
};
type AbsorptionRow = {
  absorb_from: string | null;
  interval_from: string | null;
  snapshot_captured_at: string | null;
  revision: string;
};
type SalesReading = {
  last_read_at: string | null;
  sign_in: "sign-in" | "wrong-seller" | null;
  open_gaps: number;
};
const unread: SalesReading = { last_read_at: null, sign_in: null, open_gaps: 0 };
type OpenOrder = {
  order_reference: string;
  issues: { reason: string; lines: { identity: string; detail: string | null }[] }[];
  record: TcgplayerOrderObservation | null;
  to_check: number;
};
/** Answers only the statements the absorption read model issues, from plain arrays. */
function store(
  initial: {
    absorption?: AbsorptionRow;
    observations?: StoredObservation[];
    status?: string;
    snapshots?: { snapshot_id: string; captured_at: string; captured_at_source: string }[];
    reading?: SalesReading;
    toCheck?: OpenOrder[];
    busy?: boolean;
  } = {},
) {
  const state = {
    reading: initial.reading ?? unread,
    absorption: initial.absorption,
    observations: [...(initial.observations ?? [])],
    status: initial.status,
    snapshots: initial.snapshots ?? [],
    rereadFrom: [] as unknown[],
    listedAgain: [] as unknown[],
    toCheck: initial.toCheck ?? [],
    answers: [] as unknown[],
    recordAgain: [] as unknown[],
  };
  const db = {
    async query(sql: string, params: readonly unknown[] = []) {
      if (sql.includes("pg_advisory_xact_lock") || /^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
      if (sql.includes("AS open_gaps")) return { rows: state.status === undefined ? [] : [state.reading] };
      if (sql.includes("AS to_check")) return { rows: state.toCheck };
      if (sql.includes("AS sku_id"))
        return {
          rows: (params[1] as string[]).map((sku_id) => ({
            sku_id,
            reference_columns:
              sku_id === "55" ? { "Product Name": "Charizard", "Set Name": "Base Set", Number: "" } : null,
            item_title: null,
            inventory_item_id: null,
          })),
        };
      if (sql.includes("FROM channel_order_consumer")) return { rows: [] };
      if (sql.includes("state='processing'")) return { rows: initial.busy ? [{}] : [] };
      if (sql.includes("UPDATE channel_order_attention")) {
        state.answers.push(params.slice(0, 4));
        state.toCheck = [];
        return { rows: [{}] };
      }
      if (sql.includes("UPDATE channel_order_observations SET state='pending'")) {
        state.recordAgain.push(params);
        return { rows: [] };
      }
      if (sql.includes("FROM channel_connections"))
        return { rows: state.status === undefined ? [] : [{ status: state.status }] };
      if (sql.includes("FROM channel_inventory_snapshots"))
        return {
          rows: state.snapshots.filter((snapshot) => snapshot.captured_at_source !== "ingest").slice(-1),
        };
      if (sql.includes("INSERT INTO channel_order_absorption")) {
        state.absorption = {
          absorb_from: params[2] as string,
          interval_from: params[3] as string | null,
          snapshot_captured_at: params[5] as string | null,
          revision: String(Number(state.absorption?.revision ?? 0) + 1),
        };
        return { rows: [] };
      }
      if (sql.includes("UPDATE channel_order_absorption")) {
        state.absorption = {
          absorb_from: null,
          interval_from: null,
          snapshot_captured_at: null,
          revision: String(Number(state.absorption!.revision) + 1),
        };
        return { rows: [] };
      }
      if (sql.includes("UPDATE channel_order_history_members")) {
        state.rereadFrom.push(params);
        return { rows: [] };
      }
      if (sql.includes("UPDATE channel_order_history_scans SET new_orders_read=false")) {
        state.listedAgain.push(params);
        return { rows: [] };
      }
      if (sql.includes("FROM channel_order_absorption")) return { rows: state.absorption ? [state.absorption] : [] };
      const ofOrder = state.observations.filter((row) => row.order_reference === params[2]);
      if (sql.includes("SELECT record FROM channel_order_observations"))
        return {
          rows: [...ofOrder]
            .sort(
              (a, b) =>
                Number(b.pull_id === historyAbsorptionPullId) - Number(a.pull_id === historyAbsorptionPullId) ||
                b.sequence - a.sequence,
            )
            .slice(0, 1),
        };
      if (sql.includes("count(*)::integer AS ordinal"))
        return { rows: [{ ordinal: ofOrder.filter((row) => row.pull_id === historyAbsorptionPullId).length }] };
      if (sql.includes("INSERT INTO channel_order_observations")) {
        if (state.observations.some((row) => row.provider_event_id === params[0])) return { rows: [] };
        state.observations.push({
          provider_event_id: params[0] as string,
          sequence: params[3] as number,
          pull_id: params[4] as string,
          order_reference: params[5] as string,
          record: JSON.parse(params[6] as string),
          state: "pending",
        });
        return { rows: [{ provider_event_id: params[0] }] };
      }
      throw new Error("unexpected statement: " + sql);
    },
    async connect() {
      return { query: db.query, release() {} };
    },
  };
  return { state, db: db as never };
}
const scope = { accountId: "account-1", connectionId: "connection-1" };
const on: AbsorptionRow = {
  absorb_from: enabled.toISOString(),
  interval_from: new Date(captured.getTime() - snapshotIntervalLeadMs).toISOString(),
  snapshot_captured_at: captured.toISOString(),
  revision: "1",
};

describe("sale absorption from order history", () => {
  it("fixes the cutoff at the later of the applied Live export capture and enablement", () => {
    expect(saleAbsorptionCutoff(enabled, captured)).toEqual({
      absorbFrom: enabled.toISOString(),
      intervalFrom: new Date(captured.getTime() - snapshotIntervalLeadMs).toISOString(),
    });
    // A capture stamped after enablement, by a fast browser clock, moves the cutoff to the capture.
    expect(saleAbsorptionCutoff(captured, enabled).absorbFrom).toBe(enabled.toISOString());
    expect(saleAbsorptionCutoff(enabled, null)).toEqual({ absorbFrom: enabled.toISOString(), intervalFrom: null });
    expect(snapshotIntervalLeadMs).toBe(360_000);
  });

  it("records sales from the cutoff, raises attention inside the snapshot interval and keeps earlier orders history", () => {
    const absorption = { absorbFrom: on.absorb_from, intervalFrom: on.interval_from };
    expect(classifySaleAbsorption(absorption, "2026-12-01T12:00:00Z")).toBe("sale");
    expect(classifySaleAbsorption(absorption, "2026-12-01T11:59:59.999Z")).toBe("snapshot-interval");
    expect(classifySaleAbsorption(absorption, "2026-12-01T09:54:00Z")).toBe("snapshot-interval");
    expect(classifySaleAbsorption(absorption, "2026-12-01T09:53:59.999Z")).toBe("history");
    // Without an applied Live export there is no interval: everything before the cutoff is history.
    expect(classifySaleAbsorption({ ...absorption, intervalFrom: null }, "2026-12-01T11:00:00Z")).toBe("history");
    expect(classifySaleAbsorption({ absorbFrom: null, intervalFrom: null }, "2026-12-01T13:00:00Z")).toBe("off");
    expect(classifySaleAbsorption(null, "2026-12-01T13:00:00Z")).toBe("off");
  });

  it("sums repeated SKU rows at one unit price and leaves differently priced rows an identity gap", () => {
    const merged = mergeRepeatedSaleLines([
      line,
      { ...line, quantity: 2 },
      { productId: "34", skuId: "56", quantity: 1, unitPriceAmount: "1.00" },
      { productId: null, skuId: null, quantity: 1, unitPriceAmount: "0.25" },
      { productId: null, skuId: null, quantity: 1, unitPriceAmount: "0.25" },
    ]);
    expect(merged).toEqual([
      { ...line, quantity: 3 },
      { productId: "34", skuId: "56", quantity: 1, unitPriceAmount: "1.00" },
      { productId: null, skuId: null, quantity: 1, unitPriceAmount: "0.25" },
      { productId: null, skuId: null, quantity: 1, unitPriceAmount: "0.25" },
    ]);
    const record = composeAbsorbedOrder({ ...sold, lines: [line, { ...line, quantity: 2 }] });
    expect(record).toMatchObject({ pullId: historyAbsorptionPullId, cancelled: false, lines: [{ quantity: 3 }] });
    expect(ambiguousLineIndexes(record).size).toBe(0);
    // One sale key cannot carry two unit prices, so these rows stay apart and stay ambiguous.
    const priced = composeAbsorbedOrder({ ...sold, lines: [line, { ...line, unitPriceAmount: "4.00" }] });
    expect(priced.lines).toHaveLength(2);
    expect([...ambiguousLineIndexes(priced)]).toEqual([0, 1]);
    // A sum beyond the line bound is not merged into an invalid line.
    expect(mergeRepeatedSaleLines([{ ...line, quantity: 1_000_000 }, line])).toHaveLength(2);
    expect(isHistoryAbsorptionPull(record.pullId)).toBe(true);
    expect(isHistoryAbsorptionPull("history-absorption.v2")).toBe(false);
  });

  it("compares re-reads by sale facts, not by row order, row splitting or lifecycle status", () => {
    const first = composeAbsorbedOrder({
      ...sold,
      lines: [line, { productId: "34", skuId: "56", quantity: 1, unitPriceAmount: "1.00" }],
    });
    const reordered = composeAbsorbedOrder({
      ...sold,
      status: "shipped",
      soldAt: "2026-12-01T12:30:00.000+00:00",
      lines: [{ productId: "34", skuId: "56", quantity: 1, unitPriceAmount: "1.00" }, line],
    });
    expect(absorbedSaleFacts(reordered)).toBe(absorbedSaleFacts(first));
    expect(absorbedSaleFacts({ ...first, lines: [...first.lines, line] })).not.toBe(absorbedSaleFacts(first));
    expect(absorbedSaleFacts({ ...first, cancelled: true })).not.toBe(absorbedSaleFacts(first));
    expect(absorbedSaleFacts({ ...first, soldAt: "2026-12-01T12:30:01Z" })).not.toBe(absorbedSaleFacts(first));
  });

  it("never records a sale for a cancelled order and asks the seller only after a recorded sale", () => {
    const first = { ambiguous: false, cancelled: true, rereadChanged: false, started: false };
    const order = {
      cancelled: true,
      lineCount: 1,
      leftLines: 0,
      unsureLines: 0,
      settledBySeller: false,
      recordedLineMissing: false,
      rereadChanged: false,
    };
    for (const absorbed of [null, "sale"] as const) {
      // First seen cancelled: nothing is recorded and nothing needs reversing.
      expect(saleLineStep({ ...first, recordedFactsMatch: null, absorbed })).toBe("leave");
      expect(orderLevelOutcomes({ ...order, recordedLines: 0, absorbed })).toEqual([]);
      // Cancelled after its sale: the sale stays, inventory is not reversed, and the seller is asked.
      expect(saleLineStep({ ...first, recordedFactsMatch: true, absorbed })).toBe("recorded");
      expect(orderLevelOutcomes({ ...order, recordedLines: 1, absorbed })).toEqual([
        { state: "sale", reason: "tcgplayer-order-cancelled" },
      ]);
      // Cancelled after the seller took it out of stock by hand: only they can put it back.
      expect(orderLevelOutcomes({ ...order, recordedLines: 0, settledBySeller: true, absorbed })).toEqual([
        { state: "sale", reason: "tcgplayer-order-cancelled" },
      ]);
    }
    // An admitted record without lines cannot show that nothing was sold.
    const empty = { ...order, lineCount: 0, recordedLines: 0 };
    expect(orderLevelOutcomes({ ...empty, absorbed: null })).toEqual([
      { state: "sale", reason: "tcgplayer-order-cancelled" },
    ]);
    expect(orderLevelOutcomes({ ...empty, absorbed: "sale" })).toEqual([]);
  });

  it("records only what the cutoff admits and never rewrites a recorded line", () => {
    const fresh = {
      ambiguous: false,
      cancelled: false,
      recordedFactsMatch: null,
      rereadChanged: false,
      started: false,
    };
    expect(saleLineStep({ ...fresh, absorbed: null })).toBe("record");
    expect(saleLineStep({ ...fresh, absorbed: "sale" })).toBe("record");
    for (const absorbed of ["snapshot-interval", "history", "off"] as const) {
      expect(saleLineStep({ ...fresh, absorbed })).toBe("leave");
      // A line that cannot record a sale anyway has no identity to repair.
      expect(saleLineStep({ ...fresh, ambiguous: true, absorbed })).toBe("leave");
      // A recorded line is still compared, whatever the cutoff says now.
      expect(saleLineStep({ ...fresh, recordedFactsMatch: false, absorbed })).toBe("changed");
      expect(saleLineStep({ ...fresh, recordedFactsMatch: true, absorbed })).toBe("recorded");
    }
    expect(saleLineStep({ ...fresh, ambiguous: true, absorbed: null })).toBe("identity-gap");
    expect(saleLineStep({ ...fresh, ambiguous: true, absorbed: "sale" })).toBe("identity-gap");
    expect(saleLineStep({ ...fresh, ambiguous: true, cancelled: true, absorbed: "sale" })).toBe("leave");
    expect(saleLineStep({ ...fresh, ambiguous: true, cancelled: true, absorbed: null })).toBe("identity-gap");

    const left = {
      cancelled: false,
      lineCount: 1,
      recordedLines: 0,
      leftLines: 1,
      unsureLines: 0,
      settledBySeller: false,
      recordedLineMissing: false,
      rereadChanged: false,
    };
    expect(orderLevelOutcomes({ ...left, absorbed: "snapshot-interval" })).toEqual([
      { state: "sale", reason: "tcgplayer-order-in-snapshot-interval" },
    ]);
    // Before the cutoff the read is history only; while sales are off it waits without attention.
    expect(orderLevelOutcomes({ ...left, absorbed: "history" })).toEqual([]);
    expect(orderLevelOutcomes({ ...left, absorbed: "off" })).toEqual([{ state: "gap", reason: null }]);
    expect(orderLevelOutcomes({ ...left, leftLines: 0, absorbed: "sale" })).toEqual([]);
    // A recorded line the order no longer shows is refused; a cancellation already says why.
    const missing = { ...left, leftLines: 0, recordedLines: 1, recordedLineMissing: true };
    expect(orderLevelOutcomes({ ...missing, absorbed: "sale" })).toEqual([
      { state: "gap", reason: "tcgplayer-order-recording-refused" },
    ]);
    expect(orderLevelOutcomes({ ...missing, cancelled: true, absorbed: "sale" })).toEqual([
      { state: "sale", reason: "tcgplayer-order-cancelled" },
    ]);
    expect(orderLevelOutcomes({ ...missing, absorbed: null })).toEqual([]);
  });

  it("tells whether stock counted after a sale already leaves its units out", () => {
    const countedAt = "2026-12-01T10:00:00.000Z";
    const at = (offset: number) => new Date(Date.parse(countedAt) + offset).toISOString();
    const count = { countedAt, correctedAt: null };
    expect(stockCountLeadMs).toBe(3_600_000);
    // The sale came after the count, so its units are still in the stock.
    expect(classifyStockCount(count, countedAt)).toBe("not-counted");
    expect(classifyStockCount(count, at(1))).toBe("not-counted");
    // A file is exported before it arrives, so one this close may not show the sale.
    expect(classifyStockCount(count, at(-1))).toBe("unsure");
    expect(classifyStockCount(count, at(-stockCountLeadMs))).toBe("unsure");
    expect(classifyStockCount(count, at(-stockCountLeadMs - 1))).toBe("in-count");
    // A correction since the sale may have been for it. One made before it was not.
    expect(classifyStockCount({ countedAt, correctedAt: at(60_000) }, at(59_999))).toBe("unsure");
    expect(classifyStockCount({ countedAt, correctedAt: at(60_000) }, at(60_000))).toBe("not-counted");
    // A correction does not undo a count that already left the sale out.
    expect(classifyStockCount({ countedAt, correctedAt: at(60_000) }, at(-stockCountLeadMs - 1))).toBe("in-count");
  });

  it("asks once about lines whose stock was counted too close to the sale, whichever read showed them", () => {
    const order = {
      cancelled: false,
      lineCount: 2,
      recordedLines: 1,
      leftLines: 0,
      unsureLines: 1,
      settledBySeller: false,
      recordedLineMissing: false,
      rereadChanged: false,
    };
    const asked = { state: "sale", reason: "tcgplayer-order-in-snapshot-interval" };
    for (const absorbed of [null, "sale"] as const) {
      expect(orderLevelOutcomes({ ...order, absorbed })).toEqual([asked]);
      expect(orderLevelOutcomes({ ...order, unsureLines: 0, absorbed })).toEqual([]);
    }
    // Left lines and unsure lines are one question.
    expect(orderLevelOutcomes({ ...order, leftLines: 1, absorbed: "snapshot-interval" })).toEqual([asked]);
  });

  it("records no new sale for any line once the order started recording from a read with other lines", () => {
    const reread = {
      ambiguous: false,
      cancelled: false,
      recordedFactsMatch: null,
      rereadChanged: true,
      started: false,
    };
    // A line the recording read did not show, a replaced SKU and a replaced product all arrive as
    // a line without a recorded sale: each is refused, even where the cutoff would admit a sale.
    expect(saleLineStep({ ...reread, absorbed: "sale" })).toBe("refused");
    // The line that did sell is still only compared, and never recorded a second time.
    expect(saleLineStep({ ...reread, recordedFactsMatch: true, absorbed: "sale" })).toBe("recorded");
    expect(saleLineStep({ ...reread, recordedFactsMatch: false, absorbed: "sale" })).toBe("changed");
    // Nothing would be recorded for these anyway, so there is nothing to refuse or repair.
    expect(saleLineStep({ ...reread, cancelled: true, absorbed: "sale" })).toBe("leave");
    expect(saleLineStep({ ...reread, ambiguous: true, absorbed: "sale" })).toBe("leave");
    // A line this same read began recording is finished, because Inventory may already hold it.
    for (const absorbed of ["sale", "off", null] as const)
      expect(saleLineStep({ ...reread, started: true, absorbed })).toBe("record");
    expect(saleLineStep({ ...reread, started: true, recordedFactsMatch: true, absorbed: "sale" })).toBe("recorded");

    // The order itself is a gap with attention even when every line it shows is already recorded.
    const order = {
      cancelled: false,
      lineCount: 2,
      recordedLines: 1,
      leftLines: 0,
      unsureLines: 0,
      settledBySeller: false,
      recordedLineMissing: false,
    };
    expect(orderLevelOutcomes({ ...order, rereadChanged: true, absorbed: "sale" })).toEqual([
      { state: "gap", reason: "tcgplayer-order-recording-refused" },
    ]);
    expect(orderLevelOutcomes({ ...order, rereadChanged: false, absorbed: "sale" })).toEqual([]);
    expect(orderLevelOutcomes({ ...order, rereadChanged: true, cancelled: true, absorbed: "sale" })).toEqual([
      { state: "sale", reason: "tcgplayer-order-cancelled" },
    ]);
  });

  it("compares what a read sold apart from its cancellation, so a cancelled re-read of the same lines is not a change", () => {
    const first = composeAbsorbedOrder({
      ...sold,
      lines: [line, { productId: "34", skuId: "56", quantity: 1, unitPriceAmount: "1.00" }],
    });
    const cancelled: TcgplayerOrderObservation = {
      ...first,
      cancelled: true,
      soldAt: "2026-12-01T12:30:00.000+00:00",
      lines: [...first.lines].reverse(),
    };
    expect(absorbedSaleFacts(cancelled)).not.toBe(absorbedSaleFacts(first));
    expect(absorbedLineFacts(cancelled)).toBe(absorbedLineFacts(first));
    expect(absorbedLineFacts({ ...first, lines: [line, line] })).not.toBe(
      absorbedLineFacts({ ...first, lines: [line] }),
    );
    for (const changed of [
      { ...first, lines: [line] },
      { ...first, lines: [{ ...line, skuId: "57" }, first.lines[1]!] },
      { ...first, lines: [{ ...line, productId: "35" }, first.lines[1]!] },
      { ...first, lines: [{ ...line, quantity: 2 }, first.lines[1]!] },
      { ...first, soldAt: "2026-12-01T12:30:01Z" },
    ])
      expect(absorbedLineFacts(changed)).not.toBe(absorbedLineFacts(first));
  });

  it("turns automatic sales on once, keeps the cutoff on a repeat, and starts later after a turn-off", async () => {
    const { state, db } = store({
      status: "active",
      snapshots: [
        { snapshot_id: "cisn_1", captured_at: captured.toISOString(), captured_at_source: "connector-captured" },
        { snapshot_id: "cisn_2", captured_at: "2026-12-01T11:00:00.000Z", captured_at_source: "ingest" },
      ],
    });
    const turn = (enabledNow: boolean, at: Date) => setSaleAbsorption(db, { ...scope, enabled: enabledNow }, at);
    expect(await turn(false, enabled)).toEqual({
      kind: "state",
      state: { enabled: false, absorbFrom: null, snapshotCapturedAt: null, revision: 0 },
    });
    const first = await turn(true, enabled);
    expect(first).toEqual({
      kind: "state",
      state: {
        enabled: true,
        absorbFrom: enabled.toISOString(),
        snapshotCapturedAt: captured.toISOString(),
        revision: 1,
      },
    });
    const intervalFrom = new Date(captured.getTime() - snapshotIntervalLeadMs).toISOString();
    expect(state.absorption?.interval_from).toBe(intervalFrom);
    // Details already read from the snapshot interval on are marked for one more read.
    expect(state.rereadFrom).toEqual([[scope.connectionId, scope.accountId, intervalFrom]]);
    // The orders waiting to ship are listed again as well.
    expect(state.listedAgain).toEqual([[scope.connectionId, scope.accountId]]);
    // A repeated turn-on an hour later must not move the cutoff past the sales in between.
    expect(await turn(true, new Date(enabled.getTime() + 3_600_000))).toEqual(first);
    expect(state.rereadFrom).toHaveLength(1);
    expect(state.listedAgain).toHaveLength(1);
    expect(await turn(false, new Date(enabled.getTime() + 7_200_000))).toMatchObject({
      state: { enabled: false, absorbFrom: null, snapshotCapturedAt: null, revision: 2 },
    });
    const again = new Date(enabled.getTime() + 10_800_000);
    expect(await turn(true, again)).toMatchObject({
      state: { enabled: true, absorbFrom: again.toISOString(), revision: 3 },
    });
    expect(state.rereadFrom).toHaveLength(2);
    expect(state.listedAgain).toHaveLength(2);
    // Without an applied Live export there is no interval, so the re-read starts at the cutoff.
    const bare = store({ status: "paused" });
    await setSaleAbsorption(bare.db, { ...scope, enabled: true }, enabled);
    expect(bare.state.rereadFrom).toEqual([[scope.connectionId, scope.accountId, enabled.toISOString()]]);
  });

  it("refuses a connection of another account and a connection that cannot run", async () => {
    expect(await setSaleAbsorption(store().db, { ...scope, enabled: true }, enabled)).toEqual({
      kind: "connection-not-found",
    });
    for (const status of ["pending-setup", "disconnected"]) {
      const { state, db } = store({ status });
      expect(await setSaleAbsorption(db, { ...scope, enabled: true }, enabled)).toEqual({
        kind: "connection-not-active",
      });
      expect(state.absorption).toBeUndefined();
    }
    // Turning sales off is always allowed, so a disconnected connection can still be cleared.
    const { state, db } = store({ status: "disconnected", absorption: on });
    expect(await setSaleAbsorption(db, { ...scope, enabled: false }, enabled)).toMatchObject({
      state: { enabled: false },
    });
    expect(state.absorption?.absorb_from).toBeNull();
  });

  it("keeps a never-enabled connection history only and observes only what the cutoff admits", async () => {
    const never = store();
    expect(await absorbHistoricalOrder(never.db, scope, sold, enabled)).toBe(false);
    expect(never.state.observations).toEqual([]);

    const { state, db } = store({ absorption: on });
    const read = (order: HistoricalOrder) => absorbHistoricalOrder(db, scope, order, enabled);
    // Before the snapshot interval: history only. First seen cancelled: no observation either.
    expect(await read({ ...sold, orderNumber: "BEFORE", soldAt: "2026-12-01T09:00:00Z" })).toBe(false);
    expect(await read({ ...sold, orderNumber: "CANCELLED", status: "cancelled" })).toBe(false);
    expect(state.observations).toEqual([]);
    expect(await read({ ...sold, orderNumber: "INTERVAL", soldAt: "2026-12-01T11:00:00Z" })).toBe(true);
    expect(await read(sold)).toBe(true);
    expect(state.observations.map((row) => [row.order_reference, row.sequence, row.state, row.pull_id])).toEqual([
      ["INTERVAL", 0, "pending", historyAbsorptionPullId],
      ["SHOP-101", 0, "pending", historyAbsorptionPullId],
    ]);
    expect(state.observations.every((row) => /^tcgh\.v1:[0-9a-f]{64}$/.test(row.provider_event_id))).toBe(true);

    // The same detail read again, even with a new lifecycle status, writes nothing.
    expect(await read(sold)).toBe(false);
    expect(await read({ ...sold, status: "delivered", fees: 60 })).toBe(false);
    expect(state.observations).toHaveLength(2);
    // A changed detail is a new observation of the same order with the next ordinal.
    expect(await read({ ...sold, status: "cancelled" })).toBe(true);
    expect(await read({ ...sold, status: "cancelled" })).toBe(false);
    // Returning to the first facts is a third read, not a replay of the first identity.
    expect(await read(sold)).toBe(true);
    const mine = state.observations.filter((row) => row.order_reference === "SHOP-101");
    expect(mine.map((row) => [row.sequence, row.record.cancelled])).toEqual([
      [0, false],
      [1, true],
      [2, false],
    ]);
    expect(new Set(mine.map((row) => row.provider_event_id)).size).toBe(3);
  });

  it("re-reads an already observed order by its facts even after the cutoff moved or sales were turned off", async () => {
    const observed: StoredObservation = {
      provider_event_id: "admitted-event",
      sequence: 7,
      pull_id: "synthetic-pull",
      order_reference: sold.orderNumber,
      record: { ...composeAbsorbedOrder(sold), pullId: "synthetic-pull" },
      state: "completed",
    };
    const off = { absorb_from: null, interval_from: null, snapshot_captured_at: null, revision: "2" };
    const { state, db } = store({ absorption: off, observations: [observed] });
    expect(await absorbHistoricalOrder(db, scope, sold, enabled)).toBe(false);
    expect(await absorbHistoricalOrder(db, scope, { ...sold, status: "cancelled" }, enabled)).toBe(true);
    expect(state.observations.at(-1)).toMatchObject({ sequence: 0, pull_id: historyAbsorptionPullId });
    // While sales are off a first read of another order is still history only.
    expect(await absorbHistoricalOrder(db, scope, { ...sold, orderNumber: "NEW" }, enabled)).toBe(false);
  });

  it("guards the automatic-sales switch by order permissions and a closed body before any storage", async () => {
    const actor = { accountId: "account-1", permissions: ["channels.view", "channels.manage"] };
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    const { state, db } = store({ status: "active" });
    app.route("/connections", automaticSalesRoutes(db));
    const post = (body: unknown) =>
      app.request("/connections/connection-1/automatic-sales", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    expect((await app.request("/connections/connection-1/automatic-sales")).status).toBe(403);
    actor.permissions.push("orders.view");
    expect((await post({ enabled: true })).status).toBe(403);
    const read = await app.request("/connections/connection-1/automatic-sales");
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual({
      enabled: false,
      absorbFrom: null,
      snapshotCapturedAt: null,
      revision: 0,
      lastReadAt: null,
      signIn: null,
      recoveryUrl: null,
      openGaps: 0,
      toCheck: { count: 0, orders: [] },
    });
    actor.permissions.push("orders.manage");
    for (const body of ["{", {}, { enabled: "yes" }, { enabled: true, absorbFrom: "2020-01-01T00:00:00Z" }, [true]])
      expect((await post(body)).status).toBe(400);
    expect(state.absorption).toBeUndefined();
    expect(app.routes.filter(({ method }) => method === "POST")).toHaveLength(2);
  });

  it("says why an order needs the seller, and what an answer means for its later reads", () => {
    const at = (...details: (string | null)[]) => details.map((detail) => ({ detail }));
    expect(orderCheckReason("tcgplayer-order-unmapped", at(null))).toBe("unmapped");
    expect(orderCheckReason("tcgplayer-order-unmapped", at("storage-location-unmapped"))).toBe("location");
    // One item without matched stock is what the seller must fix first.
    expect(orderCheckReason("tcgplayer-order-unmapped", at("storage-location-unmapped", null))).toBe("unmapped");
    expect(orderCheckReason("tcgplayer-order-unmapped", [])).toBe("unmapped");
    expect(orderCheckReason("tcgplayer-order-identity-ambiguous", [])).toBe("unidentified");
    expect(orderCheckReason("tcgplayer-order-in-snapshot-interval", [])).toBe("in-check");
    expect(orderCheckReason("tcgplayer-order-cancelled", [])).toBe("cancelled");
    expect(orderCheckReason("backdated-sale", [])).toBe("late");
    expect(orderCheckReason("channel-order-sale-absent", [])).toBe("sale-absent");
    expect(orderCheckReason("tcgplayer-order-recording-refused", [])).toBe("refused");

    expect(sellerOrderAnswer([])).toEqual({ answered: new Set(), leave: false, record: false });
    expect(sellerOrderAnswer([{ reason: "tcgplayer-order-unmapped", answer: "handled" }])).toEqual({
      answered: new Set(["tcgplayer-order-unmapped"]),
      leave: true,
      record: false,
    });
    // These were recorded, so settling them leaves none of the order's stock to the seller.
    for (const reason of ["backdated-sale", "tcgplayer-order-cancelled"] as const)
      expect(sellerOrderAnswer([{ reason, answer: "handled" }]).leave).toBe(false);
    expect(sellerOrderAnswer([{ reason: "tcgplayer-order-in-snapshot-interval", answer: "record" }])).toMatchObject({
      leave: false,
      record: true,
    });
  });

  it("shows which items an order issue is about, and takes one closed answer for it", async () => {
    const actor = { accountId: "account-1", permissions: ["orders.view"] };
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    const record = composeAbsorbedOrder({ ...sold, lines: [line, { ...line, productId: "34", skuId: "56" }] });
    const issue = (reason: string, ...identities: string[]) => ({
      reason,
      lines: identities.map((identity) => ({ identity, detail: null })),
    });
    const open = [
      {
        order_reference: sold.orderNumber,
        issues: [issue("tcgplayer-order-unmapped", JSON.stringify(["33", "55"]))],
        record,
        to_check: 2,
      },
      { order_reference: "SHOP-102", issues: [issue("backdated-sale", "order")], record, to_check: 2 },
    ];
    const { state, db } = store({ status: "active", absorption: on, toCheck: open });
    app.route("/connections", automaticSalesRoutes(db));
    const url = "/connections/connection-1/orders-to-check";
    const post = (body: unknown, at = app) =>
      at.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const { toCheck } = (await (await app.request("/connections/connection-1/automatic-sales")).json()) as {
      toCheck: unknown;
    };
    const charizard = {
      title: "Charizard",
      description: "Base Set",
      productId: "33",
      quantity: 1,
      inventoryItemId: null,
    };
    const unnamed = { title: null, description: null, productId: "34", quantity: 1, inventoryItemId: null };
    expect(toCheck).toEqual({
      count: 2,
      orders: [
        {
          orderNumber: "SHOP-101",
          soldAt: "2026-12-01T12:30:00.000Z",
          reasons: ["unmapped"],
          items: [charizard],
          moreItems: 0,
        },
        // An issue of the whole order shows every item of it.
        {
          orderNumber: "SHOP-102",
          soldAt: "2026-12-01T12:30:00.000Z",
          reasons: ["late"],
          items: [charizard, unnamed],
          moreItems: 0,
        },
      ],
    });

    const answer = { orderNumber: sold.orderNumber, outcome: "handled" };
    expect((await post(answer)).status).toBe(403);
    actor.permissions.push("orders.manage");
    for (const body of [
      "{",
      {},
      { ...answer, outcome: "ignore" },
      { ...answer, orderNumber: "" },
      { ...answer, all: true },
    ])
      expect((await post(body)).status).toBe(400);
    expect(state.answers).toEqual([]);

    const done = await post(answer);
    expect(done.status).toBe(200);
    expect(done.headers.get("Cache-Control")).toBe("no-store");
    expect(await done.json()).toMatchObject({ enabled: true, toCheck: { count: 0, orders: [] } });
    expect(state.recordAgain).toEqual([]);
    expect((await post({ ...answer, outcome: "record" })).status).toBe(200);
    expect(state.answers).toEqual([
      ["account-1", "connection-1", "SHOP-101", "handled"],
      ["account-1", "connection-1", "SHOP-101", "record"],
    ]);
    // Only a sale the seller asks to record is read again.
    expect(state.recordAgain).toEqual([["account-1", "connection-1", "SHOP-101"]]);

    const answers = async (initial: Parameters<typeof store>[0]) => {
      const other = store(initial);
      const at = new Hono<ChannelsApiEnv>();
      at.use("*", async (c, next) => {
        c.set("actor", actor);
        await next();
      });
      at.route("/connections", automaticSalesRoutes(other.db));
      const response = await post(answer, at);
      expect(other.state.answers).toEqual([]);
      return [response.status, await response.json()];
    };
    // An order being recorded right now, and a connection of another account, take no answer.
    expect(await answers({ status: "active", busy: true })).toEqual([409, { error: { code: "order-busy" } }]);
    expect(await answers({})).toEqual([404, { error: { code: "connection-not-found" } }]);
  });

  it("answers the switch with the last order read, one sign-in recovery and the open order counts", async () => {
    const actor = { accountId: "account-1", permissions: ["orders.view", "orders.manage"] };
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    const reading: SalesReading = {
      last_read_at: "2026-12-01T13:05:00.000Z",
      sign_in: "sign-in",
      open_gaps: 2,
    };
    const { state, db } = store({ status: "active", absorption: on, reading });
    app.route("/connections", automaticSalesRoutes(db));
    const url = "/connections/connection-1/automatic-sales";
    const read = await app.request(url);
    expect(await read.json()).toEqual({
      enabled: true,
      absorbFrom: enabled.toISOString(),
      snapshotCapturedAt: captured.toISOString(),
      revision: 1,
      lastReadAt: "2026-12-01T13:05:00.000Z",
      signIn: "sign-in",
      recoveryUrl: tcgplayerSellerPortalUrl,
      openGaps: 2,
      toCheck: { count: 0, orders: [] },
    });
    // The recovery is offered only while sign-in is needed, and a wrong seller signs back in there.
    state.reading = { ...reading, sign_in: "wrong-seller" };
    expect(await (await app.request(url)).json()).toMatchObject({
      signIn: "wrong-seller",
      recoveryUrl: tcgplayerSellerPortalUrl,
    });
    state.reading = { ...reading, sign_in: null };
    expect(await (await app.request(url)).json()).toMatchObject({ signIn: null, recoveryUrl: null });
    // Turning sales off answers the committed state with the same reads beside it.
    const off = await app.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({
      enabled: false,
      absorbFrom: null,
      snapshotCapturedAt: null,
      revision: 2,
      lastReadAt: "2026-12-01T13:05:00.000Z",
      signIn: null,
      recoveryUrl: null,
      openGaps: 2,
      toCheck: { count: 0, orders: [] },
    });
    // Another account's connection, or none, is not found for reading and writing alike.
    state.status = undefined;
    expect((await app.request(url)).status).toBe(404);
    const missing = await app.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "connection-not-found" } });
  });
});
