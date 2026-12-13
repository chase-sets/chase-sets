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
  const read = { kind: "read", sql: usageLedgerSql.read, params: [slot] };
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
      JSON.stringify({ totalCredits: 100, remainingCredits: 80, observedAt: recordedAt, attemptState: "checked" }),
      recordedAt,
    ],
  };

  it("admits only the three exact statements in order and typed terminal frames", () => {
    expect(usageLedgerCommand(lock, "start", binding)).toEqual({ kind: "lock", params: lock.params });
    expect(usageLedgerCommand(read, "locked", binding)).toEqual({ kind: "read", params: read.params });
    expect(usageLedgerCommand(append, "read", binding)).toEqual({ kind: "append", params: append.params });
    expect(usageLedgerCommand({ kind: "commit" }, "appended", binding)).toEqual({ kind: "commit" });
    expect(usageLedgerCommand({ kind: "rollback" }, "failed", binding)).toEqual({ kind: "rollback" });
    expect(() => usageLedgerCommand({ kind: "commit" }, "failed", binding)).toThrow();
    expect(() => usageLedgerCommand({ kind: "result", outcome: "storage" }, "failed", binding)).toThrow();
  });

  it("refuses altered SQL, foreign or malformed parameters and a write before the lock/read", () => {
    expect(() => usageLedgerCommand({ ...lock, sql: lock.sql + "; SELECT 1" }, "start", binding)).toThrow();
    expect(() => usageLedgerCommand({ ...lock, params: [slot] }, "start", binding)).toThrow();
    expect(() => usageLedgerCommand({ ...read, params: ["foreign-slot"] }, "locked", binding)).toThrow();
    for (const [index, value] of [
      [0, eventId(2)],
      [1, "foreign-slot"],
      [2, "debit"],
      [3, "foreign-quote"],
      [8, "[]"],
      [8, "{}"],
      [9, "2025-12-10T19:00:00.000Z"],
    ] as const) {
      const params = append.params.slice();
      params[index] = value;
      expect(() => usageLedgerCommand({ ...append, params }, "read", binding)).toThrow();
    }
    expect(() => usageLedgerCommand(append, "start", binding)).toThrow();
    expect(() => usageLedgerCommand(append, "locked", binding)).toThrow();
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
  observedAt,
  attemptState,
  billingPeriod,
}: ProviderUsageSnapshot) => ({
  remainingCredits,
  totalCredits,
  observedAt,
  attemptState,
  billingPeriod,
});
const cases = [
  { snapshot: checked, count: 1, payload: ledgerPayload(checked) },
  { snapshot: checked, count: 1, payload: ledgerPayload(checked) },
  { snapshot: checkedAgain, count: 2, payload: ledgerPayload(checkedAgain) },
  { snapshot: unavailable, count: 3, payload: ledgerPayload(unavailable) },
  { snapshot: notConfigured, count: 4, payload: ledgerPayload(notConfigured) },
  {
    snapshot: invalidObservedAt,
    count: 5,
    payload: { remainingCredits: null, totalCredits: null, observedAt: null, attemptState: "unavailable" },
  },
] as const;

describe.skipIf(config === undefined)("Scrydex usage-ledger same-target parity", () => {
  it("retains the same usage rows, rolls back a rejected append, and pins the production difference", async () => {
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
        await keeper.query(catalogCountHistorySchemaSql);
        ownsHistory = true;

        const history = async () => {
          const { rows } = await keeper.query(
            `SELECT event_kind, account_slot, quote_id, query_key, debit_id, scope_record_id,
                    count_kind, payload, recorded_at = $1::timestamptz AS stamped
               FROM catalog_scope_sync_count_history ORDER BY position`,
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
        for (const { snapshot, count, payload } of cases) {
          // Both writers take this same redacted object, not two cache implementations.
          await incumbent.retainUsage(snapshot);
          const rows = await history();
          expect(rows).toHaveLength(count);
          expect(rows.at(-1)).toEqual(row(payload));
          expected.push(rows);
        }
        await keeper.query("TRUNCATE catalog_scope_sync_count_history RESTART IDENTITY");
        for (const [index, { snapshot, count }] of cases.entries()) {
          expect(await run(snapshot, index + 1)).toEqual({
            outcome: "retained",
            frames:
              count === expected[index - 1]?.length ? ["lock", "read", "commit"] : ["lock", "read", "append", "commit"],
          });
          expect(await history()).toEqual(expected[index]);
        }
        const staged = await history();
        await keeper.query(
          `ALTER TABLE catalog_scope_sync_count_history ADD CONSTRAINT ${usageLedgerFailureConstraint} CHECK (event_id <> '${eventId(100)}')`,
        );
        expect(await run(checked, 100, "staging", true)).toEqual({
          outcome: "storage",
          frames: ["lock", "read", "append", "rollback"],
        });
        expect(await history()).toEqual(staged);

        // Known non-parity: native opens no session and emits no transaction frames in production;
        // the incumbent still retains usage there. These labels are only synthetic slots.
        expect(await run(checked, 101, "production")).toEqual({ outcome: "refused", frames: [] });
        expect(await history()).toEqual(staged);
        const productionSlot = countAccountSlot("production", revision);
        await createCountStore(pool, productionSlot, () => recordedAt).retainUsage(checked);
        expect(await history()).toEqual([...staged, row(ledgerPayload(checked), productionSlot)]);
      } finally {
        try {
          if (ownsHistory) await keeper.query("DROP TABLE public.catalog_scope_sync_count_history");
        } finally {
          keeper.release(new Error("Disposable Scrydex usage-ledger fixture lease finished."));
        }
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }, 30_000);
});
