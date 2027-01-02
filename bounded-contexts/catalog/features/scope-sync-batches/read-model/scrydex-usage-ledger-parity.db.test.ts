import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "../../source-observations/api/provider-adapters/provider-adapter";
import { catalogCountHistorySchemaSql } from "./count-schema";
import { countAccountSlot, createCountStore } from "./count-store";
import {
  assertUsageLedgerParityDatabase,
  runUsageLedgerParity,
  type UsageLedgerRequest,
  usageLedgerCommand,
  usageLedgerFailureConstraint,
  usageLedgerFixtureDatabase,
  usageLedgerParityConfig,
  usageLedgerSql,
} from "./scrydex-usage-ledger-parity.test-support";

const config = usageLedgerParityConfig(
  process.env.CATALOG_SCRYDEX_USAGE_LEDGER_PARITY_PG_URL,
  process.env.CATALOG_SCRYDEX_USAGE_LEDGER_PARITY_PG_TOKEN,
  process.env.CATALOG_SCRYDEX_USAGE_LEDGER_PARITY_BINARY,
);
const revision = "synthetic-usage-ledger-parity";
const slot = countAccountSlot("staging", revision);
const recordedAt = "2026-12-10T19:00:00.000Z";
const eventId = (step: number) => `26a84eba-b659-41ac-8da8-${String(step).padStart(12, "0")}`;
const binding = { slot, eventId: eventId(1), recordedAt };

