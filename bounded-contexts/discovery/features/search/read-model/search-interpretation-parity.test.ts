import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import { foldSearchDiacritics } from "../domain/normalization";
import { classifyProtectedSearchTokens, tokenizeSearchText } from "../domain/protected-search-tokens";
import { interpretSearchText, type SearchInterpretationSelection } from "../domain/search-interpretation";

const option = (
  dimensionId: string,
  optionId: string,
  code: string,
  label: string,
  numericValue: number | null = null,
) => ({ dimensionId, optionId, code, label, numericValue });

const vocabulary = {
  gradingCompanyDimensionId: "company",
  gradeDimensionId: "grade",
  options: [
    option("condition", "near", "NM", "Near Mint"),
    option("condition", "mint", "M", "Mint"),
    option("condition", "damaged", "DMG", "Damaged"),
    option("company", "psa", "PSA", "Professional Sports Authenticator"),
    option("company", "bgs", "BGS", "Beckett"),
    option("grade", "ten", "10", "Gem Mint 10", 10),
    option("grade", "equivalent", "TEN", "Ten", 10),
    option("grade", "pristine", "P10", "Pristine 10", null),
    option("grade", "nine-five", "95", "9.5", 9.5),
    option("condition", "shared", "SHARED", "Very Good"),
    option("company", "other-shared", "SHARED", "Very Good"),
    option("condition", "accent", "ACC", "Élite"),
    option("condition", "too-long", "L4", "One Two Three Four"),
  ],
};

function fixture(
  query: string,
  remainder: string | null,
  applied: readonly string[],
  explicit: SearchInterpretationSelection = {},
  served: readonly string[] = [],
) {
  return { query, explicit, served, remainder, applied };
}
const cases = [
  fixture("near mint pikachu", "pikachu", ["near"]),
  fixture("Pikachu PSA 10 Japanese", "Pikachu", ["psa", "ten", "equivalent", "ja"]),
  fixture("Pikachu PSA 9.5", "Pikachu", ["psa", "nine-five"]),
  fixture("Pikachu PSA Pristine 10", "Pikachu", ["psa", "pristine"]),
  fixture("Pikachu grade 10", "Pikachu", ["ten", "equivalent"]),
  fixture("Pikachu 10 PSA", "Pikachu 10", ["psa"]),
  fixture("Pikachu 10", null, []),
  fixture("Pikachu PSA 10", null, [], {}, ["psa"]),
  // A filter that names one of the grades with this number already says which one is meant.
  fixture("Pikachu PSA 10", "Pikachu", ["psa"], { dimensionFilters: [{ dimensionId: "grade", optionId: "ten" }] }),
  fixture("Pikachu PSA 10", "Pikachu", [], {
    dimensionFilters: [
      { dimensionId: "company", optionId: "psa" },
      { dimensionId: "grade", optionId: "ten" },
      { dimensionId: "grade", optionId: "equivalent" },
    ],
  }),
  fixture("Pikachu near mint", null, [], { dimensionFilters: [{ dimensionId: "condition", optionId: "damaged" }] }),
  fixture("Pikachu near mint NM", "Pikachu", ["near"]),
  fixture("Very Good Pikachu", null, []),
  fixture("Pikachu english japanese", "Pikachu japanese", ["en"]),
  fixture("Pikachu japanese English", "Pikachu japanese", [], { language: "en" }),
  fixture("Japanese", "", ["ja"]),
  fixture("Pikachu e\u0301lite", "Pikachu", ["accent"]),
  fixture("One Two Three Four Pikachu", null, []),
  fixture("Pikachu L4", "Pikachu", ["too-long"]),
  fixture("Professional: Sports Authenticator Pikachu", "Pikachu", ["psa"]),
  fixture("Pikachu PSA 10a", "Pikachu 10a", ["psa"]),
];

const key = (word: string) => foldSearchDiacritics(word).toLowerCase();

async function prepare(input: (typeof cases)[number]) {
  const tokens = await classifyProtectedSearchTokens(
    input.query,
    async (candidates) => new Set(candidates.filter((code) => input.served.includes(code))),
  );
  const incumbent = interpretSearchText(tokens, vocabulary, input.explicit);
  const normalizedVocabulary = {
    ...vocabulary,
    options: vocabulary.options.map((option) => ({
      ...option,
      aliases: [option.label, option.code].map((text) => tokenizeSearchText(text).map(({ raw }) => key(raw))),
    })),
  };
  return {
    incumbent,
    prepared: {
      ...input.explicit,
      vocabulary: normalizedVocabulary,
      words: tokens.map(({ raw, protected: isProtected }) => ({
        raw,
        key: key(raw),
        identifier: isProtected && !/\p{N}/u.test(raw),
      })),
    },
  };
}

async function incumbent() {
  return Promise.all(cases.map(prepare));
}

type Result = Awaited<ReturnType<typeof incumbent>>[number]["incumbent"];

function compare(candidate: readonly Result[], expected: readonly Result[]) {
  assert.equal(candidate.length, expected.length);
  for (const [index, result] of candidate.entries()) assert.deepEqual(result, expected[index], cases[index]?.query);
}

it("observes all incumbent word-to-filter cases and rejects scope mutations", async () => {
  const pairs = await incumbent();
  expect(pairs).toHaveLength(21);
  for (const [index, { incumbent: result }] of pairs.entries()) {
    const scenario = cases[index];
    assert(scenario);
    assert.equal(result?.remainingQuery ?? null, scenario.remainder, scenario.query);
    assert.deepEqual(
      result?.applied.map((filter) => ("optionId" in filter ? filter.optionId : filter.language)) ?? [],
      scenario.applied,
      scenario.query,
    );
  }
  const expected = pairs.map(({ incumbent }) => incumbent);
  compare(expected, expected);
  for (const [before, after] of [
    [1, 10],
    [7, 1],
    [16, 6],
    [9, 10],
  ] as const) {
    const replacement = expected[after];
    assert(replacement !== undefined);
    assert.throws(() =>
      compare(
        expected.map((value, index) => (index === before ? replacement : value)),
        expected,
      ),
    );
  }
});

const binary = process.env.DISCOVERY_SEARCH_INTERPRETATION_PARITY_BINARY;

it.skipIf(!binary)("matches incumbent phrase, explicit-filter and qualified-grade decisions in Rust", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust interpretation example.");
  const pairs = await incumbent();
  const output = execFileSync(binary, [], {
    input: JSON.stringify(pairs.map(({ prepared }) => prepared)),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  compare(
    JSON.parse(output) as Result[],
    pairs.map(({ incumbent }) => incumbent),
  );
});
