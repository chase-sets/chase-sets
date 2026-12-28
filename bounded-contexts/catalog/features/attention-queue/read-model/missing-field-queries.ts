import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { catalogIsoUtcTimestamp } from "../../../support/runtime-support/iso-utc-timestamp";
import { catalogItemPublicationFieldName, publicationPreconditionForRow } from "../../catalog-items/api/runtime";
import { getCatalogItemPublicationBlueprint } from "../../catalog-items/read-model/queries";

// Drafts from a provider that can't be published because one required field has no
// value: one row per set, blueprint and field, never one per item.
export type CatalogMissingFieldAttentionRow = Readonly<{
  blueprint_id: string;
  blueprint_name: string;
  set_id: string | null;
  set_name: string | null;
  field_id: string;
  field_name: string;
  item_count: number;
  // Whether the items list finds every counted item when it is searched for the set's name.
  set_name_finds_items: boolean;
  observed_at: string;
}>;

type DraftGroupRow = Readonly<{
  blueprint_id: string;
  blueprint_name: string;
  set_id: string | null;
  set_name: string | null;
  populated_field_ids: readonly string[];
  item_count: number;
  set_name_finds_items: boolean;
  observed_at: string;
}>;

// PostgreSQL only groups the drafts by what they have. Whether a group lacks a
// required field is decided by the check that publishing itself uses, so the queue
// and the publish preview cannot disagree. "From a provider" is the items list's
// `hasSourceReferences` filter: a promotion links the item to its source. The list's own
// row must say draft too: its status index finds the few drafts among many items, and
// the list that an item links to then holds every draft it counts.
export async function readCatalogMissingFieldAttentionRows(
  db: PgQueryable,
): Promise<readonly CatalogMissingFieldAttentionRow[]> {
  const { set, expansion } = catalogSeedIds.fields;
  const groups = await db.query<DraftGroupRow>(
    `SELECT draft.blueprint_id, draft.blueprint_name, draft.set_id, draft.set_name, draft.populated_field_ids,
            COUNT(*)::integer AS item_count,
            bool_and(draft.set_name_finds_item) AS set_name_finds_items,
            ${catalogIsoUtcTimestamp("MIN(draft.updated_at)", "observed_at")}
     FROM (
       SELECT item.blueprint_id, blueprint.name AS blueprint_name, item.updated_at,
              reference.reference_record_id AS set_id, NULLIF(btrim(reference.name), '') AS set_name,
              held.field_ids AS populated_field_ids,
              COALESCE(
                strpos(lower(listed.title), lower(btrim(reference.name))) > 0
                  OR strpos(lower(listed.subtitle), lower(btrim(reference.name))) > 0,
                false
              ) AS set_name_finds_item
       FROM catalog_admin_catalog_item_list_pages AS listed
       JOIN catalog_items AS item ON item.catalog_item_id = listed.catalog_item_id
       JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = item.blueprint_id
       CROSS JOIN LATERAL (
         SELECT COALESCE(array_agg(DISTINCT field.field_id) FILTER (WHERE field.field_id <> ''), '{}') AS field_ids,
                COALESCE(
                  MAX(field.reference_id) FILTER (WHERE field.field_id = $1),
                  MAX(field.reference_id) FILTER (WHERE field.field_id = $2)
                ) AS set_id
         FROM (
           SELECT entry->>'fieldId' AS field_id,
                  COALESCE(entry->'value'->>'referenceId', entry->'value'->>'reference_record_id') AS reference_id
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(item.field_values) = 'array' THEN item.field_values ELSE '[]'::jsonb END
           ) AS entry
         ) AS field
       ) AS held
       LEFT JOIN catalog_reference_records AS reference ON reference.reference_record_id = held.set_id
       WHERE listed.status = 'draft'
         AND item.status = 'draft'
         AND (
           EXISTS (
             SELECT 1 FROM catalog_external_product_references AS source
             WHERE source.catalog_item_id = item.catalog_item_id
           )
           OR EXISTS (
             SELECT 1 FROM catalog_external_catalog_item_references AS source
             WHERE source.catalog_item_id = item.catalog_item_id
           )
         )
     ) AS draft
     GROUP BY draft.blueprint_id, draft.blueprint_name, draft.set_id, draft.set_name, draft.populated_field_ids`,
    [set, expansion],
  );

  const blueprints = new Map<string, Awaited<ReturnType<typeof getCatalogItemPublicationBlueprint>>>();
  for (const { blueprint_id: blueprintId } of groups.rows) {
    if (!blueprints.has(blueprintId)) {
      blueprints.set(blueprintId, await getCatalogItemPublicationBlueprint(db, blueprintId));
    }
  }

  const rows = new Map<string, CatalogMissingFieldAttentionRow>();
  for (const group of groups.rows) {
    const blueprint = blueprints.get(group.blueprint_id);
    if (!blueprint) {
      continue;
    }
    const precondition = publicationPreconditionForRow({
      ...blueprint,
      status: "draft",
      blueprint_id: group.blueprint_id,
      field_values: group.populated_field_ids.map((fieldId) => ({ fieldId })),
    });
    for (const fieldId of new Set(precondition?.missingFieldIds)) {
      const key = JSON.stringify([group.blueprint_id, group.set_id, fieldId]);
      const counted = rows.get(key);
      rows.set(key, {
        blueprint_id: group.blueprint_id,
        blueprint_name: group.blueprint_name,
        set_id: group.set_id,
        set_name: group.set_name,
        field_id: fieldId,
        field_name: catalogItemPublicationFieldName(blueprint.blueprint_field_names, fieldId),
        item_count: (counted?.item_count ?? 0) + group.item_count,
        set_name_finds_items: (counted?.set_name_finds_items ?? true) && group.set_name_finds_items,
        observed_at: counted && counted.observed_at < group.observed_at ? counted.observed_at : group.observed_at,
      });
    }
  }
  return [...rows.values()];
}
