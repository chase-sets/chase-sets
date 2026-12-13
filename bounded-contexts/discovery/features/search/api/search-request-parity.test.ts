import { expect, it } from "vitest";
import {
  compareSearchReadInputs,
  compareSearchRequestDecoders,
  incumbentSearchReadInputs,
} from "./search-request-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_REQUEST_PARITY_BINARY;

it.skipIf(!binary)("gives the Rust decoder the same inputs as both mounted Discovery search routes", async () => {
  if (!binary) throw new Error("Expected the locked Rust request parity example.");
  expect(await compareSearchRequestDecoders(binary)).toBe(38);
});

it("keeps the incumbent route's continuation and restart contract", async () => {
  expect(await incumbentSearchReadInputs()).toHaveLength(10);
});

const readBinary = process.env.DISCOVERY_SEARCH_READ_INPUT_PARITY_BINARY;

it.skipIf(!readBinary)("hands off the same effective retrieval inputs as the incumbent", async () => {
  if (!readBinary) throw new Error("Expected the locked Rust request-to-read parity example.");
  expect(await compareSearchReadInputs(readBinary)).toBe(10);
});
