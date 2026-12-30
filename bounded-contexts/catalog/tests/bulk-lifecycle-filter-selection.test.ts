import { Hono, type Env } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { blueprintRoutes } from "../features/blueprints/api/route";
import { listBlueprintIds, listBlueprints } from "../features/blueprints/read-model/queries";
import { catalogItemRoutes } from "../features/catalog-items/api/route";
import { categoryRoutes } from "../features/categories/api/route";
import { listCategories, listCategoryIds } from "../features/categories/read-model/queries";
import { componentRoutes } from "../features/components/api/route";
import { listComponentIds, listComponents } from "../features/components/read-model/queries";
import { dimensionRoutes } from "../features/dimensions/api/route";
import { listDimensionIds, listDimensions } from "../features/dimensions/read-model/queries";
import { fieldRoutes } from "../features/fields/api/route";
import { listFieldIds, listFields } from "../features/fields/read-model/queries";
import { referenceDataRoutes } from "../features/reference-data/api/route";
import {
  listReferenceRecordIds,
  listReferenceRecords,
  listReferenceTypeIds,
  listReferenceTypes,
} from "../features/reference-data/read-model/queries";
import { createBulkLifecycleOperations } from "../support/runtime-support/bulk-lifecycle";

type Params = Record<string, unknown>;
type SelectionCase = readonly [
  name: string,
  idColumn: string,
  listIds: (db: PgQueryable, params: Params) => Promise<string[]>,
  listPage: (db: PgQueryable, params: Params) => Promise<unknown>,
  params: Params,
];

/** More than the 50 rows a list shows by default and the 500 it shows at most. */
const MATCHES = 620;

const cases: readonly SelectionCase[] = [
  ["Blueprints", "blueprint_id", listBlueprintIds, listBlueprints, { hasComponents: "true", hasFieldRules: "false" }],
  ["Categories", "category_id", listCategoryIds, listCategories, { parentCategoryId: "ctg_parent" }],
  ["Components", "component_id", listComponentIds, listComponents, { hasDimensionRules: "true" }],
  ["Dimensions", "dimension_id", listDimensionIds, listDimensions, { valueKind: "text" }],
  ["Fields", "field_id", listFieldIds, listFields, { valueType: "string", sortable: "true" }],
  ["Reference Types", "reference_type_id", listReferenceTypeIds, listReferenceTypes, { attributeKey: "code" }],
  [
    "Reference Records",
    "reference_record_id",
    listReferenceRecordIds,
    listReferenceRecords,
    { typeKey: "set", relationshipType: "series", attributeKey: "code", attributeValue: "A_1" },
  ],
];

describe("selecting every record a list filter matches", () => {
  it.each(cases)("takes all matching %s, not one page of them", async (_name, idColumn, listIds) => {
    const { db } = matchingRows(idColumn);

    const ids = await listIds(db, { status: "draft", limit: 10, offset: 20 });

    expect(ids).toHaveLength(MATCHES);
    expect(ids[0]).toBe(`${idColumn}-0`);
    expect(ids.at(-1)).toBe(`${idColumn}-${MATCHES - 1}`);
  });

  it.each(cases)("selects %s by the same filter and order the list shows", async (_name, idColumn, ...rest) => {
    const [listIds, listPage, params] = rest;
    const { db, statements } = matchingRows(idColumn);
    const filter = { ...params, status: "draft", search: "50%" };

    await listPage(db, filter);
    const page = statements.splice(0).find(({ text }) => !isCount(text))!;
    await listIds(db, filter);

    expect(statements).toHaveLength(1);
    const [ids] = statements;
    expect(ids.text).toContain(`SELECT ${idColumn} FROM `);
    const shown = afterFrom(page.text);
    const selected = afterFrom(ids.text);
    expect(shown.slice(0, selected.length)).toBe(selected);
    expect(shown.slice(selected.length)).toMatch(/^ LIMIT \$\d+ OFFSET \$\d+$/);
    expect(page.values.slice(0, -2)).toEqual(ids.values);
  });

  it.each(cases.slice(0, 2))("leaves archived %s out unless they are asked for", async (_name, idColumn, ...rest) => {
    const [listIds, listPage] = rest;
    const { db, statements } = matchingRows(idColumn);

    await listPage(db, {});
    await listIds(db, {});
    expect(statements).toHaveLength(3);
    for (const { text } of statements.splice(0)) expect(text).toContain("WHERE status <> 'archived'");

    await listPage(db, { status: "archived" });
    await listIds(db, { status: "archived" });
    for (const { text, values } of statements) {
      expect(text).not.toContain("<> 'archived'");
      expect(values[0]).toBe("archived");
    }
  });

  it("previews and changes every match", async () => {
    const { db } = matchingRows("category_id");
    const changed: string[] = [];
    const bulk = createBulkLifecycleOperations<Params, { type: string }, { status: string }, never>({
      actions: [
        {
          action: "publish",
          readyStatus: "draft",
          command: { type: "publish" },
          streamId: (id) => id,
          blockedReason: () => "not a draft",
        },
      ],
      commandHandler: (async ({ streamId }: { streamId: string }) => {
        changed.push(streamId);
        return { state: { status: "active" } };
      }) as never,
      resolveIds: async (selection) =>
        selection.mode === "ids" ? selection.ids : await listCategoryIds(db, selection.query),
      loadRows: async (ids) => ids.map((id) => ({ id, label: id, status: "draft" })),
    });
    const selection = { mode: "filter", query: { status: "draft" } } as const;

    await expect(bulk.preview(selection, "publish")).resolves.toMatchObject({ total: MATCHES, ready_count: MATCHES });
    await expect(bulk.execute(selection, "publish", {} as never)).resolves.toMatchObject({ succeeded_count: MATCHES });
    expect(new Set(changed).size).toBe(MATCHES);
  });
});

