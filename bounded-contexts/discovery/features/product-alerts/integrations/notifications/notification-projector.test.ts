import { describe, expect, it, vi } from "vitest";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  buildProductAlertNotificationProjectionHandlers,
  projectMarketplaceEventToProductAlertNotifications,
} from "./notification-projector";

type Row = Record<string, unknown>;

class ProductAlertProjectionDb implements PgQueryable {
  public readonly alerts = new Map<string, Row>();
  public readonly activities = new Map<string, Row>();
  public readonly accounts = new Map<string, Row>();
  public readonly suppression = new Map<string, boolean>();
  public readonly publicOffersAway = new Set<string>();
  public readonly notifications = new Set<string>();

  async query<T = Row>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<T>> {
    if (sql.includes("INSERT INTO discovery_product_alert_offer_suppression")) {
      this.suppression.set(String(values[0]), Boolean(values[2]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SELECT") && sql.includes("FROM discovery_product_alert_market_activity")) {
      const row = this.activities.get(String(values[0]));
      const account = row ? this.accounts.get(String(row.owner_account_id)) : null;
      const listingAvailability = account?.seller_listing_availability_status ?? "available";
      return {
        rows: (row
          ? [
              {
                ...row,
                owner_account_status: account?.status ?? "active",
                buyer_offers_away:
                  (sql.includes("JOIN discovery_buyer_offer_standing") &&
                    this.publicOffersAway.has(String(row.owner_account_id))) ||
                  (this.suppression.get(String(row.owner_account_id)) ?? false),
                seller_listing_availability_status: listingAvailability,
              },
            ]
          : []) as T[],
        rowCount: row ? 1 : 0,
      };
    }

    if (sql.includes("INSERT INTO discovery_product_alert_market_activity")) {
      this.activities.set(String(values[0]), {
        activity_id: values[0],
        market_side: sql.includes("$1, 'offer'") ? "offer" : "listing",
        owner_account_id: values[1],
        catalog_catalog_item_id: values[2],
        product_id: values[3],
        selected_options: JSON.parse(String(values[4])),
        item_title: values[5],
        item_subtitle: values[6],
        product_summary: values[7],
        price_amount: values[8],
        price_currency_code: values[9],
        source_stream_version: values[10],
        quantity: values[11],
        status: sql.includes("'submitted'") ? "submitted" : "draft",
        created_at: values[12],
        updated_at: values[12],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_product_alert_market_activity")) {
      const current = this.activities.get(String(values[0])) ?? {};
      if (sql.includes("price_amount = $2")) {
        if (Number(current.source_stream_version) >= Number(values[3])) return { rows: [], rowCount: 0 };
        this.activities.set(String(values[0]), {
          ...current,
          price_amount: values[1],
          price_currency_code: values[2],
          source_stream_version: values[3],
          updated_at: values[4],
        });
      } else if (sql.includes("quantity = $2")) {
        this.activities.set(String(values[0]), {
          ...current,
          quantity: values[1],
          updated_at: values[2],
        });
      } else if (sql.includes("status = 'active'")) {
        this.activities.set(String(values[0]), {
          ...current,
          status: "active",
          updated_at: values[1],
        });
      } else if (sql.includes("status = $2")) {
        if (Number(current.source_stream_version) >= Number(values[2])) return { rows: [], rowCount: 0 };
        this.activities.set(String(values[0]), {
          ...current,
          status: values[1],
          source_stream_version: values[2],
          updated_at: values[3],
        });
      } else if (sql.includes("status = 'paused'") || sql.includes("status = 'withdrawn'")) {
        this.activities.set(String(values[0]), {
          ...current,
          status: sql.includes("status = 'paused'") ? "paused" : "withdrawn",
          updated_at: values[1],
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM discovery_product_alert_pages")) {
      const rows = [...this.alerts.values()].filter(
        (alert) =>
          alert.status === "active" &&
          alert.market_side === values[0] &&
          alert.product_id === values[1] &&
          (alert.updated_at === undefined ||
            (sql.includes("updated_at <= $3") && String(alert.updated_at) <= String(values[2]))),
      );
      return { rows: rows as T[], rowCount: rows.length };
    }

    if (sql.includes("INSERT INTO discovery_product_alert_match_notifications")) {
      const key = `${values[0]}:${values[1]}:${values[2]}`;
      if (this.notifications.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      this.notifications.add(key);
      return { rows: [{ inserted: 1 }] as T[], rowCount: 1 };
    }

    throw new Error(`Unexpected query: ${sql}`);
  }
}

function marketplaceEvent(
  type: string,
  data: Record<string, unknown>,
  streamVersion = 1,
  recordedAt = "2026-05-09T00:00:00.000Z",
): TransportEvent {
  return buildTransportEvent(type, data, {
    id: `evt_${type}`,
    streamId: "marketplace.listing-lst_1",
    globalPosition: "1",
    streamVersion,
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    trace: { traceId: "trace_1" },
    timing: { occurredAt: recordedAt, recordedAt },
  });
}

describe("Product Alert notification projector", () => {
  it("suppresses an Offer during Away and alerts on a later Offer after resume despite public standing lag", async () => {
    const db = new ProductAlertProjectionDb();
    db.alerts.set("alert_open", {
      alert_id: "alert_open",
      account_id: "acc_watching",
      market_side: "offer",
      status: "active",
      product_id: "prd_away",
      threshold_amount: null,
    });
    const outbox = { enqueueNotification: vi.fn(async () => undefined) };
    const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox as never);
    await handlers["marketplace.seller-listing-availability.offers-disabled"]!(
      marketplaceEvent("marketplace.seller-listing-availability.offers-disabled", { accountId: "acc_away" }),
    );
    const payload = {
      offerId: "off_away",
      buyerAccountId: "acc_away",
      catalogItemId: "cat_away",
      productId: "prd_away",
      itemTitle: "Away",
      priceAmount: "5.00",
      priceCurrencyCode: "USD",
      quantityRequested: 1,
    };
    await handlers["marketplace.offer.submitted"]!(marketplaceEvent("marketplace.offer.submitted", payload));
    expect(db.activities.get("off_away")?.status).toBe("submitted");
    expect(db.notifications.size).toBe(0);
    expect(outbox.enqueueNotification).not.toHaveBeenCalled();

    db.publicOffersAway.add("acc_away");
    await handlers["marketplace.seller-listing-availability.offers-enabled"]!(
      marketplaceEvent("marketplace.seller-listing-availability.offers-enabled", { accountId: "acc_away" }, 2),
    );
    await handlers["marketplace.offer.submitted"]!(
      marketplaceEvent("marketplace.offer.submitted", { ...payload, offerId: "off_resumed" }),
    );
    expect([...db.notifications]).toEqual(["alert_open:off_resumed:offer"]);
    expect(outbox.enqueueNotification).toHaveBeenCalledOnce();
  });
  it("tells an alert nothing that happened before it was made, as in a replay", async () => {
    const db = new ProductAlertProjectionDb();
    const outbox = { enqueueNotification: vi.fn(async () => undefined) };
    const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox as never);
    for (const [id, updatedAt] of [
      ["alert_before", "2026-05-09T00:00:00.000Z"],
      ["alert_after", "2026-05-09T00:00:00.001Z"],
    ] as const)
      db.alerts.set(id, {
        alert_id: id,
        account_id: `acc_${id}`,
        market_side: "offer",
        status: "active",
        product_id: "prd_1",
        threshold_amount: null,
        updated_at: updatedAt,
      });
    const submit = (offerId: string, recordedAt?: string) =>
      handlers["marketplace.offer.submitted"]!(
        marketplaceEvent(
          "marketplace.offer.submitted",
          {
            offerId,
            buyerAccountId: "acc_buyer",
            catalogItemId: "cat_1",
            productId: "prd_1",
            priceAmount: "5.00",
            priceCurrencyCode: "USD",
            quantityRequested: 1,
          },
          1,
          recordedAt,
        ),
      );

    await submit("off_old");
    expect([...db.notifications]).toEqual(["alert_before:off_old:offer"]);
    await submit("off_new", "2026-05-10T00:00:00.000Z");
    expect([...db.notifications].slice(1)).toEqual(["alert_before:off_new:offer", "alert_after:off_new:offer"]);
  });
  const removal = {
    reportId: "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    reportCount: 3,
    threshold: 3,
    autoUnlistedAt: "2026-05-09T00:00:00.000Z",
  };
  const enforcement = {
    version: 1,
    listingEnforcementActionId: "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    accountId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    source: "automatic-report-threshold",
    sourceActionId: removal.reportId,
    occurredAt: removal.autoUnlistedAt,
  };
  const activity = {
    activity_id: "lst_1",
    market_side: "listing",
    owner_account_id: enforcement.accountId,
    catalog_catalog_item_id: "cat_1",
    product_id: "prd_1",
    selected_options: [],
    price_amount: "18.00",
    price_currency_code: "EUR",
    source_stream_version: 1,
    quantity: 1,
    status: "active",
    updated_at: "before",
  };

  it("legacy-modern parity", async () => {
    // Immutable-base 43d1c261 pauses activity and emits no notification for both shapes.
    for (const data of [removal, { ...removal, listingEnforcement: enforcement }]) {
      const db = new ProductAlertProjectionDb();
      const outbox = { enqueueNotification: vi.fn(async () => undefined) };
      db.activities.set("lst_1", { ...activity });
      const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox);
      await handlers["marketplace.listing.auto-unlisted"]!(marketplaceEvent("marketplace.listing.auto-unlisted", data));
      expect(db.activities.get("lst_1")).toEqual({
        ...activity,
        status: "paused",
        updated_at: "2026-05-09T00:00:00.000Z",
      });
      expect(outbox.enqueueNotification).not.toHaveBeenCalled();
    }
  });

  it.each(["active", "paused", "withdrawn"])(
    "operator removal matches automatic visibility: %s and day-after",
    async (status) => {
      const db = new ProductAlertProjectionDb();
      const outbox = { enqueueNotification: vi.fn(async () => undefined) };
      const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox);
      db.activities.set("lst_1", { ...activity, status });
      const other = { ...activity, activity_id: "lst_2", owner_account_id: "acc_other" };
      db.activities.set("lst_2", { ...other });
      db.alerts.set("pal_1", {
        alert_id: "pal_1",
        account_id: "acc_watcher",
        market_side: "listing",
        product_id: "prd_1",
        threshold_amount: "16.00",
        threshold_currency_code: "EUR",
        status: "active",
      });
      expect(db.activities.get("lst_1")?.status).toBe(status);
      await handlers["marketplace.listing.operator-unlisted"]!(
        marketplaceEvent("marketplace.listing.operator-unlisted", {
          listingEnforcement: {
            ...enforcement,
            source: "operator-unlist",
            sourceActionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          },
        }),
      );
      expect(db.activities.get("lst_1")).toEqual({
        ...activity,
        status: "paused",
        updated_at: "2026-05-09T00:00:00.000Z",
      });
      await handlers["marketplace.listing.price-updated"]!(
        marketplaceEvent(
          "marketplace.listing.price-updated",
          { priceAmount: "15.00", priceCurrencyCode: "EUR" },
          5,
          "2026-05-10T00:00:00.000Z",
        ),
      );
      await handlers["marketplace.listing.quantity-cap-updated"]!(
        marketplaceEvent("marketplace.listing.quantity-cap-updated", { quantityCap: 2 }, 6, "2026-05-10T00:01:00.000Z"),
      );
      expect(db.activities.get("lst_1")?.status).toBe("paused");
      await handlers["marketplace.listing.price-updated"]!(
        marketplaceEvent("marketplace.listing.price-updated", { priceAmount: "1.00", priceCurrencyCode: "EUR" }, 4),
      );
      expect(db.activities.get("lst_1")?.price_amount).toBe("15.00");
      expect(db.activities.get("lst_2")).toEqual(other);
      expect(db.notifications.size).toBe(0);
      expect(outbox.enqueueNotification).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["listing", "10.00", "10.00", 1],
    ["listing", "10.01", "10.00", 0],
    ["offer", "10.00", "10.00", 1],
    ["offer", "9.99", "10.00", 0],
    ["listing", "12abc", "12.00", 0],
    ["offer", "12abc", "12.00", 0],
    ["listing", "12.00", "12abc", 0],
    ["offer", "12.00", "12abc", 0],
  ] as const)(
    "matches price thresholds in exact cents: %s %s against %s",
    async (marketSide, priceAmount, thresholdAmount, count) => {
      const db = new ProductAlertProjectionDb();
      const outbox = { enqueueNotification: vi.fn(async (_input: { message: { title: string } }) => undefined) };
      db.alerts.set("pal_1", {
        alert_id: "pal_1",
        account_id: "acc_watcher",
        market_side: marketSide,
        catalog_catalog_item_id: "cat_1",
        product_id: "cat_1::raw",
        threshold_amount: thresholdAmount,
        threshold_currency_code: "USD",
        status: "active",
      });
      await projectMarketplaceEventToProductAlertNotifications(
        db,
        outbox,
        marketplaceEvent(marketSide === "listing" ? "marketplace.listing.created" : "marketplace.offer.submitted", {
          listingId: "lst_1",
          offerId: "off_1",
          accountId: "acc_seller",
          buyerAccountId: "acc_buyer",
          catalogItemId: "cat_1",
          productId: "cat_1::raw",
          selectedOptions: [],
          itemTitle: "Charizard",
          priceAmount,
          priceCurrencyCode: "USD",
          quantityCap: 1,
          quantityRequested: 1,
        }),
      );
      if (marketSide === "listing") {
        await projectMarketplaceEventToProductAlertNotifications(
          db,
          outbox,
          marketplaceEvent("marketplace.listing.published", {}),
        );
      }
      expect(outbox.enqueueNotification).toHaveBeenCalledTimes(count);
    },
  );

  it("notifies a listing subscriber when a draft listing becomes active below threshold", async () => {
    const db = new ProductAlertProjectionDb();
    const outbox = { enqueueNotification: vi.fn(async (_input: { message: { title: string } }) => undefined) };
    db.alerts.set("pal_1", {
      alert_id: "pal_1",
      account_id: "acc_watcher",
      market_side: "listing",
      product_id: "cat_1::raw",
      threshold_amount: "20.00",
      threshold_currency_code: "EUR",
      status: "active",
    });

    await projectMarketplaceEventToProductAlertNotifications(
      db,
      outbox,
      marketplaceEvent("marketplace.listing.created", {
        listingId: "lst_1",
        accountId: "acc_seller",
        catalogItemId: "cat_1",
        productId: "cat_1::raw",
        selectedOptions: [],
        itemTitle: "Charizard",
        itemSubtitle: null,
        productSummary: "Raw",
        priceAmount: "18.00",
        priceCurrencyCode: "EUR",
        quantityCap: 1,
      }),
    );
    await projectMarketplaceEventToProductAlertNotifications(
      db,
      outbox,
      marketplaceEvent("marketplace.listing.published", {}),
    );

    expect(outbox.enqueueNotification).toHaveBeenCalledOnce();
    expect(outbox.enqueueNotification.mock.calls[0]?.[0].message).toMatchObject({
      messageType: "discovery.product-alert.listing",
      title: "Product Alert: Charizard",
    });
  });

  it("emits limited offer demand notifications without buyer details", async () => {
    const db = new ProductAlertProjectionDb();
    const outbox = { enqueueNotification: vi.fn(async (_input: { message: { title: string } }) => undefined) };
    db.alerts.set("pal_2", {
      alert_id: "pal_2",
      account_id: "acc_seller",
      market_side: "offer",
      product_id: "cat_1::raw",
      threshold_amount: "10.00",
      threshold_currency_code: "EUR",
      status: "active",
    });

    await projectMarketplaceEventToProductAlertNotifications(
      db,
      outbox,
      marketplaceEvent("marketplace.offer.submitted", {
        offerId: "off_1",
        buyerAccountId: "acc_buyer",
        catalogItemId: "cat_1",
        productId: "cat_1::raw",
        selectedOptions: [],
        itemTitle: "Charizard",
        itemSubtitle: null,
        productSummary: "Raw",
        priceAmount: "12.00",
        priceCurrencyCode: "EUR",
        quantityRequested: 1,
      }),
    );

    expect(outbox.enqueueNotification).toHaveBeenCalledOnce();
    const message = outbox.enqueueNotification.mock.calls[0]?.[0].message;
    expect(message.title).toBe("Product Alert: demand for Charizard");
    expect(JSON.stringify(message)).not.toContain("acc_buyer");
  });

  it("does not notify listing subscribers while the seller's listings are unavailable", async () => {
    const db = new ProductAlertProjectionDb();
    const outbox = { enqueueNotification: vi.fn(async (_input: { message: { title: string } }) => undefined) };
    db.alerts.set("pal_3", {
      alert_id: "pal_3",
      account_id: "acc_watcher",
      market_side: "listing",
      product_id: "cat_1::raw",
      threshold_amount: "20.00",
      status: "active",
    });
    db.accounts.set("acc_seller", {
      account_id: "acc_seller",
      seller_listing_availability_status: "unavailable",
    });

    await projectMarketplaceEventToProductAlertNotifications(
      db,
      outbox,
      marketplaceEvent("marketplace.listing.created", {
        listingId: "lst_1",
        accountId: "acc_seller",
        catalogItemId: "cat_1",
        productId: "cat_1::raw",
        selectedOptions: [],
        itemTitle: "Charizard",
        itemSubtitle: null,
        productSummary: "Raw",
        priceAmount: "18.00",
        quantityCap: 1,
      }),
    );
    await projectMarketplaceEventToProductAlertNotifications(
      db,
      outbox,
      marketplaceEvent("marketplace.listing.published", {}),
    );

    expect(outbox.enqueueNotification).not.toHaveBeenCalled();
  });

  it.each(["suspended", "closed"] as const)(
    "does not notify for a %s account, including price changes",
    async (status) => {
      const db = new ProductAlertProjectionDb();
      const outbox = { enqueueNotification: vi.fn(async () => undefined) };
      db.alerts.set("pal_status", {
        alert_id: "pal_status",
        account_id: "acc_watcher",
        market_side: "listing",
        product_id: "cat_1::raw",
        threshold_amount: "20.00",
        threshold_currency_code: "EUR",
        status: "active",
      });
      db.accounts.set("acc_seller", { status, seller_listing_availability_status: "available" });
      const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox as never);
      await handlers["marketplace.listing.created"]!(
        marketplaceEvent("marketplace.listing.created", {
          listingId: "lst_status",
          accountId: "acc_seller",
          catalogItemId: "cat_1",
          productId: "cat_1::raw",
          selectedOptions: [],
          itemTitle: "Charizard",
          priceAmount: "18.00",
          priceCurrencyCode: "EUR",
          quantityCap: 1,
        }),
      );
      await handlers["marketplace.listing.price-updated"]!(
        marketplaceEvent(
          "marketplace.listing.price-updated",
          {
            listingId: "lst_status",
            accountId: "acc_seller",
            priceAmount: "15.00",
            priceCurrencyCode: "EUR",
          },
          2,
        ),
      );
      expect(outbox.enqueueNotification).not.toHaveBeenCalled();
    },
  );

  it.each(["suspended", "closed"] as const)(
    "does not notify for a %s Offer owner or Offer price update",
    async (status) => {
      const db = new ProductAlertProjectionDb();
      const outbox = { enqueueNotification: vi.fn(async () => undefined) };
      db.alerts.set("pal_offer_status", {
        alert_id: "pal_offer_status",
        account_id: "acc_watcher",
        market_side: "offer",
        product_id: "cat_1::raw",
        threshold_amount: "10.00",
        threshold_currency_code: "EUR",
        status: "active",
      });
      db.accounts.set("acc_buyer", { status });
      const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox as never);
      await handlers["marketplace.offer.submitted"]!(
        marketplaceEvent("marketplace.offer.submitted", {
          offerId: "off_status",
          buyerAccountId: "acc_buyer",
          catalogItemId: "cat_1",
          productId: "cat_1::raw",
          selectedOptions: [],
          itemTitle: "Charizard",
          itemSubtitle: null,
          productSummary: "Raw",
          priceAmount: "12.00",
          priceCurrencyCode: "EUR",
          quantityRequested: 1,
        }),
      );
      await handlers["marketplace.offer.price-updated"]!(
        marketplaceEvent(
          "marketplace.offer.price-updated",
          {
            offerId: "off_status",
            buyerAccountId: "acc_buyer",
            priceAmount: "15.00",
            priceCurrencyCode: "EUR",
          },
          2,
        ),
      );
      expect(outbox.enqueueNotification).not.toHaveBeenCalled();
    },
  );
});

describe("Product Alert Offer lifecycle", () => {
  it("tracks Pause, Resume and Withdraw without sending a Product Alert on Resume", async () => {
    const db = new ProductAlertProjectionDb();
    const outbox = { enqueueNotification: vi.fn(async () => undefined) };
    db.alerts.set("pal_offer", {
      alert_id: "pal_offer",
      account_id: "acc_seller",
      market_side: "offer",
      product_id: "cat_1::raw",
      threshold_amount: "10.00",
      threshold_currency_code: "EUR",
      status: "active",
    });
    const handlers = buildProductAlertNotificationProjectionHandlers(db, outbox as never);
    const lifecycle = { offerId: "off_1", buyerAccountId: "acc_buyer", at: "2026-10-14T00:00:00.000Z" };

    await handlers["marketplace.offer.submitted"]!(
      marketplaceEvent("marketplace.offer.submitted", {
        offerId: "off_1",
        buyerAccountId: "acc_buyer",
        catalogItemId: "cat_1",
        productId: "cat_1::raw",
        selectedOptions: [],
        itemTitle: "Charizard",
        itemSubtitle: null,
        productSummary: "Raw",
        priceAmount: "8.00",
        priceCurrencyCode: "EUR",
        quantityRequested: 1,
      }),
    );
    await handlers["marketplace.offer.paused"]!(marketplaceEvent("marketplace.offer.paused", lifecycle, 2));
    expect(db.activities.get("off_1")).toMatchObject({ status: "paused", source_stream_version: 2 });

    // Crossing the threshold while paused, then resuming, would look like newly-open demand to the dispatch rule.
    await handlers["marketplace.offer.price-updated"]!(
      marketplaceEvent(
        "marketplace.offer.price-updated",
        { offerId: "off_1", buyerAccountId: "acc_buyer", priceAmount: "12.00", priceCurrencyCode: "EUR" },
        3,
      ),
    );
    await handlers["marketplace.offer.resumed"]!(marketplaceEvent("marketplace.offer.resumed", lifecycle, 4));
    expect(db.activities.get("off_1")).toMatchObject({ status: "submitted", price_amount: "12.00" });

    await handlers["marketplace.offer.paused"]!(marketplaceEvent("marketplace.offer.paused", lifecycle, 2));
    expect(db.activities.get("off_1")).toMatchObject({ status: "submitted", source_stream_version: 4 });

    await handlers["marketplace.offer.withdrawn"]!(marketplaceEvent("marketplace.offer.withdrawn", lifecycle, 5));
    expect(db.activities.get("off_1")).toMatchObject({ status: "withdrawn" });
    expect(outbox.enqueueNotification).not.toHaveBeenCalled();
    expect(db.notifications.size).toBe(0);
  });
});
