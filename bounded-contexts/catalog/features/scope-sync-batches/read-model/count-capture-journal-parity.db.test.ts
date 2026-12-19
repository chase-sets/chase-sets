import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { describe, expect, it } from "vitest";
import { catalogProviderScopeMappingSchemaSql } from "../../provider-scope-mapping/read-model/schema";
import { catalogScopeRegistrySchemaSql } from "../../scope-registry/read-model/schema";
import { CountCaptureStopped } from "../../source-observations/api/providers/count-capture-transport";
import { createCatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/providers/provider-integration-profile-store";
import { catalogProviderIntegrationProfileVersionsTableSql } from "../../source-observations/read-model/schema";
import { captureCloseCases } from "../api/count-capture-close-cases.test-support";
import {
  createCountCaptureLifecycle,
  readCountCaptureEvidence,
  readCountCaptureRoster,
} from "../api/count-capture-lifecycle";
import { countCaptureUnitKeys } from "../domain/count-capture-plan";
import {
  captureAt,
  captureAuthority,
  captureRoster,
  captureScope,
  captureSession,
} from "../tests/count-capture-session-fixture";
import {
  assertCaptureParityDatabase,
  baselineAuthoritySql,
  baselineProfilesSql,
  captureBaselineCommand,
  captureCompletionCommand,
  captureNoticeCommand,
  captureParityCommand,
  captureParityConfig,
  replayCaptureJournal,
  type CaptureParityRequest,
} from "./count-capture-journal-parity.test-support";
import { countCaptureSchemaSql } from "./count-capture-schema";
import { createCountCaptureStore, readCountCaptureEffects, type CountCaptureStore } from "./count-capture-store";
import { emptyScrydexUsageAuthority } from "../domain/scrydex-usage-authority";
import { catalogCountHistorySchemaSql } from "./count-schema";
import { countAccountSlot, createCountStore } from "./count-store";
import fixture from "./count-quote-backend/tests/capture-journal-incumbent.json";

const config = captureParityConfig(
  process.env.CATALOG_CAPTURE_PARITY_PG_URL,
  process.env.CATALOG_CAPTURE_PARITY_PG_TOKEN,
  process.env.CATALOG_CAPTURE_PARITY_BINARY,
);
const binding = {
  runId: fixture.before.runId,
  ownerHash: fixture.before.ownerHash,
  requestId: fixture.before.request.requestId,
  phase: "bootstrap",
} as const;
const request = {
  ...binding,
  nowMs: Date.parse(fixture.at),
  action: { kind: "debit", fingerprint: fixture.debit.sends[0]!.requestFingerprint },
} as const satisfies CaptureParityRequest;
const debitedEnvelope = { ...fixture.before, ...fixture.debit };
const append = {
  kind: "append",
  sql: "INSERT INTO catalog_scope_sync_count_capture_history (run_id, owner_hash, payload) VALUES ($1, $2, $3::jsonb)",
  params: [binding.runId, binding.ownerHash, JSON.stringify(debitedEnvelope)],
};
const seal = { dispatchId: fixture.before.host.dispatchId, runnerRunId: "300", runnerRunAttempt: 1 };
const sealAction = { kind: "seal", ...seal } as const;
const receipt: Parameters<CountCaptureStore["retainReceipt"]>[1] = {
  schemaVersion: "scope-sync-count-lifecycle-stop/v1",
  attribution: {
    dispatchId: seal.dispatchId,
    runnerRunId: seal.runnerRunId,
    runnerRunAttempt: seal.runnerRunAttempt,
    runnerSha: fixture.before.host.runnerSha,
    packetHash: null,
    reviewReceiptHash: null,
    phases: [],
  },
  stoppedAt: fixture.at,
  phase: "freeze",
  reason: "missing-observation",
  evidence: { startedAt: fixture.before.admittedAt, frozenAt: fixture.at },
  classification: {
    verdict: "INCOMPLETE",
    reasons: ["missing-observation"],
    acceptance: {
      "9431-ac7": { verdict: "INCOMPLETE", reasons: ["missing-observation"] },
      "9424-ac5": { verdict: "INCOMPLETE", reasons: ["missing-observation"] },
    },
  },
};

describe("Catalog capture journal parity fence", () => {
  it("admits only the baseline fixture's exact SQL, scope, slot and operation", () => {
    const baseline = {
      ...request,
      nowMs: Date.parse(captureAt),
      phase: "baseline",
      action: { kind: "baseline" },
    } as const;
    const reads = {
      scope: captureScope,
      slot: countAccountSlot("staging", "fixture"),
      usageObservedAtMs: Date.parse("2026-10-13T08:00:00.000Z"),
      usageFoldedThrough: "7",
    };
    const scope = {
      kind: "baseline-scope",
      params: [captureScope],
      sql: `SELECT scope_record_id,product_domain,scope_kind,lifecycle_status,
to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
FROM catalog_scope_records WHERE scope_record_id = $1 ORDER BY scope_record_id ASC LIMIT 2`,
    };
    expect(captureBaselineCommand(scope, "baseline-scope", baseline, reads)).toEqual({
      kind: "baseline-scope",
      sql: scope.sql,
    });
    expect(() =>
      captureBaselineCommand(
        { ...scope, sql: scope.sql.replace("LIMIT 2", "LIMIT 1") },
        "baseline-scope",
        baseline,
        reads,
      ),
    ).toThrow();
    expect(() =>
      captureBaselineCommand({ ...scope, params: ["foreign"] }, "baseline-scope", baseline, reads),
    ).toThrow();
    expect(() => captureBaselineCommand(scope, "baseline-mappings", baseline, reads)).toThrow();
    const profile = { kind: "baseline-profiles", sql: baselineProfilesSql, params: ["scrydex"] };
    expect(captureBaselineCommand(profile, "baseline-profiles", baseline, reads)).toEqual({
      kind: "baseline-profiles",
      sql: baselineProfilesSql,
    });
    expect(() =>
      captureBaselineCommand({ ...profile, params: ["not-scrydex"] }, "baseline-profiles", baseline, reads),
    ).toThrow();
    expect(() =>
      captureBaselineCommand(
        { ...profile, sql: baselineProfilesSql + " LIMIT 1" },
        "baseline-profiles",
        baseline,
        reads,
      ),
    ).toThrow();
    const start = "2026-10-13T07:30:00.000Z";
    const recent = "2026-10-13T07:32:00.000Z";
    const frames = [
      ["baseline-usage", [reads.slot], [reads.slot]],
      ["baseline-usage-history", [reads.slot, "7"], [reads.slot, "7"]],
      ["baseline-totals", [reads.slot, Date.parse(start)], [reads.slot, start]],
      ["baseline-allocations", [reads.slot, null, Date.parse(recent)], [reads.slot, null, recent]],
    ] as const;
    for (const [kind, params, bound] of frames) {
      const frame = { kind, sql: baselineAuthoritySql[kind], params };
      expect(captureBaselineCommand(frame, kind, baseline, reads)).toEqual({ ...frame, params: bound });
      expect(() =>
        captureBaselineCommand({ ...frame, params: ["wrong-slot", ...params.slice(1)] }, kind, baseline, reads),
      ).toThrow();
      expect(() => captureBaselineCommand({ ...frame, sql: frame.sql + " LIMIT 1" }, kind, baseline, reads)).toThrow();
    }
    expect(() =>
      captureBaselineCommand(
        {
          kind: "baseline-totals",
          sql: baselineAuthoritySql["baseline-totals"],
          params: [reads.slot, Date.parse(recent)],
        },
        "baseline-totals",
        baseline,
        reads,
      ),
    ).toThrow();
    const allocation = { kind: "baseline-allocations", sql: baselineAuthoritySql["baseline-allocations"] };
    expect(() =>
      captureBaselineCommand(
        { ...allocation, params: [reads.slot, "foreign-quote", Date.parse(recent)] },
        "baseline-allocations",
        baseline,
        reads,
      ),
    ).toThrow();
    expect(() =>
      captureBaselineCommand(
        { ...allocation, params: [reads.slot, null, Date.parse(recent)] },
        "baseline-totals",
        baseline,
        reads,
      ),
    ).toThrow();
  });

  it("binds baseline command admission and committed readback to the exact fixture", () => {
    const req: CaptureParityRequest = {
      ...request,
      phase: "baseline",
      action: { kind: "baselineCommand", scopeRecordId: captureScope, authority: captureAuthority() },
    };
    const reads = { scope: captureScope, slot: "test-slot", usageObservedAtMs: 0, usageFoldedThrough: "0" };
    const command = {
      ...reads,
      command: { admitted: debitedEnvelope, response: {} },
    };
    const latest = {
      kind: "admission-latest",
      sql: "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history ORDER BY run_id, position DESC",
      params: [],
    };
    const committed = {
      kind: "baseline-readback",
      sql: "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position DESC LIMIT 1",
      params: [req.runId],
    };
    expect(captureBaselineCommand(latest, "admission-latest", req, command)).toEqual({ kind: "admission-latest" });
    expect(captureBaselineCommand(append, "admission-append", req, command)).toEqual({
      kind: "admission-append",
      payload: append.params[2],
    });
    expect(captureBaselineCommand(committed, "baseline-readback", req, command)).toEqual({ kind: "baseline-readback" });
    expect(() => captureBaselineCommand(latest, "admission-latest", req, reads)).toThrow();
    expect(() =>
      captureBaselineCommand({ ...latest, sql: latest.sql + " LIMIT 1" }, "admission-latest", req, command),
    ).toThrow();
    expect(() =>
      captureBaselineCommand(
        { ...append, params: [req.runId, req.ownerHash, JSON.stringify({ ...debitedEnvelope, sends: [] })] },
        "admission-append",
        req,
        command,
      ),
    ).toThrow();
    expect(() =>
      captureBaselineCommand({ ...committed, params: ["foreign-run"] }, "baseline-readback", req, command),
    ).toThrow();
  });

  it("binds the initial notice to the owner scan, exact append and post-commit run", () => {
    const req: CaptureParityRequest = {
      ...request,
      phase: "baseline",
      action: { kind: "initialNotice" },
    };
    const expected = { before: fixture.before, written: debitedEnvelope, response: { notice: fixture.before.notice } };
    const owner = {
      kind: "notice-owner",
      sql: "SELECT DISTINCT ON (run_id) payload FROM catalog_scope_sync_count_capture_history WHERE owner_hash = $1 ORDER BY run_id, position DESC",
      params: [req.ownerHash],
    };
    const readback = {
      kind: "notice-readback",
      sql: "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position DESC LIMIT 1",
      params: [req.runId],
    };
    expect(captureNoticeCommand(owner, "notice-owner", req, expected)).toEqual({});
    expect(captureNoticeCommand(append, "append", req, expected)).toEqual({ payload: append.params[2] });
    expect(captureNoticeCommand(readback, "notice-readback", req, expected)).toEqual({});
    expect(() =>
      captureNoticeCommand({ ...owner, params: ["foreign-owner"] }, "notice-owner", req, expected),
    ).toThrow();
    expect(() =>
      captureNoticeCommand({ ...owner, sql: owner.sql + " LIMIT 1" }, "notice-owner", req, expected),
    ).toThrow();
    expect(() => captureNoticeCommand(append, "read-before", req, expected)).toThrow();
    expect(() =>
      captureNoticeCommand(
        { ...append, params: [req.runId, req.ownerHash, JSON.stringify(fixture.before)] },
        "append",
        req,
        expected,
      ),
    ).toThrow();
    expect(() =>
      captureNoticeCommand({ ...readback, params: ["foreign-run"] }, "notice-readback", req, expected),
    ).toThrow();
    expect(() => captureNoticeCommand({ ...readback, kind: "read" }, "notice-readback", req, expected)).toThrow();
  });

  it("rejects mismatched statements and bindings or a write before lock and read", () => {
    expect(captureParityCommand(append, "read", request)).toEqual({ kind: "append", payload: append.params[2] });
    expect(() => captureParityCommand(append, "locked", request)).toThrow();
    expect(() => captureParityCommand({ ...append, sql: append.sql + " RETURNING *" }, "read", request)).toThrow();
    expect(() =>
      captureParityCommand({ ...append, params: ["another-run", ...append.params.slice(1)] }, "read", request),
    ).toThrow();
    expect(() =>
      captureParityCommand(
        {
          ...append,
          params: [...append.params.slice(0, 2), JSON.stringify({ ...debitedEnvelope, ownerHash: "different-owner" })],
        },
        "read",
        request,
      ),
    ).toThrow();
    expect(() => captureParityCommand({ kind: "commit" }, "failed", request)).toThrow();
    expect(captureParityCommand({ kind: "rollback" }, "failed", request)).toEqual({ kind: "rollback" });
  });

  it("admits only the owner read for seal and requires the exact read-back for retention", () => {
    const sealing = { ...binding, action: sealAction };
    const retaining = { ...binding, action: { kind: "retain", snapshot: {}, receipt } } as const;
    const owner = {
      kind: "read-owner",
      sql: "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE owner_hash=$1 ORDER BY position DESC LIMIT 1",
      params: [binding.ownerHash],
    };
    const read = {
      kind: "read",
      sql: "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position DESC LIMIT 1",
      params: [binding.runId],
    };
    const commit = { kind: "commit" };
    expect(captureParityCommand(owner, "locked", sealing)).toEqual({ kind: "read-owner" });
    expect(() => captureParityCommand({ ...owner, params: ["other"] }, "locked", sealing)).toThrow();
    expect(() => captureParityCommand(owner, "locked", retaining)).toThrow();
    expect(() => captureParityCommand(read, "locked", sealing)).toThrow();
    expect(() => captureParityCommand(commit, "read", sealing)).toThrow();
    expect(captureParityCommand(read, "appended", retaining)).toEqual({ kind: "read" });
    expect(() => captureParityCommand(read, "appended", request)).toThrow();
    expect(() => captureParityCommand(append, "read-back", retaining)).toThrow();
    expect(() => captureParityCommand(commit, "appended", retaining)).toThrow();
    expect(captureParityCommand(commit, "read-back", retaining)).toEqual(commit);
  });

  it("admits exactly the completion read order, scope, and lazy transaction start", () => {
    const snapshot = {
      kind: "snapshot",
      sql: "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position DESC LIMIT 1",
      params: [binding.runId],
    };
    const usage = {
      kind: "usage",
      sql: "SELECT payload FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='usage' ORDER BY position DESC LIMIT 1",
      params: ["test-slot"],
    };
    const evidence = { slot: "test-slot", quoteId: "test-quote", since: null };
    const check = (frame: unknown, state: Parameters<typeof captureCompletionCommand>[1]) =>
      captureCompletionCommand(frame, state, binding.runId, evidence);
    expect(check(snapshot, "preflight")).toBe("snapshot");
    expect(() => check({ ...snapshot, params: ["other-run"] }, "preflight")).toThrow();
    expect(() => check(usage, "snapshot")).toThrow();
    expect(check(usage, "effects")).toBe("usage");
    expect(() => check({ ...usage, params: ["wrong-slot"] }, "effects")).toThrow();
    expect(() => check({ ...usage, sql: usage.sql + " FOR UPDATE" }, "effects")).toThrow();
    expect(() => check({ kind: "begin-retention" }, "effects")).toThrow();
    expect(check({ kind: "begin-retention" }, "acquisitions")).toBe("begin-retention");
    expect(
      captureCompletionCommand({ kind: "begin-retention" }, "effects", binding.runId, {
        ...evidence,
        quoteId: null,
      }),
    ).toBe("begin-retention");
  });

  it("refuses partial and non-disposable configuration before opening a pool", () => {
    expect(captureParityConfig()).toBeUndefined();
    const base = "postgresql://catalog_count_capture_parity:synthetic@127.0.0.1:16543/catalog_count_capture_parity";
    const token = "a".repeat(64);
    const path = process.platform === "win32" ? "C:\\fixture\\journal.exe" : "/fixture/journal";
    expect(captureParityConfig(base, token, path)?.token).toBe(token);
    expect(() => captureParityConfig(base)).toThrow();
    for (const url of [
      base.replace("127.0.0.1", "localhost"),
      base.replace("16543", "5432"),
      base.replace("/catalog_count_capture_parity", "/other"),
      base + "?application_name=blocked",
    ])
      expect(() => captureParityConfig(url, token, path)).toThrow();
    expect(() => captureParityConfig(base, token, "//server/journal")).toThrow();
  });
});

describe.skipIf(config === undefined)("Catalog capture journal same-target parity", () => {
  it("matches the incumbent baseline against one target and rolls back a rejected finishing append", async () => {
    if (!config) throw new Error("Missing disposable Catalog capture opt-in.");
    const pools = createMultiContextTestPools({ fixture: config.url });
    const pool = pools.fixture;
    try {
      const keeper = await pool.connect();
      let owned = false;
      try {
        await assertCaptureParityDatabase(keeper, config.token);
        expect((await keeper.query("SELECT pg_try_advisory_lock(94, 441818) AS held")).rows).toEqual([{ held: true }]);
        await assertCaptureParityDatabase(keeper, config.token);
        await keeper.query(
          [
            countCaptureSchemaSql,
            catalogCountHistorySchemaSql,
            catalogScopeRegistrySchemaSql,
            catalogProviderScopeMappingSchemaSql,
            catalogProviderIntegrationProfileVersionsTableSql,
            `
          CREATE TABLE catalog_scope_sync_batches (status text NOT NULL, budget jsonb NOT NULL, updated_at timestamptz NOT NULL);
          CREATE TABLE catalog_source_observation_integration_durable_jobs (job_kind text NOT NULL);
          CREATE TABLE catalog_source_observation_integration_work_units (unit_id text NOT NULL);`,
          ].join(";\n"),
        );
        owned = true;
        await keeper.query(
          `INSERT INTO catalog_scope_records
          (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name,lifecycle_status,updated_at)
          VALUES ($1,'one-piece','set','one-piece-set','ref-synthetic-op01','OP01','Synthetic set','active','2026-10-13T07:00:00.123456Z')`,
          [captureScope],
        );
        const coordinates = [...countCaptureUnitKeys, "scrydex:one-piece:unrelated"];
        for (const [index, unitKey] of coordinates.entries()) {
          await keeper.query(
            `INSERT INTO catalog_provider_scope_mappings
            (mapping_id,scope_record_id,provider_key,unit_key,set_id,confidence,review_status,policy_version,updated_at)
            VALUES ($1,$2,'scrydex',$3,'OP01','exact',$4,'synthetic','2026-10-13T07:00:00.123456Z')`,
            [
              "synthetic-baseline-" + index,
              captureScope,
              unitKey,
              index === 3 ? "proposed" : index === 1 ? "auto-accepted" : "accepted",
            ],
          );
        }
        await keeper.query(`
          INSERT INTO catalog_scope_sync_batches VALUES ('queued','{"creditedProviderRequestLimits":{"scrydex":2}}','2026-10-13T07:00:00Z');
          INSERT INTO catalog_source_observation_integration_durable_jobs VALUES ('integration'), ('catalog-sync-scope'), ('ignored');
          INSERT INTO catalog_source_observation_integration_work_units VALUES ('synthetic-unit');`);
        const profiles = captureRoster().profiles;
        const insertProfile = async (options: {
          providerKey: string;
          key: string;
          version: string;
          storedKey: string;
          active: boolean;
          executable: unknown;
        }) => {
          await keeper.query(
            `INSERT INTO catalog_provider_integration_profile_versions
              (provider_key,profile_key,profile_version,ingestion_unit_key,lifecycle,active,profile_json,
                source_contract_json,fixture_contract_json,executable_mapping_contract_json)
              VALUES ($1,$2,$3,$4,'active',$5,$6::jsonb,'{}','{}',$7::jsonb)`,
            [
              options.providerKey,
              options.key,
              options.version,
              options.storedKey,
              options.active,
              JSON.stringify({
                catalogFieldMapping: { blueprintKey: "one-piece", categoryKey: "one-piece" },
                supportedScopes: [],
              }),
              options.executable === null ? null : JSON.stringify(options.executable),
            ],
          );
        };
        for (const [index, profile] of profiles.entries()) {
          await insertProfile({
            providerKey: "scrydex",
            key: profile.profileKey,
            version: profile.profileVersion,
            storedKey: index === 0 ? countCaptureUnitKeys[0] : "",
            active: true,
            executable:
              index === 0
                ? { ingestionUnitIdentity: { unitKey: countCaptureUnitKeys[1] } }
                : index === 2
                  ? { ingestionUnitIdentity: { unitKey: countCaptureUnitKeys[2] } }
                  : null,
          });
        }
        const foreign = {
          providerKey: "other",
          key: "irrelevant-card-profile",
          version: "other-version",
          storedKey: countCaptureUnitKeys[1],
          active: true,
          executable: null,
        };
        await insertProfile(foreign);
        await insertProfile({ ...foreign, providerKey: "scrydex", active: false });
        const now = () => captureAt;
        const slot = countAccountSlot("staging", "fixture");
        const observedAt = "2026-10-13T08:00:00.000Z";
        const retainedUsage = {
          remainingCredits: 30,
          totalCredits: 50,
          observedAt,
          attemptState: "checked",
          billingPeriod: {
            startsAt: "2026-10-01T00:00:00.000Z",
            endsAt: "2026-11-01T00:00:00.000Z",
            overageCreditsConsumed: 0,
          },
        };
        const allocation = {
          schemaVersion: "catalog-count-quote-allocation/v1",
          admission: "whole-quote",
          plannedCredits: 5,
          quoteFingerprint: "a".repeat(64),
          authorityFingerprint: "b".repeat(64),
          expiresAt: captureAt,
        };
        await keeper.query(
          `INSERT INTO catalog_scope_sync_count_history (event_id,account_slot,event_kind,quote_id,payload,recorded_at)
          VALUES ('fixture-usage',$1,'usage',NULL,$2::jsonb,$3),
                 ('fixture-allocation',$1,'allocated','fixture-quote',$4::jsonb,'2026-10-13T07:32:00Z'),
                 ('fixture-debit',$1,'debit','fixture-quote','{}','2026-10-13T07:31:00Z'),
                 ('fixture-reflected-debit',$1,'debit','old-quote','{}','2026-10-13T07:30:00Z')`,
          [slot, JSON.stringify(retainedUsage), observedAt, JSON.stringify(allocation)],
        );
        // An empty summary at position 0: both readers fold the retained usage after it.
        await keeper.query(
          `INSERT INTO catalog_scope_sync_count_usage_authority (account_slot,payload,folded_through,updated_at)
          VALUES ($1,$2::jsonb,0,$3)`,
          [slot, JSON.stringify(emptyScrydexUsageAuthority), observedAt],
        );
        const store = createCountCaptureStore(pool, now);
        const authority = createCountStore(pool, slot, now).authority;
        let sends = 0;
        const incumbent = createCountCaptureLifecycle({
          environment: "staging",
          accountRevision: "fixture",
          now,
          store,
          readRoster: (scope) =>
            readCountCaptureRoster(pool, createCatalogProviderIntegrationProfileVersionStore(pool), scope),
          countAuthority: () => authority(),
          readEffects: (at) => readCountCaptureEffects(pool, at),
          observeUsage: async () => {
            sends++;
            throw new Error("Baseline attempted a provider read.");
          },
        });
        const readHistory = async () =>
          (
            await keeper.query<{ payload: Awaited<ReturnType<CountCaptureStore["read"]>> }>(
              "SELECT payload FROM catalog_scope_sync_count_capture_history ORDER BY position",
            )
          ).rows.map(({ payload }) => payload);
        const input = { scopeRecordId: captureScope, authority: captureAuthority() };
        const baseline = await incumbent.baseline(captureSession(), input);
        const history = await readHistory();
        expect(history).toHaveLength(4);
        const notice = await incumbent.initialNotice(captureSession());
        const noticed = await readHistory();
        expect(noticed).toHaveLength(5);
        expect(noticed.slice(0, 4)).toEqual(history);
        // 30 remaining - 1 debit - 2 reserved - (5 allocated - 1 converted).
        expect(baseline.baseline.countAuthority).toMatchObject({ allowed: true, headroom: 23 });
        expect(
          baseline.baseline.units.map(({ profileKey, profileVersion }) => ({ profileKey, profileVersion })),
        ).toEqual(profiles.map(({ profileKey, profileVersion }) => ({ profileKey, profileVersion })));
        expect(baseline.baseline.effects).toMatchObject({
          batches: 1,
          reservations: 1,
          jobs: 1,
          enqueues: 1,
          imports: 1,
        });
        expect(baseline.baseline.units.every((unit) => unit.mappingVersion.endsWith(".123456Z"))).toBe(true);
        const [first, opened] = history;
        if (!first || !opened?.request) throw new Error("Missing incumbent admission or baseline request.");
        const native = (outcome: "baseline" | "refused" | "storage") =>
          replayCaptureJournal(
            pool,
            config.binary,
            {
              runId: first.runId,
              ownerHash: first.ownerHash,
              requestId: opened.request!.requestId,
              phase: "baseline",
              nowMs: Date.parse(captureAt),
              action: { kind: "baseline" },
            },
            undefined,
            {
              scope: captureScope,
              slot,
              outcome,
              usageObservedAtMs: Date.parse(observedAt),
              usageFoldedThrough: "0",
            },
          );
        const reset = async () => {
          await keeper.query("TRUNCATE catalog_scope_sync_count_capture_history RESTART IDENTITY");
          await keeper.query(
            "INSERT INTO catalog_scope_sync_count_capture_history (run_id, owner_hash, payload) VALUES ($1, $2, $3::jsonb)",
            [first.runId, first.ownerHash, JSON.stringify(first)],
          );
        };
        await keeper.query("TRUNCATE catalog_scope_sync_count_capture_history RESTART IDENTITY");
        expect(
          await replayCaptureJournal(
            pool,
            config.binary,
            {
              runId: first.runId,
              ownerHash: first.ownerHash,
              requestId: opened.request.requestId,
              phase: "baseline",
              nowMs: Date.parse(captureAt),
              action: { kind: "baselineCommand", ...input },
            },
            undefined,
            {
              scope: captureScope,
              slot,
              outcome: "baseline",
              usageObservedAtMs: Date.parse(observedAt),
              usageFoldedThrough: "0",
              command: { admitted: first, response: baseline },
            },
          ),
        ).toEqual({ response: baseline });
        expect(await readHistory()).toEqual(history);
        expect(
          await replayCaptureJournal(
            pool,
            config.binary,
            {
              runId: first.runId,
              ownerHash: first.ownerHash,
              requestId: opened.request.requestId,
              phase: "baseline",
              nowMs: Date.parse(captureAt),
              action: { kind: "initialNotice" },
            },
            undefined,
            undefined,
            { before: history.at(-1), written: noticed.at(-1), response: notice },
          ),
        ).toEqual({ response: notice });
        expect(await readHistory()).toEqual(noticed);

        await reset();
        await keeper.query(
          "UPDATE catalog_provider_scope_mappings SET review_status = 'accepted' WHERE mapping_id = $1",
          ["synthetic-baseline-3"],
        );
        expect(await native("refused")).toBe("refused");
        const refused = await readHistory();
        expect(refused).toHaveLength(3);
        expect(refused[2]).toMatchObject({ status: "stopped", baseline: null, sends: [] });
        await keeper.query(
          "UPDATE catalog_provider_scope_mappings SET review_status = 'proposed' WHERE mapping_id = $1",
          ["synthetic-baseline-3"],
        );
        await reset();
        await keeper.query(
          "UPDATE catalog_provider_integration_profile_versions SET active = true WHERE provider_key = $1 AND profile_key = $2",
          ["scrydex", foreign.key],
        );
        expect(await native("refused")).toBe("refused");
        expect(await readHistory()).toEqual(refused);
        await keeper.query(
          "UPDATE catalog_provider_integration_profile_versions SET active = false WHERE provider_key = $1 AND profile_key = $2",
          ["scrydex", foreign.key],
        );
        await reset();
        await keeper.query(`ALTER TABLE catalog_scope_sync_count_capture_history ADD CONSTRAINT fixture_baseline_no_finish
          CHECK (payload->'baseline' = 'null'::jsonb OR payload->'request' <> 'null'::jsonb)`);
        expect(await native("storage")).toBe("storage");
        const rolledBack = await readHistory();
        expect(rolledBack).toEqual(refused);
        expect(sends).toBe(0);
      } finally {
        try {
          if (owned)
            await keeper.query(`DROP TABLE catalog_scope_sync_count_capture_history,catalog_scope_sync_count_history,
            catalog_scope_sync_count_usage_authority,catalog_scope_records,catalog_provider_scope_mappings,catalog_scope_sync_batches,
            catalog_source_observation_integration_durable_jobs,catalog_source_observation_integration_work_units,
            catalog_provider_integration_profile_versions`);
        } finally {
          keeper.release(new Error("Disposable Catalog baseline lease finished."));
        }
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }, 30_000);

  it("commits one debit, seal and receipt across runtimes and rolls back a failing PostgreSQL append", async () => {
    if (!config) throw new Error("Missing disposable Catalog capture opt-in.");
    const { url, token, binary } = config;
    const pools = createMultiContextTestPools({ fixture: url });
    const pool = pools.fixture;
    try {
      const keeper = await pool.connect();
      let owned = false;
      let ownsEvidenceTables = false;
      try {
        await assertCaptureParityDatabase(keeper, token);
        const lease = await keeper.query("SELECT pg_try_advisory_lock(94, 441818) AS held");
        expect(lease.rows).toEqual([{ held: true }]);
        await assertCaptureParityDatabase(keeper, token);
        await keeper.query(countCaptureSchemaSql);
        owned = true;
        const history = () =>
          pool
            .query<{
              payload: unknown;
            }>("SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id = $1 ORDER BY position", [
              binding.runId,
            ])
            .then(({ rows }) => rows.map(({ payload }) => payload));
        const reset = async () => {
          await keeper.query("TRUNCATE catalog_scope_sync_count_capture_history RESTART IDENTITY");
          await keeper.query(
            "INSERT INTO catalog_scope_sync_count_capture_history (run_id, owner_hash, payload) VALUES ($1, $2, $3::jsonb)",
            [binding.runId, binding.ownerHash, JSON.stringify(fixture.before)],
          );
        };
        const store = createCountCaptureStore(pool, () => fixture.at);
        const run = (action: CaptureParityRequest["action"], ownerHash = binding.ownerHash) =>
          replayCaptureJournal(pool, binary, { ...request, ownerHash, action });
        const incumbentDebit = () =>
          store.ledger.debit(binding, {
            category: "usage",
            usage: { purpose: "bootstrap" },
            requestFingerprint: request.action.fingerprint,
          });
        const debited = { ...fixture.before, ...fixture.debit };
        const responded = { ...debited, ...fixture.result };
        const finished = { ...responded, ...fixture.finish };
        const stopped = { ...debited, ...fixture.stop };

        await reset();
        expect(await run(request.action)).toBe("debit:1");
        await store.ledger.result(binding, 1, 204);
        expect(await run({ kind: "finish" })).toBe("finished");
        expect(await history()).toEqual([fixture.before, debited, responded, finished]);
        expect(await store.read(binding.runId)).toEqual(finished);

        await reset();
        expect(await incumbentDebit()).toBe(1);
        expect(await run({ kind: "result", sequence: 1, status: 204 })).toBe("recorded");
        await store.finish(binding);
        expect(await history()).toEqual([fixture.before, debited, responded, finished]);

        const nativeWinner = async (action: CaptureParityRequest["action"], success: string) => {
          const result = await run(action);
          expect([success, "refused"]).toContain(result);
          return result === success;
        };
        const incumbentWinner = (change: Promise<unknown>) =>
          change.then(
            () => true,
            (error: unknown) => {
              if (!(error instanceof CountCaptureStopped)) throw error;
              return false;
            },
          );
        const raceOnce = async (begin: () => [Promise<boolean>, Promise<boolean>], before: unknown[]) => {
          await keeper.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", ["catalog-count-capture"]);
          const outcome = Promise.allSettled(begin());
          try {
            // Both runtime transactions must queue on PostgreSQL's exact lease.
            await expect
              .poll(
                async () => {
                  const { rows } = await keeper.query<{ waiters: number }>(
                    `SELECT count(*)::int AS waiters FROM pg_catalog.pg_locks waiting
               JOIN pg_catalog.pg_locks held USING (locktype, database, classid, objid, objsubid)
               WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory'
                 AND held.granted AND NOT waiting.granted`,
                  );
                  return rows[0]?.waiters;
                },
                { timeout: 2_000, interval: 25 },
              )
              .toBe(2);
            expect(await history()).toEqual(before);
          } finally {
            await keeper.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", ["catalog-count-capture"]);
            await outcome;
          }
          expect(await outcome).toEqual(
            expect.arrayContaining([
              { status: "fulfilled", value: true },
              { status: "fulfilled", value: false },
            ]),
          );
        };
        await reset();
        await raceOnce(
          () => [nativeWinner(request.action, "debit:1"), incumbentWinner(incumbentDebit())],
          [fixture.before],
        );
        expect(await history()).toEqual([fixture.before, debited, stopped]);

        await reset();
        const sealed = await store.seal(binding.ownerHash, seal);
        const retain = { kind: "retain", snapshot: sealed, receipt } as const;
        expect(
          await run({
            ...retain,
            receipt: { ...receipt, attribution: { ...receipt.attribution, runnerRunAttempt: 2 } },
          }),
        ).toBe("refused");
        expect(await history()).toEqual([fixture.before, sealed]);
        expect(await run(retain)).toBe("retained");
        expect(await history()).toEqual([fixture.before, sealed, { ...sealed, receipt }]);

        // Compose real unlocked reads and the locked journal on the same marked fixture.
        // Only the count-history schema and the five queries' effects inputs are needed.
        await keeper.query(
          catalogCountHistorySchemaSql +
            `
          CREATE TABLE catalog_scope_sync_batches (
            status text NOT NULL, budget jsonb NOT NULL, updated_at timestamptz NOT NULL
          );
          CREATE TABLE catalog_source_observation_integration_durable_jobs (job_kind text NOT NULL);
          CREATE TABLE catalog_source_observation_integration_work_units (unit_id text NOT NULL);
          INSERT INTO catalog_source_observation_integration_durable_jobs (job_kind)
            VALUES ('integration'), ('catalog-sync-scope'), ('catalog-sync-scope'), ('unrelated');
          INSERT INTO catalog_source_observation_integration_work_units (unit_id) VALUES ('synthetic-unit');
        `,
        );
        ownsEvidenceTables = true;
        const slot = countAccountSlot("staging", "fixture");
        const fixtures = await captureCloseCases(true, ["full", "stopped"]);
        for (const name of ["full", "stopped"]) {
          const selected = fixtures.find((value) => value.name === name);
          if (!selected) throw new Error("Missing canonical synthetic Catalog completion case.");
          const { snapshot, body, nowMs, ledger } = selected.input;
          const effects = { slot, quoteId: snapshot.quote?.quoteId ?? null, since: null as string | null };
          await keeper.query("TRUNCATE catalog_scope_sync_count_history RESTART IDENTITY");
          if (ledger && snapshot.quote) {
            effects.since = new Date(Date.parse(ledger.usage.observedAt) - 1_800_000).toISOString();
            await keeper.query(
              "INSERT INTO catalog_scope_sync_count_history (event_id, account_slot, event_kind, payload, recorded_at)" +
                " VALUES ('synthetic-usage', $1, 'usage', $2::jsonb, $3)",
              [slot, JSON.stringify({ ...ledger.usage, attemptState: "checked" }), ledger.usage.observedAt],
            );
            for (const item of ledger.acquisitions) {
              await keeper.query(
                "INSERT INTO catalog_scope_sync_count_history" +
                  " (event_id, account_slot, event_kind, quote_id, debit_id, count_kind, payload, recorded_at)" +
                  " VALUES ($1, $2, 'debit', $3, NULL, $4, '{}'::jsonb, $6)," +
                  " ($1 || '-result', $2, 'result', $3, $1, $4, $5::jsonb, $6)",
                [
                  item.debitId,
                  slot,
                  item.quoteId,
                  item.kind,
                  JSON.stringify({ outcome: "complete", evidence: item.evidence }),
                  item.debitedAt,
                ],
              );
            }
          }
          const resetSealed = async () => {
            await keeper.query("TRUNCATE catalog_scope_sync_count_capture_history RESTART IDENTITY");
            await keeper.query(
              "INSERT INTO catalog_scope_sync_count_capture_history (run_id, owner_hash, payload) VALUES ($1, $2, $3::jsonb)",
              [snapshot.runId, snapshot.ownerHash, JSON.stringify(snapshot)],
            );
          };
          const native = (ownerHash = snapshot.ownerHash) =>
            replayCaptureJournal(
              pool,
              binary,
              {
                ...request,
                runId: snapshot.runId,
                ownerHash,
                nowMs,
                action: { kind: "complete", body },
              },
              effects,
            );
          const clock = () => new Date(nowMs).toISOString();
          const unexpected = () => {
            throw new Error("Closing a sealed fixture must not call a provider or planner.");
          };
          const incumbent = createCountCaptureLifecycle({
            environment: "staging",
            accountRevision: "fixture",
            now: clock,
            store: createCountCaptureStore(pool, clock),
            readEffects: (at) => readCountCaptureEffects(pool, at),
            readCountEvidence: (quote) => readCountCaptureEvidence(pool, slot, quote),
            readRoster: unexpected,
            countAuthority: unexpected,
            observeUsage: unexpected,
          });
          await resetSealed();
          expect(await native("0".repeat(64))).toBe("refused");
          const expected = await incumbent.complete(captureSession(), body);
          expect(expected.receipt.schemaVersion).toBe(
            name === "full" ? "scope-sync-count-lifecycle/v1" : "scope-sync-count-lifecycle-stop/v1",
          );
          if ("acquisitions" in expected.receipt) {
            expect(expected.receipt.acquisitions).toHaveLength(2);
            expect(expected.receipt.effects.final).toMatchObject({ jobs: 1, enqueues: 2, imports: 1 });
          }
          await resetSealed();
          expect(await native()).toEqual(expected);
          expect(await native()).toBe("refused");
          expect((await store.read(snapshot.runId)).receipt).toEqual(expected.receipt);
          const { rows } = await keeper.query(
            "SELECT payload FROM catalog_scope_sync_count_capture_history WHERE run_id=$1 ORDER BY position",
            [snapshot.runId],
          );
          expect(rows).toEqual([{ payload: snapshot }, { payload: { ...snapshot, receipt: expected.receipt } }]);
          await resetSealed();
          await keeper.query(
            "ALTER TABLE catalog_scope_sync_count_capture_history ADD CONSTRAINT fixture_no_receipt CHECK (payload->'receipt' = 'null'::jsonb)",
          );
          expect(await native()).toBe("storage");
          expect(await store.read(snapshot.runId)).toEqual(snapshot);
          await keeper.query("ALTER TABLE catalog_scope_sync_count_capture_history DROP CONSTRAINT fixture_no_receipt");
        }

        await reset();
        expect(await run(sealAction)).toBe("sealed");
        expect(await store.read(binding.runId)).toEqual(sealed);
        expect(await store.retainReceipt(sealed, receipt)).toEqual(receipt);
        expect(await history()).toEqual([fixture.before, sealed, { ...sealed, receipt }]);

        await reset();
        await raceOnce(
          () => [nativeWinner(sealAction, "sealed"), incumbentWinner(store.seal(binding.ownerHash, seal))],
          [fixture.before],
        );
        expect(await history()).toEqual([fixture.before, sealed]);
        await raceOnce(
          () => [nativeWinner(retain, "retained"), incumbentWinner(store.retainReceipt(sealed, receipt))],
          [fixture.before, sealed],
        );
        expect(await history()).toEqual([fixture.before, sealed, { ...sealed, receipt }]);

        await reset();
        expect(await run(request.action, "0".repeat(64))).toBe("refused");
        expect(await history()).toEqual([fixture.before]);
        await keeper.query(
          "ALTER TABLE catalog_scope_sync_count_capture_history ADD CHECK (jsonb_array_length(payload->'sends') = 0)",
        );
        expect(await run(request.action)).toBe("storage");
        expect(await history()).toEqual([fixture.before]);
        expect(await store.read(binding.runId)).toEqual(fixture.before);
      } finally {
        try {
          if (ownsEvidenceTables)
            await keeper.query(`DROP TABLE catalog_scope_sync_count_history, catalog_scope_sync_count_usage_authority,
            catalog_scope_sync_batches, catalog_source_observation_integration_durable_jobs,
            catalog_source_observation_integration_work_units`);
          if (owned) await keeper.query("DROP TABLE catalog_scope_sync_count_capture_history");
        } finally {
          // Destroy this session instead of returning a session-level lease to the pool.
          keeper.release(new Error("Disposable Catalog capture lease finished."));
        }
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }, 30_000);
});
