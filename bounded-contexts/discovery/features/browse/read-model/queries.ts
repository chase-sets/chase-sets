import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  findAncestorReferenceByTypeKey,
  loadReferenceRecordMap,
  setCodeFromReferenceAttributes,
  type ReferenceRecordRef,
} from "../../../support/item-support/reference-records";
import { EMPTY_QUERY_VOCABULARY } from "../../search/domain/query-vocabulary-policy";
import { searchDiscoveryItems, type DiscoverySearchItemRow } from "../../search/read-model/queries";
import type { DiscoveryReferencePicture } from "../integrations/catalog/reference-artwork";
import { releaseDateFromAttributes } from "./set-directory";
import { readSetEditions, type DiscoverySetEdition } from "./set-editions";
import { readSetSections, type DiscoverySetRelease, type DiscoverySetSection } from "./set-sections";

const SEARCH_REFERENCE_RECORDS_TABLE = "discovery_search_catalog_reference_records";

// Kept intentionally small: this is a curated first page for SEO/initial paint.
// A set with more cards links out to `/search?reference.<typeKey>=<id>` (the
// same reference filter this query applies) for the full, paginated result set.
export const BROWSE_SET_ITEM_GRID_LIMIT = 60;

// Mirrors `SET_LIKE_REFERENCE_TYPE_KEYS` in support/item-support/reference-records.ts
// as a literal SQL array — kept in sync by hand since it is small, stable
// domain vocabulary (see that module for the single source of truth).
const SET_LIKE_TYPE_KEYS_SQL_ARRAY = ["set", "expansion"] as const;

const PRODUCT_LINE_TYPE_KEY = "product-line";

export type DiscoveryBrowseSetPageRow = Readonly<{
  reference_record_id: string;
  type_key: string;
  key: string;
  slug: string;
  name: string;
  code: string | null;
  game: string | null;
  logo: DiscoveryReferencePicture | null;
  symbol: DiscoveryReferencePicture | null;
  release_date: string | null;
  reference_card_count: number | null;
  status: string;
  item_count: number;
  /** The editions of the release, each a set of its own; none when it has one edition only. */
  editions: readonly DiscoverySetEdition[];
  /** The edition this page is of, or null when it is of the whole release. */
  edition: DiscoverySetEdition | null;
  /** The release this set is a section of, as a gallery is, or null when it is none. */
  release: DiscoverySetRelease | null;
  /** The sections of the release, whose items its own page has too. */
  sections: readonly DiscoverySetSection[];
  items: readonly DiscoverySearchItemRow[];
  updated_at: string;
}>;

type ReferenceRecordPageRow = Readonly<{
  reference_record_id: string;
  type_key: string;
  key: string;
  slug: string;
  name: string;
  attributes: unknown;
  logo: DiscoveryReferencePicture | null;
  symbol: DiscoveryReferencePicture | null;
  status: string;
  updated_at: string;
}>;

/** The set of a slug, of one it had before, or of its reference record's id, for who knows no slug of it. */
export async function getDiscoveryBrowseSetPageBySlug(
  db: PgQueryable,
  slug: string,
  editionKey: string | null = null,
): Promise<DiscoveryBrowseSetPageRow | null> {
  const result = await db.query<ReferenceRecordPageRow>(
    `SELECT
       record.reference_record_id,
       record.type_key,
       record.key,
       record.slug,
       record.name,
       record.attributes,
       artwork.logo,
       artwork.symbol,
       record.status,
       record.updated_at::text AS updated_at
     FROM ${SEARCH_REFERENCE_RECORDS_TABLE} AS record
     LEFT JOIN discovery_reference_artwork AS artwork ON artwork.reference_record_id = record.reference_record_id
     LEFT JOIN discovery_slug_redirects AS redirect
       ON redirect.entity_kind = 'reference-record'
      AND redirect.slug = $1
     WHERE record.type_key = ANY($2::text[])
       AND (
         record.slug = $1
         OR record.reference_record_id = $1
         OR record.reference_record_id = redirect.entity_id
         OR record.slug = redirect.target_slug
       )
     ORDER BY (record.slug = $1) DESC
     LIMIT 1`,
    [slug, [...SET_LIKE_TYPE_KEYS_SQL_ARRAY]],
  );

  const row = result.rows[0];
  if (!row || row.status !== "active") {
    return null;
  }

  const editions = await readSetEditions(db, row.type_key, row.reference_record_id);
  const edition = editions.find(({ key }) => key === editionKey) ?? null;
  if (editionKey !== null && !edition) {
    return null;
  }

  const referenceMap = await loadReferenceRecordMap(db, SEARCH_REFERENCE_RECORDS_TABLE, [row.reference_record_id]);
  const reference = referenceMap.get(row.reference_record_id) ?? null;
  const { release, sections } = await readSetSections(db, row.reference_record_id, reference);
  const game = reference ? gameNameForReference(reference) : null;
  const code = setCodeFromReferenceAttributes(row.attributes);
  const releaseDate = releaseDateFromAttributes(row.attributes);
  const referenceCardCount = referenceCardCountFromAttributes(row.attributes);

  const searchResult = await searchDiscoveryItems(
    db,
    {
      status: "active",
      referenceFilters: [{ typeKey: row.type_key, referenceId: row.reference_record_id }],
      ...(edition && {
        fieldFilters: edition.field_values.map((value) => ({ fieldId: edition.field_id, value })),
      }),
      limit: BROWSE_SET_ITEM_GRID_LIMIT,
      includeTotal: true,
    },
    { queryVocabulary: EMPTY_QUERY_VOCABULARY, loadFacets: false, loadMarketSummaries: true },
  );

  return {
    reference_record_id: row.reference_record_id,
    type_key: row.type_key,
    key: row.key,
    slug: row.slug,
    name: row.name,
    code,
    game,
    logo: row.logo,
    symbol: row.symbol,
    release_date: releaseDate,
    reference_card_count: referenceCardCount,
    status: row.status,
    item_count: searchResult.total ?? searchResult.items.length,
    editions,
    edition,
    release,
    sections,
    items: searchResult.items,
    updated_at: row.updated_at,
  };
}

function referenceCardCountFromAttributes(attributes: unknown): number | null {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return null;
  }

  const values = attributes as Record<string, unknown>;
  const value = values["card-count"];
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

function gameNameForReference(reference: ReferenceRecordRef): string | null {
  return findAncestorReferenceByTypeKey(reference, PRODUCT_LINE_TYPE_KEY)?.name ?? null;
}
