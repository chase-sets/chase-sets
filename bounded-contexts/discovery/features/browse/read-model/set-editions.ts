import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** One edition of a release, which collectors complete as a set of its own, or its special prints. */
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
  { key: "shadowless", name: "Shadowless", printings: ["Shadowless"] },
  // Cards not imported since they are called Unlimited have the name of their finish.
  {
    key: "unlimited",
    name: "Unlimited",
    printings: ["Unlimited", "Unlimited Foil", "Standard Set", "Standard Set Foil"],
  },
  { key: "1999-2000", name: "1999-2000 Print", printings: ["1999-2000 Print"] },
] as const;
const ONLY_EDITION = "unlimited";
/** The prints that did not come in a booster pack. Catalog's words for each start the same. */
const SPECIAL_PRINTS = { key: "special-prints", name: "Special Prints", printing: "Special Print - " } as const;
const ERROR_CARDS = { key: "error-cards", name: "Error Cards", printing: "Error - " } as const;

const SET_PRINTINGS = `SELECT printing ->> 'value' AS value, btrim(printing ->> 'valueLabel') AS label, count(*)::int AS items
     FROM (
       SELECT jsonb_path_query_first(field_filter_values, 'strict $[*] ? (@.fieldId == "${catalogSeedIds.fields.cardVariant}")', '{}', true) AS printing
       FROM discovery_search_items
       WHERE status = 'active'
         AND discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId') && $1::text[]
     ) AS item
     WHERE btrim(printing ->> 'value') <> '' AND printing ->> 'valueLabel' IS NOT NULL
     GROUP BY 1, 2
     ORDER BY 1, 2`;

type PrintingRow = Readonly<{ value: string; label: string; items: number }>;

/**
 * The editions a release was printed in. Catalog calls a card Unlimited only beside another edition of it, so a
 * release without another edition has none. Errors and special prints have their own groups even without editions.
 */
export async function readSetEditions(
  db: PgQueryable,
  typeKey: string,
  referenceId: string,
): Promise<readonly DiscoverySetEdition[]> {
  // The index has each record's id in lower case, as a search for it asks.
  const token = `${typeKey.length}:${typeKey}${referenceId.trim().toLowerCase()}`;
  const { rows } = await db.query<PrintingRow>(SET_PRINTINGS, [[token]]);
  const editions = EDITIONS.flatMap(({ key, name, printings }) =>
    editionOf(
      key,
      name,
      rows.filter((row) => (printings as readonly string[]).includes(row.label)),
    ),
  );
  const special = editionOf(
    SPECIAL_PRINTS.key,
    SPECIAL_PRINTS.name,
    rows.filter((row) => row.label.startsWith(SPECIAL_PRINTS.printing)),
  );
  // Shadowless Red Cheeks predates the error prefix. It is not needed to complete Shadowless.
  const errors = editionOf(
    ERROR_CARDS.key,
    ERROR_CARDS.name,
    rows.filter((row) => row.label.startsWith(ERROR_CARDS.printing) || row.label === "Shadowless - Red Cheeks"),
  );
  return [...(editions.some(({ key }) => key !== ONLY_EDITION) ? editions : []), ...errors, ...special];
}

function editionOf(key: string, name: string, own: readonly PrintingRow[]): readonly DiscoverySetEdition[] {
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
}
