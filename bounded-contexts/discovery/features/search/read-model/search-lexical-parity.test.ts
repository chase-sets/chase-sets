import { expect, it } from "vitest";
import {
  compareCategoryCountStatements,
  compareLexicalStatements,
  incumbentCategoryCountStatements,
} from "./search-lexical-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY;

it.skipIf(!binary)("compiles the same complete lexical list and count statements as the incumbent", async () => {
  if (!binary) throw new Error("Expected the locked Rust lexical example.");
  expect(await compareLexicalStatements(binary)).toBe(20);
});

it("keeps the incumbent's category counts independent of category selection", async () => {
  expect(await incumbentCategoryCountStatements()).toHaveLength(6);
});

it.skipIf(!binary)("compiles the same category-count statements as the incumbent", async () => {
  if (!binary) throw new Error("Expected the locked Rust lexical example.");
  expect(await compareCategoryCountStatements(binary)).toBe(6);
});
