import {
  buildFilteredQuery,
  executeListQuery,
  type ListParams,
  type ListResult,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import type { BulkLifecycleRow } from "../../../support/runtime-support/bulk-lifecycle";
import { catalogFilteredIdsSql } from "../../../support/runtime-support/filtered-ids";
import { catalogIsoUtcListSql } from "../../../support/runtime-support/iso-utc-timestamp";

export type CategoryListRow = Readonly<{
  category_id: string;
  key: string;
  name_i18n: unknown;
  name: string;
  description_i18n: unknown;
  description: string;
  status: string;
  parent_category_id: string | null;
  parent_category: unknown;
  display_order: number;
  marketplace_facts?: unknown;
  updated_at: string;
}>;

export type CategoryDetailRow = CategoryListRow;

export type CategoryListParams = ListParams &
  Readonly<{
    parentCategoryId?: string;
    hierarchy?: string;
  }>;

function categoryListQuery(params: CategoryListParams) {
  const extraConditions: string[] = [];
  const extraValues: unknown[] = [];

  if (params.parentCategoryId) {
    extraConditions.push(`parent_category_id = $1`);
    extraValues.push(params.parentCategoryId);
  }

  if (params.hierarchy === "root") {
    extraConditions.push("parent_category_id IS NULL");
  } else if (params.hierarchy === "child") {
    extraConditions.push("parent_category_id IS NOT NULL");
  }

  // Archived records stay out of the list until someone filters for them.
  if (!params.status) {
    extraConditions.push("status <> 'archived'");
  }

  return buildFilteredQuery(
    "catalog_admin_category_list_pages",
    params,
    ["key", "name"],
    "display_order ASC, key ASC, category_id ASC",
    extraConditions,
    extraValues,
  );
}

export async function listCategories(
  db: PgQueryable,
  params: CategoryListParams = {},
): Promise<ListResult<CategoryListRow>> {
  const query = categoryListQuery(params);
  return executeListQuery<CategoryListRow>(
    db,
    query.countSql,
    catalogIsoUtcListSql(query.listSql, "updated_at"),
    query.countValues,
    query.listValues,
  );
}

export async function listCategoryIds(db: PgQueryable, params: CategoryListParams = {}): Promise<string[]> {
  const query = categoryListQuery(params);
  const result = await db.query<Pick<CategoryListRow, "category_id">>(
    catalogFilteredIdsSql(query.listSql, "category_id"),
    query.countValues,
  );
  return result.rows.map((row) => row.category_id);
}

export async function listCategoryBulkRows(
  db: PgQueryable,
  categoryIds: readonly string[],
): Promise<BulkLifecycleRow[]> {
  if (categoryIds.length === 0) {
    return [];
  }

  const result = await db.query<CategoryListRow>(
    catalogIsoUtcListSql(
      `SELECT * FROM catalog_admin_category_list_pages WHERE category_id = ANY($1::text[])`,
      "updated_at",
    ),
    [[...categoryIds]],
  );

  return result.rows.map((row) => ({
    id: row.category_id,
    label: row.name || row.key,
    status: row.status,
  }));
}

export async function getCategoryDetail(db: PgQueryable, categoryId: string): Promise<CategoryDetailRow | null> {
  const result = await db.query<CategoryDetailRow>(
    catalogIsoUtcListSql(`SELECT * FROM catalog_admin_category_detail_pages WHERE category_id = $1`, "updated_at"),
    [categoryId],
  );

  return result.rows[0] ?? null;
}

export async function getCategoryItemCounts(db: PgQueryable, categoryIds: readonly string[]) {
  if (categoryIds.length === 0) return new Map<string, number>();

  const result = await db.query<{ category_id: string; item_count: number }>(
    `SELECT membership.category_id, COUNT(*)::integer AS item_count
     FROM catalog_items AS item
     CROSS JOIN LATERAL jsonb_array_elements_text(item.category_ids) AS membership(category_id)
     WHERE item.category_ids ?| $1::text[] AND membership.category_id = ANY($1::text[])
     GROUP BY membership.category_id`,
    [categoryIds],
  );
  return new Map(result.rows.map((row) => [row.category_id, row.item_count]));
}

/** How far up a category's parents are read; Catalog's own trees are a few levels deep. */
const CATEGORY_ANCESTOR_LIMIT = 16;

export type CategoryAncestryRow = Readonly<{ id: string; name: string; parentId: string | null; status: string }>;

/**
 * The categories asked for and every category above them, each once and whatever its status, so
 * another context can say where one belongs without a copy of the tree. An id Catalog does not have
 * is left out.
 */
export async function listCategoriesWithAncestors(
  db: PgQueryable,
  categoryIds: readonly string[],
): Promise<readonly CategoryAncestryRow[]> {
  if (categoryIds.length === 0) return [];

  const result = await db.query<CategoryAncestryRow>(
    `WITH RECURSIVE ancestry AS (
       SELECT category_id, name, parent_category_id, status, ARRAY[category_id] AS walked
       FROM catalog_categories WHERE category_id = ANY($1::text[])
       UNION ALL
       SELECT parent.category_id, parent.name, parent.parent_category_id, parent.status,
         ancestry.walked || parent.category_id
       FROM ancestry
       JOIN catalog_categories AS parent ON parent.category_id = ancestry.parent_category_id
       WHERE parent.category_id <> ALL(ancestry.walked) AND cardinality(ancestry.walked) <= $2
     )
     SELECT DISTINCT category_id AS id, name, parent_category_id AS "parentId", status
     FROM ancestry ORDER BY id`,
    [[...new Set(categoryIds)], CATEGORY_ANCESTOR_LIMIT],
  );
  return result.rows;
}
