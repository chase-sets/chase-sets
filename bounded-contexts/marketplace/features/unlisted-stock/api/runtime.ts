import { createHash, randomUUID } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { chunkItems } from "@chase-sets/platform-runtime/bulk-append-lane";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { attemptListingId } from "../../listings/api/listing-attempt";
import { MarketplaceListingEvidenceIncompleteError, type MarketplaceListingServices } from "../../listings/api/runtime";
import { MarketplaceListingDomainError } from "../../listings/domain/listing-error";
import { countUnlistedStock, listUnlistedStock } from "../../listings/read-model/queries";

/** What Pricing would list a seller's stock at. Marketplace asks through this port and never reads Pricing's storage. */
export type OpeningPrices = (
  input: Readonly<{
    sellerAccountId: string;
    items: readonly Readonly<{
      listingId: string;
      inventoryItemId: string;
      catalogItemId: string;
      productId: string;
      grading: "graded" | "raw" | null;
      quantity: number;
    }>[];
  }>,
) => Promise<
  | readonly (Readonly<{ listingId: string }> &
      (
        | Readonly<{ amount: string; currencyCode: string; basis: "rules" | "market" }>
        | Readonly<{ amount: null; currencyCode: string | null; reason: "no-market-price" | "rules-set-no-price" }>
      ))[]
  /** Nothing can be priced yet: what the seller is charged is not recorded, and their rules need it. */
  | Readonly<{ waitsFor: string }>
>;

/** A review that is priced later, because what the named record says is not known yet. */
export type UnlistedStockWait = Readonly<{ accountId: string; waitsFor: string }>;

export const unlistedStockViews = ["ready", "needs-price", "left-out", "cannot-list", "listed", "not-listed"] as const;
export type UnlistedStockView = (typeof unlistedStockViews)[number];

type Tally = Readonly<{ items: number; units: number }>;

export type UnlistedStockReview = Readonly<{
  status: "pricing" | "ready" | "listing" | "completed";
  /** Sent back with prices and with the confirmation, so nobody confirms a list that changed under them. */
  revision: number;
  pricedAt: string | null;
  /** Prices older than a day have to be worked out again before they can be confirmed. */
  pricesExpired: boolean;
  views: Readonly<Record<UnlistedStockView, Tally>>;
  /** What the ready items ask for in total, one entry per currency. */
  askingTotals: readonly Readonly<{ amount: string; currencyCode: string }>[];
}>;

export type UnlistedStockSummary = Readonly<{ unlisted: Tally; review: UnlistedStockReview | null }>;

export type UnlistedStockItem = Readonly<{
  inventoryItemId: string;
  title: string | null;
  subtitle: string | null;
  productSummary: string | null;
  quantity: number;
  priceAmount: string | null;
  priceCurrencyCode: string | null;
  priceBasis: "rules" | "market" | "seller" | null;
  reason: string | null;
  listingId: string | null;
}>;

export type UnlistedStockErrorCode = "invalid-request" | "review-changed" | "prices-expired" | "nothing-ready";

export class UnlistedStockError extends Error {
  public constructor(
    public readonly code: UnlistedStockErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UnlistedStockError";
  }
}

export const UNLISTED_STOCK_PRICES_MAX = 100;
const PRICING_PAGE = 500;
const LISTING_PAGE = 40;
const LISTINGS_AT_ONCE = 4;
const MAX_ATTEMPTS = 5;
const MAX_PRICE_CENTS = 999_999_999_999n;
const PRICE_LIFETIME = "24 hours";
const DEFAULT_CURRENCY = "USD";

const viewSql = `CASE
    WHEN item.outcome IS NOT NULL THEN item.outcome
    WHEN item.blocked THEN 'cannot-list'
    WHEN item.price_amount IS NOT NULL THEN 'ready'
    WHEN item.price_basis = 'seller' THEN 'left-out'
    ELSE 'needs-price'
  END`;
const readySql = "item.outcome IS NULL AND NOT item.blocked AND item.price_amount IS NOT NULL";