describe("Scrydex usage-ledger parity fence", () => {
  const lock = { kind: "lock", sql: usageLedgerSql.lock, params: [`catalog-count:${slot}`] };
  const append = {
    kind: "append",
    sql: usageLedgerSql.append,
    params: [
      binding.eventId,
      slot,
      "usage",
      null,
      null,
      null,
      null,
      null,
      JSON.stringify({
        totalCredits: 100,
        remainingCredits: 80,
        usedCredits: null,
        observedAt: recordedAt,
        attemptState: "checked",
        attemptedAt: recordedAt,
      }),
      recordedAt,
    ],
  };
  const authority = { kind: "read-authority", sql: usageLedgerSql["read-authority"], params: [slot] };
  const history = { kind: "read-history", sql: usageLedgerSql["read-history"], params: [slot, "0"] };
  const summary = JSON.stringify({
    period: null,
    resetsAt: null,
    allowance: 100,
    remaining: 80,
    consumed: 20,
    overage: 0,
    checkedAt: null,
    failedAt: recordedAt,
  });
  const write = {
    kind: "write-authority",
    sql: usageLedgerSql["write-authority"],
    params: [slot, summary, "1", recordedAt],
  };

  it("admits only the exact statements in order and typed terminal frames", () => {
    expect(usageLedgerCommand(lock, "start", binding)).toEqual({ kind: "lock", params: lock.params });
    expect(usageLedgerCommand(append, "locked", binding)).toEqual({ kind: "append", params: append.params });
    expect(usageLedgerCommand(authority, "appended", binding)).toEqual({
      kind: "read-authority",
      params: authority.params,
    });
    expect(usageLedgerCommand(history, "authority-read", binding)).toEqual({
      kind: "read-history",
      params: history.params,
    });
    expect(usageLedgerCommand(write, "history-read", binding)).toEqual({
      kind: "write-authority",
      params: write.params,
    });
    expect(usageLedgerCommand({ kind: "commit" }, "written", binding)).toEqual({ kind: "commit" });
    expect(usageLedgerCommand({ kind: "rollback" }, "failed", binding)).toEqual({ kind: "rollback" });
    expect(() => usageLedgerCommand({ kind: "commit" }, "appended", binding)).toThrow();
    expect(() => usageLedgerCommand({ kind: "commit" }, "failed", binding)).toThrow();
    expect(() => usageLedgerCommand({ kind: "result", outcome: "storage" }, "failed", binding)).toThrow();
  });

  it("refuses altered SQL, foreign or malformed parameters and a write out of order", () => {
    expect(() => usageLedgerCommand({ ...lock, sql: lock.sql + "; SELECT 1" }, "start", binding)).toThrow();
    expect(() => usageLedgerCommand({ ...lock, params: [slot] }, "start", binding)).toThrow();
    expect(() => usageLedgerCommand({ ...authority, params: ["foreign-slot"] }, "appended", binding)).toThrow();
    expect(() => usageLedgerCommand({ ...authority, kind: "read" }, "appended", binding)).toThrow();
    for (const through of ["-1", "01", "1.5", 1, null]) {
      expect(() => usageLedgerCommand({ ...history, params: [slot, through] }, "authority-read", binding)).toThrow();
    }
    for (const [index, value] of [
      [0, eventId(2)],
      [1, "foreign-slot"],
      [2, "debit"],
      [3, "foreign-quote"],
      [8, "[]"],
      [8, "{}"],
      [8, JSON.stringify({ totalCredits: 100, remainingCredits: 80, observedAt: null, attemptState: "checked" })],
      [9, "2025-12-10T19:00:00.000Z"],
    ] as const) {
      const params = append.params.slice();
      params[index] = value;
      expect(() => usageLedgerCommand({ ...append, params }, "locked", binding)).toThrow();
    }
    for (const [index, value] of [
      [0, "foreign-slot"],
      [1, "{}"],
      [2, "0"],
      [3, "2025-12-10T19:00:00.000Z"],
    ] as const) {
      const params = write.params.slice();
      params[index] = value;
      expect(() => usageLedgerCommand({ ...write, params }, "history-read", binding)).toThrow();
    }
    expect(() => usageLedgerCommand(append, "start", binding)).toThrow();
    expect(() => usageLedgerCommand(authority, "locked", binding)).toThrow();
    expect(() => usageLedgerCommand(write, "authority-read", binding)).toThrow();
  });

  it("skips only an absent opt-in and refuses partial or non-disposable inputs", () => {
    const url = `postgresql://${usageLedgerFixtureDatabase}:synthetic@127.0.0.1:15432/${usageLedgerFixtureDatabase}`;
    const token = "a".repeat(64);
    const binary = process.platform === "win32" ? "C:/fixture/scrydex_usage_ledger_parity.exe" : "/fixture/parity";
    expect(usageLedgerParityConfig()).toBeUndefined();
    expect(usageLedgerParityConfig(url, token, binary)).toEqual({ url, token, binary });
    expect(() => usageLedgerParityConfig(undefined, token, binary)).toThrow();
    expect(() => usageLedgerParityConfig(url, undefined, binary)).toThrow();
    expect(() => usageLedgerParityConfig(url, token)).toThrow();
    expect(() => usageLedgerParityConfig(url, "a".repeat(63), binary)).toThrow();
    expect(() => usageLedgerParityConfig(url.replace("127.0.0.1", "localhost"), token, binary)).toThrow();
    expect(() => usageLedgerParityConfig(url.replace(":15432", ":5432"), token, binary)).toThrow();
    expect(() => usageLedgerParityConfig(url + "?host=other", token, binary)).toThrow();
    expect(() => usageLedgerParityConfig(url + "_other", token, binary)).toThrow();
    expect(() => usageLedgerParityConfig(url, token, "//other/parity")).toThrow();
    expect(() => usageLedgerParityConfig(url, token, "parity")).toThrow();
  });
});

