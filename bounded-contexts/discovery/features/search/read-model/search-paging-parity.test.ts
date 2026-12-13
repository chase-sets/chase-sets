import { expect, it } from "vitest";
import { compareSearchPaging } from "./search-paging-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_PAGING_PARITY_BINARY;

it.skipIf(!binary)("plans the same lexical pages and cursors as the incumbent", async () => {
  if (!binary) throw new Error("Expected the locked Rust paging example.");
  expect(await compareSearchPaging(binary)).toBe(31);
});