type Work = Readonly<{
  account_id: string;
  pricing_id: string;
  status: "pricing" | "listing";
  after_item_id: string;
  event_context: EventStoreContext | null;
}>;
type ReadyItem = Readonly<{
  inventory_item_id: string;
  price_amount: string;
  price_currency_code: string;
  attempts: number;
}>;

/** One identity per item and pricing, so a retried item finds the Listing its first try made. */
function itemAttemptKey(pricingId: string, inventoryItemId: string) {
  return createHash("sha256")
    .update(JSON.stringify(["unlisted-stock", pricingId, inventoryItemId]))
    .digest("hex");
}

/** Why Marketplace turned the item down, or null when the failure says nothing about the item. */
function refusalReason(error: unknown): string | null {
  if (error instanceof MarketplaceListingDomainError) return error.code;
  if (error instanceof MarketplaceListingEvidenceIncompleteError) return "photos-required";
  return null;
}

export function createUnlistedStockRuntime(
  deps: Readonly<{
    db: PgQueryable;
    listings: Pick<
      MarketplaceListingServices,
      "createListingForUnlistedStock" | "findListingIdsByInventoryItem" | "loadListingState" | "publishListing"
    >;
    /** Absent leaves reviews waiting: only the worker prices and lists. */
    openingPrices?: OpeningPrices | undefined;
  }>,
) {
  const db: PgQueryable = deps.db;
  const { listings, openingPrices } = deps;

  async function read(accountId: string): Promise<UnlistedStockSummary> {
    const [unlisted, reviews] = await Promise.all([
      countUnlistedStock(db, accountId),
      // One statement, so the totals are always the ones of the revision beside them.
      db.query<{
        status: UnlistedStockReview["status"];
        revision: number;
        priced_at: string | null;
        prices_expired: boolean;
        tallies: readonly Readonly<{
          view: UnlistedStockView;
          currencyCode: string | null;
          items: number;
          units: number;
          total: string;
        }>[];
      }>(
        `SELECT review.status, review.revision,
           to_char(review.priced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS priced_at,
           COALESCE(review.status = 'ready' AND review.priced_at <= now() - interval '${PRICE_LIFETIME}', false)
             AS prices_expired,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('view', tally.view, 'currencyCode', tally.currency_code,
               'items', tally.items, 'units', tally.units, 'total', tally.total) ORDER BY tally.view, tally.currency_code)
             FROM (
               SELECT ${viewSql} AS view, item.price_currency_code AS currency_code, COUNT(*)::integer AS items,
                 SUM(item.quantity)::integer AS units, COALESCE(SUM(item.quantity * item.price_amount), 0)::text AS total
               FROM marketplace_unlisted_stock_review_items AS item
               WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id
               GROUP BY 1, 2
             ) AS tally
           ), '[]'::jsonb) AS tallies
         FROM marketplace_unlisted_stock_reviews AS review WHERE review.account_id = $1`,
        [accountId],
      ),
    ]);
    const review = reviews.rows[0];
    if (!review) return { unlisted, review: null };
    const tally = (view: UnlistedStockView): Tally =>
      review.tallies
        .filter((row) => row.view === view)
        .reduce((sum, row) => ({ items: sum.items + row.items, units: sum.units + row.units }), { items: 0, units: 0 });
    return {
      unlisted,
      review: {
        status: review.status,
        revision: review.revision,
        pricedAt: review.priced_at,
        pricesExpired: review.prices_expired,
        views: {
          ready: tally("ready"),
          "needs-price": tally("needs-price"),
          "left-out": tally("left-out"),
          "cannot-list": tally("cannot-list"),
          listed: tally("listed"),
          "not-listed": tally("not-listed"),
        },
        askingTotals: review.tallies.flatMap((row) =>
          row.view === "ready" && row.currencyCode ? [{ amount: row.total, currencyCode: row.currencyCode }] : [],
        ),
      },
    };
  }

  async function listReviewItems(
    params: Readonly<{ accountId: string; view: UnlistedStockView; limit: number; offset: number }>,
  ): Promise<readonly UnlistedStockItem[]> {
    const result = await db.query<UnlistedStockItem>(
      `SELECT item.inventory_item_id AS "inventoryItemId", item.item_title AS title, item.item_subtitle AS subtitle,
         item.product_summary AS "productSummary", item.quantity, item.price_amount::text AS "priceAmount",
         item.price_currency_code AS "priceCurrencyCode", item.price_basis AS "priceBasis", item.reason,
         item.listing_id AS "listingId"
       FROM marketplace_unlisted_stock_review_items AS item
       JOIN marketplace_unlisted_stock_reviews AS review
         ON review.account_id = item.account_id AND review.pricing_id = item.pricing_id
       WHERE item.account_id = $1 AND ${viewSql} = $2
       ORDER BY item.item_title, item.product_summary, item.inventory_item_id
       LIMIT $3 OFFSET $4`,
      [params.accountId, params.view, params.limit, params.offset],
    );
    return result.rows;
  }

  /**
   * Works the prices out again. A review that is already pricing or listing carries on instead. What the seller
   * typed or left out stays as it is until they change it themselves.
   */
  async function start(accountId: string): Promise<UnlistedStockSummary> {
    await db.query(
      `INSERT INTO marketplace_unlisted_stock_reviews AS review (account_id, pricing_id, revision, status)
       VALUES ($1, $2, 1, 'pricing')
       ON CONFLICT (account_id) DO UPDATE SET pricing_id = EXCLUDED.pricing_id, revision = review.revision + 1,
         status = 'pricing', after_item_id = '', priced_at = NULL, confirmed_revision = NULL, event_context = NULL,
         available_at = now(), updated_at = now()
       WHERE review.status IN ('ready', 'completed')`,
      [accountId, randomUUID()],
    );
    return read(accountId);
  }

  /** Sets the seller's own prices, all of them or none. A null price leaves the item out of the confirmation. */
  async function setPrices(
    params: Readonly<{
      accountId: string;
      revision: number;
      prices: readonly Readonly<{ inventoryItemId: string; priceAmount: string | null }>[];
    }>,
  ): Promise<UnlistedStockSummary> {
    const ids = new Set(params.prices.map((price) => price.inventoryItemId));
    if (params.prices.length < 1 || params.prices.length > UNLISTED_STOCK_PRICES_MAX || ids.size < params.prices.length)
      throw new UnlistedStockError(
        "invalid-request",
        `Send 1 to ${UNLISTED_STOCK_PRICES_MAX} prices, one for each item.`,
      );
    const prices = params.prices.map(({ inventoryItemId, priceAmount }) => {
      if (priceAmount === null) return { inventory_item_id: inventoryItemId, price_amount: null };
      const cents = tryMoneyToCents(priceAmount);
      if (cents === null || cents === undefined || cents <= 0n || cents > MAX_PRICE_CENTS)
        throw new UnlistedStockError("invalid-request", "A price must be an amount above zero, such as 4.99.");
      return { inventory_item_id: inventoryItemId, price_amount: centsToMoneyAmount(cents) };
    });
    const result = await db.query(
      `WITH price AS (
         SELECT * FROM jsonb_to_recordset($3::jsonb) AS price(inventory_item_id text, price_amount numeric)
       ), review AS (
         UPDATE marketplace_unlisted_stock_reviews AS review
         SET revision = revision + 1, updated_at = now()
         WHERE account_id = $1 AND revision = $2 AND status = 'ready'
           AND NOT EXISTS (
             SELECT 1 FROM price
             WHERE NOT EXISTS (
               SELECT 1 FROM marketplace_unlisted_stock_review_items AS item
               WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id
                 AND item.inventory_item_id = price.inventory_item_id
             )
           )
         RETURNING account_id, pricing_id
       ), changed AS (
         UPDATE marketplace_unlisted_stock_review_items AS item
         SET price_amount = price.price_amount, price_basis = 'seller',
           price_currency_code = COALESCE(item.price_currency_code, '${DEFAULT_CURRENCY}'),
           reason = CASE WHEN item.blocked THEN item.reason END, updated_at = now()
         FROM review, price
         WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id
           AND item.inventory_item_id = price.inventory_item_id
       )
       SELECT 1 FROM review`,
      [params.accountId, params.revision, JSON.stringify(prices)],
    );
    const summary = await read(params.accountId);
    if (result.rows.length > 0) return summary;
    if (summary.review?.revision !== params.revision || summary.review.status !== "ready") throw changed();
    throw new UnlistedStockError("invalid-request", "Some of these items are not in this review.");
  }

  /** Puts every ready item on sale at the prices shown under this revision. Repeating it changes nothing. */
  async function confirm(
    params: Readonly<{ accountId: string; revision: number }>,
    context: EventStoreContext,
  ): Promise<UnlistedStockSummary> {
    const result = await db.query(
      `UPDATE marketplace_unlisted_stock_reviews AS review
       SET status = 'listing', confirmed_revision = revision, revision = revision + 1, event_context = $3::jsonb,
         available_at = now(), updated_at = now()
       WHERE account_id = $1 AND revision = $2 AND status = 'ready' AND priced_at > now() - interval '${PRICE_LIFETIME}'
         AND EXISTS (
           SELECT 1 FROM marketplace_unlisted_stock_review_items AS item
           WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id AND ${readySql}
         )
       RETURNING 1`,
      [params.accountId, params.revision, JSON.stringify(context)],
    );
    const summary = await read(params.accountId);
    if (result.rows.length > 0) return summary;
    const repeated = await db.query(
      "SELECT 1 FROM marketplace_unlisted_stock_reviews WHERE account_id = $1 AND confirmed_revision = $2",
      [params.accountId, params.revision],
    );
    if (repeated.rows.length > 0) return summary;
    if (summary.review?.revision !== params.revision || summary.review.status !== "ready") throw changed();
    if (summary.review.pricesExpired)
      throw new UnlistedStockError("prices-expired", "These prices are more than a day old. Check them again first.");
    throw new UnlistedStockError("nothing-ready", "Nothing in this review has a price yet.");
  }

  function changed() {
    return new UnlistedStockError("review-changed", "This review changed since it was read. Read it again first.");
  }

  /**
   * One page of prices or one page of Listings, for the review that has waited longest. Every seller shares the
   * worker's one run a second, so a page is kept small (`PRICING_PAGE`, `LISTING_PAGE`).
   */
  async function run(onWait: (wait: UnlistedStockWait) => void = () => {}): Promise<number> {
    if (!openingPrices) return 0;
    const due = await db.query<Work>(
      `SELECT account_id, pricing_id, status, after_item_id, event_context
       FROM marketplace_unlisted_stock_reviews
       WHERE status IN ('pricing', 'listing') AND available_at <= now()
       ORDER BY updated_at LIMIT 1`,
    );
    const work = due.rows[0];
    if (!work) return 0;
    try {
      return work.status === "pricing" ? await pricePage(work, openingPrices, onWait) : await listPage(work);
    } catch (error) {
      await tryLater(work);
      throw error;
    }
  }

  async function tryLater(work: Work): Promise<void> {
    await db.query(
      `UPDATE marketplace_unlisted_stock_reviews
       SET available_at = now() + interval '30 seconds', updated_at = now()
       WHERE account_id = $1 AND pricing_id = $2`,
      [work.account_id, work.pricing_id],
    );
  }

  async function pricePage(
    work: Work,
    priceStock: OpeningPrices,
    onWait: (wait: UnlistedStockWait) => void,
  ): Promise<number> {
    const stock = await listUnlistedStock(db, {
      accountId: work.account_id,
      afterItemId: work.after_item_id,
      limit: PRICING_PAGE,
    });
    const items = stock.map((item) => ({
      item,
      listingId: attemptListingId(work.account_id, itemAttemptKey(work.pricing_id, item.item_id)),
    }));
    const answer =
      items.length === 0
        ? []
        : await priceStock({
            sellerAccountId: work.account_id,
            items: items.map(({ item, listingId }) => ({
              listingId,
              inventoryItemId: item.item_id,
              catalogItemId: item.catalog_catalog_item_id,
              productId: item.product_id,
              grading: item.is_graded ? "graded" : "raw",
              quantity: item.available_quantity,
            })),
          });
    if ("waitsFor" in answer) {
      await tryLater(work);
      onWait({ accountId: work.account_id, waitsFor: answer.waitsFor });
      return 0;
    }
    const prices = new Map(answer.map((price) => [price.listingId, price]));
    const rows = items.map(({ item, listingId }) => {
      const price = prices.get(listingId);
      if (!price) throw new Error("Pricing did not answer for every item.");
      return {
        inventory_item_id: item.item_id,
        item_title: item.item_title,
        item_subtitle: item.item_subtitle,
        product_summary: item.product_summary,
        quantity: item.available_quantity,
        price_amount: price.amount,
        price_currency_code: price.currencyCode,
        price_basis: price.amount === null ? null : price.basis,
        blocked: !item.has_shipping_measure,
        reason: !item.has_shipping_measure ? "shipping-measure-missing" : price.amount === null ? price.reason : null,
      };
    });
    const last = stock.length < PRICING_PAGE;
    // The cursor only moves from where this page started, so a second worker's copy of the page writes nothing.
    await db.query(
      `WITH review AS (
         UPDATE marketplace_unlisted_stock_reviews
         SET after_item_id = $4, updated_at = now(),
           status = CASE WHEN $5 THEN 'ready' ELSE status END,
           priced_at = CASE WHEN $5 THEN now() ELSE priced_at END,
           revision = CASE WHEN $5 THEN revision + 1 ELSE revision END
         WHERE account_id = $1 AND pricing_id = $2 AND after_item_id = $3 AND status = 'pricing'
         RETURNING account_id, pricing_id
       ), gone AS (
         DELETE FROM marketplace_unlisted_stock_review_items AS item USING review
         WHERE $5 AND item.account_id = review.account_id AND item.pricing_id <> review.pricing_id
           AND NOT EXISTS (
             SELECT 1 FROM jsonb_to_recordset($6::jsonb) AS priced(inventory_item_id text)
             WHERE priced.inventory_item_id = item.inventory_item_id
           )
       )
       INSERT INTO marketplace_unlisted_stock_review_items AS item (
         account_id, pricing_id, inventory_item_id, item_title, item_subtitle, product_summary, quantity,
         price_amount, price_currency_code, price_basis, blocked, reason
       )
       SELECT review.account_id, review.pricing_id, priced.*
       FROM review, jsonb_to_recordset($6::jsonb) AS priced(
         inventory_item_id text, item_title text, item_subtitle text, product_summary text, quantity integer,
         price_amount numeric, price_currency_code text, price_basis text, blocked boolean, reason text
       )
       ON CONFLICT (account_id, inventory_item_id) DO UPDATE SET pricing_id = EXCLUDED.pricing_id,
         item_title = EXCLUDED.item_title, item_subtitle = EXCLUDED.item_subtitle,
         product_summary = EXCLUDED.product_summary, quantity = EXCLUDED.quantity,
         price_amount = CASE WHEN item.price_basis = 'seller' THEN item.price_amount ELSE EXCLUDED.price_amount END,
         price_currency_code = CASE
           WHEN item.price_basis = 'seller' THEN item.price_currency_code ELSE EXCLUDED.price_currency_code END,
         price_basis = CASE WHEN item.price_basis = 'seller' THEN 'seller' ELSE EXCLUDED.price_basis END,
         blocked = EXCLUDED.blocked,
         reason = CASE WHEN item.price_basis = 'seller' AND NOT EXCLUDED.blocked THEN NULL ELSE EXCLUDED.reason END,
         outcome = NULL, listing_id = NULL, attempts = 0, updated_at = now()`,
      [
        work.account_id,
        work.pricing_id,
        work.after_item_id,
        stock.at(-1)?.item_id ?? work.after_item_id,
        last,
        JSON.stringify(rows),
      ],
    );
    return rows.length;
  }

  async function listPage(work: Work): Promise<number> {
    const context = work.event_context;
    if (!context) throw new Error("A confirmed review must keep who confirmed it.");
    const page = await db.query<ReadyItem>(
      `SELECT item.inventory_item_id, item.price_amount::text AS price_amount, item.price_currency_code, item.attempts
       FROM marketplace_unlisted_stock_review_items AS item
       WHERE item.account_id = $1 AND item.pricing_id = $2 AND ${readySql}
       ORDER BY item.attempts, item.inventory_item_id LIMIT $3`,
      [work.account_id, work.pricing_id, LISTING_PAGE],
    );
    const earlier =
      page.rows.length === 0
        ? new Map<string, readonly string[]>()
        : await listings.findListingIdsByInventoryItem(page.rows.map((item) => item.inventory_item_id));
    const failures: unknown[] = [];
    for (const batch of chunkItems(page.rows, LISTINGS_AT_ONCE)) {
      await Promise.all(
        batch.map(async (item) => {
          const failure = await listItem(work, item, earlier.get(item.inventory_item_id) ?? [], context);
          if (failure !== null) failures.push(failure);
        }),
      );
      // The rest of the page would most likely fail the same way, and each try counts.
      if (failures.length > 0) throw failures[0];
    }
    await db.query(
      `UPDATE marketplace_unlisted_stock_reviews
       SET status = CASE WHEN $3 THEN 'completed' ELSE status END,
         revision = CASE WHEN $3 THEN revision + 1 ELSE revision END, updated_at = now()
       WHERE account_id = $1 AND pricing_id = $2 AND status = 'listing'`,
      [work.account_id, work.pricing_id, page.rows.length < LISTING_PAGE],
    );
    return page.rows.length;
  }

  /**
   * Publishes the item's draft. One the seller published by hand meanwhile went on sale all the same, and
   * publishing it again would undo a pause the seller made since.
   */
  async function publishItem(accountId: string, listingId: string, idempotencyKey: string, context: EventStoreContext) {
    const { status } = await listings.loadListingState(listingId);
    if (status === "active" || status === "paused") return;
    try {
      await listings.publishListing({ accountId, listingId, idempotencyKey }, context);
    } catch (error) {
      if (refusalReason(error) === null || (await listings.loadListingState(listingId)).status !== "active")
        throw error;
    }
  }

  /** Lists one item and records what became of it. Answers the error when the item has to be tried again. */
  async function listItem(
    work: Work,
    item: ReadyItem,
    earlierListingIds: readonly string[],
    context: EventStoreContext,
  ): Promise<unknown> {
    const idempotencyKey = itemAttemptKey(work.pricing_id, item.inventory_item_id);
    let listingId: string | null = null;
    let reason: string | null = null;
    let failure: unknown = null;
    try {
      const created = await listings.createListingForUnlistedStock(
        {
          accountId: work.account_id as AccountId,
          inventoryItemId: item.inventory_item_id,
          priceAmount: item.price_amount,
          priceCurrencyCode: item.price_currency_code,
          idempotencyKey,
          earlierListingIds,
        },
        context,
      );
      listingId = created.listingId;
      await publishItem(work.account_id, listingId, idempotencyKey, context);
    } catch (error) {
      reason = refusalReason(error);
      if (reason === null) {
        failure = error;
        reason = "unexpected-error";
      }
    }
    const attempts = item.attempts + (failure === null ? 0 : 1);
    const outcome = reason === null ? "listed" : failure === null || attempts >= MAX_ATTEMPTS ? "not-listed" : null;
    await db.query(
      `UPDATE marketplace_unlisted_stock_review_items
       SET outcome = $4, reason = $5, listing_id = $6, attempts = $7, updated_at = now()
       WHERE account_id = $1 AND inventory_item_id = $2 AND pricing_id = $3 AND outcome IS NULL`,
      [
        work.account_id,
        item.inventory_item_id,
        work.pricing_id,
        outcome,
        outcome === null ? null : reason,
        listingId,
        attempts,
      ],
    );
    return failure;
  }

  return { read, listReviewItems, start, setPrices, confirm, run };
}

export type UnlistedStockServices = ReturnType<typeof createUnlistedStockRuntime>;
