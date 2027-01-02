import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** One edition of a release, which collectors complete as a set of its own. */
export type DiscoverySetEdition = Readonly<{
  key: string;
  name: string;
  item_count: number;
  /** The Field and its values that a search for the edition's items filters by. */
  field_id: string;
  field_values: readonly string[];
}>;

/** The editions in the order they were printed, each by Catalog's words for its items' printing. */
const EDITIONS = [
  { key: "1st-edition", name: "1st Edition", printings: ["1st Edition"] },
  { key: "shadowless", name: "Shadowless", printings: ["Shadowless", "Shadowless - Red Cheeks"] },
  { key: "unlimited", name: "Unlimited", printings: ["Standard Set", "Standard Set Foil"] },
] as const;
const ONLY_EDITION = "unlimited";

const SET_PRINTINGS = `SELECT printing ->> 'value' AS value, btrim(printing ->> 'valueLabel') AS label, count(*)::int AS items
     FROM (
       SELECT jsonb_path_query_first(field_filter_values, '$[*] ? (@.fieldId == "${catalogSeedIds.fields.cardVariant}")') AS printing
       FROM discovery_search_items
       WHERE status = 'active'
         AND discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId') && $1::text[]
     ) AS item
     WHERE printing ->> 'value' IS NOT NULL AND printing ->> 'valueLabel' IS NOT NULL
     GROUP BY 1, 2
     ORDER BY 1, 2`;

type PrintingRow = Readonly<{ value: string; label: string; items: number }>;

/**
 * The editions a release was printed in. Catalog calls an unlimited card by its finish alone, so a release
 * without another edition has none: nobody tells its cards apart by one.
 */
export async function readSetEditions(
  db: PgQueryable,
  typeKey: string,
  referenceId: string,
): Promise<readonly DiscoverySetEdition[]> {
  const { rows } = await db.query<PrintingRow>(SET_PRINTINGS, [[`${typeKey.length}:${typeKey}${referenceId}`]]);
  const editions = EDITIONS.flatMap(({ key, name, printings }) => {
    const own = rows.filter((row) => (printings as readonly string[]).includes(row.label));
    if (own.length === 0) return [];
    return [
      {
        key,
        name,
        item_count: own.reduce((sum, row) => sum + row.items, 0),
        field_id: catalogSeedIds.fields.cardVariant,
        field_values: [...new Set(own.map((row) => row.value))],
      },
    ];
  });
  return editions.some(({ key }) => key !== ONLY_EDITION) ? editions : [];
}
