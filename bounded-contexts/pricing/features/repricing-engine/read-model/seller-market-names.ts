// Issue: https://github.com/chase-sets/chase-sets/issues/13441
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ItemGrading } from "../../repricing-policies/domain/item-grading";
import type { RepricingProductKey } from "./queries";

/** What TCGplayer calls a product, as its sales and asks name it. */
export type MarketNames = Readonly<{ condition: string; variant: string; language: string }>;

/** The names of a seller's products, from the TCGplayer SKUs that seller matched to them. */
export type OwnMarketNamesReader = (
  input: Readonly<{ accountId: string; products: readonly RepricingProductKey[] }>,
) => Promise<readonly Readonly<RepricingProductKey & { condition: string; printing: string; language: string }>[]>;

type Candidate = Readonly<{
  seller_account_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  grading: ItemGrading | null;
}>;

const productKey = (catalogItemId: string, productId: string) => JSON.stringify([catalogItemId, productId]);

/**
 * How to find each listing's product in its seller's market evidence. Shared provider sales name a
 * product when exactly one name is bound to it and to nothing else. Otherwise the seller's own
 * matched SKUs do, when they agree on one name. A SKU names a raw card's condition, and a seller may
 * list a slab under one, so only a listing known to be raw is ever named by them.
 */
export async function readSellerMarketNames(
  db: PgQueryable,
  candidates: readonly Candidate[],
  input: Readonly<{ since: string; asOf: string; ownNames?: OwnMarketNamesReader }>,
): Promise<(candidate: Candidate) => MarketNames | undefined> {
  const products = new Map(
    candidates.map((row) => [productKey(row.catalog_catalog_item_id, row.product_id), row] as const),
  );
  const shared = new Map<string, MarketNames>();
  await Promise.all(
    [...products].map(async ([key, row]) => {
      const bound = await db.query<{ provider_condition: string; provider_variant: string; provider_language: string }>(
        `WITH bindings AS (
           SELECT provider_condition, provider_variant, provider_language,
                  MIN(catalog_product_key) AS product_id,
                  COUNT(DISTINCT catalog_product_key) AS bound_keys,
                  BOOL_OR(catalog_product_key IS NULL) AS has_unbound
             FROM pricing_external_weekly_sale_buckets
            WHERE provider_key = 'tcgplayer' AND catalog_item_id = $1
              AND week_start >= $2::date AND week_start <= ($3::timestamptz AT TIME ZONE 'UTC')::date
              AND last_observed_at <= $3::timestamptz
            GROUP BY provider_condition, provider_variant, provider_language
         )
         SELECT provider_condition, provider_variant, provider_language
           FROM bindings
          WHERE product_id = $4 AND bound_keys = 1 AND NOT has_unbound`,
        [row.catalog_catalog_item_id, input.since, input.asOf, row.product_id],
      );
      const [name, ...others] = bound.rows;
      if (name && others.length === 0)
        shared.set(key, {
          condition: name.provider_condition,
          variant: name.provider_variant,
          language: name.provider_language,
        });
    }),
  );
  const own = new Map<string, Map<string, MarketNames | null>>();
  if (input.ownNames) {
    const unnamed = new Map<string, Map<string, RepricingProductKey>>();
    for (const row of candidates) {
      const key = productKey(row.catalog_catalog_item_id, row.product_id);
      if (shared.has(key) || row.grading !== "raw") continue;
      const wanted = unnamed.get(row.seller_account_id) ?? new Map<string, RepricingProductKey>();
      wanted.set(key, { catalogItemId: row.catalog_catalog_item_id, productId: row.product_id });
      unnamed.set(row.seller_account_id, wanted);
    }
    for (const [accountId, wanted] of unnamed) {
      const names = new Map<string, MarketNames | null>();
      for (const row of await input.ownNames({ accountId, products: [...wanted.values()] })) {
        const key = productKey(row.catalogItemId, row.productId);
        // A second, different name leaves which one is this product unknown.
        names.set(
          key,
          names.has(key) ? null : { condition: row.condition, variant: row.printing, language: row.language },
        );
      }
      own.set(accountId, names);
    }
  }
  return (candidate) => {
    const key = productKey(candidate.catalog_catalog_item_id, candidate.product_id);
    if (candidate.grading === "sealed-wrapper") return undefined;
    return (
      shared.get(key) ??
      (candidate.grading === "raw" ? (own.get(candidate.seller_account_id)?.get(key) ?? undefined) : undefined)
    );
  };
}