const checked = {
  providerKey: "scrydex",
  creditUnit: "credits",
  creditState: "available",
  totalCredits: 100,
  remainingCredits: 80,
  usedCredits: 20,
  billingPeriod: {
    startsAt: "2026-12-01T00:00:00.000Z",
    endsAt: "2027-01-01T00:00:00.000Z",
    overageCreditsConsumed: 3,
  },
  observedAt: "2026-12-10T18:57:00.000Z",
  attemptedAt: "2026-12-10T18:57:00.000Z",
  attemptState: "checked",
  providerUpdatedAt: null,
  lagCategory: "documented-window",
  diagnosticCode: null,
  diagnostic: null,
  freshWithinSeconds: 900,
  unavailableAfterSeconds: 1800,
} as const satisfies ProviderUsageSnapshot;
const checkedAgain = {
  ...checked,
  remainingCredits: 75,
  usedCredits: 25,
  observedAt: "2026-12-10T18:58:00.000Z",
  attemptedAt: "2026-12-10T18:58:00.000Z",
} as const;
const unavailable = {
  ...checkedAgain,
  attemptState: "unavailable",
  attemptedAt: "2026-12-10T18:59:00.000Z",
  diagnosticCode: "synthetic-unavailable",
  diagnostic: "Synthetic diagnostic is not a ledger field.",
} as const;
const notConfigured = {
  ...checked,
  attemptState: "not-configured",
  creditState: "unknown",
  observedAt: null,
  attemptedAt: null,
  totalCredits: null,
  remainingCredits: null,
  usedCredits: null,
  billingPeriod: null,
  lagCategory: "unobserved",
} as const;
const invalidObservedAt = { ...checked, observedAt: "not-an-instant" } as const;
const ledgerPayload = ({
  remainingCredits,
  totalCredits,
  usedCredits,
  observedAt,
  attemptState,
  billingPeriod,
  attemptedAt,
}: ProviderUsageSnapshot) => ({
  remainingCredits,
  totalCredits,
  usedCredits: usedCredits ?? null,
  observedAt,
  attemptState,
  billingPeriod,
  // A read that was never sent is dated when it is retained.
  attemptedAt: attemptedAt ?? recordedAt,
});
// Every read is retained, a repeat included: a repeated read is new evidence of its own.
const cases = [
  { snapshot: checked, payload: ledgerPayload(checked) },
  { snapshot: checked, payload: ledgerPayload(checked) },
  { snapshot: checkedAgain, payload: ledgerPayload(checkedAgain) },
  { snapshot: unavailable, payload: ledgerPayload(unavailable) },
  { snapshot: notConfigured, payload: ledgerPayload(notConfigured) },
  {
    snapshot: invalidObservedAt,
    payload: {
      remainingCredits: null,
      totalCredits: null,
      observedAt: null,
      attemptState: "unavailable",
      attemptedAt: checked.attemptedAt,
    },
  },
  // A missing summary is refolded from the whole history.
  { snapshot: checkedAgain, payload: ledgerPayload(checkedAgain), dropSummary: true },
] as const;
const written = ["lock", "append", "read-authority", "read-history", "write-authority", "commit"];

