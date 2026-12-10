import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";

import { installStagingDiscoverySuggestionViews } from "./suggestion-reader-owner-install";
import { discoverySuggestionReaderViewSql, discoverySuggestionReaderViewLockKey } from "./suggestion-reader-view";
import { discoverySuggestionVocabularyReaderViewSql } from "./suggestion-vocabulary-reader-view";

function fixture(deny?: (sql: string) => "false" | "error" | undefined) {
  const calls: { sql: string; parameters?: readonly unknown[] }[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, parameters?: readonly unknown[]) {
      calls.push({ sql, parameters });
      const refusal = deny?.(sql);
      if (refusal === "error") throw new Error("synthetic private connection detail");
      return { rows: [{ ok: refusal !== "false" } as Row] };
    },
  };
  return { db, calls };
}

describe("fresh staging Discovery reader view install", () => {
  it("locks before inspecting the target, uses the real view definitions and commits only after ACL verification", async () => {
    const { db, calls } = fixture();
    await installStagingDiscoverySuggestionViews(db);
    const sql = calls.map((call) => call.sql);
    const lockIndex = sql.findIndex((query) => query.includes("pg_advisory_xact_lock"));
    const viewIndex = sql.indexOf(discoverySuggestionReaderViewSql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
    expect(calls[lockIndex]?.parameters).toEqual([discoverySuggestionReaderViewLockKey]);
    expect(sql[lockIndex + 1]).toContain("to_regclass('public.discovery_suggestion_items') IS NULL");
    expect(sql[lockIndex + 1]).toContain("to_regclass('public.discovery_suggestion_vocabulary_candidates') IS NULL");
    expect(sql[viewIndex - 1]).toContain("has_any_column_privilege");
    expect(sql[viewIndex + 1]).toBe(discoverySuggestionVocabularyReaderViewSql);
    expect(sql[viewIndex + 2]).toBe(
      "GRANT SELECT ON public.discovery_suggestion_items, public.discovery_suggestion_vocabulary_candidates TO cs_staging_discovery_suggestion_reader",
    );
    expect(sql[viewIndex + 3]).toContain("aclexplode");
    expect(sql[viewIndex + 4]).toBe(sql[viewIndex - 1]);
    expect(sql[viewIndex + 5]).toBe("COMMIT");
  });

  it.each([
    ["current_database() = 'chase_sets_staging_discovery'", "owner-session-refused"],
    ["IS NULL", "existing-view-or-missing-source"],
    ["FROM pg_auth_members", "reader-boundary-refused"],
    ["aclexplode", "installed-acl-refused"],
  ])("rolls back when %s fails validation", async (contains, reason) => {
    const { db, calls } = fixture((sql) => (sql.includes(contains) ? "false" : undefined));
    await expect(installStagingDiscoverySuggestionViews(db)).rejects.toThrow(`discovery-reader-owner-${reason}`);
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(calls.some(({ sql }) => sql === "COMMIT")).toBe(false);
    expect(calls.some(({ sql }) => sql.startsWith("GRANT SELECT"))).toBe(reason === "installed-acl-refused");
  });

  it.each(["INSERT", "MAINTAIN"])("rolls back when the reader holds %s on a backing relation", async (grant) => {
    const { db, calls } = fixture((sql) => {
      const relationPrivileges = /has_table_privilege\(r\.oid, c\.oid, '([^']+)'\)/.exec(sql)?.[1]?.split(",");
      return relationPrivileges?.includes(grant) ? "false" : undefined;
    });
    await expect(installStagingDiscoverySuggestionViews(db)).rejects.toThrow(
      "discovery-reader-owner-reader-boundary-refused",
    );
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(calls.some(({ sql }) => sql.startsWith("GRANT SELECT"))).toBe(false);
  });

  it("rolls back both views when the second definition is refused, without surfacing raw database errors", async () => {
    const { db, calls } = fixture((sql) => (sql === discoverySuggestionVocabularyReaderViewSql ? "error" : undefined));
    await expect(installStagingDiscoverySuggestionViews(db)).rejects.toThrow(
      /^discovery-reader-owner-view-install-refused$/,
    );
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(calls.some(({ sql }) => sql.startsWith("GRANT SELECT"))).toBe(false);
  });

  it("classifies ambiguous commit and makes no further attempt", async () => {
    const { db, calls } = fixture((sql) => (sql === "COMMIT" ? "error" : undefined));
    await expect(installStagingDiscoverySuggestionViews(db)).rejects.toThrow(
      /^discovery-reader-owner-commit-unconfirmed$/,
    );
    expect(calls.at(-1)?.sql).toBe("COMMIT");
    expect(calls.filter(({ sql }) => sql.startsWith("BEGIN") || sql === "COMMIT").map(({ sql }) => sql)).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      "COMMIT",
    ]);
  });
});
