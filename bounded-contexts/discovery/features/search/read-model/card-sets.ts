import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  findAncestorReferenceByTypeKey,
  isSetLikeReferenceType,
  loadReferenceRecordMap,
  SET_LIKE_REFERENCE_TYPE_KEYS,
  setCodeFromReferenceAttributes,
  type ReferenceRecordRef,
} from "../../../support/item-support/reference-records";
import { normalizeSimpleSearchText } from "../domain/normalization";
import { normalizeStructuredSetCode } from "../domain/structured-natural-key-query";

const REFERENCE_RECORDS_TABLE = "discovery_search_catalog_reference_records";
const PRODUCT_LINE_TYPE_KEY = "product-line";
/** Several sets may share a name with the series they are part of: "Scarlet & Violet", "Mega Evolution". */
const SERIES_TYPE_KEY = "series";

/** What Catalog knows of the set of one public card. */
export type DiscoveryCardSet = Readonly<{
  catalog_item_id: string;
  language_code: string;
  set_name: string | null;
  /** The codes the set goes by, in lower case: the printed one first. */
  set_codes: readonly string[];
  /** The count printed after a card's number, as 198 in 124/198; null where Catalog has none. */
  set_size: number | null;
  release_year: number | null;
  product_line_id: string | null;
}>;

/** A set whose whole name a listing's title has. */
export type DiscoveryTitleSet = Readonly<{ name: string; product_line_id: string | null }>;

export type DiscoveryCardSets = Readonly<{
  items: readonly DiscoveryCardSet[];
  title_sets: readonly DiscoveryTitleSet[];
}>;

type CardRow = Readonly<{
  catalog_item_id: string;
  language_code: string;
  set_code: string | null;
  set_id: string | null;
  set_name: string | null;
  product_line_id: string | null;
}>;

type NameRow = Readonly<{ reference_record_id: string; type_key: string; name: string }>;

/** The sets of public cards, and the sets a title names, so that a page can tell which card a title means. */
export async function readCardSets(
  db: PgQueryable,
  catalogItemIds: readonly string[],
  title: string,
): Promise<DiscoveryCardSets> {
  const setTypes = [...SET_LIKE_REFERENCE_TYPE_KEYS];
  const { rows: cards } = await db.query<CardRow>(
    `SELECT catalog_item_id, language_code, set_code,
            card_set ->> 'referenceId' AS set_id, card_set ->> 'referenceLabel' AS set_name,
            jsonb_path_query_first(reference_filter_values, '$[*] ? (@.typeKey == $type)',
                                   jsonb_build_object('type', $3::text)) ->> 'referenceId' AS product_line_id
     FROM discovery_search_items
     LEFT JOIN LATERAL (
       SELECT value AS card_set
       FROM jsonb_array_elements(reference_filter_values) WITH ORDINALITY AS reference(value, place)
       WHERE value ->> 'typeKey' = ANY($2::text[])
       ORDER BY place
       LIMIT 1
     ) AS reference ON true
     WHERE catalog_item_id = ANY($1::text[]) AND status = 'active'
     ORDER BY catalog_item_id`,
    [catalogItemIds, setTypes, PRODUCT_LINE_TYPE_KEY],
  );
  const { rows: names } = await db.query<NameRow>(
    `SELECT reference_record_id, type_key, name
     FROM ${REFERENCE_RECORDS_TABLE}
     WHERE type_key = ANY($1::text[]) AND status = 'active'
     ORDER BY reference_record_id`,
    [[...setTypes, SERIES_TYPE_KEY]],
  );

  const named = titleSetNames(names, title);
  const cardSetNames = new Set(cards.map((card) => comparable(card.set_name ?? "")));
  const wanted = names.filter(
    (row) =>
      isSetLikeReferenceType(row.type_key) &&
      (cardSetNames.has(comparable(row.name)) || named.has(comparable(row.name))),
  );
  const references = await loadReferenceRecordMap(
    db,
    REFERENCE_RECORDS_TABLE,
    wanted.map((row) => row.reference_record_id),
  );
  const sets = [...references.values()];

  return {
    items: cards.map((card) => cardSet(card, sets)),
    title_sets: distinctTitleSets(sets.filter((set) => named.has(comparable(set.name)))),
  };
}