describe.skipIf(config === undefined)("Scrydex usage-ledger same-target parity", () => {
  it("retains the same usage rows, rolls back a rejected append, and refuses outside staging and production", async () => {
    if (!config) throw new Error("Missing disposable Scrydex usage-ledger parity opt-in.");
    const pools = createMultiContextTestPools({ fixture: config.url });
    const pool = pools.fixture;
    try {
      const keeper = await pool.connect();
      let ownsHistory = false;
      try {
        await assertUsageLedgerParityDatabase(keeper, config.token);
        const lease = await keeper.query("SELECT pg_try_advisory_lock(94, 441819) AS held");
        expect(lease.rows).toEqual([{ held: true }]);
        await assertUsageLedgerParityDatabase(keeper, config.token);
        ownsHistory = true;
        await keeper.query(catalogCountHistorySchemaSql);

        const history = async () => {
          const { rows } = await keeper.query(
            `SELECT event_kind, account_slot, quote_id, query_key, debit_id, scope_record_id,
                    count_kind, payload, recorded_at = $1::timestamptz AS stamped
               FROM catalog_scope_sync_count_history ORDER BY position`,
            [recordedAt],
          );
          return rows;
        };
        const summaries = async () => {
          const { rows } = await keeper.query<Record<string, unknown>>(
            `SELECT account_slot, payload, folded_through::text AS folded_through, updated_at = $1::timestamptz AS stamped
               FROM catalog_scope_sync_count_usage_authority ORDER BY account_slot`,
            [recordedAt],
          );
          return rows;
        };
        const row = (payload: unknown, accountSlot = slot) => ({
          event_kind: "usage",
          account_slot: accountSlot,
          quote_id: null,
          query_key: null,
          debit_id: null,
          scope_record_id: null,
          count_kind: null,
          payload,
          stamped: true,
        });
        const run = (
          snapshot: ProviderUsageSnapshot,
          step: number,
          environment: UsageLedgerRequest["environment"] = "staging",
          failAppend = false,
        ) =>
          runUsageLedgerParity(
            pool,
            config.binary,
            { environment, revision, eventId: eventId(step), nowMs: Date.parse(recordedAt), snapshot },
            failAppend,
          );
        const incumbent = createCountStore(pool, slot, () => recordedAt);
        const expected: unknown[][] = [];
        const expectedSummaries: Record<string, unknown>[][] = [];
        for (const [index, { snapshot, payload, ...options }] of cases.entries()) {
          if ("dropSummary" in options) await keeper.query("TRUNCATE catalog_scope_sync_count_usage_authority");
          // Both writers take this same redacted object, not two cache implementations.
          await incumbent.retainUsage(snapshot);
          const rows = await history();
          expect(rows).toHaveLength(index + 1);
          expect(rows.at(-1)).toEqual(row(payload));
          expected.push(rows);
          const summary = await summaries();
          expect(summary).toMatchObject([{ account_slot: slot, folded_through: String(index + 1), stamped: true }]);
          expectedSummaries.push(summary);
        }
        // The invalid read after the checks closed the authority; the refold kept it closed.
        expect(expectedSummaries.at(-2)).toEqual(
          expectedSummaries.at(-1)!.map((summary) => ({ ...summary, folded_through: "6" })),
        );
        expect(expectedSummaries.at(-1)).toMatchObject([
          {
            payload: {
              allowance: 100,
              remaining: 75,
              consumed: 25,
              overage: 3,
              checkedAt: checkedAgain.observedAt,
              // The latest failure: the not-configured read, dated when it was retained.
              failedAt: recordedAt,
            },
          },
        ]);
        await keeper.query(
          "TRUNCATE catalog_scope_sync_count_history, catalog_scope_sync_count_usage_authority RESTART IDENTITY",
        );
        for (const [index, { snapshot, ...options }] of cases.entries()) {
          if ("dropSummary" in options) await keeper.query("TRUNCATE catalog_scope_sync_count_usage_authority");
          expect(await run(snapshot, index + 1)).toEqual({ outcome: "retained", frames: written });
          expect(await history()).toEqual(expected[index]);
          expect(await summaries()).toEqual(expectedSummaries[index]);
        }
        const staged = await history();
        const stagedSummaries = await summaries();
        await keeper.query(
          `ALTER TABLE catalog_scope_sync_count_history ADD CONSTRAINT ${usageLedgerFailureConstraint} CHECK (event_id <> '${eventId(100)}')`,
        );
        expect(await run(checked, 100, "staging", true)).toEqual({
          outcome: "storage",
          frames: ["lock", "append", "rollback"],
        });
        expect(await history()).toEqual(staged);
        expect(await summaries()).toEqual(stagedSummaries);

        // Production keeps a check as staging does, in a slot of its own.
        const productionSlot = countAccountSlot("production", revision);
        expect(await run(checked, 101, "production")).toEqual({ outcome: "retained", frames: written });
        const kept = row(ledgerPayload(checked), productionSlot);
        expect(await history()).toEqual([...staged, kept]);
        const native = (await summaries()).filter((summary) => summary.account_slot === productionSlot);
        expect(native).toHaveLength(1);
        expect((await summaries()).filter((summary) => summary.account_slot !== productionSlot)).toEqual(
          stagedSummaries,
        );
        await keeper.query("DELETE FROM catalog_scope_sync_count_usage_authority WHERE account_slot = $1", [
          productionSlot,
        ]);
        await createCountStore(pool, productionSlot, () => recordedAt).retainUsage(checked);
        expect(await history()).toEqual([...staged, kept, kept]);
        const both = (await summaries()).filter((summary) => summary.account_slot === productionSlot);
        expect(both.map(({ payload }) => payload)).toEqual(native.map(({ payload }) => payload));

        // Elsewhere native opens no session and emits no transaction frames; the incumbent keeps usage there too.
        const before = await summaries();
        expect(await run(checked, 102, "preview")).toEqual({ outcome: "refused", frames: [] });
        expect(await history()).toEqual([...staged, kept, kept]);
        expect(await summaries()).toEqual(before);
      } finally {
        try {
          if (ownsHistory)
            await keeper.query(
              "DROP TABLE IF EXISTS public.catalog_scope_sync_count_history, public.catalog_scope_sync_count_usage_authority",
            );
        } finally {
          keeper.release(new Error("Disposable Scrydex usage-ledger fixture lease finished."));
        }
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }, 30_000);
});
