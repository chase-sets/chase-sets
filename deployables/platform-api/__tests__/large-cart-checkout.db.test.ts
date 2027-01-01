import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  createPostgresEventStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";
import { accounts, id, insert, seedCallers, type Caller } from "./native-parity/callers";
import { patience, publicHost, startTypeScriptApi, type TypeScriptApi } from "./native-parity/hosts";
import { contextOf, event } from "./native-parity/inventory-stock";
import { measure, origin } from "./native-parity/ordering-checkout-fixtures";
import { ago, day, hour } from "./native-parity/times";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

/** The most cards an order takes. */
const CARDS = 250;
const contexts = apiContextRegistry.map(({ contextName }) => contextName);
/** Whose workers a checkout waits for. */
const following = [
  "inventory",
  "ordering",
  "checkout",
  "payments",
] as const satisfies readonly PlatformApiContextName[];

type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{ status: number; text: string; body: Row }>;

const card = (n: number) => id("cat", 10_000 + n);
const product = (n: number) => `${card(n)}::near-mint`;
const listing = (n: number) => id("lst", 10_000 + n);
const item = (n: number) => id("inv", 10_000 + n);
const seller = (n: number) => id("acc", 10_000 + n);
/**
 * Where the sellers ship from. A quote's dates move at 16:00 there and the buyer then has to look again, so
 * this is a place where that is not about to happen: Seattle is two hours behind Austin.
 */
function shipsFrom(): Row {
  const [hours, minutes] = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Chicago", timeStyle: "short" })
    .format(new Date())
    .split(":")
    .map(Number);
  const untilCutoff = 16 * 60 - (hours! * 60 + minutes!);
  return untilCutoff >= 0 && untilCutoff <= 15 ? { ...origin, city: "Seattle", state: "WA" } : origin;
}
/** As long as the names of real cards are. */
const names = {
  title: "Blastoise ex, Stellar Crown Special Illustration Rare",
  subtitle: "Pokemon, 2024, English, card 200 of 165",
};
const selectedOptions = ["condition", "finish", "language"].map((name) => ({
  dimensionId: `dim_${name.padEnd(26, "0")}`,
  optionId: `opt_${name.padEnd(26, "0")}`,
}));
const home = {
  name: "Marlow Tidewell",
  line1: "12 Lantern St",
  line2: "Unit 4",
  city: "Springfield",
  state: "IL",
  postalCode: "62701",
  country: "US",
  email: "marlow@example.test",
};

