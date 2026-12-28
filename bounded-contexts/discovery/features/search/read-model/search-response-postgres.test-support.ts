import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  canonical,
  mountedSearchResponse,
  phaseOf,
  type Phase,
  type Trace,
} from "../api/search-response-parity.test-support";
import { cardVariantColumnSql } from "./card-variant";

type Row = Record<string, unknown>;
type RecordedRead = Trace & { rows: readonly Row[] };
type RetrievalPath = "lexical" | "structured" | "corrected";
type ReplayTransport = Readonly<{ textRank?: true; textMarketPrice?: true }>;
type Candidate = {
  trace: Trace[];
  observations: boolean[];
  response: unknown;
  error: string | null;
};

const facetColumns = { field: "value", reference: "reference_id", dimension: "option_id" } as const;

function exampleInput(
  rawQuery: string,
  trace: readonly RecordedRead[],
  path: RetrievalPath,
  transport: ReplayTransport,
) {
  const single = (phase: Phase) => {
    const reads = trace.filter((read) => read.phase === phase);
    assert(reads.length <= 1, `Fixture expected at most one ${phase} SELECT.`);
    return reads[0]?.rows ?? [];
  };
  // The fixture must name its path; a lexical or structured hit does not prove
  // the term lookup and the second read that correction requires.
  const lexicalPhases = ["count", "list", "market", "facet-summary", "facet-value", "categories", "set-code"];
  const readPhases =
    path === "structured"
      ? ["set-code", "point", "market"]
      : [...lexicalPhases, ...(path === "corrected" ? ["term"] : [])];
  assert(
    trace.every(({ phase }) => readPhases.includes(phase)),
    `Unexpected retrieval path in the ${path} response fixture.`,
  );
  const lists = trace.filter(({ phase }) => phase === "list");
  assert.equal(lists.length, path === "corrected" ? 2 : path === "lexical" ? 1 : 0);
  assert.equal(trace.filter(({ phase }) => phase === "point").length, path === "structured" ? 1 : 0);
  const points = single("point");
  if (path === "structured") assert(points.length > 0, "Expected at least one structured hit.");
  let correctionTerms;
  if (path === "corrected") {
    assert(!transport.textRank, "The rank transport fixture expects a single list read.");
    const [initial, corrected] = lists;
    const [lookup, extra] = trace.filter(({ phase }) => phase === "term");
    assert(initial && corrected && lookup && !extra);
    assert(trace.indexOf(initial) < trace.indexOf(lookup) && trace.indexOf(lookup) < trace.indexOf(corrected));
    assert(initial.rows.length === 0 && corrected.rows.length > 0, "Expected an empty first read and a corrected hit.");
    const [token] = lookup.statement.bindings;
    const [terms] = lookup.rows;
    assert(typeof token === "string" && token.length > 0 && lookup.rows.length === 1 && terms);
    const { literal, prefix, candidates } = terms;
    assert(
      literal === false &&
        prefix === false &&
        Array.isArray(candidates) &&
        candidates.length > 0 &&
        candidates.every((entry) => typeof entry === "string"),
      "Expected a typo with real candidates, not a literal or prefix hit.",
    );
    correctionTerms = { [token]: { literal, prefix, candidates } };
  }
  const summaries = single("facet-summary");
  const groups = trace
    .filter(({ phase }) => phase === "facet-value")
    .map(({ statement, rows }) => {
      const id = statement.bindings.at(-2);
      const kind = summaries.find((row) => row.id === id)?.kind;
      assert(kind === "field" || kind === "reference" || kind === "dimension");
      assert.equal(summaries.filter((summary) => summary.id === id).length, 1);
      return {
        kind,
        id,
        rows: rows.map((row) => ({ id: row[facetColumns[kind]], label: row.label, count: row.count })),
      };
    });
  const labels = [
    ...new Set([
      ...summaries.flatMap(({ id, label }) => {
        assert(typeof id === "string" && typeof label === "string");
        return [id, label];
      }),
      ...points.flatMap(({ category_slugs }) =>
        Array.isArray(category_slugs) ? category_slugs.filter((slug): slug is string => typeof slug === "string") : [],
      ),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  let rank = 0;
  const collation = Object.fromEntries(
    labels.map((label, i) => {
      const prior = labels[i - 1];
      if (prior !== undefined && prior.localeCompare(label) !== 0) rank++;
      return [label, rank];
    }),
  );
  const count = single("count")[0]?.count;
  assert(count === undefined || typeof count === "string");
  return {
    rawQuery,
    request: {},
    mode: "http",
    postgresTextRank: transport.textRank === true,
    postgresTextMarketPrice: transport.textMarketPrice === true,
    loadMarket: true,
    loadFacets: true,
    collation,
    rows: {
      list: path === "lexical" ? single("list") : [],
      ...(path === "corrected" ? { recoveryLists: lists.map(({ rows }) => rows), correctionTerms } : {}),
      point: points,
      count,
      market: single("market"),
      facetSummaries: summaries,
      facetValues: groups,
      categories: single("categories"),
      setCodes: single("set-code").map(({ set_code }) => set_code),
    },
  };
}

function postgresTextRankSql(incumbent: string) {
  const printing = canonical(cardVariantColumnSql("candidate.catalog_item_id"));
  const prefix = `SELECT *, ${printing} FROM ( SELECT *,`;
  const order =
    " ORDER BY search_exact_tier DESC, search_base_match DESC, search_rank DESC, title ASC, catalog_item_id ASC";
  assert(incumbent.startsWith(prefix));
  const tail = incumbent.lastIndexOf(order);
  assert(tail > prefix.length && /^ LIMIT \$\d+(?: OFFSET \$\d+)?$/.test(incumbent.slice(tail + order.length)));
  const list =
    "catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint_name, status, category_names, category_slugs, tags, image_urls, product_asset_sets, image_fallback, lowest_price_amount, lowest_price_currency_code, visible_quantity, updated_at, candidate.search_rank::text AS search_rank, search_base_match, search_title_identity, search_exact_tier";
  // Derive the only permitted delta from the mounted Hono statement, not
  // from candidate SQL. In particular the numeric keyset predicate stays exact.
  return (
    `SELECT ${list}, ${printing} FROM ( SELECT *,` +
    incumbent.slice(prefix.length, tail) +
    order.replace("search_rank DESC", "candidate.search_rank DESC") +
    incumbent.slice(tail + order.length)
  );
}

function postgresTextMarketSql(incumbent: string) {
  const decimal = "THEN MIN(price_amount::numeric) ELSE NULL END AS lowest_price_amount,";
  assert(incumbent.startsWith("WITH startable_listing AS ("));
  const start = incumbent.indexOf(decimal);
  assert(start > 0 && start === incumbent.lastIndexOf(decimal));
  return incumbent.replace(decimal, "THEN MIN(price_amount::numeric) ELSE NULL END::text AS lowest_price_amount,");
}

export function verifySearchReplay(
  oracle: readonly RecordedRead[],
  candidate: readonly Trace[],
  transport: ReplayTransport = {},
) {
  assert.equal(candidate.length, oracle.length);
  if (transport.textRank) assert.equal(oracle.filter(({ phase }) => phase === "list").length, 1);
  if (transport.textMarketPrice) assert.equal(oracle.filter(({ phase }) => phase === "market").length, 1);
  return candidate.map(({ phase, statement }, index) => {
    const read = oracle[index];
    assert(read);
    assert.equal(phase, read.phase);
    const sql = canonical(statement.sql);
    const original = canonical(read.statement.sql);
    const expected =
      phase === "list" && transport.textRank
        ? postgresTextRankSql(original)
        : phase === "market" && transport.textMarketPrice
          ? postgresTextMarketSql(original)
          : original;
    assert.equal(sql, expected);
    assert.deepEqual(statement.bindings, read.statement.bindings);
    assert(/^(?:SELECT |WITH (?:startable_listing AS |facet_values AS |catalog_options AS MATERIALIZED \())/.test(sql));
    assert(!/[;]|--|\/\*/.test(sql));
    // Only release statements when the entire trace has been checked.
    return { ...read, statement };
  });
}

function runCandidate(binary: string, input: ReturnType<typeof exampleInput>): Candidate {
  const output: unknown = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify([input]),
      encoding: "utf8",
      env: {},
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    }),
  );
  assert(Array.isArray(output) && output.length === 1);
  const [candidate] = output as Candidate[];
  assert(candidate);
  assert.equal(candidate.error, null);
  return candidate;
}

// This is a disposable parity harness, not a runtime executor. The caller
// holds the same repeatable-read, read-only transaction for both passes.
export async function compareDatabaseSearchResponse(
  binary: string,
  rawQuery: string,
  reader: PgQueryable,
  path: RetrievalPath = "lexical",
  transport: ReplayTransport = {},
) {
  const oracle: RecordedRead[] = [];
  const db: PgQueryable = {
    async query<R>(sql: string, bindings: readonly unknown[] = []) {
      const record = { phase: phaseOf(canonical(sql)), statement: { sql, bindings }, rows: [] as Row[] };
      oracle.push(record);
      const result = await reader.query<R>(sql, bindings);
      record.rows = result.rows as Row[];
      return result;
    },
  };
  const expected = await mountedSearchResponse(rawQuery, db);
  const input = exampleInput(rawQuery, oracle, path, transport);
  if (transport.textRank) {
    // Bootstrap planning with the incumbent rows in the requested transport.
    // This trace pass is not evidence of the candidate's decoded response.
    input.rows.list = input.rows.list.map((row) => {
      if (row.search_rank === null) return row;
      assert(typeof row.search_rank === "number" && Number.isFinite(row.search_rank));
      return { ...row, search_rank: String(row.search_rank) };
    });
  }
  const probe = runCandidate(binary, input);
  const checked = verifySearchReplay(oracle, probe.trace, transport);
  const replay: RecordedRead[] = [];
  for (const read of checked) {
    const { phase, rows, statement } = read;
    const result = await reader.query<Row>(statement.sql, statement.bindings);
    if (phase === "list" && transport.textRank) {
      assert(rows.length > 0);
      assert.deepEqual(
        result.rows.map((row) => {
          if (row.search_rank === null) return row;
          assert(typeof row.search_rank === "string" && row.search_rank.length > 0);
          const rank = Number(row.search_rank);
          assert(Number.isFinite(rank));
          return { ...row, search_rank: rank };
        }),
        rows,
      );
    } else {
      assert.deepEqual(result.rows, rows);
      if (phase === "market" && transport.textMarketPrice) {
        assert(result.rows.some((row) => typeof row.lowest_price_amount === "string"));
      }
    }
    replay.push({ ...read, rows: result.rows });
  }

  // Rebuild the cursor or corrected response from actual candidate rows,
  // not from the oracle values used to discover the first trace.
  const candidate =
    transport.textRank || transport.textMarketPrice || path === "corrected"
      ? runCandidate(binary, exampleInput(rawQuery, replay, path, transport))
      : probe;
  assert.deepEqual(candidate.trace, probe.trace);
  assert.deepEqual(candidate.response, expected.response);
  assert.deepEqual(candidate.observations, expected.observations);
  return { response: candidate.response, phases: checked.map(({ phase }) => phase) };
}

export async function compareDatabaseSearchPages(
  binary: string,
  rawQuery: string,
  reader: PgQueryable,
  expectedPages: readonly (readonly string[])[],
  transport: ReplayTransport = {},
) {
  const query = new URLSearchParams(rawQuery);
  assert(!query.has("cursor"));
  assert.equal(query.get("includeTotal"), "true");
  assert(expectedPages.length > 1 && expectedPages.every((page) => page.length > 0));
  const expectedTotal = expectedPages.reduce((sum, page) => sum + page.length, 0);
  const usedCursors = new Set<string>();

  for (const [index, expectedIds] of expectedPages.entries()) {
    const { response, phases } = await compareDatabaseSearchResponse(
      binary,
      query.toString(),
      reader,
      "lexical",
      transport,
    );
    assert(response && typeof response === "object");
    assert("items" in response && Array.isArray(response.items));
    assert("nextCursor" in response && "total" in response && "count" in response);
    assert.deepEqual(
      response.items.map((item: unknown) => {
        assert(item && typeof item === "object" && "catalog_item_id" in item);
        return item.catalog_item_id;
      }),
      expectedIds,
    );
    assert.equal(response.count, expectedIds.length);
    assert.equal(response.total, index === 0 ? expectedTotal : null);
    assert.equal(phases.includes("count"), index === 0);
    if (index > 0) {
      assert(!phases.some((phase) => phase === "facet-summary" || phase === "facet-value" || phase === "categories"));
      assert(!("cursorRestarted" in response));
    }

    const cursor = response.nextCursor;
    if (index === expectedPages.length - 1) {
      assert.equal(cursor, null);
    } else {
      assert(typeof cursor === "string" && cursor !== "" && !usedCursors.has(cursor));
      usedCursors.add(cursor);
      query.set("cursor", cursor);
    }
  }
  return [...usedCursors];
}
