import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  searchDiscoveryItems,
  type DiscoveryFacetGroup,
  type DiscoveryFacetKind,
  type DiscoverySearchParams,
} from "./queries";

type Address = readonly [DiscoveryFacetKind, string];
type ValueRow = { id: string; label: string; count: number };

function summary(kind: DiscoveryFacetKind, id: string, label = id, coverage = 3, distinct_count = 2) {
  return { kind, id, label, coverage, distinct_count };
}

function fixture(
  name: string,
  request: DiscoverySearchParams,
  summaries: readonly ReturnType<typeof summary>[],
  empty: readonly string[] = [],
) {
  const rows = (id: string) =>
    empty.includes(id)
      ? []
      : [
          { id: "chosen", label: "Chosen", count: 0 },
          { id: "other", label: "Other", count: 3 },
        ];
  return {
    name,
    request,
    summaries: summaries.map((row) => ({ ...row, top_values: rows(row.id) })),
    returned: summaries.map(({ kind, id }) => ({ kind, id, rows: rows(id) })),
  };
}

const many = Array.from({ length: 12 }, (_, i) => summary("field", "plain-" + i, "Plain", 20 - i));
const fixtures = [
  fixture(
    "selection takes precedence at the read cap, not in the response sort",
    {
      fieldFilters: [{ fieldId: " cross ", value: " Chosen " }],
      referenceFilters: [{ typeKey: " low ", referenceId: " Chosen " }],
    },
    [
      ...many,
      summary("field", "cross", "Cross"),
      summary("reference", "cross", "Cross"),
      summary("reference", "low", "Low"),
      summary("field", "high", "PRODUCT:\u00a0line", 1),
      summary("field", "medium", "grade", 1),
      summary("field", "third", "release-year", 1),
      summary("reference", "zero-distinct", "Series", 100, 0),
      summary("reference", "zero-coverage", "Series", 0),
      summary("dimension", "plain-dimension", "Terms", 100),
    ],
    ["high"],
  ),
  fixture(
    "all selected groups survive above ten; a higher priority unselected group does not",
    { fieldFilters: many.map(({ id }) => ({ fieldId: id, value: "chosen" })) },
    [...many, summary("reference", "another", "Series")],
  ),
  fixture(
    "a dimension's options are read apart while another option is selected; other groups are not",
    { dimensionFilters: [{ dimensionId: "form", optionId: "raw" }] },
    [summary("dimension", "form"), summary("dimension", "grade"), summary("reference", "set"), summary("field", "sku")],
  ),
  fixture("stock alone reads every dimension's options apart", { inStock: true }, [
    summary("dimension", "form"),
    summary("reference", "set"),
  ]),
  fixture("labels and then ids use the incumbent locale; exact collation ties retain input order", {}, [
    summary("field", "zz", "Zulu"),
    summary("field", "ab", "Accent"),
    summary("field", "äb", "Accent"),
    summary("field", "a", "Äardvark"),
    summary("field", "e\u0301", "Écho"),
    summary("field", "é", "E\u0301cho"),
    summary("field", "more-distinct", "Zulu", 3, 9),
    summary("field", "more-coverage", "Zulu", 4, 1),
    summary("field", "not-a-whole-term", "brandish"),
  ]),
  fixture("no eligible summary emits no value reads", {}, [summary("field", "zero", "Zero", 0)]),
  fixture("the ICU4X witness changes which facet is read at the cap", {}, [
    ...many.slice(0, 9),
    summary("field", "icu4x-first", "\u6c49"),
    summary("field", "node-first", "\u{20000}"),
  ]),
  fixture("the older system ICU witness changes which facet is read at the cap", {}, [
    ...many.slice(0, 9),
    summary("field", "system-icu-first", "\u30e8"),
    summary("field", "new-unicode-letter", "\u{1e6c0}"),
  ]),
];

type Fixture = (typeof fixtures)[number];
type Result = { reads: readonly Address[]; facets: readonly DiscoveryFacetGroup[] };

