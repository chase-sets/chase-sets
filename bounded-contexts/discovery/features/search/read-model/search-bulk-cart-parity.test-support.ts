import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { previewBulkAddSearchResults, type DiscoverySearchParams } from "./queries";

const item = (id: string, blueprint: string | null = null) => ({
  catalog_item_id: "cat_" + id,
  slug: id,
  title: "Item " + id,
  subtitle: null,
  card_variant: null as string | null,
  blueprint_id: blueprint,
  image_urls: [null, "/" + id + ".png"],
  product_asset_sets: [] as unknown[],
  lowest_price_amount: null,
  updated_at: "2026-01-01T00:00:00.000Z",
});

const standard = {
  ...item("standard", "blueprint_card"),
  card_variant: "Parallel Set - Reverse Foil",
  product_asset_sets: [
    { variants: [{ role: "search-card", publicUrl: "/card.png", width: 350, density: 1 }] },
    {
      variants: [
        { role: "thumbnail", publicUrl: "/800.png", width: 800, density: 2 },
        { role: "thumbnail", publicUrl: "/400.png", width: "400", density: "1" },
        { role: "thumbnail", publicUrl: "/200.png", width: 200, density: 2 },
      ],
    },
  ],
};

const row = (id: string, name: string, option: string | null, label: string | null, required = true) => ({
  blueprint_id: "blueprint_card",
  dimension_id: id,
  dimension_name: name,
  required,
  applies_when: [] as { dimensionId: string; optionIds: string[] }[],
  option_id: option,
  option_code: option,
  option_label: label,
  option_applies_when: (option === null ? null : []) as { dimensionId: string; optionIds: string[] }[] | null,
});

const schemaRows = [
  row("form", "Form", "raw", "Raw"),
  row("form", "Form", "slab", "Slab"),
  {
    ...row("grade", "Grade", "ten", "10"),
    applies_when: [{ dimensionId: "form", optionIds: ["slab"] }],
  },
  row("finish", "Finish", null, null, false),
];

// Only a slab grades to 10, and only a 10 has a gold label, which comes before the grade.
const guardedRows = [
  row("form", "Form", "raw", "Raw"),
  row("form", "Form", "slab", "Slab"),
  {
    ...row("label", "Label", "gold", "Gold", false),
    option_applies_when: [{ dimensionId: "grade", optionIds: ["ten"] }],
  },
  {
    ...row("grade", "Grade", "ten", "10", false),
    option_applies_when: [{ dimensionId: "form", optionIds: ["slab"] }],
  },
  row("grade", "Grade", "nine", "9", false),
];

const form = (optionId: string) => ({ dimensionId: "form", optionId });
const grade = { dimensionId: "grade", optionId: "ten" };
const gold = { dimensionId: "label", optionId: "gold" };
const mixed = [standard, item("same", "blueprint_card"), item("seed", "blueprint_without_schema"), item("plain")];
const many = Array.from({ length: 201 }, (_, i) =>
  item(String(i).padStart(3, "0"), i === 200 ? "lookahead_must_not_read" : null),
);

type Fixture = {
  name: string;
  request: DiscoverySearchParams;
  rows: ReturnType<typeof item>[];
  count: string | null;
  schemaRows: typeof schemaRows;
  terms?: { english: string; simple: string; expanded: boolean; hasIdentityText: boolean };
};

const make = (
  name: string,
  dimensions: DiscoverySearchParams["dimensionFilters"],
  overrides: Partial<Omit<Fixture, "name" | "request">> = {},
) => ({
  name,
  request: {
    status: "active",
    cursor: "ignored",
    offset: 19,
    limit: 1,
    includeTotal: false,
    category: "singles",
    dimensionFilters: dimensions,
  },
  rows: mixed,
  count: "4",
  schemaRows,
  ...overrides,
});