/** Catalog may hold one set twice, from two sources that each know a part: its code, or its size. */
function cardSet(card: CardRow, sets: readonly ReferenceRecordRef[]): DiscoveryCardSet {
  const own = sets.find((set) => set.referenceId === card.set_id);
  const name = comparable(card.set_name ?? "");
  const others = sets.filter(
    (set) =>
      set !== own &&
      name !== "" &&
      comparable(set.name) === name &&
      sameWhereKnown(productLineId(set), card.product_line_id) &&
      sharesLanguage(set, card.language_code),
  );
  const known = [...(own ? [own] : []), ...others].map((set) => attributesOf(set));
  const codes = [
    card.set_code,
    ...known.flatMap((attributes) => [
      attributes["official-set-code"],
      setCodeFromReferenceAttributes(attributes),
      attributes["tcgdex-set-id"],
    ]),
  ];
  const released = known.map((attributes) => /^(\d{4})-/.exec(String(attributes["release-date"] ?? ""))?.[1]);

  return {
    catalog_item_id: card.catalog_item_id,
    language_code: card.language_code,
    set_name: card.set_name,
    set_codes: [
      ...new Set(codes.flatMap((code) => (typeof code === "string" ? [normalizeStructuredSetCode(code)] : []))),
    ].filter(Boolean),
    set_size: first(
      known.map((attributes) => count(attributes["printed-card-count"]) ?? count(attributes["card-count"])),
    ),
    release_year: first(released.map((year) => (year ? Number(year) : null))),
    product_line_id: card.product_line_id,
  };
}

/**
 * The names of the sets a title has whole, without one that is only part of a longer name ("Base Set" in "Base Set
 * 2"), one that is only a number, which may be a card's, and one a series has too, which every set of it may be sold as.
 */
function titleSetNames(names: readonly NameRow[], title: string): ReadonlySet<string> {
  const series = new Set(names.filter((row) => row.type_key === SERIES_TYPE_KEY).map((row) => comparable(row.name)));
  const longestFirst = [...new Set(names.map((row) => comparable(row.name)))]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
  const found = new Set<string>();
  let rest = ` ${comparable(title)} `;
  for (const name of longestFirst) {
    const words = ` ${name} `;
    if (!rest.includes(words)) continue;
    rest = rest.replaceAll(words, " | ");
    if (!series.has(name) && !/^\d+$/.test(name)) found.add(name);
  }
  return found;
}

function distinctTitleSets(sets: readonly ReferenceRecordRef[]): DiscoveryTitleSet[] {
  const distinct = new Map<string, DiscoveryTitleSet>();
  for (const set of sets) {
    const product_line_id = productLineId(set);
    const key = JSON.stringify([comparable(set.name), product_line_id]);
    if (!distinct.has(key)) distinct.set(key, { name: set.name, product_line_id });
  }
  return [...distinct.values()];
}

function comparable(value: string): string {
  return normalizeSimpleSearchText(value).toLowerCase();
}

function productLineId(set: ReferenceRecordRef): string | null {
  return findAncestorReferenceByTypeKey(set, PRODUCT_LINE_TYPE_KEY)?.referenceId ?? null;
}

function sameWhereKnown(left: string | null, right: string | null): boolean {
  return left === null || right === null || left === right;
}

function sharesLanguage(set: ReferenceRecordRef, languageCode: string): boolean {
  const editions = attributesOf(set)["language-editions"];
  return !Array.isArray(editions) || editions.length === 0 || editions.includes(languageCode);
}

function attributesOf(set: ReferenceRecordRef): Record<string, unknown> {
  const { attributes } = set;
  return attributes && typeof attributes === "object" && !Array.isArray(attributes)
    ? (attributes as Record<string, unknown>)
    : {};
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function first<T>(values: readonly (T | null)[]): T | null {
  return values.find((value) => value !== null) ?? null;
}