type Routes = (services: never, jobs: never) => Hono<Env>;

describe("asking for a bulk change by filter", () => {
  it.each([
    ["Blueprints", blueprintRoutes, "/bulk-lifecycle", "bulkLifecycle"],
    ["Categories", categoryRoutes, "/bulk-lifecycle", "bulkLifecycle"],
    ["Components", componentRoutes, "/bulk-lifecycle", "bulkLifecycle"],
    ["Dimensions", dimensionRoutes, "/bulk-lifecycle", "bulkLifecycle"],
    ["Fields", fieldRoutes, "/bulk-lifecycle", "bulkLifecycle"],
    ["Reference Types", referenceDataRoutes, "/reference-types/bulk-lifecycle", "referenceTypeBulkLifecycle"],
    ["Reference Records", referenceDataRoutes, "/reference-records/bulk-lifecycle", "referenceRecordBulkLifecycle"],
    ["Catalog Items", catalogItemRoutes, "/bulk-lifecycle", "bulkLifecycle"],
    ["Catalog Item edits", catalogItemRoutes, "/bulk-edit", "bulkLifecycle"],
  ] as const)("keeps the %s that match then, not the filter", async (_name, routes, path, operations) => {
    const matched = { mode: "ids", ids: ["one", "two"] } as const;
    const resolveSelection = vi.fn(async (_selection: unknown) => matched);
    const enqueue = vi.fn(async (_input: { selection?: unknown }) => ({}));
    const app = (routes as unknown as Routes)({ [operations]: { resolveSelection } } as never, { enqueue } as never);

    const response = await app.request(`${path}/confirm`, {
      method: "POST",
      body: JSON.stringify({
        action: "archive",
        operation: { action: "clearTags" },
        selection: { mode: "filter", query: { status: "active" } },
      }),
    });

    expect(response.status).toBe(202);
    expect(resolveSelection).toHaveBeenCalledExactlyOnceWith({
      mode: "filter",
      query: expect.objectContaining({ status: "active" }),
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selection: matched }));
  });
});

function isCount(text: string): boolean {
  return /SELECT COUNT\(/i.test(text);
}

function afterFrom(text: string): string {
  return text.slice(text.indexOf(" FROM ")).trimEnd();
}

/** Answers as PostgreSQL would for a filter with MATCHES rows: all of them unless the statement has a page. */
function matchingRows(idColumn: string) {
  const rows = Array.from({ length: MATCHES }, (_, index) => ({ [idColumn]: `${idColumn}-${index}` }));
  const statements: { text: string; values: readonly unknown[] }[] = [];
  const query = async (text: string, values: readonly unknown[] = []) => {
    statements.push({ text, values });
    if (isCount(text)) return { rows: [{ count: String(MATCHES) }] };
    const page = /LIMIT \$(\d+) OFFSET \$(\d+)/.exec(text);
    if (!page) return { rows };
    const [limit, offset] = [Number(values[Number(page[1]) - 1]), Number(values[Number(page[2]) - 1])];
    return { rows: rows.slice(offset, offset + limit) };
  };
  return { db: { query } as unknown as PgQueryable, statements };
}
