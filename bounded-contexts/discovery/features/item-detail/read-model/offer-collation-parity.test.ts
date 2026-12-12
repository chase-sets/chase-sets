import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const fixture = JSON.parse(
  readFileSync(new URL("../api/seller-overlay-backend/offer-collation-fixture.json", import.meta.url), "utf8"),
) as { locale: string; groups: string[][][] };

it("agrees with the incumbent collation's order and equality groups", () => {
  const candidateLocale = new Intl.Collator(fixture.locale);
  expect(candidateLocale.resolvedOptions().locale).toBe(fixture.locale);
  for (const table of fixture.groups) {
    const entries = table.flatMap((set, rank) => set.map((text) => ({ rank, text })));
    for (const left of entries) {
      for (const right of entries) {
        expect(Math.sign(candidateLocale.compare(left.text, right.text))).toBe(Math.sign(left.rank - right.rank));
      }
    }
  }
});