describeDb("a cart of as many cards as an order takes", () => {
  let urls: Readonly<Record<PlatformApiContextName, string>>;
  let pools: Readonly<Record<PlatformApiContextName, PgTransactionalPool>>;

  beforeAll(async () => {
    urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, contexts, "large_cart");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    // The databases have more to do at once here than a buyer's page may wait for.
    Object.assign(patience, { timeoutMs: 30_000 });
  }, 300_000);

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function seed(sellers: number): Promise<Caller> {
    await resetMultiContextTestSchemas(pools);
    for (const { contextName, module } of apiContextRegistry)
      await bootstrapContextDatabase(module as Parameters<typeof bootstrapContextDatabase>[0], pools[contextName]);
    const { callers } = await seedCallers(pools.auth, pools.identity);
    const buyer = accounts.stranger;
    await insert(pools.ordering, "ordering_account_pages", {
      account_id: buyer,
      display_name: "Buyer",
      status: "active",
    });
    for (let n = 0; n < sellers; n += 1) {
      const known = { account_id: seller(n), display_name: `Seller ${n}` };
      await insert(pools.checkout, "checkout_seller_accounts", { ...known, slug: `s${n}` });
      await insert(pools.ordering, "ordering_account_pages", { ...known, status: "active" });
      await insert(pools.inventory, "inventory_storage_locations", {
        storage_location_id: id("loc", 10_000 + n),
        account_id: seller(n),
        name: "A shelf",
        ship_from_code: "AUS",
      });
    }
    const stock = createPostgresEventStore({ pool: pools.inventory });
    const address = shipsFrom();
    for (let n = 0; n < CARDS; n += 1)
      await seedCard(n, seller(n % sellers), id("loc", 10_000 + (n % sellers)), address, stock);
    return callers.stranger;
  }

  async function seedCard(
    n: number,
    by: string,
    shelf: string,
    address: Row,
    stock: ReturnType<typeof createPostgresEventStore>,
  ): Promise<void> {
    const known = { seller_account_id: by, catalog_catalog_item_id: card(n), product_id: product(n) };
    const offered = {
      ...known,
      listing_id: listing(n),
      price_amount: "2.00",
      price_currency_code: "USD",
      listing_stream_version: 3,
      product_measure_snapshot: { catalogItemId: card(n), productId: product(n), ...measure },
      status: "active",
      updated_at: ago(hour),
    };
    await insert(pools.checkout, "checkout_catalog_items", {
      catalog_item_id: card(n),
      ...names,
      status: "active",
      updated_at: ago(day),
    });
    await insert(pools.checkout, "checkout_marketplace_seller_options", { ...offered, listing_quantity_cap: 5 });
    await insert(pools.ordering, "ordering_market_listing_inputs", {
      ...offered,
      inventory_item_id: item(n),
      item_title: names.title,
      item_subtitle: names.subtitle,
      selected_options: selectedOptions,
      product_summary: "Near Mint, Holofoil, English",
      ship_from_code: "AUS",
      ship_from_address: address,
      marketplace_sales_fee_unit_amount: "0.10",
      seller_net_unit_amount: "1.90",
      terms_schedule_id: "sch_1",
      terms_agreement_id: null,
      terms_resolved_at: "2026-11-01T00:00:00.000Z",
      quantity_cap: 5,
    });
    await insert(pools.ordering, "ordering_inventory_item_inputs", {
      ...known,
      item_id: item(n),
      total_quantity: 5,
      last_stream_version: 1,
      updated_at: ago(day),
    });
    await stock.appendToStream({
      streamId: `inventory.item-${item(n)}`,
      expectedVersion: "no_stream",
      context: contextOf(by),
      events: [
        event("inventory.item.created", {
          itemId: item(n),
          accountId: by,
          catalogItemId: card(n),
          productId: product(n),
          selectedOptions,
          gradedCard: null,
          storageLocationId: shelf,
          totalQuantity: 5,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
        }),
      ],
    });
    await insert(pools.checkout, "checkout_cart_line_pages", {
      buyer_account_id: accounts.stranger,
      line_id: id("cli", 10_000 + n),
      catalog_catalog_item_id: card(n),
      product_id: product(n),
      item_title: names.title,
      item_subtitle: names.subtitle,
      product_summary: "Near Mint, Holofoil, English",
      quantity: 1,
      selected_options: selectedOptions,
      created_at: ago(day + n * 1_000),
      updated_at: ago(hour + n * 1_000),
    });
  }

  /** Asks while the workers run, as they do. */
  async function working<T>(api: TypeScriptApi, task: () => Promise<T>): Promise<T> {
    let isOver = false;
    const worker = (async () => {
      while (!isOver) {
        for (const context of following) await api.sync(context);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    worker.catch(() => undefined);
    try {
      return await task();
    } finally {
      isOver = true;
      await worker;
    }
  }

  const events = async (context: PlatformApiContextName) =>
    (
      await pools[context].query<{ type: string; bytes: number; payload: Row }>(
        `SELECT event_type AS type, octet_length(payload::text) AS bytes, payload
         FROM event_store_events ORDER BY global_position`,
      )
    ).rows;

  it.each([1, 25, CARDS])(
    "is started, priced, confirmed and paid, bought from %i sellers",
    async (sellers) => {
      const buyer = await seed(sellers);
      const api = await startTypeScriptApi(urls, false, false);
      try {
        const post = async (path: string, body: unknown, more: Record<string, string> = {}): Promise<Told> => {
          const answer = await fetch(`http://127.0.0.1:${api.port}${path}`, {
            method: "POST",
            headers: { ...buyer.headers, host: publicHost, "content-type": "application/json", ...more },
            body: JSON.stringify(body),
          });
          const text = await answer.text();
          return { status: answer.status, text, body: JSON.parse(text) as Row };
        };
        const get = async (path: string): Promise<Row> => {
          const answer = await fetch(`http://127.0.0.1:${api.port}${path}`, {
            headers: { ...buyer.headers, host: publicHost },
          });
          return (await answer.json()) as Row;
        };
        await working(api, async () => {
          const judged = await post("/api/marketplace/account/cart/readiness", {});
          expect(judged.status, judged.text.slice(0, 2_000)).toBe(200);
          const { snapshotId, sourceRevision } = judged.body.readiness as Row;

          const started = await post("/api/marketplace/account/checkout-sessions", {
            source: {
              type: "cart",
              readinessSnapshotId: snapshotId,
              readinessSourceRevision: sourceRevision,
              readinessDecisions: {},
            },
          });
          expect(started.status, started.text.slice(0, 2_000)).toBe(201);
          const session = `/api/marketplace/account/checkout-sessions/${String(started.body.session_id)}`;
          // The page asks for a quote to the address, and Pay now sends back the revision it showed.
          const quoted = await post(`${session}/fulfillment-preview`, { shippingAddress: home });
          expect(quoted.status, quoted.text.slice(0, 2_000)).toBe(200);
          const recorded = (await events("checkout"))
            .filter(({ type }) => type === "checkout.session.fulfillment-preview-recorded")
            .at(-1)!.payload.fulfillmentPreviewRevision as string;
          await expect
            .poll(async () => ((await get(session)).fulfillment_preview_snapshot as Row | null)?.revision, {
              timeout: 30_000,
            })
            .toBe(recorded);
          if (sellers === CARDS) expect(recorded.length).toBeGreaterThan(EVENT_STORE_MAX_PAYLOAD_BYTES);

          const confirmation = `${session}/confirm`;
          const confirmed = {
            shippingAddress: home,
            fulfillmentPreviewRevision: recorded,
            acknowledgedMaterialChanges: false,
            paymentMethodCategory: "card",
            marketplaceCheckoutFeeQuoteFingerprint: "x",
          };
          // Until Payments has read the orders, Pay now answers that it may be pressed again.
          const payNow = async (body: unknown): Promise<Told> => {
            const until = Date.now() + 60_000;
            for (;;) {
              const told = await post(confirmation, body);
              const isPending = (told.body.error as Row | undefined)?.code === "payment_start_pending";
              if (!isPending || Date.now() > until) return told;
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          };
          // The first names a fee nobody told the buyer. Its answer has the right one.
          const priced = await payNow(confirmed);
          expect(priced.status, priced.text.slice(0, 2_000)).toBe(409);
          const fee = priced.body.marketplace_checkout_fee as Row | undefined;
          expect(fee, priced.text.slice(0, 2_000)).toBeDefined();
          const paid = await payNow({
            ...confirmed,
            marketplaceCheckoutFeeQuoteFingerprint: fee!.quote_fingerprint,
          });
          expect(paid.status, paid.text.slice(0, 2_000)).toBe(200);
          expect(paid.body).toMatchObject({ status: "confirmed", payment_id: expect.stringMatching(/^pay_/) });
          expect(paid.body.order_ids).toHaveLength(sellers);
          const bound = (await events("checkout")).find(({ type }) => type === "checkout.session.orders-created")!;
          expect(bound.payload).toMatchObject({ fulfillmentPreviewRevision: recorded });
          expect(bound.payload.orderIds).toHaveLength(sellers);

          // The payment provider says that the money is there.
          const reference = async () => {
            const { rows } = await pools.payments.query<{ reference: string }>(
              "SELECT processor_payment_reference AS reference FROM payments_payment_pages WHERE payment_id = $1",
              [paid.body.payment_id],
            );
            return rows[0]?.reference;
          };
          await expect.poll(reference, { timeout: 30_000 }).toEqual(expect.any(String));
          const captured = await post(
            "/api/payments/provider/webhooks",
            {
              eventId: "evt_large_cart",
              kind: "payment-captured",
              processorPaymentReference: await reference(),
              processorStatus: "complete",
              occurredAt: new Date().toISOString(),
            },
            { "Stripe-Signature": "synthetic-authenticated" },
          );
          expect(captured.status, captured.text.slice(0, 2_000)).toBe(200);
          expect(captured.body).toMatchObject({ received: true, ignored: false });
        });
        for (const context of following) await api.sync(context);
      } finally {
        await api.close();
      }

      const checkout = await events("checkout");
      const started = checkout.find(({ type }) => type === "checkout.session.started")!;
      expect(started.bytes).toBeGreaterThan(EVENT_STORE_MAX_PAYLOAD_BYTES);
      expect(started.payload.lines).toHaveLength(CARDS);
      expect(checkout.map(({ type }) => type)).toContain("checkout.session.payment-started");
      const orders = (await events("ordering")).filter(({ type }) => type === "ordering.order.created");
      expect(orders).toHaveLength(sellers);
      expect(orders.flatMap(({ payload }) => payload.lines as readonly Row[])).toHaveLength(CARDS);
      const ready = (await events("ordering")).filter(
        ({ type }) => type === "ordering.order.ready-for-fulfillment-recorded",
      );
      expect(ready).toHaveLength(sellers);
      const stopped = await Promise.all(
        following.map((context) =>
          pools[context].query("SELECT projection_key, stream_id FROM event_projection_blocked_streams"),
        ),
      );
      expect(stopped.flatMap(({ rows }) => rows)).toEqual([]);
    },
    300_000,
  );
});
