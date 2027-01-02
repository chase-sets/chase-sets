import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  MAX_REFERENCE_EXPANSION_DEPTH,
  SET_LIKE_REFERENCE_TYPE_KEYS,
  setCodeFromReferenceAttributes,
} from "../../../support/item-support/reference-records";
import type { DiscoveryReferencePicture } from "../integrations/catalog/reference-artwork";
import { buyerVisibleListingPredicateSql } from "../../../support/market-support/listing-visibility";

/** A set that has something to look at, as a list of a game's sets shows it. */
export type DiscoverySetSummary = Readonly<{
  reference_record_id: string;
  type_key: string;
  slug: string;
  name: string;
  code: string | null;
  game: Readonly<{ id: string; key: string; name: string; logo: DiscoveryReferencePicture | null }> | null;
  series: string | null;
  release_date: string | null;
  item_count: number;
  /** How many of its items somebody sells now. */
  for_sale_count: number;
  /** The set this one is a section of, as a gallery is. Its items are counted there too. */
  release_id: string | null;
  logo: DiscoveryReferencePicture | null;
  symbol: DiscoveryReferencePicture | null;
}>;

type SetRow = Readonly<{
  reference_record_id: string;
  type_key: string;
  slug: string;
  name: string;
  attributes: unknown;
  game_id: string | null;
  game_key: string | null;
  game_name: string | null;
  series: string | null;
  items: number;
  listed: number;
  release_id: string | null;
  logo: DiscoveryReferencePicture | null;
  symbol: DiscoveryReferencePicture | null;
  game_logo: DiscoveryReferencePicture | null;
}>;

// The items of a set mostly have the same references, so those are read once for all items that share them. A set's
// game and series are looked for as far up as its own page looks.
const SET_DIRECTORY = `WITH RECURSIVE listed AS (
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
       SELECT part.type_key, part.id, sum(same.items)::int AS items, sum(same.listed)::int AS listed
       FROM same
       CROSS JOIN LATERAL (
         SELECT DISTINCT part ->> 'typeKey' AS type_key, lower(part ->> 'referenceId') AS id
         FROM jsonb_path_query(same.found_in, 'strict $[*]', '{}', true) AS part
       ) AS part
       WHERE part.type_key = ANY($1::text[])
       GROUP BY part.type_key, part.id
     ), sets AS (
       SELECT record.reference_record_id, record.type_key, record.slug, record.name, record.attributes,
         record.relationships, counted.items, counted.listed
       FROM counted
       INNER JOIN discovery_search_catalog_reference_records AS record
         ON lower(record.reference_record_id) = counted.id AND record.type_key = counted.type_key
       WHERE record.status = 'active' AND record.slug <> ''
     ), above AS (
       SELECT reference_record_id AS set_id, reference_record_id AS id, type_key, 0 AS steps FROM sets
       UNION
       SELECT above.set_id, next.reference_record_id, next.type_key, above.steps + 1
       FROM above
       INNER JOIN discovery_search_catalog_reference_records AS record ON record.reference_record_id = above.id
       CROSS JOIN LATERAL jsonb_path_query(record.relationships, 'strict $[*]', '{}', true) AS relationship
       INNER JOIN discovery_search_catalog_reference_records AS next
         ON next.reference_record_id = relationship ->> 'referenceId'
       WHERE above.steps < ${MAX_REFERENCE_EXPANSION_DEPTH} AND above.type_key <> 'product-line'
     ), nearest AS (
       SELECT DISTINCT ON (above.set_id, above.type_key) above.set_id, above.type_key, record.reference_record_id,
         record.key, record.name
       FROM above
       INNER JOIN discovery_search_catalog_reference_records AS record ON record.reference_record_id = above.id
       WHERE above.type_key IN ('product-line', 'series') AND record.status = 'active'
       ORDER BY above.set_id, above.type_key, above.steps, record.reference_record_id
     )
     SELECT sets.reference_record_id, sets.type_key, sets.slug, sets.name, sets.attributes,
       game.reference_record_id AS game_id, game.key AS game_key, game.name AS game_name, series.name AS series,
       sets.items, sets.listed,
       release.reference_record_id AS release_id,
       artwork.logo, artwork.symbol, game_artwork.logo AS game_logo
     FROM sets
     LEFT JOIN discovery_search_catalog_reference_records AS release
       ON release.reference_record_id = jsonb_path_query_first(
         sets.relationships, 'strict $[*] ? (@.relationshipType == "section-of")', '{}', true
       ) ->> 'referenceId'
       AND release.reference_record_id <> sets.reference_record_id AND release.status = 'active'
       AND release.slug <> '' AND release.type_key = ANY($1::text[])
     LEFT JOIN nearest AS game ON game.set_id = sets.reference_record_id AND game.type_key = 'product-line'
     LEFT JOIN nearest AS series ON series.set_id = sets.reference_record_id AND series.type_key = 'series'
     LEFT JOIN discovery_reference_artwork AS artwork ON artwork.reference_record_id = sets.reference_record_id
     LEFT JOIN discovery_reference_artwork AS game_artwork ON game_artwork.reference_record_id = game.reference_record_id
     ORDER BY sets.attributes ->> 'release-date' DESC NULLS LAST, sets.name, sets.reference_record_id`;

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
      row.game_id !== null && row.game_key !== null && row.game_name !== null
        ? { id: row.game_id, key: row.game_key, name: row.game_name, logo: row.game_logo }
        : null,
    series: row.series,
    release_date: releaseDateFromAttributes(row.attributes),
    item_count: row.items,
    for_sale_count: row.listed,
    release_id: row.release_id,
    logo: row.logo,
    symbol: row.symbol,
  }));
}

export function releaseDateFromAttributes(attributes: unknown): string | null {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return null;
  }

  const value = (attributes as Record<string, unknown>)["release-date"];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
