import { expect, it } from "vitest";
import { compareStructuredLookups } from "./structured-lookup-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_STRUCTURED_LOOKUP_PARITY_BINARY;

it.skipIf(!binary)(
  "plans Discovery's incumbent natural-key lookup, or leaves lexical retrieval in charge",
  async () => {
    if (!binary) throw new Error("Expected the locked Rust point-lookup example.");
    expect(await compareStructuredLookups(binary)).toBe(19);
  },
);
