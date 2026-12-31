import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { eventCorePostgresSchemaSql, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as orderingModule } from "../../../index";
import { claimSellerOrderCapacity, reconcileSellerOrderCapacity } from "./order-capacity";
import {
  createOfferOrderAdmission,
  type OfferOrderAdmissionInput,
  type OfferOrderAdmissionService,
} from "./offer-order-admission";
import { shipFromAddress, shippingAddress } from "./runtime-test-harness";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;
const seller = "acc_admission_seller";
const admitted = { status: "admitted" } as const;

describeDb("open order places reserved for Offers being accepted", () => {
  let pools: Readonly<Record<"ordering", PgTransactionalPool>>;
  let db: PgTransactionalPool;
  let admission: OfferOrderAdmissionService;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["ordering"], "offer_order_admission");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    db = pools.ordering;
    admission = createOfferOrderAdmission(db);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db.query(orderingModule.schemaSql);
    await db.query(eventCorePostgresSchemaSql);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function limit(value: number | null) {
    await db.query(
      `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, $2)
       ON CONFLICT (seller_account_id) DO UPDATE SET max_open_orders = EXCLUDED.max_open_orders`,
      [seller, value],
    );
  }
  async function listing(listingId: string, address: Readonly<Record<string, unknown>> = shipFromAddress) {
    await db.query(
      `INSERT INTO ordering_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
          ship_from_code, ship_from_address, price_amount, price_currency_code, listing_stream_version,
          marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at, quantity_cap, status, updated_at)
       VALUES ($1, $2, $1, 'cat_one', 'cat_one::', 'Card', 'CHI', $3::jsonb, 10, 'USD', 1, 1, 9, now(), 5, 'active', now())`,
      [listingId, seller, JSON.stringify(address)],
    );
  }
  const offer = (sourceId: string, changed: Partial<OfferOrderAdmissionInput["offers"][number]> = {}) => ({
    sourceId,
    sourceType: sourceId.startsWith("off_") ? ("offer" as const) : ("batch" as const),
    offerId: sourceId,
    buyerAccountId: "acc_buyer",
    listingId: "lst_one",
    quantity: 1,
    shippingDestinationSnapshot: shippingAddress,
    ...changed,
  });
  const admit = (attemptId: string, ...offers: OfferOrderAdmissionInput["offers"]) =>
    admission.admit({ attemptId, sellerAccountId: seller, offers });
  const cart = async (orderId: string) =>
    (await claimSellerOrderCapacity(db, [{ sellerAccountId: seller, orderIds: [orderId] }])).rejectedSellerAccountIds
      .length === 0;
  const createOrder = (sourceId: string, ...orderIds: string[]) =>
    claimSellerOrderCapacity(db, [
      { sellerAccountId: seller, orderIds, mayExceedCap: true, offerSourceIds: [sourceId] },
    ]);
  async function rows() {
    return (
      await db.query<{ attempt_id: string; status: string }>(
        "SELECT attempt_id, status FROM ordering_offer_order_admissions ORDER BY attempt_id, source_id, order_key",
      )
    ).rows.map((row) => `${row.attempt_id}:${row.status}`);
  }
  const expire = () => db.query("UPDATE ordering_offer_order_admissions SET expires_at = now() - interval '1 second'");

  it("leaves no row and no lock for a seller without a limit", async () => {
    expect(await admit("one", offer("off_one"))).toEqual(admitted);
    expect(await rows()).toEqual([]);
    expect((await db.query("SELECT 1 FROM ordering_seller_order_capacity_inputs")).rows).toEqual([]);
    await limit(null);
    expect(await admit("two", offer("off_two"))).toEqual(admitted);
    expect(await rows()).toEqual([]);
  });

  it("gives the last place to one of two racing sales, and tells the other what would fit", async () => {
    await limit(2);
    expect(await cart("ord_open")).toBe(true);
    const results = await Promise.all([admit("one", offer("off_one")), admit("two", offer("off_two"))]);
    expect(results.filter((result) => result.status === "admitted")).toHaveLength(1);
    expect(results.filter((result) => result.status === "refused")).toEqual([
      { status: "refused", code: "seller_order_capacity_reached", limit: 2, openOrders: 2, needed: 1, fits: 0 },
    ]);
    expect(await rows()).toHaveLength(1);
  });

  it("gives the last place to a cart or an acceptance, never both", async () => {
    for (let round = 0; round < 5; round++) {
      await db.query("TRUNCATE ordering_offer_order_admissions, ordering_seller_open_order_claims");
      await limit(1);
      const [sale, claimed] = await Promise.all([admit("one", offer("off_one")), cart("ord_cart")]);
      expect([sale.status === "admitted", claimed].filter(Boolean)).toHaveLength(1);
    }
  });

  it("counts the Order once when it is created, also over the limit and after the place expired", async () => {
    await limit(2);
    await admit("one", offer("off_one"));
    expect(await cart("ord_cart_1")).toBe(true);
    await expire();
    await createOrder("off_one", "ord_one");
    expect(await rows()).toEqual(["one:used"]);
    expect(await cart("ord_cart_2")).toBe(false);
    await limit(3);
    expect(await cart("ord_cart_2")).toBe(true);
    // A second request for the same Offer, arriving once its Order exists, needs no place and takes none.
    expect(await admit("late", offer("off_one"))).toEqual(admitted);
    expect(await rows()).toEqual(["one:used"]);
  });

  it("frees the place of an acceptance that never committed", async () => {
    await limit(1);
    await admit("crashed", offer("off_one"));
    expect(await cart("ord_cart")).toBe(false);
    expect((await admit("other", offer("off_two"))).status).toBe("refused");
    await expire();
    expect(await admit("other", offer("off_two"))).toEqual(admitted);
    // Asking again under the same attempt holds the place again.
    await expire();
    expect(await admit("other", offer("off_two"))).toEqual(admitted);
    expect(await cart("ord_cart")).toBe(false);
  });

  it("takes one place for two attempts at the same Offer, and cancels only the attempt named", async () => {
    await limit(1);
    expect(await Promise.all([admit("one", offer("off_one")), admit("two", offer("off_one"))])).toEqual([
      admitted,
      admitted,
    ]);
    expect(await admit("one", offer("off_one"))).toEqual(admitted);
    await admission.cancel({ attemptId: "one" });
    expect(await rows()).toEqual(["two:reserved"]);
    expect(await cart("ord_cart")).toBe(false);
    await admission.cancel({ attemptId: "two" });
    await admission.cancel({ attemptId: "two" });
    expect(await cart("ord_cart")).toBe(true);
  });

  it("does not cancel a place its Order already uses", async () => {
    await limit(1);
    await admit("one", offer("off_one"));
    await createOrder("off_one", "ord_one");
    await admission.cancel({ attemptId: "one" });
    expect(await rows()).toEqual(["one:used"]);
  });

  it("counts a batch as the Orders it becomes: one per buyer, destination and ship-from address", async () => {
    await listing("lst_one");
    await listing("lst_same_origin");
    await listing("lst_other_origin", { ...shipFromAddress, line1: "9 Other Street" });
    await limit(3);
    const first = offer("batch");
    expect(await admit("a", first)).toEqual(admitted);
    expect(await admit("b", offer("batch", { listingId: "lst_same_origin" }))).toEqual(admitted);
    expect(await admit("c", offer("batch", { listingId: "lst_other_origin" }))).toEqual(admitted);
    expect(await admit("d", offer("batch", { buyerAccountId: "acc_other_buyer" }))).toEqual(admitted);
    expect(await admit("e", offer("off_new"))).toMatchObject({ status: "refused", openOrders: 3, needed: 1, fits: 0 });
    // Another member of an Order that already has its place is still accepted at the limit.
    expect(await admit("f", first)).toEqual(admitted);
    await createOrder("batch", "ord_1", "ord_2", "ord_3");
    expect((await rows()).every((row) => row.endsWith(":used"))).toBe(true);
    expect(await reconcileSellerOrderCapacity(db, seller)).toEqual({ atCapacity: true });
  });

  it("counts two spellings of one ship-from address as the one Order they become", async () => {
    await listing("lst_one");
    await listing("lst_other_spelling", {
      ...shipFromAddress,
      line1: `  ${shipFromAddress.line1} `,
      country: shipFromAddress.country.toLowerCase(),
      company: `${shipFromAddress.company} `,
      line2: "",
    });
    await limit(1);
    const sale = ["lst_one", "lst_other_spelling"].map((listingId) => offer("batch", { listingId }));
    expect(await admit("sale", ...sale)).toEqual(admitted);
    expect(await rows()).toEqual(["sale:reserved"]);
  });

  it("counts a Listing without a usable ship-from address as an Order of its own", async () => {
    await listing("lst_no_address", {});
    await listing("lst_no_city", { ...shipFromAddress, city: null });
    await limit(3);
    const sale = ["lst_no_address", "lst_no_city", "lst_unread", "lst_no_address"].map((listingId) =>
      offer("batch", { listingId }),
    );
    expect(await admit("sale", ...sale)).toEqual(admitted);
    expect(await rows()).toHaveLength(3);
  });

  it.each(["before its Order is created", "while its Order is being created"] as const)(
    "counts an Order once when the limit is cleared %s and set again",
    async (cleared) => {
      await limit(2);
      await admit("one", offer("off_one"));
      await admit("other", offer("off_other"));
      if (cleared === "before its Order is created") await limit(null);
      await claimSellerOrderCapacity(
        db,
        [{ sellerAccountId: seller, orderIds: ["ord_one"], mayExceedCap: true, offerSourceIds: ["off_one"] }],
        undefined,
        undefined,
        cleared === "while its Order is being created"
          ? async (client) => {
              await client.query("UPDATE ordering_seller_order_capacity_inputs SET max_open_orders = NULL");
            }
          : undefined,
      );
      expect(await rows()).toEqual(["one:used", "other:reserved"]);
      await limit(3);
      expect(await admit("next", offer("off_next"))).toEqual(admitted);
      expect(await cart("ord_cart")).toBe(false);
    },
  );

  it("keeps a place when the Order's own claims are not kept, for a seller without a limit", async () => {
    await limit(1);
    await admit("one", offer("off_one"));
    await limit(null);
    await db.query(`CREATE FUNCTION refuse_place() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse_place BEFORE UPDATE ON ordering_offer_order_admissions
      FOR EACH ROW EXECUTE FUNCTION refuse_place()`);
    try {
      await expect(createOrder("off_one", "ord_one")).rejects.toThrow("refused");
    } finally {
      await db.query("DROP TRIGGER refuse_place ON ordering_offer_order_admissions; DROP FUNCTION refuse_place()");
    }
    expect(await rows()).toEqual(["one:reserved"]);
    expect((await db.query("SELECT 1 FROM ordering_seller_open_order_claims")).rows).toEqual([]);
  });

  it.each(["held", "expired"] as const)(
    "never refuses the rest of a batch that has begun, also when its places are %s",
    async (places) => {
      await limit(1);
      const buyer = (name: string) => offer("batch", { buyerAccountId: name });
      expect(await admit("first", buyer("acc_first"))).toEqual(admitted);
      if (places === "expired") {
        await expire();
        expect(await cart("ord_cart")).toBe(true);
      }
      expect(await admit("second", buyer("acc_second"))).toEqual(admitted);
      expect(await admit("third", buyer("acc_third"))).toEqual(admitted);
      // The places over the limit count: neither a cart, another batch nor a single Offer gets in beside them.
      expect(await cart("ord_other_cart")).toBe(false);
      expect((await admit("other", offer("other_batch"))).status).toBe("refused");
      expect(await admit("both", buyer("acc_fourth"), offer("off_one"))).toMatchObject({
        status: "refused",
        needed: 2,
      });
      await createOrder("batch", "ord_1", "ord_2", "ord_3");
      expect(await admit("late", buyer("acc_late"))).toEqual(admitted);
    },
  );

  it("does not take another seller's batch of the same name for a begun one", async () => {
    await limit(1);
    await cart("ord_open");
    await db.query(
      `INSERT INTO ordering_offer_order_admissions
         (attempt_id, source_id, order_key, seller_account_id, status, expires_at)
       VALUES ('other', 'batch', 'key', 'acc_other_seller', 'reserved', now() + interval '1 minute')`,
    );
    expect((await admit("one", offer("batch"))).status).toBe("refused");
  });

  it("refuses a batch whole before it begins, with the number that fits", async () => {
    await limit(2);
    await cart("ord_open");
    const buyers = ["acc_1", "acc_2", "acc_3"].map((buyerAccountId) => offer("batch", { buyerAccountId }));
    expect(await admit("sale", ...buyers)).toMatchObject({ status: "refused", openOrders: 1, needed: 3, fits: 1 });
    expect(await rows()).toEqual([]);
    await limit(4);
    expect(await admit("sale", ...buyers)).toEqual(admitted);
    expect(await admit("second", buyers[1]!)).toEqual(admitted);
    expect(await cart("ord_cart")).toBe(false);
  });

  it("refuses a sale of several Offers whole, with the number that fits", async () => {
    await limit(3);
    await cart("ord_open");
    expect(await admit("sale", offer("off_1"), offer("off_2"), offer("off_3"))).toEqual({
      status: "refused",
      code: "seller_order_capacity_reached",
      limit: 3,
      openOrders: 1,
      needed: 3,
      fits: 2,
    });
    expect(await rows()).toEqual([]);
    expect(await admit("sale", offer("off_1"), offer("off_2"))).toEqual(admitted);
    expect(await rows()).toHaveLength(2);
  });

  it("reports no room, not a negative number, for a seller past the limit", async () => {
    await limit(1);
    await createOrder("off_earlier", "ord_1", "ord_2", "ord_3");
    expect(await admit("one", offer("off_one"))).toMatchObject({ status: "refused", openOrders: 3, fits: 0 });
  });
});
