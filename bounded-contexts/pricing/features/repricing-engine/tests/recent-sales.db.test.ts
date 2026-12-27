import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import { resolveLastSold, type RepricingRecentSale } from "../domain/last-sold";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { loadRepricingRoundInputsPage, repricingProductKey } from "../read-model/queries";
import { roundCapture } from "./round-capture-fixture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const capturedAt = "2026-10-05T12:00:00.000Z";
const windowMs = REPRICING_ENGINE_LAUNCH_POLICY_VALUE.lastSoldFreshForDays * 86_400_000;
type Trade = RepricingRecentSale & Readonly<{ productId: string; excluded?: boolean }>;

describeDb("recent sales read", () => {
  let snapshots: MultiContextTestSnapshots<"pricing"> | undefined;
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "repricing_recent_sales", {
      pricing: (target) => target.query(pricingModule.schemaSql),
    });
  });
  beforeEach(async () => {
    pool = (await snapshots!.restore()).pricing;
  });
  afterAll(async () => snapshots?.close());

  const insert = (trades: readonly Trade[]) =>
    pool.query(
      `INSERT INTO pricing_market_trades (order_id, line_id, seller_account_id, buyer_account_id,
         catalog_catalog_item_id, product_id, unit_price_amount, currency_code, quantity, sale_channel, sold_at,
         updated_at, excluded, exclusion_reason)
       SELECT 'ord_' || lpad(trade.n::text, 6, '0'), 'line', trade.value->>'sellerAccountId',
         trade.value->>'buyerAccountId', 'cat_sales', trade.value->>'productId', (trade.value->>'amount')::numeric,
         trade.value->>'currencyCode', 1, 'listing', (trade.value->>'soldAt')::timestamptz, now(),
         COALESCE((trade.value->>'excluded')::boolean, false),
         CASE WHEN (trade.value->>'excluded')::boolean THEN 'refunded' END
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS trade(value, n)`,
      [JSON.stringify(trades)],
    );

  async function read(productIds: readonly string[]) {
    const products = productIds.map((productId) => ({ catalogItemId: "cat_sales", productId }));
    const rounds = await loadRepricingRoundInputsPage(pool, { products, ...roundCapture(capturedAt) });
    return products.map((product) => rounds.get(repricingProductKey(product))!.recentSales);
  }

  const trade = (overrides: Partial<Trade> = {}): Trade => ({
    productId: "prd_1",
    amount: "10.00",
    currencyCode: "USD",
    soldAt: "2026-10-01T00:00:00.000Z",
    sellerAccountId: "acc_seller",
    buyerAccountId: "acc_buyer",
    ...overrides,
  });

  it("reads the window's sales with their currency, and leaves out excluded and older ones", async () => {
    const start = Date.parse(capturedAt) - windowMs;
    const first = trade({ buyerAccountId: "acc_first", soldAt: new Date(start).toISOString() });
    const unknown = trade({ buyerAccountId: "acc_unknown", currencyCode: null });
    await insert([
      first,
      unknown,
      trade({ buyerAccountId: "acc_old", soldAt: new Date(start - 1).toISOString() }),
      trade({ buyerAccountId: "acc_refunded", excluded: true }),
      trade({ buyerAccountId: "acc_elsewhere", productId: "prd_2" }),
    ]);
    const expected = [unknown, first].map(({ productId: _productId, ...sale }) => sale);
    expect((await read(["prd_1"]))[0]).toEqual(expected);
  });

  it("reads enough sales, and few, to give every seller the answer all of them give", async () => {
    // A fixed sequence, so that a failure can be repeated.
    let seed = 13_865;
    const pick = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const accounts = ["acc_a", "acc_b", "acc_c", "acc_d", "acc_e", "acc_f"];
    const productIds = Array.from({ length: 150 }, (_, index) => `prd_${index}`);
    const trades = productIds.flatMap((productId) => {
      // Few accounts trading often is where a limit that is too small would show.
      const traders = accounts.slice(0, 3 + pick(4));
      return Array.from({ length: 1 + pick(60) }, () => {
        const seller = pick(traders.length);
        return trade({
          productId,
          amount: `${1 + pick(99)}.00`,
          currencyCode: [null, "EUR", "USD", "USD", "USD", "USD"][pick(6)]!,
          soldAt: new Date(Date.parse(capturedAt) - 1 - pick(windowMs / 1_000) * 1_000).toISOString(),
          sellerAccountId: traders[seller]!,
          buyerAccountId: traders[(seller + 1 + pick(traders.length - 1)) % traders.length]!,
        });
      });
    });
    await insert(trades);
    const rounds = await read(productIds);
    const outcomes = new Set<string>();
    productIds.forEach((productId, index) => {
      // Same order as the read: the insert numbers the orders, and the newest order wins a tie.
      const all = trades
        .map((entry, position) => ({ entry, position }))
        .filter(({ entry }) => entry.productId === productId)
        .sort((left, right) => right.entry.soldAt.localeCompare(left.entry.soldAt) || right.position - left.position)
        .map(({ entry }) => entry);
      expect(rounds[index]!.length).toBeLessThanOrEqual(33);
      for (const sellerAccountId of [...accounts, "acc_stranger"]) {
        const listing = { sellerAccountId, currencyCode: "USD" };
        const expected = resolveLastSold(all, listing);
        outcomes.add(expected.state);
        expect(resolveLastSold(rounds[index]!, listing), `${productId} for ${sellerAccountId}`).toEqual(expected);
      }
    });
    expect(outcomes.has("present")).toBe(true);
    expect(outcomes.size).toBeGreaterThan(1);
  });
});
