import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  buildSimpleSearchQuery,
  foldSearchDiacritics,
  normalizeSimpleSearchText,
  truncateDiscoverySearchQuery,
} from "../domain/normalization";
import { classifyProtectedSearchTokens, tokenizeSearchText } from "../domain/protected-search-tokens";
import { buildSearchSynonymQueries } from "../domain/search-synonyms";
import { lookupServedSearchSetCodes } from "./queries";

type Fixture = {
  name: string;
  search: string;
  served: string[];
  expansions: Record<string, string>;
  alias: string;
};

const newLetter = "\u{1e6c0}";
const fixture = (name: string, search: string, overrides: Partial<Omit<Fixture, "name" | "search">> = {}): Fixture => ({
  name,
  search,
  served: [],
  expansions: {},
  alias: search,
  ...overrides,
});
const cases = [
  fixture("CJK runs next to Latin text and isolated kana", "abcリザードxyz ガ"),
  fixture("Unicode 17 normalization and Latin-only mark removal", "me\u{1e83}\u{1aef} Café ガ"),
  fixture("a Unicode 17 letter can select a vocabulary expansion", newLetter, {
    expansions: { [newLetter]: "Charizard" },
  }),
  fixture("served codes, stable deduplication, non-Latin digits and decimal padding", "SV 004/102 SV 005A/102 XY ７", {
    served: ["sv"],
    expansions: { sv: "should not expand", xy: "Mega Series" },
  }),
  fixture("a digit marks the complete whitespace chunk, not just one safe token", "fish+1 road-map ⚡"),
  fixture("default Unicode casing is contextual even with marks", "ΟΣ ΟΣΑ ΟΣ\u0345 İ"),
  fixture(
    "truncate before scanning, without cutting a supplementary code point",
    "\uFEFF" + "𠮷".repeat(254) + "A end",
  ),
  fixture("punctuation is not identity text", "⚡ !"),
  fixture("compound protected and unprotected tokens keep their exact query syntax", "V 0-001/009 A 3A Á 2", {
    served: ["v", "a"],
    expansions: { a: "alternate", á: "never used" },
  }),
  fixture("tokens use ECMAScript whitespace and separators", "Café\uFEFF003a/05 カ-ド\u0085A"),
  fixture("a protected plain query follows the trimmed hybrid input", "  Mew 123\uFEFF"),
  fixture("an unprotected plain query keeps the ordinary lexical input", "  Mew\uFEFF"),
];

type Read = { sql: string; bindings: readonly unknown[] };

function canonical({ sql, bindings }: Read): Read {
  return { sql: sql.trim().replace(/\s+/g, " "), bindings };
}

async function incumbent(input: Fixture) {
  const value = truncateDiscoverySearchQuery(input.search);
  const receipt: { read: Read | null } = { read: null };
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      assert.equal(receipt.read, null);
      receipt.read = canonical({ sql, bindings });
      return { rows: input.served.map((set_code) => ({ set_code })) as Row[] };
    },
  };
  const classified = await classifyProtectedSearchTokens(value, (candidates) =>
    lookupServedSearchSetCodes(db, candidates),
  );
  const terms = await buildSearchSynonymQueries(
    classified.some(({ protected: literal }) => literal) ? value.trim() : value,
    async () => {
      throw new Error("synonyms should reuse the original classification");
    },
    { expansions: input.expansions },
    false,
    classified,
  );
  const tokens = classified.map(({ raw, protected: protectedToken }) => {
    const key = normalizeSimpleSearchText(raw).toLowerCase();
    return { key, protected: protectedToken, latinWord: /^\p{Script=Latin}{3,}$/u.test(key) };
  });
  const words = classified.map(({ raw, protected: protectedToken }) => ({
    raw,
    key: foldSearchDiacritics(raw).toLowerCase(),
    identifier: protectedToken && !/\p{N}/u.test(raw),
  }));
  return {
    read: receipt.read,
    prepared: { terms: { ...terms, hasIdentityText: Boolean(normalizeSimpleSearchText(value)) }, tokens, words },
    alias: tokenizeSearchText(input.alias).map(({ raw }) => foldSearchDiacritics(raw).toLowerCase()),
    corrections: [normalizeSimpleSearchText(input.alias), buildSimpleSearchQuery(input.alias)].map((text) =>
      text.toLowerCase().split(" ").join(" <-> "),
    ),
  };
}

it("records the incumbent Unicode, CJK and protected-token text contract", async () => {
  const outcomes = await Promise.all(cases.map(incumbent));
  const [cjk, marks, newAlias, codes, chunk, greek, bounded, empty] = outcomes;
  expect(cjk?.prepared.terms.simple).toBe("abcリザ ザー ードxyz ガ");
  expect(marks?.prepared.terms.english).toBe("mew\u{1aef} Cafe ガ");
  expect(marks?.prepared.terms.simple).toBe("mew Cafe ガ");
  expect(newAlias?.prepared.terms.english).toBe(`(${newLetter} | (Charizard))`);
  expect(codes?.read?.bindings).toEqual([["sv", "xy"]]);
  expect(codes?.read?.sql).toContain("item.set_code = candidate.set_code");
  expect(cjk?.read).toBeNull();
  expect(codes?.prepared.words.map(({ identifier }) => identifier)).toEqual([true, false, true, false, false, false]);
  expect(codes?.prepared.terms.english).toContain("(004/102 | (4/102))");
  expect(chunk?.prepared.tokens.map(({ key, protected: flag }) => [key, flag])).toEqual([
    ["fish", true],
    ["1", true],
    ["road", false],
    ["map", false],
  ]);
  expect(greek?.prepared.words[0]?.key).toBe("ος");
  expect(greek?.prepared.words[1]?.key).toBe("οσα");
  expect([...(bounded?.prepared.terms.english ?? "")].at(-1)).toBe("A");
  expect(empty?.prepared.terms.hasIdentityText).toBe(false);
  const [protectedPlain, ordinaryPlain] = outcomes.slice(-2);
  expect(protectedPlain?.prepared.terms.english).toBe("Mew 123");
  expect(ordinaryPlain?.prepared.terms.english).toBe("  Mew\uFEFF");
});

const binary = process.env.DISCOVERY_SEARCH_TEXT_PARITY_BINARY;
it.skipIf(!binary)("matches the incumbent raw text preparation in Rust", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust text example.");
  const output = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(cases),
      encoding: "utf8",
      env: {},
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    }),
  ) as unknown;
  assert(Array.isArray(output));
  const expected = await Promise.all(cases.map(incumbent));
  assert.equal(output.length, expected.length);
  expected.forEach((value, index) => {
    const { read, ...prepared } = output[index];
    assert.deepEqual({ ...prepared, read: read === null ? null : canonical(read) }, value, cases[index]?.name);
  });
});