async function observe(input: Fixture): Promise<Result> {
  const reads: Address[] = [];
  const columns: Readonly<Record<string, DiscoveryFacetKind>> = {
    value: "field",
    reference_id: "reference",
    option_id: "dimension",
  };
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      const canonical = sql.replace(/\s+/g, " ").trim();
      if (canonical.startsWith("SELECT * FROM ( SELECT 'field'::text AS kind,")) {
        return { rows: [...input.summaries] as Row[] };
      }
      if (/^WITH (facet_values|catalog_options) AS /.test(canonical)) {
        const idColumn = canonical.startsWith("WITH catalog_options")
          ? "option_id"
          : /^WITH facet_values AS \( SELECT facet\.value->>'[^']+' AS (\w+),/.exec(canonical)?.[1];
        assert(idColumn, input.name);
        const kind = columns[idColumn];
        const id = bindings.at(-2);
        assert(kind && typeof id === "string", input.name);
        reads.push([kind, id]);
        const group = input.returned.find((row) => row.kind === kind && row.id === id);
        assert(group, input.name);
        return {
          rows: group.rows.map((value: ValueRow) => ({
            [idColumn]: value.id,
            label: value.label,
            count: value.count,
          })) as Row[],
        };
      }
      return { rows: [] };
    },
  };
  const { facets } = await searchDiscoveryItems(db, input.request, {
    queryVocabulary: { expansions: {} },
    loadFacets: true,
    loadMarketSummaries: false,
  });
  return { reads, facets };
}

function ranks(
  input: Fixture,
  compare: (left: string, right: string) => number = (left, right) => left.localeCompare(right),
) {
  const labels = [...new Set(input.summaries.flatMap(({ id, label }) => [id, label]))].sort(compare);
  // Ties intentionally share a rank; this drives Rust's stable-sort behavior.
  let group = 0;
  return Object.fromEntries(
    labels.map((text, i) => {
      const before = labels[i - 1];
      if (before !== undefined && compare(before, text) !== 0) group++;
      return [text, group];
    }),
  );
}

function collationPairs() {
  const terms = [...new Set(fixtures.flatMap(({ summaries }) => summaries.flatMap(({ id, label }) => [id, label])))];
  return terms.flatMap((left) => terms.map((right) => [left, right] as const));
}

type Pair = ReturnType<typeof collationPairs>[number];

function assertCollation(pairs: readonly Pair[], signs: unknown) {
  assert(Array.isArray(signs) && signs.length === pairs.length, "Expected one comparison sign per pair.");
  for (const [index, [left, right]] of pairs.entries()) {
    const expected = Math.sign(left.localeCompare(right));
    const actual: unknown = signs[index];
    assert.equal(
      actual,
      expected,
      `Collation mismatch for ${JSON.stringify([left, right])} under Node ${process.versions.node}, ICU ${process.versions.icu}`,
    );
  }
}

async function incumbentGroups() {
  return await Promise.all(fixtures.map(observe));
}

function compare(actual: readonly Result[], expected: readonly Result[]) {
  assert.equal(actual.length, expected.length);
  for (const [index, plan] of actual.entries()) assert.deepEqual(plan, expected[index], fixtures[index]?.name);
}

