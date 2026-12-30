import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const kept = new URL("../api/listing-command-runner/src/currencies.json", import.meta.url);

describe("the currencies the native listing commands know", () => {
  it("are the ones this release of Node.js knows", () => {
    expect(JSON.parse(readFileSync(kept, "utf8"))).toEqual(Intl.supportedValuesOf("currency"));
  });
});
