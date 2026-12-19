import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// PostgreSQL resolves a bare ORDER BY name to an output column first, so a
// census that selects global_position::text AS global_position and orders by
// the bare name walks events in text order ("10" before "9"). Every census
// decoder depends on global order to track activities and defer quarantined
// streams, so the cursor must name the table's bigint column.
const scripts = readdirSync(new URL(".", import.meta.url)).filter((name) => /-decode-census\.mjs$/u.test(name));

describe("stored-event decode census cursors", () => {
  it("order by the bigint global position, never its text alias", () => {
    const aliased = scripts.filter((name) =>
      readFileSync(new URL(name, import.meta.url), "utf8").includes("global_position::text AS global_position"),
    );
    expect(aliased.length).toBeGreaterThanOrEqual(7);
    for (const name of aliased) {
      const text = readFileSync(new URL(name, import.meta.url), "utf8");
      expect(text, name).not.toMatch(/ORDER BY\s+global_position\b/u);
      expect(text, name).toContain("ORDER BY event_store_events.global_position");
    }
  });
});
