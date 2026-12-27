import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  getPurchase,
  getSale,
  listAcceptedOfferOrders,
  listPurchases,
  listSales,
  resolveOrderRecipient,
  resolveShipmentOrderId,
} from "./queries";

const listingKey = (listingId: string, photoId: string) =>
  `marketplace/listings/${listingId}/${photoId}/catalog-detail-480w-1x-abc-trim-alpha-v1-def.webp`;
const legacyKey = "marketplace/listings/acc_seller/lst_halo/lpho_old/catalog-detail-480w-1x.webp";
const snapshotAsset = (storageKey: string, role = "catalog-detail") => ({
  role,
  storageKey,
  // Recorded at upload by a local origin; never republished.
  publicUrl: `http://localhost:8080/marketplace-listing-photos/${storageKey}`,
  width: 480,
  height: 640,
  density: 1,
  mediaType: "image/webp",
  byteSize: 1234,
});
const snapshotItem = (photoId: string, sortOrder: number, storageKey: string) => ({
  photoId,
  slotId: "front",
  viewKind: "front",
  sortOrder,
  sourceHash: `hash_${photoId}`,
  assetRevision: `rev_${photoId}`,
  capturedAt: null,
  uploadedAt: "2026-07-10T00:00:00.000Z",
  // Snapshots record the source first, as buildListingEvidenceSnapshot does; it is never public.
  assets: [snapshotAsset(storageKey.replace("catalog-detail-", "source-"), "source"), snapshotAsset(storageKey)],
});
const listingEvidenceSnapshot = {
  schemaVersion: 1,
  policyHash: null,
  snapshotHash: "hash",
  createdAt: "2026-07-10T00:00:00.000Z",
  evidence: [
    snapshotItem("lpho_old", 0, legacyKey),
    snapshotItem("lpho_new", 1, listingKey("lst_halo", "lpho_new")),
    snapshotItem("lpho_moved", 2, listingKey("lst_other", "lpho_moved")),
  ],
};
const photoDelivery = { baseUrl: "https://photos.test", allowLocal: false };

