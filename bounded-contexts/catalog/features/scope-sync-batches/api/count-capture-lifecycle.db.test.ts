import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import { createCatalogServices } from "../../../support/authoring-support/services";
import { ProviderAdapterRegistry } from "../../source-observations/api/provider-adapters/registry";
import { createCatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/providers/provider-integration-profile-store";
import { createScrydexOnePieceProviderAdapter } from "../../source-observations/api/providers/scrydex/adapter";
import { CountCaptureStopped } from "../../source-observations/api/providers/count-capture-transport";
import { countCaptureUnitKeys } from "../domain/count-capture-plan";
import {
  createCountCaptureStore,
  readCountCaptureEffects,
  type CountCaptureRun,
} from "../read-model/count-capture-store";
import { countAccountSlot, createCountStore } from "../read-model/count-store";
import {
  captureActor,
  captureScope,
  captureSession,
  freshCaptureAuthority,
} from "../tests/count-capture-session-fixture";
import { captureAuthority } from "../tests/count-capture-session-fixture";
import { createCountCaptureDbFixture } from "../tests/count-capture-db-fixture";
import { countCaptureAuthoritySchema, validateCountLifecycleReceipt } from "../domain/count-lifecycle-receipt";
import {
  createCountCaptureLifecycle,
  countCaptureSessionOwner,
  observeDeployedScrydexUsage,
  readCountCaptureRoster,
  type CountCaptureLifecycle,
} from "./count-capture-lifecycle";

// DB Profile Tests owns this proof; missing Postgres is an error, not a skipped PASS.
const base = process.env.TEST_DATABASE_URL;
if (!base) throw new Error("TEST_DATABASE_URL is required for the count-capture lifecycle DB proof.");

const scopeRecordId = "scope-synthetic-op01";
const versionAt = "2026-10-13T07:00:00.000Z";
const sealInput = { dispatchId: captureAuthority().dispatchId, runnerRunId: "300", runnerRunAttempt: 1 };
const boundCollection = (collectedAt: string) => ({
  ...captureAuthority().collection,
  outcome: "bound" as const,
  collectedAt,
});
const usage = (remainingCredits: number | null, observedAt: string) => ({
  providerKey: "scrydex",
  creditUnit: "credit",
  creditState: "available" as const,
  remainingCredits,
  totalCredits: 100,
  usedCredits: 0,
  observedAt,
  attemptedAt: observedAt,
  attemptState: "checked" as const,
  billingPeriod: {
    startsAt: "2026-01-01T00:00:00.000Z",
    endsAt: "2027-01-01T00:00:00.000Z",
    overageCreditsConsumed: 0,
  },
  providerUpdatedAt: null,
  lagCategory: "unobserved" as const,
  diagnosticCode: null,
  diagnostic: null,
  freshWithinSeconds: 900,
  unavailableAfterSeconds: 900,
});

describe("closed count capture on PostgreSQL", () => {
  let pools: Readonly<Record<"catalog", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["catalog"], "count_capture_freeze_9586");
    await ensureMultiContextTestDatabases(base!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });
  it("replays period admission and retains one uncertain terminal after a killed send", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    await f.lifecycle.baseline(captureSession(), {
      scopeRecordId: captureScope,
      authority: captureAuthority(),
    });
    const admitted = await f.store.activeRun(countCaptureSessionOwner(captureSession(), "staging"));
    await f.lifecycle.initialNotice(captureSession());
    const binding = await f.store.begin(admitted.runId, "bootstrap");
    await f.store.ledger.debit(binding, {
      category: "usage",
      usage: { purpose: "bootstrap" },
      requestFingerprint: "a".repeat(64),
    });
    // No result/stop callback: the worker disappeared after the debit commit.
    f.clock.now = "2026-10-13T08:18:00.000Z";
    const reloaded = createCountCaptureStore(f.pool, () => f.clock.now);
    const old = await reloaded.read(admitted.runId);
    const authority = countCaptureAuthoritySchema.parse(
      freshCaptureAuthority(Date.parse(f.clock.now), "synthetic-next-period-run"),
    );
    const next = await reloaded.admit({
      ownerHash: "b".repeat(64),
      scopeRecordId: captureScope,
      host: { ...old.host, dispatchId: authority.dispatchId },
      authority,
    });
    expect(await reloaded.read(old.runId)).toMatchObject({
      status: "stopped",
      periodLedger: {
        plannedCredits: 11,
        decision: null,
        terminal: { outcome: "uncertain", at: f.clock.now },
      },
    });
    await f.observeUsage();
    expect((await f.countStore.periodLedger(next.runId)).durableCredits).toBe(1);
    const rows = await history(f.pool, old.runId);
    await expect(
      reloaded.admit({ ownerHash: "b".repeat(64), scopeRecordId: captureScope, host: next.host, authority }),
    ).rejects.toThrow(CountCaptureStopped);
    expect(await history(f.pool, old.runId)).toEqual(rows);
  });
  it("refuses refresh-before-count in the provider lag window using the dispatch reserve", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    f.fetch.mockImplementation(async () =>
      Response.json({
        data: {
          credits_remaining: 50_060,
          total_credits_consumed: 49_940,
          overage_credits_consumed: 0,
          period_start: "2026-01-01T00:00:00.000Z",
          period_end: "2027-01-01T00:00:00.000Z",
        },
      }),
    );
    const authority = captureAuthority();
    authority.budget.periodReserve.credits = 56;
    await f.lifecycle.baseline(captureSession(), { scopeRecordId: captureScope, authority });
    const run = await f.store.activeRun(countCaptureSessionOwner(captureSession(), "staging"));
    await f.lifecycle.initialNotice(captureSession());
    // The provider reports a larger allowance than the fixture's seeded snapshot. Within one
    // period that never raises the conservative view, so the account starts from this report.
    await f.pool.query("DELETE FROM catalog_scope_sync_count_history WHERE event_kind='usage'");
    await f.pool.query("DELETE FROM catalog_scope_sync_count_usage_authority");
    await expect(f.lifecycle.usage(captureSession())).rejects.toThrow(CountCaptureStopped);
    expect(await f.store.read(run.runId)).toMatchObject({
      status: "stopped",
      periodLedger: {
        plannedCredits: 11,
        decision: { reason: "usage-period-cap", consumedCredits: 49_940, unreflectedCredits: 56, plannedCredits: 11 },
        terminal: { outcome: "refused", unreflectedCredits: 1 },
      },
    });
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(await f.countStore.history()).toEqual([]);
  });
  it("reconciles durable count debits and counts the current preflight only in P", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    const quote = await f.prepare();
    const run = await f.store.activeRun(countCaptureSessionOwner(captureSession(), "staging"));
    expect(run.periodLedger).toMatchObject({
      plannedCredits: 11,
      decision: { admitted: true, plannedCredits: 11, unreflectedCredits: 0 },
      terminal: null,
    });
    expect((await f.countStore.periodLedger(run.runId)).durableCredits).toBe(0);
    await f.lifecycle.acquire(captureSession(), { quoteId: quote.quoteId, fingerprint: quote.fingerprint });
    expect((await f.countStore.periodLedger(run.runId)).durableCredits).toBe(2);
    const binding = await f.store.begin(run.runId, "preview");
    await f.store.ledger.stop(binding);
    const stopped = await f.store.read(run.runId);
    await f.store.ledger.stop(binding);
    expect((await f.store.read(run.runId)).periodLedger).toEqual(stopped.periodLedger);
    expect(stopped.periodLedger?.terminal).toMatchObject({ outcome: "refused", unreflectedCredits: 3 });
  });
  it("excludes prior-period unresolved usage but retains sends at the period start", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    await f.lifecycle.baseline(captureSession(), { scopeRecordId: captureScope, authority: captureAuthority() });
    await f.lifecycle.initialNotice(captureSession());
    const run = await f.store.activeRun(countCaptureSessionOwner(captureSession(), "staging"));
    const binding = await f.store.begin(run.runId, "bootstrap");
    await f.store.ledger.debit(binding, {
      category: "usage",
      usage: { purpose: "bootstrap" },
      requestFingerprint: "a".repeat(64),
    });
    await f.store.ledger.stop(binding);
    f.clock.now = "2026-10-13T08:33:00.000Z";
    const retain = (startsAt: string) =>
      f.countStore.retainUsage({
        ...usage(100, f.clock.now),
        billingPeriod: { startsAt, endsAt: "2027-01-01T00:00:00.000Z", overageCreditsConsumed: 0 },
      });
    await retain("2026-10-13T08:02:00.000Z");
    expect((await f.countStore.periodLedger("synthetic-next-run")).durableCredits).toBe(1);
    expect((await f.countStore.periodLedger(run.runId)).durableCredits).toBe(0);
    // An overlapping period never replaces the held one, so clear retained usage to check just after the start.
    await pools.catalog.query("DELETE FROM catalog_scope_sync_count_history WHERE event_kind='usage'");
    await pools.catalog.query("DELETE FROM catalog_scope_sync_count_usage_authority");
    await retain("2026-10-13T08:02:00.001Z");
    expect((await f.countStore.periodLedger("synthetic-next-run")).durableCredits).toBe(0);
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it("freezes a closed receipt", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    const quote = await f.prepare();
    await f.lifecycle.acquire(captureSession(), { quoteId: quote.quoteId, fingerprint: quote.fingerprint });
    f.clock.now = "2026-10-13T08:04:10.000Z";
    const preview = await f.lifecycle.preview(captureSession(), { selection: f.selection, budget: f.budget });
    await f.lifecycle.preConfirm(captureSession(), {
      selection: f.selection,
      budget: f.budget,
      planFingerprint: preview.planFingerprint,
    });
    const run = await f.store.activeRun(countCaptureSessionOwner(captureSession(), "staging"));
    expect(run.reads.map((read) => read.phase)).toEqual(["preview", "pre-confirm"]);
    expect(new Set(run.reads.map((read) => read.requestId)).size).toBe(2);
    expect(run.reads[1]!.comparedFingerprint).toBe(run.reads[0]!.planFingerprint);
    for (const read of run.reads) {
      expect(read.eligible).toBe(true);
      expect(read.winners).toHaveLength(2);
      expect(read.winners.every((winner) => winner.source !== null)).toBe(true);
      const sends = run.sends.filter((send) => send.requestId === read.requestId);
      expect(sends.length).toBeGreaterThanOrEqual(3);
      expect(sends.length).toBeLessThanOrEqual(4);
      expect(sends.every((send) => send.status === 200)).toBe(true);
    }
    const before = f.fetch.mock.calls.length;
    f.clock.now = "2026-10-13T08:04:11.000Z";
    const sealed = await f.lifecycle.freeze(captureSession(), sealInput);
    f.clock.now = "2026-10-13T08:04:11.750Z";
    const { receipt } = await f.lifecycle.complete(captureSession(), {
      runId: sealed.runId,
      ...sealInput,
      collection: boundCollection(f.clock.now),
    });
    expect(receipt).toMatchObject({ frozenAt: "2026-10-13T08:04:11.000Z" });
    expect(validateCountLifecycleReceipt(receipt).valid).toBe(true);
    expect(receipt.classification.verdict).toBe("CONFORMING");
    expect("evidence" in receipt ? receipt.evidence : receipt).toMatchObject({
      effects: {
        baseline: { batches: 0, reservations: 0, jobs: 0, enqueues: 0, imports: 0 },
        final: { batches: 0, reservations: 0, jobs: 0, enqueues: 0, imports: 0 },
      },
    });
    expect(f.fetch).toHaveBeenCalledTimes(before);
    expect(f.enqueue).not.toHaveBeenCalled();
    await expect(f.lifecycle.quoteReadback(captureSession())).rejects.toThrow(CountCaptureStopped);
    await expect(f.lifecycle.freeze(captureSession(), sealInput)).rejects.toThrow(CountCaptureStopped);
    expect(f.fetch).toHaveBeenCalledTimes(before);
  });

  it.each(["2026-10-10T05:18:47.195000Z", "2026-10-10T05:18:47.195123Z"])(
    "retains lossless mapping version %s from the DB baseline through both actual planner reads",
    async (version) => {
      const f = await createCountCaptureDbFixture(pools.catalog);
      await f.pool.query("UPDATE catalog_provider_scope_mappings SET updated_at = $1::timestamptz", [version]);
      const quote = await f.prepare();
      const owner = countCaptureSessionOwner(captureSession(), "staging");
      const baseline = (await f.store.activeRun(owner)).baseline!;
      expect(baseline.units.map((unit) => unit.mappingVersion)).toEqual([version, version, version]);
      expect(baseline.selection.scopeRecordVersion).toBe("2026-10-13T07:00:00.000Z");
      await f.lifecycle.acquire(captureSession(), { quoteId: quote.quoteId, fingerprint: quote.fingerprint });
      f.clock.now = "2026-10-13T08:04:10.000Z";
      const preview = await f.lifecycle.preview(captureSession(), { selection: f.selection, budget: f.budget });
      await f.lifecycle.preConfirm(captureSession(), {
        selection: f.selection,
        budget: f.budget,
        planFingerprint: preview.planFingerprint,
      });
      const run = await f.store.activeRun(owner);
      expect(run.reads.map((read) => read.phase)).toEqual(["preview", "pre-confirm"]);
      for (const read of run.reads) {
        expect(read.eligible).toBe(true);
        expect(read.plan.scopes[0]!.mappingVersions.map((mapping) => mapping.version)).toEqual([
          version,
          version,
          version,
        ]);
      }
      expect(f.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each(["preview", "pre-confirm"] as const)("refuses a DB mapping-only microsecond drift at %s", async (phase) => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    await f.pool.query("UPDATE catalog_provider_scope_mappings SET updated_at = $1::timestamptz", [
      "2026-10-10T05:18:47.195000Z",
    ]);
    const quote = await f.prepare();
    await f.lifecycle.acquire(captureSession(), { quoteId: quote.quoteId, fingerprint: quote.fingerprint });
    f.clock.now = "2026-10-13T08:04:10.000Z";
    const preview =
      phase === "pre-confirm"
        ? await f.lifecycle.preview(captureSession(), { selection: f.selection, budget: f.budget })
        : null;
    await f.pool.query(
      "UPDATE catalog_provider_scope_mappings SET updated_at = updated_at + interval '1 microsecond' WHERE mapping_id = $1",
      ["mapping-synthetic-0"],
    );
    await expect(
      phase === "preview"
        ? f.lifecycle.preview(captureSession(), { selection: f.selection, budget: f.budget })
        : f.lifecycle.preConfirm(captureSession(), {
            selection: f.selection,
            budget: f.budget,
            planFingerprint: preview!.planFingerprint,
          }),
    ).rejects.toThrow(CountCaptureStopped);
    const row = await f.pool.query<{ payload: CountCaptureRun }>(
      "SELECT payload FROM catalog_scope_sync_count_capture_history ORDER BY position DESC LIMIT 1",
    );
    expect(row.rows[0]!.payload.reads.map((read) => read.phase)).toEqual(preview ? ["preview"] : []);
    expect(f.enqueue).not.toHaveBeenCalled();
  });
  it("retains an INCOMPLETE stop receipt when local proof is missing", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    await f.prepare();
    const sealed = await f.lifecycle.freeze(captureSession(), sealInput);
    const { receipt } = await f.lifecycle.complete(captureSession(), {
      runId: sealed.runId,
      ...sealInput,
      collection: boundCollection(f.clock.now),
    });
    expect(validateCountLifecycleReceipt(receipt).valid).toBe(true);
    expect(receipt.classification.verdict).toBe("INCOMPLETE");
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  // The persisted history of one run, oldest first.
  async function history(pool: PgTransactionalPool, runId: string) {
    const rows = await pool.query<{ payload: unknown }>(
      "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position",
      [runId],
    );
    return rows.rows.map((row) => row.payload as CountCaptureRun);
  }

  it("appends one seal and one exact-run completion, and nothing for any other completion", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    await f.prepare();
    const open = await f.store.activeRun(countCaptureSessionOwner(captureSession(), "staging"));
    const opened = await history(f.pool, open.runId);
    // The superseded seal-and-assemble request refuses before anything is sealed.
    await expect(
      f.lifecycle.freeze(captureSession(), {
        ...sealInput,
        collection: boundCollection(f.clock.now),
      } as typeof sealInput),
    ).rejects.toThrow();
    expect(await history(f.pool, open.runId)).toEqual(opened);
    const sealed = await f.lifecycle.freeze(captureSession(), sealInput);
    expect(sealed).toEqual({ runId: open.runId, frozenAt: f.clock.now });
    const sealedHistory = await history(f.pool, open.runId);
    expect(sealedHistory.slice(0, -1)).toEqual(opened);
    expect(sealedHistory.at(-1)).toMatchObject({
      status: "frozen",
      frozenAt: sealed.frozenAt,
      seal: { from: "open", runnerRunId: "300", runnerRunAttempt: 1 },
      receipt: null,
    });
    const genuine = { runId: sealed.runId, ...sealInput, collection: boundCollection(f.clock.now) };
    for (const attempt of [
      () =>
        f.lifecycle.complete(
          captureSession({ actor: captureActor({ sessionId: "synthetic-other-session" }) }),
          genuine,
        ),
      () => f.lifecycle.complete(captureSession(), { ...genuine, runId: "00000000-0000-4000-8000-0000000000ff" }),
      () => f.lifecycle.complete(captureSession(), { ...genuine, dispatchId: "synthetic-other-dispatch" }),
      () => f.lifecycle.complete(captureSession(), { ...genuine, runnerRunAttempt: 2 }),
      () => f.lifecycle.complete(captureSession(), { ...genuine, collection: undefined } as never),
    ])
      await expect(attempt()).rejects.toThrow();
    expect(await history(f.pool, open.runId)).toEqual(sealedHistory);
    // Two concurrent completions of the same sealed run: the advisory lock admits one.
    const raced = await Promise.allSettled([
      f.lifecycle.complete(captureSession(), genuine),
      f.lifecycle.complete(captureSession(), {
        ...genuine,
        collection: boundCollection("2026-10-13T08:04:30.000Z"),
      }),
    ]);
    expect(raced.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    const completed = await history(f.pool, open.runId);
    expect(completed).toHaveLength(sealedHistory.length + 1);
    expect(completed.slice(0, -1)).toEqual(sealedHistory);
    expect(completed.at(-1)).toMatchObject({ status: "frozen", frozenAt: sealed.frozenAt });
    const retained = completed.at(-1)!.receipt!;
    expect("frozenAt" in retained ? retained.frozenAt : retained.evidence.frozenAt).toBe(sealed.frozenAt);
    // A later duplicate cannot replace the receipt, move the boundary, reopen or send.
    await expect(f.lifecycle.complete(captureSession(), genuine)).rejects.toThrow(CountCaptureStopped);
    await expect(f.lifecycle.freeze(captureSession(), sealInput)).rejects.toThrow(CountCaptureStopped);
    await expect(f.lifecycle.quoteReadback(captureSession())).rejects.toThrow(CountCaptureStopped);
    expect(await history(f.pool, open.runId)).toEqual(completed);
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it("leaves an interrupted collection sealed and receipt-free once its run expires", async () => {
    const f = await createCountCaptureDbFixture(pools.catalog);
    await f.prepare();
    const sealed = await f.lifecycle.freeze(captureSession(), sealInput);
    const interrupted = await history(f.pool, sealed.runId);
    f.clock.now = "2026-10-14T08:05:00.000Z";
    for (const attempt of [
      () =>
        f.lifecycle.complete(captureSession(), {
          runId: sealed.runId,
          ...sealInput,
          collection: boundCollection(f.clock.now),
        }),
      () => f.lifecycle.freeze(captureSession(), sealInput),
      () => f.lifecycle.usage(captureSession()),
      () => f.lifecycle.quoteReadback(captureSession()),
    ])
      await expect(attempt()).rejects.toThrow(CountCaptureStopped);
    expect(await history(f.pool, sealed.runId)).toEqual(interrupted);
    expect(interrupted.at(-1)).toMatchObject({ status: "frozen", receipt: null, frozenAt: sealed.frozenAt });
    expect(f.fetch).toHaveBeenCalledOnce();
  });
});

describe("staging count-capture lifecycle on PostgreSQL", () => {
  let primary: Readonly<Record<"catalog", PgTransactionalPool>>;
  let replica: Readonly<Record<"catalog", PgTransactionalPool>>;
  let fetch: MockInstance<typeof globalThis.fetch>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["catalog"], "count_capture_9585");
    await ensureMultiContextTestDatabases(base!, urls);
    // Two pools on one database stand in for two cold API replicas.
    primary = createMultiContextTestPools(urls);
    replica = createMultiContextTestPools(urls);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(primary);
    await closeMultiContextTestPools(replica);
  });

  // One canonical OP01 scope, its three accepted Scrydex mappings, the seeded
  // profiles, three durable jobs and fresh retained usage in the staging slot.
  beforeEach(async () => {
    fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected provider I/O."));
    await resetMultiContextTestSchemas(primary);
    await primary.catalog.query(catalogModule.schemaSql);
    await createCatalogProviderIntegrationProfileVersionStore(primary.catalog).seedProfileVersions();
    await primary.catalog.query(
      `INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name,lifecycle_status,updated_at)
       VALUES ($1,'one-piece','set','one-piece-set','ref-synthetic-op01','OP01','Synthetic Romance Dawn','active',$2)`,
      [scopeRecordId, versionAt],
    );
    for (const [index, unitKey] of countCaptureUnitKeys.entries()) await mapping(`mapping-synthetic-${index}`, unitKey);
    await primary.catalog.query(
      `INSERT INTO catalog_source_observation_integration_durable_jobs (job_id,job_kind,status,created_at,updated_at)
       VALUES ('job-synthetic-1','integration','completed',now(),now()),
              ('job-synthetic-2','integration','queued',now(),now()),
              ('job-synthetic-3','catalog-sync-scope','completed',now(),now())`,
    );
    await createCountStore(primary.catalog, countAccountSlot("staging", "runtime")).retainUsage(
      usage(100, new Date().toISOString()),
    );
  });
  afterEach(() => {
    fetch.mockRestore();
  });

  function mapping(mappingId: string, unitKey: string, providerKey = "scrydex") {
    return primary.catalog.query(
      `INSERT INTO catalog_provider_scope_mappings (mapping_id,scope_record_id,provider_key,unit_key,set_id,set_name,confidence,review_status,policy_version,updated_at)
       VALUES ($1,$2,$3,$4,'OP01','Synthetic Romance Dawn','exact','accepted','synthetic',$5)`,
      [mappingId, scopeRecordId, providerKey, unitKey, versionAt],
    );
  }
  // The deployed composition, exactly as a staging API replica builds it.
  function composed(pool: PgTransactionalPool, environment = "staging"): CountCaptureLifecycle | null {
    const previous = process.env.DEPLOYMENT_ENVIRONMENT;
    process.env.DEPLOYMENT_ENVIRONMENT = environment;
    try {
      return createCatalogServices(pool).countCapture;
    } finally {
      if (previous === undefined) delete process.env.DEPLOYMENT_ENVIRONMENT;
      else process.env.DEPLOYMENT_ENVIRONMENT = previous;
    }
  }
  const input = (dispatchId = "synthetic-dispatch") => ({
    scopeRecordId,
    authority: freshCaptureAuthority(Date.now(), dispatchId),
  });
  const runs = async () =>
    (
      await primary.catalog.query<{ payload: Record<string, unknown> }>(
        "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history ORDER BY run_id, position DESC",
      )
    ).rows.map((row) => row.payload);

  it("admits one bounded run", async () => {
    const capture = composed(primary.catalog)!;
    const result = await capture.baseline(captureSession(), input());
    expect(result.baseline.units).toEqual(
      countCaptureUnitKeys.map((unitKey, index) => ({
        unitKey,
        profileKey: [
          "one-piece-set-reference-data",
          "one-piece-card-print-source-observation",
          "one-piece-sealed-product-source-observation",
        ][index],
        profileVersion: "2026.06.22",
        mappingId: `mapping-synthetic-${index}`,
        mappingVersion: "2026-10-13T07:00:00.000000Z",
        setCoordinate: "OP01",
      })),
    );
    expect(result.baseline.selection).toMatchObject({ scopeRecordId, scopeRecordVersion: versionAt });
    expect(result.baseline.countAuthority).toMatchObject({ allowed: true, headroom: 100 });
    expect(result.baseline.effects).toMatchObject({ batches: 0, reservations: 0, jobs: 2, enqueues: 1, imports: 0 });
    expect(result.providerSends).toBe(0);
    expect(await runs()).toEqual([expect.objectContaining({ status: "open", phases: ["baseline"], request: null })]);

    // Retained headroom and a host assertion cannot replace the in-run producer.
    const { notice } = await capture.initialNotice(captureSession());
    expect((await runs())[0]).toMatchObject({ notice: { fingerprint: notice.fingerprint } });
    await expect(capture.usage(captureSession())).rejects.toThrow(CountCaptureStopped);
    expect(await runs()).toEqual([
      expect.objectContaining({ status: "stopped", phases: ["baseline", "bootstrap"], sends: [] }),
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("admits exactly one run when two cold replicas race", async () => {
    const outcomes = await Promise.allSettled(
      ["a", "b", "c", "d"].map((seed, index) =>
        composed((index % 2 ? replica : primary).catalog)!.baseline(
          captureSession({ actor: captureActor({ sessionId: `synthetic-session-${seed}` }) }),
          input(`synthetic-dispatch-${seed}`),
        ),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(await runs()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a replayed dispatch after its run stopped, but admits a new one", async () => {
    const capture = composed(primary.catalog)!;
    await capture.baseline(captureSession(), input());
    // Usage before the notice stops the run for good.
    await expect(capture.usage(captureSession())).rejects.toThrow(CountCaptureStopped);
    await expect(capture.baseline(captureSession(), input())).rejects.toThrow(CountCaptureStopped);
    await expect(capture.baseline(captureSession(), input("synthetic-next"))).resolves.toBeDefined();
    expect((await runs()).map((run) => run.status).sort()).toEqual(["open", "stopped"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("composes no capture outside staging", () => {
    expect(composed(primary.catalog, "production")).toBeNull();
  });

  type Refusal = Readonly<{
    prepare?: () => Promise<unknown>;
    body?: () => ReturnType<typeof input>;
    actor?: ReturnType<typeof captureActor>;
    // An admitted refusal stops the run it admitted; the others admit nothing.
    admitted: boolean;
  }>;
  const refusals: Record<string, Refusal> = {
    "an invalid envelope": {
      body: () => ({ ...input(), authority: { dispatchId: "synthetic-dispatch" } as never }),
      admitted: false,
    },
    "a missing permission": { actor: captureActor({ permissions: ["catalog.view"] }), admitted: false },
    "an agent grant": { actor: captureActor({ agentGrant: { grantId: "synthetic" } as never }), admitted: false },
    "a third Scrydex set unit": {
      prepare: () => mapping("m-third", "scrydex:one-piece:third-set:reference-data"),
      admitted: true,
    },
    "an omitted unit": {
      prepare: () =>
        primary.catalog.query("DELETE FROM catalog_provider_scope_mappings WHERE unit_key = $1", [
          countCaptureUnitKeys[2],
        ]),
      admitted: true,
    },
    "another provider's unit": {
      prepare: () => mapping("m-other", "tcgdex:one-piece:set:reference-data", "tcgdex"),
      admitted: true,
    },
  };
  it.each(Object.keys(refusals))("refuses %s with zero provider I/O", async (name) => {
    const { prepare, body, actor, admitted } = refusals[name]!;
    await prepare?.();
    await expect(composed(primary.catalog)!.baseline(captureSession({ actor }), (body ?? input)())).rejects.toThrow(
      CountCaptureStopped,
    );
    expect(await runs()).toEqual(admitted ? [expect.objectContaining({ status: "stopped", baseline: null })] : []);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains one targeted usage observation through the adapter's own callback", async () => {
    const pool = primary.catalog;
    const slot = countAccountSlot("staging", "synthetic-usage");
    const counts = createCountStore(pool, slot);
    const send = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: {
          credits_remaining: 40,
          total_credits_consumed: 0,
          overage_credits_consumed: 0,
          period_start: "2026-01-01T00:00:00Z",
          period_end: "2027-01-01T00:00:00Z",
        },
      }),
    );
    const registry = new ProviderAdapterRegistry([
      createScrydexOnePieceProviderAdapter({
        fetch: send,
        credentials: { apiKey: "synthetic-capture-key", teamId: "synthetic-capture-team" },
        onUsageObserved: counts.retainUsage,
      }),
    ]);
    const capture = createCountCaptureLifecycle({
      environment: "staging",
      accountRevision: "synthetic-usage",
      store: createCountCaptureStore(pool),
      readRoster: (id) => readCountCaptureRoster(pool, createCatalogProviderIntegrationProfileVersionStore(pool), id),
      readEffects: (at) => readCountCaptureEffects(pool, at),
      countAuthority: () => counts.authority(),
      periodLedger: counts.periodLedger,
      observeUsage: observeDeployedScrydexUsage(registry, null),
    });
    await capture.baseline(captureSession(), input());
    await capture.initialNotice(captureSession());
    await expect(capture.usage(captureSession())).resolves.toMatchObject({
      usage: { state: "persisted", required: 11, authority: { allowed: true, headroom: 40 } },
    });
    expect(send).toHaveBeenCalledOnce();
    expect((await runs())[0]).toMatchObject({
      status: "open",
      sends: [{ phase: "bootstrap", category: "usage", usage: { purpose: "bootstrap" }, status: 200 }],
    });
    const retained = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM catalog_scope_sync_count_history WHERE account_slot = $1 AND event_kind = 'usage'",
      [slot],
    );
    expect(retained.rows[0]?.count).toBe("1");
    expect(fetch).not.toHaveBeenCalled();
  });
});
