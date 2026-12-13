import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildSimpleSearchQuery, normalizeSimpleSearchText } from "../domain/normalization";
import { classifyProtectedSearchTokens } from "../domain/protected-search-tokens";
import {
  buildSpellingCorrectionQueries,
  createSearchCorrectionBudget,
  protectedSearchQuery,
  type SearchCorrectionTerms,
} from "../domain/spelling-correction";
import { lookupDiscoveryCorrectionTerms } from "./queries";

function term(...candidates: string[]): SearchCorrectionTerms {
  return { literal: false, prefix: false, candidates };
}

const prefix = { ...term(), prefix: true };
const literal = { ...term("pokeman"), literal: true, prefix: true };
type Fixture = {
  name: string;
  attempts: readonly string[];
  terms: Readonly<Record<string, SearchCorrectionTerms>>;
  expansions?: Readonly<Record<string, string>>;
  servedCodes?: readonly string[];
};

const fixtures: Fixture[] = [
  {
    name: "keeps synonym phrase and protected collector order",
    attempts: ["zard jungel 004/102 136a"],
    terms: { jungel: term("jungle") },
    expansions: { zard: "charizard bottle" },
  },
  {
    name: "only a final token can take a prefix",
    attempts: ["pika char"],
    terms: { pika: prefix, char: prefix },
  },
  {
    name: "protected collector values suppress prefix",
    attempts: ["004/102 char"],
    terms: { char: prefix },
  },
  {
    name: "memoizes a repeated token and shares lookup fuel between attempts",
    attempts: ["alpha bravo", "alpha charlie delta"],
    terms: { alpha: term("alphax"), bravo: term("bravox"), charlie: term("charliex"), delta: term("deltax") },
  },
  {
    name: "three rewrites refuse before the next token",
    attempts: ["alpha bravo charlie delta"],
    terms: { alpha: term("alphax"), bravo: term("bravox"), charlie: term("charliex"), delta: term("deltax") },
  },
  {
    name: "ambiguous nearest band refuses, stable minimum-distance ties survive",
    attempts: ["abcde", "abcdefgh"],
    terms: { abcde: term("abcdf", "abcdg", "abcdh", "abcdi"), abcdefgh: term("abczefgy", "abczefgx", "abczefgx") },
  },
  {
    name: "never rewrites a literal even if it is also a prefix",
    attempts: ["pokemon"],
    terms: { pokemon: literal },
  },
  {
    name: "only Latin words reach the lookup while CJK renders bigrams",
    attempts: ["リザード chraizard"],
    terms: { chraizard: term("charizard") },
  },
  {
    name: "served code and all-zero padding are protected",
    attempts: ["TSP 136a OP01-000"],
    terms: {},
    servedCodes: ["tsp"],
  },
  {
    name: "unserved code-shaped word can correct before a protected number",
    attempts: ["charzard 4/102"],
    terms: { charzard: term("charizard") },
  },
  {
    name: "empty lookup terms are cached without another read",
    attempts: ["absent absent", "absent"],
    terms: {},
  },
];

type Statement = { sql: string; bindings: readonly unknown[] };
function canonical({ sql, bindings }: Statement): Statement {
  return { sql: sql.replace(/\s+/g, " ").trim(), bindings };
}

async function incumbent(input: Fixture) {
  const vocabulary = { expansions: input.expansions ?? {} };
  const attempts = await Promise.all(
    input.attempts.map((text) =>
      classifyProtectedSearchTokens(
        text,
        async (candidates) => new Set((input.servedCodes ?? []).filter((code) => candidates.includes(code))),
      ),
    ),
  );
  const budget = createSearchCorrectionBudget();
  const lookups: Statement[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      assert(sql.includes("FROM discovery_search_item_identity_terms") && sql.includes("AS candidates"), input.name);
      const [key, wildcard] = bindings;
      assert(typeof key === "string");
      assert.equal(wildcard, key + "%", input.name);
      lookups.push(canonical({ sql, bindings }));
      const result = input.terms[key];
      return { rows: result ? ([result] as Row[]) : [] };
    },
  };
  const observed = [];
  for (const tokens of attempts) {
    observed.push({
      protectedQuery: protectedSearchQuery(tokens),
      queries: await buildSpellingCorrectionQueries(
        tokens,
        (key) => lookupDiscoveryCorrectionTerms(db, key),
        vocabulary,
        budget,
      ),
    });
  }
  const prepared = attempts.map((tokens) =>
    tokens.map(({ raw, protected: protectedToken }) => {
      const key = normalizeSimpleSearchText(raw).toLowerCase();
      return { key, protected: protectedToken, latinWord: /^\p{Script=Latin}{3,}$/u.test(key) };
    }),
  );
  const leaves = [
    ...prepared.flatMap((tokens) => tokens.map(({ key }) => key)),
    ...Object.values(vocabulary.expansions),
    ...Object.values(input.terms).flatMap(({ candidates }) => candidates),
  ];
  const rendered = Object.fromEntries(
    leaves.map((value) => [
      value,
      [normalizeSimpleSearchText(value), buildSimpleSearchQuery(value)].map((text) =>
        text.toLowerCase().split(" ").join(" <-> "),
      ),
    ]),
  );
  return {
    expected: { lookups, attempts: observed },
    prepared: { attempts: prepared, expansions: vocabulary.expansions, terms: input.terms, rendered },
  };
}

export async function incumbentSearchCorrection() {
  return Promise.all(fixtures.map(incumbent));
}

export async function compareSearchCorrection(binary: string) {
  assert(isAbsolute(binary), "Expected an absolute path to the locked Rust search correction comparator.");
  const incumbent = await incumbentSearchCorrection();
  const output: (typeof incumbent)[number]["expected"][] = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(incumbent.map(({ prepared }) => prepared)),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 2_000_000,
    }),
  );
  assert(Array.isArray(output));
  assert.equal(output.length, incumbent.length);
  for (let i = 0; i < incumbent.length; i++) {
    const { lookups, attempts } = output[i];
    assert(Array.isArray(lookups));
    assert.deepEqual({ lookups: lookups.map(canonical), attempts }, incumbent[i]?.expected, fixtures[i]?.name);
  }
  return incumbent.length;
}
