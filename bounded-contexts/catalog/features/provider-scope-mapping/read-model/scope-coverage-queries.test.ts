import { describe, expect, it, vi } from "vitest";
import {
  getScopeRecordSummary,
  listScopeObservationSyncStatuses,
  listUnmappedScopeInboxRows,
} from "./scope-coverage-queries";

describe("Scope coverage queries", () => {
  it("lists proposed mappings joined to their canonical scope record", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({
      rows: [
        {
          mapping_id: "map_1",
          scope_record_id: "ref_expansion_paldean_fates",
          review_status: "proposed",
          scope_name: "Paldean Fates",
        },
      ],
    }));

    const result = await listUnmappedScopeInboxRows({ query }, { limit: 50 });

    expect(result).toHaveLength(1);
    const sql = String(query.mock.calls[0]?.[0]);
    expect(sql).toContain("JOIN catalog_scope_records r ON r.scope_record_id = m.scope_record_id");
    expect(sql).toContain("WHERE m.review_status = 'proposed'");
    expect(query.mock.calls[0]?.[1]).toEqual([50]);
  });

  it("defaults the inbox limit when none is provided", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] }));
    await listUnmappedScopeInboxRows({ query });
    expect(query.mock.calls[0]?.[1]).toEqual([1000]);
  });

  it("filters the inbox by product domain before applying the limit", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] }));

    await listUnmappedScopeInboxRows({ query }, { productDomain: "pokemon", limit: 25 });

    expect(String(query.mock.calls[0]?.[0])).toContain("AND r.product_domain = $1");
    expect(query.mock.calls[0]?.[1]).toEqual(["pokemon", 25]);
  });

  it("looks up a scope record summary by id", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({
      rows: [{ scope_record_id: "ref_expansion_paldean_fates" }],
    }));
    const result = await getScopeRecordSummary({ query }, "ref_expansion_paldean_fates");
    expect(result).toEqual({ scope_record_id: "ref_expansion_paldean_fates" });
    expect(query.mock.calls[0]?.[1]).toEqual(["ref_expansion_paldean_fates"]);
  });

  it("returns null for a blank scope record id without querying", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] }));
    const result = await getScopeRecordSummary({ query }, "  ");
    expect(result).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("reads one scope's sync counts per provider in a single query", async () => {
    const query = vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({
      rows: [
        { provider_key: "mtgjson", total_observations: "12", promoted_observations: "3" },
        { provider_key: "scryfall", total_observations: "11", promoted_observations: "0" },
      ],
    }));

    const result = await listScopeObservationSyncStatuses({ query }, "ref_set_ltr");

    expect([...result]).toEqual([
      ["mtgjson", { totalObservations: 12, promotedObservations: 3 }],
      ["scryfall", { totalObservations: 11, promotedObservations: 0 }],
    ]);
    expect(query.mock.calls.map((call) => call[1])).toEqual([["ref_set_ltr"]]);
  });
});