describe("ordering order read-model queries", () => {
  it("computes order-list line stats per visible order instead of aggregating the full line table", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const db = {
      query: async <T>(sql: string, params?: readonly unknown[]) => {
        queries.push({ sql, params });
        return {
          rows: sql.includes("SELECT COUNT(*) AS count") ? ([{ count: "0" }] as T[]) : ([] as T[]),
        };
      },
    } satisfies PgQueryable;

    await listPurchases(db, { buyerAccountId: "acct_buyer", limit: 50, offset: 0 });
    await listSales(db, { sellerAccountId: "acct_seller", limit: 50, offset: 0 });

    const listQueries = queries
      .map((query) => query.sql)
      .filter((sql) => sql.includes("FROM ordering_order_pages AS page"));

    expect(listQueries).toHaveLength(2);
    for (const sql of listQueries) {
      expect(sql).toContain("LEFT JOIN LATERAL");
      expect(sql).toContain("WHERE line.order_id = page.order_id");
      expect(sql).not.toContain("GROUP BY order_id");
      expect(sql).not.toContain("FROM ordering_order_line_pages\n    GROUP BY order_id");
    }
  });

  it("resolves an order recipient from the order read model", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const db = {
      query: async <T>(sql: string, params?: readonly unknown[]) => {
        queries.push({ sql, params });
        return { rows: [{ buyer_account_id: "acc_buyer" }] as T[] };
      },
    } satisfies PgQueryable;

    await expect(resolveOrderRecipient(db, "ord_1")).resolves.toBe("acc_buyer");

    expect(queries[0]?.sql).toContain("FROM ordering_order_pages");
    expect(queries[0]?.params).toEqual(["ord_1"]);
  });

  it("resolves a shipment's order from the fulfillment input read model", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const db = {
      query: async <T>(sql: string, params?: readonly unknown[]) => {
        queries.push({ sql, params });
        return { rows: [{ order_id: "ord_7" }] as T[] };
      },
    } satisfies PgQueryable;

    await expect(resolveShipmentOrderId(db, "shp_1")).resolves.toBe("ord_7");

    expect(queries[0]?.sql).toContain("FROM ordering_fulfillment_cancellation_inputs");
    expect(queries[0]?.params).toEqual(["shp_1"]);
  });

  it("returns null when webhook resolver read models have no match", async () => {
    const db = {
      query: async <T>() => ({ rows: [] as T[] }),
    } satisfies PgQueryable;

    await expect(resolveOrderRecipient(db, "ord_missing")).resolves.toBeNull();
    await expect(resolveShipmentOrderId(db, "shp_missing")).resolves.toBeNull();
  });

  it("serves order photos from the current base and leaves out legacy, other-listing and unhosted ones", async () => {
    const db = {
      query: async <T>(sql: string) => ({
        rows: (sql.includes("FROM ordering_order_pages AS page")
          ? [{ order_id: "ord_1" }]
          : sql.includes("FROM ordering_order_line_pages")
            ? [
                {
                  line_id: "oln_1",
                  listing_id: "lst_halo",
                  selected_options: [],
                  listing_evidence_snapshot: listingEvidenceSnapshot,
                },
              ]
            : []) as T[],
      }),
    } satisfies PgQueryable;

    for (const read of [getPurchase, getSale]) {
      const order = await read(db, "ord_1", "acc_1", photoDelivery);
      const [line] = order?.lines ?? [];
      expect(line?.listing_evidence_gallery.map((image) => image.photoId)).toEqual(["lpho_new"]);
      expect(line?.listing_evidence_gallery[0]?.assets.map((asset) => asset.publicUrl)).toEqual([
        `https://photos.test/${listingKey("lst_halo", "lpho_new")}`,
      ]);
      expect(JSON.stringify(order)).not.toMatch(/acc_seller|localhost|storageKey|listing_evidence_snapshot/);
      const unhosted = await read(db, "ord_1", "acc_1");
      expect(unhosted?.lines[0]?.listing_evidence_gallery).toEqual([]);
    }
  });

  it("names the latest payment on a purchase and never on a sale", async () => {
    const read = (payments: readonly unknown[]) => {
      const queries: string[] = [];
      const db = {
        query: async <T>(sql: string) => {
          queries.push(sql);
          return {
            rows: (sql.includes("FROM ordering_order_pages AS page")
              ? [{ order_id: "ord_1" }]
              : sql.includes("FROM ordering_payment_deadline_inputs")
                ? payments
                : []) as T[],
          };
        },
      } satisfies PgQueryable;
      return { db, queries };
    };

    await expect(getPurchase(read([{ payment_id: "pay_1" }]).db, "ord_1", "acc_1")).resolves.toMatchObject({
      payment_id: "pay_1",
    });
    await expect(getPurchase(read([]).db, "ord_1", "acc_1")).resolves.toMatchObject({ payment_id: null });

    const sale = read([{ payment_id: "pay_1" }]);
    expect(await getSale(sale.db, "ord_1", "acc_1")).not.toHaveProperty("payment_id");
    expect(sale.queries.some((sql) => sql.includes("FROM ordering_payment_deadline_inputs"))).toBe(false);
  });

  it("leaves the seller's side of an order out of every purchase read", async () => {
    const sellerOrder = {
      marketplace_sales_fee_amount: "2.00",
      protection_allowance_amount: "0.20",
      seller_item_net_amount: "18.00",
      seller_net_amount: "18.00",
      seller_payout_amount: "22.99",
      shipping_allowance_amount: "0.30",
      shipping_allowance_percentage_bps: 250,
      shipping_origin_snapshot: { line1: "2 Main St" },
      terms_agreement_id: "cta_1",
      terms_resolved_at: "2026-07-10T00:00:00.000Z",
      terms_schedule_id: "cts_1",
    };
    const queries: string[] = [];
    const db = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        return {
          rows: (sql.includes("SELECT COUNT(*) AS count")
            ? [{ count: "1" }]
            : sql.includes("FROM ordering_order_pages AS page")
              ? [{ order_id: "ord_1", total_amount: "24.99", ...sellerOrder }]
              : []) as T[],
        };
      },
    } satisfies PgQueryable;

    expect(await listPurchases(db, { buyerAccountId: "acc_1" })).toEqual({
      items: [{ order_id: "ord_1", total_amount: "24.99" }],
      total: 1,
    });
    const purchase = await getPurchase(db, "ord_1", "acc_1");
    expect(purchase).toMatchObject({ order_id: "ord_1", total_amount: "24.99", lines: [] });
    for (const field of [...Object.keys(sellerOrder), "inventory_holds"]) {
      expect(purchase).not.toHaveProperty(field);
    }
    expect(queries.join("\n")).not.toMatch(/ordering_order_hold_pages|seller_net_unit_amount/);

    await expect(getSale(db, "ord_1", "acc_1")).resolves.toMatchObject({ ...sellerOrder, inventory_holds: [] });
    expect((await listSales(db, { sellerAccountId: "acc_1" })).items[0]).toMatchObject(sellerOrder);
  });

  it("looks accepted offers up by buyer, and asks nothing when no offer is named", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const rows = [{ offer_id: "off_1", order_id: "ord_1" }];
    const db = {
      query: async <T>(sql: string, params?: readonly unknown[]) => {
        queries.push({ sql, params });
        return { rows: rows as T[] };
      },
    } satisfies PgQueryable;

    await expect(listAcceptedOfferOrders(db, { buyerAccountId: "acc_buyer", offerIds: [] })).resolves.toEqual([]);
    expect(queries).toEqual([]);

    await expect(
      listAcceptedOfferOrders(db, { buyerAccountId: "acc_buyer", offerIds: ["off_1", "off_2"] }),
    ).resolves.toEqual(rows);
    expect(queries[0]?.params).toEqual(["acc_buyer", ["off_1", "off_2"]]);
  });
});