const fixtures: Fixture[] = [
  make("duplicates still select one option; inactive grade does not appear", [
    { dimensionId: " form ", optionId: " raw " },
    grade,
    form("raw"),
  ]),
  make("active grade uses schema order, not request order", [grade, form("slab")]),
  make("ambiguous form selection does not pick one", [form("raw"), form("slab"), grade]),
  make("unavailable active option is not treated as missing", [
    form("raw"),
    { dimensionId: "finish", optionId: "foil" },
  ]),
  make("201st row is lookahead despite the advertised 250 cap", undefined, {
    rows: many,
    count: "251",
    schemaRows: [],
  }),
  make("null total and empty results do not query summaries or schemas", undefined, {
    rows: [],
    count: null,
    schemaRows: [],
  }),
  {
    ...make("text preview uses the ranked first page", undefined),
    request: { search: "Charizard", status: "active", cursor: "ignored", offset: 80 },
    terms: { english: "Charizard", simple: "Charizard", expanded: false, hasIdentityText: true },
  },
  make("an option that applies to the other choices is added", [form("slab"), grade, gold], {
    schemaRows: guardedRows,
  }),
  make("an option that does not apply to the other choices is not", [form("raw"), grade], { schemaRows: guardedRows }),
  make("nor is one that depends on a choice not made", [form("slab"), gold], { schemaRows: guardedRows }),
];

type Statement = { sql: string; bindings: readonly unknown[] };
type Queries = { list: Statement | null; count: Statement | null; summary: Statement | null; schema: Statement | null };
type BulkCartOutput = Queries & { list: Statement; preview: Awaited<ReturnType<typeof previewBulkAddSearchResults>> };

function canonical({ sql, bindings }: Statement): Statement {
  return { sql: sql.replace(/'(?:''|[^'])*'|\s+/g, (part) => (part.startsWith("'") ? part : " ")).trim(), bindings };
}

async function incumbent(input: Fixture) {
  const queries: Queries = { list: null, count: null, summary: null, schema: null };
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      let kind: keyof Queries;
      let rows: readonly unknown[];
      if (sql.startsWith("SELECT COUNT(*) AS count")) {
        [kind, rows] = ["count", input.count === null ? [] : [{ count: input.count }]];
      } else if (sql.startsWith("WITH startable_listing AS (")) {
        [kind, rows] = ["summary", []];
      } else if (sql.includes("FROM discovery_search_catalog_blueprint_dimensions AS rule")) {
        [kind, rows] = ["schema", input.schemaRows];
      } else {
        assert(
          (sql.startsWith("SELECT catalog_item_id,") || sql.startsWith("SELECT *, (")) && sql.includes("ORDER BY "),
          input.name,
        );
        [kind, rows] = ["list", input.rows];
      }
      assert.equal(queries[kind], null, input.name + ": duplicate query " + kind);
      queries[kind] = canonical({ sql, bindings });
      return { rows: rows as Row[] };
    },
  };
  const preview = await previewBulkAddSearchResults(db, input.request, { expansions: {} });
  assert.equal(queries.list?.bindings.at(-1), 201, input.name);
  assert(!/ OFFSET \$\d+$/.test(queries.list?.sql ?? ""), input.name);
  assert(queries.count, input.name);
  return { ...queries, preview };
}

export async function incumbentBulkCartPreviews() {
  return Promise.all(fixtures.map(incumbent));
}

export async function compareBulkCartPreviews(binary: string) {
  assert(isAbsolute(binary), "Expected an absolute path to the locked Rust bulk cart comparator.");
  const actual: BulkCartOutput[] = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(fixtures),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 2_000_000,
    }),
  );
  assert(Array.isArray(actual));
  const expected = await incumbentBulkCartPreviews();
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    const { list, count, summary, schema, preview } = actual[i];
    assert.deepEqual(
      {
        list: canonical(list),
        count: count === null ? null : canonical(count),
        summary: summary === null ? null : canonical(summary),
        schema: schema === null ? null : canonical(schema),
        preview,
      },
      expected[i],
      fixtures[i]?.name,
    );
  }
  return expected.length;
}
