import { describe, expect, it } from "vitest";
import { receiptContainsForbidden } from "./receipt-leak";

describe("what a receipt may not hold", () => {
  it.each([
    'synthetic-quote-"-marker',
    "synthetic-newline-\n-marker",
    "synthetic-slash-\\-marker",
    "synthetic-ünicode-marker",
  ])("detects the JSON-escaped forbidden marker %j", (marker) => {
    const serialized = JSON.stringify({ synthetic: { label: marker } });
    expect(receiptContainsForbidden(serialized, [marker])).toBe(true);
    expect(receiptContainsForbidden(serialized, ["another-marker"])).toBe(false);
  });

  // A credential-shaped key leaks even when its value and every other text is innocuous.
  it.each(["sessionCookie", "x_password", "rawPayload", "\\u0074oken"])(
    "flags a credential-shaped key %j even with an innocuous value",
    (key) => {
      expect(receiptContainsForbidden(`{"synthetic":{"${key}":"synthetic-value"}}`, [])).toBe(true);
      expect(receiptContainsForbidden('{"synthetic":{"label":"synthetic-value"}}', [])).toBe(false);
    },
  );

  it("refuses what cannot be read as JSON", () => {
    expect(receiptContainsForbidden("{", [])).toBe(true);
  });
});
