import { expect, it } from "vitest";
import { compareLexicalPages, incumbentLexicalPages } from "./search-lexical-page-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_LEXICAL_PAGE_PARITY_BINARY;

it("keeps first-page category rows out of suppressed facets and continuation pages", async () => {
  expect(await incumbentLexicalPages()).toHaveLength(6);
});

it.skipIf(!binary)("assembles the same visible lexical search page as the incumbent", async () => {
  if (!binary) throw new Error("Expected the locked Rust lexical page example.");
  expect(await compareLexicalPages(binary)).toBe(6);
});
