import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  SET_LIKE_REFERENCE_TYPE_KEYS,
  setCodeFromReferenceAttributes,
} from "../../../support/item-support/reference-records";
import { buyerVisibleListingPredicateSql } from "../../../support/market-support/listing-visibility";

/** A set that has something to look at, as a list of a game's sets shows it. */
export type DiscoverySetSummary = Readonly<{
  reference_record_id: string;
  type_key: string;
  slug: string;
  name: string;
  code: string | null;
  game: Readonly<{ id: string; slug: string; name: string }> | null;
  series: string | null;
  release_date: string | null;
  item_count: number;
  /** How many of its items somebody sells now. */
  for_sale_count: number;
  /** The set this one is a section of, as a gallery is. Its items are counted there too. */
  release_id: string | null;
}>;

type SetRow = Readonly<{
  reference_record_id: string;
  type_key: string;
  slug: string;
  name: string;
  attributes: unknown;
  game_id: string | null;
  game_slug: string | null;
  game_name: string | null;
  series: string | null;
  items: number;
  listed: number;
  release_id: string | null;
}>;

// The items of a set mostly have the same references, so those are read once for all items that share them.
const SET_DIRECTORY = `WITH listed AS (
       SELECT DISTINCT listing.catalog_catalog_item_id AS catalog_item_id
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id
       WHERE ${buyerVisibleListingPredicateSql("listing", "account")}
     ), same AS (
       SELECT item.reference_filter_values AS found_in, count(*) AS items, count(listed.catalog_item_id) AS listed
       FROM discovery_search_items AS item
       LEFT JOIN listed ON listed.catalog_item_id = item.catalog_item_id
       WHERE item.status = 'active'
       GROUP BY item.reference_filter_values
     ), counted AS (
       SELECT part ->> 'typeKey' AS type_key, lower(part ->> 'referenceId') AS id,
         sum(items)::int AS items, sum(listed)::int AS listed,
         min(jsonb_path_query_first(found_in, 'strict $[*] ? (@.typeKey == "product-line")', '{}', true) ->> 'referenceId') AS game_id,
         min(jsonb_path_query_first(found_in, 'strict $[*] ? (@.typeKey == "series")', '{}', true) ->> 'referenceId') AS series_id
       FROM same
       CROSS JOIN LATERAL jsonb_path_query(found_in, 'strict $[*]', '{}', true) AS part
       WHERE part ->> 'typeKey' = ANY($1::text[])
       GROUP BY 1, 2
     )
     SELECT record.reference_record_id, record.type_key, record.slug, record.name, record.attributes,
       game.reference_record_id AS game_id, game.slug AS game_slug, game.name AS game_name, series.name AS series,
       counted.items, counted.listed,
       jsonb_path_query_first(
         record.relationships, 'strict $[*] ? (@.relationshipType == "section-of")', '{}', true
       ) ->> 'referenceId' AS release_id
     FROM counted
     INNER JOIN discovery_search_catalog_reference_records AS record
       ON lower(record.reference_record_id) = counted.id AND record.type_key = counted.type_key
     LEFT JOIN discovery_search_catalog_reference_records AS game ON game.reference_record_id = counted.game_id
     LEFT JOIN discovery_search_catalog_reference_records AS series ON series.reference_record_id = counted.series_id
     WHERE record.status = 'active' AND record.slug <> ''
     ORDER BY record.attributes ->> 'release-date' DESC NULLS LAST, record.name, record.reference_record_id`;

/** Every set with an active item, the latest first and those without a date last. */
export async function readSetDirectory(db: PgQueryable): Promise<readonly DiscoverySetSummary[]> {
  const { rows } = await db.query<SetRow>(SET_DIRECTORY, [[...SET_LIKE_REFERENCE_TYPE_KEYS]]);
  return rows.map((row) => ({
    reference_record_id: row.reference_record_id,
    type_key: row.type_key,
    slug: row.slug,
    name: row.name,
    code: setCodeFromReferenceAttributes(row.attributes),
    game:
      row.game_id !== null && row.game_slug !== null && row.game_name !== null
        ? { id: row.game_id, slug: row.game_slug, name: row.game_name }
        : null,
    series: row.series,
    release_date: releaseDateFromAttributes(row.attributes),
    item_count: row.items,
    for_sale_count: row.listed,
    release_id: row.release_id,
  }));
}

export function releaseDateFromAttributes(attributes: unknown): string | null {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return null;
  }

  const value = (attributes as Record<string, unknown>)["release-date"];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
