import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { enumerateProducts, profileMatches, type CatalogProductRow } from "../api/runtime";
import { optionApplicabilitySql, type listProductMeasureProfiles } from "./queries";

type ProfileRow = Awaited<ReturnType<typeof listProductMeasureProfiles>>[number];
type NamedProfile = Readonly<{ profileId: string; key: string; name: string }>;

/** What a change to one profile does to the active Catalog Items. An item counts once however many Products it has. */
export type ProductMeasureProfileImpact = Readonly<{
  /** Items with a Product that the profile matches, whether or not another profile sizes it. */
  matchedItems: number;
  itemsGainingMeasure: number;
  itemsLosingMeasure: number;
  /** The other profiles that match the same Products. The one with the lowest precedence, then key, sizes them. */
  alsoMatchedBy: readonly (NamedProfile & Readonly<{ precedence: number; items: number }>)[];
  /** Items whose Products another profile sizes from now on. */
  moves: readonly Readonly<{ from: NamedProfile; to: NamedProfile; items: number }>[];
}>;

type ItemGroup = CatalogProductRow & Readonly<{ items: number }>;

/**
 * `before` and `after` are all profiles, in the order they match. Items that no profile can tell apart are read as one
 * group, so this reads a few rows for a game with thousands of cards.
 */
export async function readProductMeasureProfileImpact(
  db: PgQueryable,
  profileId: string,
  before: readonly ProfileRow[],
  after: readonly ProfileRow[],
): Promise<ProductMeasureProfileImpact> {
  const versions = [before, after].flatMap((profiles) => profiles.filter((row) => row.profile_id === profileId));
  const blueprintIds = versions.map((row) => row.match_blueprint_id);
  const used = [...before, ...after];
  const groups = await db.query<ItemGroup>(
    `SELECT '' AS catalog_item_id,
       grouped.*,
       COALESCE(blueprint.dimension_rules, '[]'::jsonb) AS dimension_rules,
       COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) AS canonical_dimension_order,
       ${optionApplicabilitySql}
     FROM (
       SELECT item.blueprint_id, categories.category_ids, fields.field_values, count(*)::int AS items
       FROM catalog_items AS item
       CROSS JOIN LATERAL (
         SELECT COALESCE(jsonb_agg(category ORDER BY category), '[]'::jsonb) AS category_ids
         FROM jsonb_array_elements_text(item.category_ids) AS category
         WHERE category = ANY($2::text[])
       ) AS categories
       CROSS JOIN LATERAL (
         SELECT COALESCE(jsonb_agg(field ORDER BY field), '[]'::jsonb) AS field_values
         FROM jsonb_array_elements(item.field_values) AS stored
         CROSS JOIN LATERAL jsonb_build_object('fieldId', stored -> 'fieldId', 'value', stored -> 'value') AS field
         WHERE $3::jsonb @> jsonb_build_array(field)
       ) AS fields
       WHERE item.status = 'active' AND ($1::text[] IS NULL OR item.blueprint_id = ANY($1::text[]))
       GROUP BY item.blueprint_id, categories.category_ids, fields.field_values
     ) AS grouped
     JOIN catalog_blueprints AS blueprint
       ON blueprint.blueprint_id = grouped.blueprint_id`,
    [
      blueprintIds.includes(null) ? null : blueprintIds,
      [...new Set(used.flatMap((row) => row.match_category_ids))],
      JSON.stringify(used.flatMap((row) => row.match_field_values)),
    ],
  );

  const total = { matched: 0, gaining: 0, losing: 0 };
  const overlaps = new Map<string, number>();
  const moves = new Map<string, Readonly<{ from: ProfileRow; to: ProfileRow; items: number }>>();
  const changed = after.find((row) => row.profile_id === profileId);
  for (const group of groups.rows) {
    let matched = false;
    let gaining = false;
    let losing = false;
    const overlapping = new Set<string>();
    const moving = new Map<string, Readonly<{ from: ProfileRow; to: ProfileRow }>>();
    for (const { selectedOptions } of enumerateProducts(group)) {
      const matching = (row: ProfileRow) => profileMatches(row, group, selectedOptions);
      const from = before.find(matching);
      const to = after.find(matching);
      if (changed && matching(changed)) {
        matched = true;
        for (const row of after) if (row !== changed && matching(row)) overlapping.add(row.profile_id);
      }
      if (from && to && from.profile_id !== to.profile_id)
        moving.set(`${from.profile_id} ${to.profile_id}`, { from, to });
      gaining ||= !from && to !== undefined;
      losing ||= from !== undefined && !to;
    }
    total.matched += matched ? group.items : 0;
    total.gaining += gaining ? group.items : 0;
    total.losing += losing ? group.items : 0;
    for (const id of overlapping) overlaps.set(id, (overlaps.get(id) ?? 0) + group.items);
    for (const [key, move] of moving) moves.set(key, { ...move, items: (moves.get(key)?.items ?? 0) + group.items });
  }

  return {
    matchedItems: total.matched,
    itemsGainingMeasure: total.gaining,
    itemsLosingMeasure: total.losing,
    alsoMatchedBy: after
      .filter((row) => overlaps.has(row.profile_id))
      .map((row) => ({ ...named(row), precedence: row.precedence, items: overlaps.get(row.profile_id)! })),
    moves: [...moves.values()].map(({ from, to, items }) => ({ from: named(from), to: named(to), items })),
  };
}

function named(row: ProfileRow): NamedProfile {
  return { profileId: row.profile_id, key: row.key, name: row.name };
}