it("selects before capping, then orders for output without replacing empty groups", async () => {
  const [capped, selected, dimensions, stocked, ties, empty, icu4x, systemIcu] = await incumbentGroups();
  assert(capped && selected && dimensions && stocked && ties && empty && icu4x && systemIcu);
  const ids = ({ facets }: Result) => facets.map(({ id }) => id);
  // Only a selected group is read apart. One of the ten chosen has no values and is not replaced.
  expect(capped.reads).toEqual([
    ["reference", "low"],
    ["field", "cross"],
  ]);
  expect(capped.facets).toHaveLength(9);
  expect(ids(capped).slice(0, 2)).toEqual(["medium", "third"]);
  expect(ids(capped)).not.toContain("high");
  expect(dimensions.reads).toEqual([
    ["dimension", "form"],
    ["dimension", "grade"],
  ]);
  expect(ids(dimensions)).toHaveLength(4);
  expect(stocked.reads).toEqual([["dimension", "form"]]);
  expect(capped.facets.find(({ id, kind }) => id === "cross" && kind === "field")?.values[0]?.selected).toBe(true);
  expect(capped.facets.find(({ id, kind }) => id === "cross" && kind === "reference")?.values[0]?.selected).toBe(false);
  expect(selected.reads).toHaveLength(12);
  expect(selected.reads.some(([, id]) => id === "another")).toBe(false);
  expect(ties.reads).toEqual([]);
  expect(ids(ties).slice(0, 2)).toEqual(["more-coverage", "more-distinct"]);
  const rankCase = fixtures[4];
  assert(rankCase);
  const localeRanks = ranks(rankCase);
  const byteRanks = ranks(rankCase, (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  expect(localeRanks["e\u0301"]).toBe(localeRanks["é"]);
  assert.notDeepEqual(localeRanks, byteRanks);
  expect(ids(ties).filter((id) => id === "é" || id === "e\u0301")).toEqual(["e\u0301", "é"]);
  expect(empty).toEqual({ reads: [], facets: [] });
  for (const [outcome, id] of [
    [icu4x, "node-first"],
    [systemIcu, "new-unicode-letter"],
  ] as const) {
    expect(outcome.facets).toHaveLength(10);
    expect(outcome.facets.at(-1)?.id).toBe(id);
  }
});

it("refuses cap, backfill, collation-tie and read-order regressions", async () => {
  const oracle = await incumbentGroups();
  compare(oracle, oracle);
  const [capped, selected, , , ties] = oracle;
  assert(capped && selected && ties);
  const reject = (index: number, result: Result) =>
    assert.throws(() =>
      compare(
        oracle.map((entry, i) => (i === index ? result : entry)),
        oracle,
      ),
    );
  reject(1, { ...selected, reads: selected.reads.slice(0, 10) });
  reject(0, { ...capped, reads: [...capped.reads, ["field", "plain-4"]] });
  reject(4, { ...ties, facets: [...ties.facets].sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))) });
  reject(0, { ...capped, facets: [...capped.facets].reverse() });

  const pairs = collationPairs();
  const exact = pairs.map(([left, right]) => Math.sign(left.localeCompare(right)));
  assertCollation(pairs, exact);
  assert.throws(() => assertCollation(pairs, exact.slice(1)), /one comparison sign per pair/);
  const byteSigns = pairs.map(([left, right]) => Math.sign(Buffer.compare(Buffer.from(left), Buffer.from(right))));
  assert.throws(() => assertCollation(pairs, byteSigns), /Collation mismatch/);
  for (const witness of [
    ["\u{20000}", "\u6c49"],
    ["\u{1e6c0}", "\u30e8"],
  ]) {
    const index = pairs.findIndex(([left, right]) => left === witness[0] && right === witness[1]);
    assert(index >= 0 && exact[index] === -1);
    const reversed = exact.map((sign, i) => (i === index ? 1 : sign));
    assert.throws(() => assertCollation(pairs, reversed), /Collation mismatch/);
  }
});

const binary = process.env.DISCOVERY_SEARCH_FACET_GROUP_PARITY_BINARY;
const comparator = process.env.DISCOVERY_SEARCH_COLLATION_PARITY_BINARY;

it.skipIf(!binary)("matches the incumbent read order and response with the same collation", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(fixtures.map((input) => ({ ...input, collation: ranks(input) }))),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  compare(JSON.parse(output) as Result[], await incumbentGroups());
});

// Define this additional proof only when requested, so the rank-only parity runner
// never reports a skipped native comparison as proof. For release evidence,
// run under the incumbent image's Node runtime, not a developer's default locale.
if (comparator !== undefined) {
  it("compares native signs without passing the oracle to the candidate", () => {
    assert(isAbsolute(comparator), "Use the absolute path to a native comparator fixture executable.");
    const pairs = collationPairs();
    const output = execFileSync(comparator, [], {
      input: JSON.stringify(pairs),
      encoding: "utf8",
      env: {},
      timeout: 5_000,
      maxBuffer: 512 * 1024,
    });
    assertCollation(pairs, JSON.parse(output) as unknown);
  });
}
