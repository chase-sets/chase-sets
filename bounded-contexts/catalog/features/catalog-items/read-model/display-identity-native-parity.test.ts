import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  catalogItemOwnDisplayIdentity,
  resolveCatalogItemDisplayIdentities,
  type DisplayIdentityItem,
} from "./display-identity";
import fixture from "./display-identity-native-parity.fixture.json" with { type: "json" };

// The native admin catalog item runner (./admin-catalog-item-runner) resolves
// the same fixture to the same identities, hashes included. When a deliberate
// change to the resolver alters an expected identity, change the runner with it.
function fixtureDb(): PgQueryable {
  const tables: readonly [string, readonly Record<string, unknown>[], string | null][] = [
    ["FROM catalog_fields", fixture.fields, "field_id"],
    ["FROM catalog_display_templates", fixture.templates, null],
    ["FROM event_store_events", fixture.references, "reference_record_id"],
    ["FROM catalog_item_aliases", fixture.itemAliases, "catalog_item_id"],
    ["FROM catalog_reference_record_aliases", fixture.referenceAliases, "reference_record_id"],
  ];
  return {
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      const table = tables.find(([from]) => sql.includes(from));
      if (!table) throw new Error(`Unexpected fixture query: ${sql}`);
      const [, rows, key] = table;
      const ids = [values[0]].flat();
      return { rows: rows.filter((row) => key === null || ids.includes(row[key])) as Row[], rowCount: null };
    },
  } as PgQueryable;
}

describe("the display identity fixture the native runner shares", () => {
  it("resolves every item to its expected identity and hash", async () => {
    const items = fixture.items as unknown as DisplayIdentityItem[];
    const resolved = await resolveCatalogItemDisplayIdentities(fixtureDb(), items);
    expect([...resolved.values()]).toEqual(fixture.expected);
  });

  it("resolves every item to its own words", () => {
    const items = fixture.items as unknown as DisplayIdentityItem[];
    expect(items.map((item) => catalogItemOwnDisplayIdentity(item).hash)).toEqual(fixture.ownHashes);
  });
});
