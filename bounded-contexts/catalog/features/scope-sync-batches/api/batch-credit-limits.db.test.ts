import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as catalogModule } from "../../../index";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { createCatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/providers/provider-integration-profile-store";
import {
  scrydexCountQuery,
  SCRYDEX_ONE_PIECE_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY as sealedUnit,
  SCRYDEX_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY as cardUnit,
} from "../../source-observations/api/providers/scrydex/adapter";
import { countQueryKey } from "../domain/count-acquisition";
import { countAccountSlot, createCountStore, lockCountHeadroom } from "../read-model/count-store";
import { storeBatchImport } from "../read-model/import-credits";
import { createScopeSyncBatchStore } from "../read-model/store";
import type { ClaimedScopeSyncBatchUnit } from "./worker";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}

const pokemonUnit = "tcgdex:pokemon:single-card:source-observation-import";
const environment = "credit-limits";
const slot = countAccountSlot(environment, "runtime");
const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_catalog_operator", forAccountId: "acc_identity_system" },
} as EventStoreContext;
const day = 86_400_000;
const from = (ms: number) => new Date(Date.now() + ms).toISOString();
const periodUnknown =
  "How many Scrydex credits are left this month is not known. Preview the batch again to read them.";

(databaseBaseUrl ? describe : describe.skip)("the credit limits of a batch when a scope starts (db)", () => {
  let pools: Readonly<Record<"catalog", PgTransactionalPool>>;
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let used: number | null;
  let otherRequests: string[];
  const period = { startsAt: from(-10 * day), endsAt: from(10 * day) };

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "batch_credit_limits");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.catalog;
  });
  afterAll(() => closeMultiContextTestPools(pools));

  beforeEach(async () => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", environment);
    vi.stubEnv("SCRYDEX_API_KEY", "synthetic");
    vi.stubEnv("SCRYDEX_TEAM_ID", "synthetic");
    used = 1_000;
    otherRequests = [];
    // Planning reads the account's usage. Nothing else may be asked.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (!String(input).includes("/account/v1/usage")) {
        otherRequests.push(String(input));
        throw new Error("Unexpected provider request.");
      }
      if (used === null) return Response.json({ error: "denied" }, { status: 503 });
      return Response.json({
        data: {
          credits_remaining: 50_000 - used,
          total_credits_consumed: used,
          overage_credits_consumed: 0,
          period_start: period.startsAt,
          period_end: period.endsAt,
        },
      });
    });
    await resetMultiContextTestSchemas(pools);
    await pool.query(catalogModule.schemaSql);
    await createCatalogProviderIntegrationProfileVersionStore(pool).seedProfileVersions();
    services = createCatalogServices(pool);
    await scope("op1", "one-piece", "OP01");
    await scope("op2", "one-piece", "OP02");
    await scope("pk1", "pokemon", "sv01");
    await counted("OP01", 121);
    await counted("OP02", 121);
  });
  afterEach(() => {
    expect(otherRequests).toEqual([]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function scope(id: string, game: "one-piece" | "pokemon", set: string) {
    const kind = game === "pokemon" ? "expansion" : "set";
    await pool.query(
      `INSERT INTO catalog_scope_records (scope_record_id,product_domain,scope_kind,reference_type_key,reference_record_id,reference_record_key,name,lifecycle_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'active')`,
      [id, game, kind, `${game}-${kind}`, `ref-${id}`, set, `Set ${set}`],
    );
    await pool.query(
      `INSERT INTO catalog_provider_scope_mappings (mapping_id,scope_record_id,provider_key,unit_key,set_id,set_name,confidence,review_status,policy_version)
       VALUES ($1,$2,$3,$4,$5,$6,'exact','accepted','v1')`,
      [
        `mapping-${id}`,
        id,
        ...(game === "pokemon" ? ["tcgdex", pokemonUnit] : ["scrydex", cardUnit]),
        set,
        `Set ${set}`,
      ],
    );
    // A One Piece set also needs its sealed products, which these sets do not have.
    if (game === "one-piece")
      await pool.query(
        `INSERT INTO catalog_provider_scope_mappings (mapping_id,scope_record_id,provider_key,unit_key,confidence,review_status,policy_version,disposition,disposition_reason)
         VALUES ($1,$2,'scrydex',$3,'exact','accepted','v1','no-equivalent','No sealed products.')`,
        [`mapping-${id}-sealed`, id, sealedUnit],
      );
  }

  /** Catalog counted a set's cards. A page has 100 of them, and each page is one request. */
  async function counted(parentValue: string, totalCount: number) {
    const [profile] = (
      await pool.query<{ profile_key: string; profile_version: string }>(
        `SELECT profile_key,profile_version FROM catalog_provider_integration_profile_versions
         WHERE ingestion_unit_key=$1 AND active AND lifecycle='active'`,
        [cardUnit],
      )
    ).rows;
    const query = scrydexCountQuery({
      environment,
      accountRevision: "runtime",
      productDomain: "one-piece",
      profileKey: profile!.profile_key,
      profileVersion: profile!.profile_version,
      unitKey: cardUnit,
      kind: "cards",
      languageCode: "en",
      parentValue,
    });
    const debit = randomUUID();
    const evidence = {
      query,
      validationKind: "page-1-count",
      sourceId: debit,
      totalCount,
      pageSize: 100,
      returnedPage: 1,
      returnedItemCount: Math.min(totalCount, 100),
      observedAt: from(0),
      expiresAt: from(900_000),
    };
    for (const [id, kind, payload] of [
      [debit, "debit", { query, credits: 1 }],
      [randomUUID(), "result", { outcome: "complete", evidence }],
    ] as const)
      await pool.query(
        `INSERT INTO catalog_scope_sync_count_history (event_id,account_slot,event_kind,quote_id,query_key,debit_id,scope_record_id,count_kind,payload,recorded_at)
         VALUES ($1,$2,$3,$4,$5,$6,'op1','cards',$7::jsonb,now())`,
        [
          id,
          slot,
          kind,
          `quote-${debit}`,
          countQueryKey(query),
          kind === "result" ? debit : null,
          JSON.stringify(payload),
        ],
      );
  }

  async function previewed(scopeRecordIds: string[], limit: number, more: Record<string, number> = {}, by = context) {
    const request = {
      selection: { mode: "ids" as const, scopeRecordIds },
      budget: {
        maxScopesPerTurn: 1,
        defaultProviderConcurrency: 10,
        providerConcurrency: { scrydex: 10 },
        creditedProviderRequestLimits: { scrydex: limit },
        ...more,
      },
      context: by,
    };
    const { planFingerprint, blockers } = await services.scopeSyncBatches.preview(request);
    expect(blockers).toEqual([]);
    return { ...request, planFingerprint };
  }

  const confirm = async (...plan: Parameters<typeof previewed>) =>
    (await services.scopeSyncBatches.confirm(await previewed(...plan))).batchId;
  const turn = (claimOwnerId = "credit-limits-worker") =>
    services.scopeSyncBatches.processNextScopeSyncBatch({ claimOwnerId, claimTtlMs: 30_000 });
  const batch = async (batchId: string) => (await services.scopeSyncBatches.get({ batchId, context }))!;
  const standing = async (batchId: string) =>
    Object.fromEntries(
      (await batch(batchId)).units.map((unit) => [unit.scopeRecordId, [unit.state, unit.errorMessage]]),
    );
  /** The provider of every import that was asked for. */
  const imports = async () =>
    (
      await pool.query<{ provider: string }>(
        `SELECT payload->'scope'->>'provider' AS provider FROM catalog_source_observation_integration_durable_jobs
         WHERE job_kind='import' ORDER BY created_at`,
      )
    ).rows.map((row) => row.provider);
  const ended = (status: string, attempts = 1) =>
    pool.query(
      `UPDATE catalog_source_observation_integration_durable_jobs
       SET status=$1,attempt_count=$2,started_at=created_at,completed_at=now() WHERE job_kind='import'`,
      [status, attempts],
    );

  it("starts what the operator confirmed", async () => {
    const batchId = await confirm(["op1", "op2"], 4);
    await turn();
    await turn();
    expect(await imports()).toEqual(["scrydex", "scrydex"]);
    expect(await standing(batchId)).toEqual({ op1: ["running", null], op2: ["running", null] });
  });

  it("refuses a set that has grown past the confirmed limit, and goes on with the others", async () => {
    const batchId = await confirm(["op1", "op2", "pk1"], 4);
    await counted("OP01", 450);
    for (let step = 0; step < 3; step++) await turn();
    expect(await standing(batchId)).toEqual({
      op1: ["failed", "This import takes 5 Scrydex requests. The batch may make 4 and has used 0."],
      op2: ["running", null],
      pk1: ["running", null],
    });
    expect((await imports()).sort()).toEqual(["scrydex", "tcgdex"]);
  });

  it("holds all imports of the batch to its limit together, also one that is tried again", async () => {
    const batchId = await confirm(["op1", "op2"], 4);
    await turn();
    await ended("failed", 2);
    await turn();
    expect(await imports()).toEqual(["scrydex"]);
    expect((await standing(batchId)).op2).toEqual([
      "failed",
      "This import takes 2 Scrydex requests. The batch may make 4 and has used 4.",
    ]);
  });

  it("refuses a set that starts late in a used-up month, and starts it on a retry once credits are back", async () => {
    const batchId = await confirm(["op1", "pk1"], 2);
    used = 49_997;
    await turn();
    await turn();
    // Two counts were made after the read counts from, so one credit is left.
    expect(await standing(batchId)).toEqual({
      op1: ["failed", "This import takes 2 Scrydex requests, and 1 are left this month."],
      pk1: ["running", null],
    });
    expect(await imports()).toEqual(["tcgdex"]);

    // The next period.
    used = 0;
    const [old, next] = [{ ...period }, { startsAt: from(-60_000), endsAt: from(20 * day) }];
    Object.assign(period, next);
    try {
      await pool.query("UPDATE catalog_scope_sync_count_usage_authority SET payload=payload||$1::jsonb", [
        JSON.stringify({ period: { startsAt: from(-30 * day), endsAt: next.startsAt }, resetsAt: next.startsAt }),
      ]);
      await services.scopeSyncBatches.retryUnit({ batchId, scopeRecordId: "op1", context });
      await turn();
    } finally {
      Object.assign(period, old);
    }
    expect((await standing(batchId)).op1).toEqual(["running", null]);
    expect(await imports()).toEqual(["tcgdex", "scrydex"]);
  });

  it("refuses when what the month has left can't be known, and leaves free providers alone", async () => {
    const batchId = await confirm(["op1", "pk1"], 4);
    // An import nobody planned, which has not said what it asks.
    await pool.query(
      `INSERT INTO catalog_source_observation_integration_durable_jobs (job_id,job_kind,status,payload,progress,event_context,attempt_count,started_at,created_at,updated_at)
       VALUES ('job_by_hand','import','running','{"action":"import","scope":{"provider":"scrydex"}}','{}','{}',1,now(),now(),now())`,
    );
    await turn();
    await turn();
    expect(await standing(batchId)).toEqual({ op1: ["failed", periodUnknown], pk1: ["running", null] });
  });

  it("refuses when no complete usage read was kept", async () => {
    const batchId = await confirm(["op1"], 4);
    used = null;
    await pool.query("DELETE FROM catalog_scope_sync_count_usage_authority");
    await pool.query("DELETE FROM catalog_scope_sync_count_history WHERE event_kind='usage'");
    await turn();
    expect(await imports()).toEqual([]);
    expect(await standing(batchId)).toEqual({ op1: ["failed", periodUnknown] });
  });

  it("counts from the last complete usage read when a newer one fails", async () => {
    const batchId = await confirm(["op1"], 4);
    used = null;
    await turn();
    expect(await imports()).toEqual(["scrydex"]);
    expect(await standing(batchId)).toEqual({ op1: ["running", null] });
  });

  it("refuses an import whose cost nobody knows", async () => {
    const batchId = await confirm(["op1"], 4);
    await pool.query("DELETE FROM catalog_scope_sync_count_history WHERE event_kind<>'usage'");
    await pool.query(
      `UPDATE catalog_scope_sync_batch_units
       SET plan=jsonb_set(plan,'{participationPreview,units}',
         (SELECT jsonb_agg(jsonb_set(unit,'{estimate,estimatedRequestCount}','null'))
          FROM jsonb_array_elements(plan->'participationPreview'->'units') AS unit))`,
    );
    await turn();
    expect(await imports()).toEqual([]);
    expect(await standing(batchId)).toEqual({
      op1: [
        "failed",
        "How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch.",
      ],
    });
  });

  it("does not take refused imports for failures of the provider, which would stop the batch", async () => {
    const batchId = await confirm(["op1", "op2", "pk1"], 4, { providerFailureThreshold: 1 });
    await counted("OP01", 450);
    await counted("OP02", 450);
    for (let step = 0; step < 3; step++) await turn();
    expect((await batch(batchId)).circuitOpenProviders).toEqual([]);
    expect((await standing(batchId)).pk1).toEqual(["running", null]);

    // A provider that fails still stops it.
    await services.scopeSyncBatches.retryUnit({ batchId, scopeRecordId: "op1", context });
    await pool.query(
      "UPDATE catalog_scope_sync_batch_units SET state='failed',error_message='Provider failed.' WHERE scope_record_id='pk1'",
    );
    await turn();
    expect((await batch(batchId)).circuitOpenProviders).toEqual(["tcgdex"]);
    expect((await standing(batchId)).op1).toEqual(["queued", null]);
  });

  it("lets two workers start two sets of one batch only as far as the limit goes", async () => {
    const batchId = await confirm(["op1", "op2"], 4);
    await counted("OP01", 250);
    await counted("OP02", 250);
    await Promise.all([turn("one"), turn("two")]);
    expect(await imports()).toEqual(["scrydex"]);
    expect(Object.values(await standing(batchId)).map(([state]) => state)).toEqual(
      expect.arrayContaining(["running", "failed"]),
    );
  });

  describe("one batch at a time asks for a paid set", () => {
    const stored = async () =>
      (await pool.query<{ batch_id: string }>("SELECT batch_id FROM catalog_scope_sync_batches")).rows.map(
        (row) => row.batch_id,
      );
    const units = async () => (await pool.query("SELECT 1 FROM catalog_scope_sync_batch_units")).rows.length;
    const end = (batchId: string, state: "completed" | "failed") =>
      pool.query(
        `WITH ended AS (UPDATE catalog_scope_sync_batches SET status='completed',completed_at=now() WHERE batch_id=$1)
         UPDATE catalog_scope_sync_batch_units SET state=$2,completed_at=now() WHERE batch_id=$1`,
        [batchId, state],
      );
    const refusal = (batchId: string) => ({ code: "scope_sync_batch_overlap", batchId });

    it("answers a repeated confirm with the batch that is queued or running", async () => {
      const request = await previewed(["op1"], 2);
      const { batchId } = await services.scopeSyncBatches.confirm(request);
      expect((await services.scopeSyncBatches.confirm(request)).batchId).toBe(batchId);
      await turn();
      expect((await batch(batchId)).status).toBe("running");
      expect((await services.scopeSyncBatches.confirm(request)).batchId).toBe(batchId);
      expect(await stored()).toEqual([batchId]);
      expect(await imports()).toEqual(["scrydex"]);
    });

    it("stores one batch for two confirms at the same moment", async () => {
      const request = await previewed(["op1"], 2);
      const answers = await Promise.all(Array.from({ length: 4 }, () => services.scopeSyncBatches.confirm(request)));
      expect(new Set(answers.map((answer) => answer.batchId)).size).toBe(1);
      expect(await stored()).toEqual([answers[0]!.batchId]);
      expect(await units()).toBe(1);
    });

    it("refuses another plan with the same paid set, names the batch and stores nothing", async () => {
      const other = {
        ...context,
        audit: { ...context.audit, performedByUserId: "usr_another_operator" },
      } as EventStoreContext;
      const requests = [
        await previewed(["op1"], 9),
        await previewed(["op1", "op2"], 4),
        await previewed(["op1"], 2, {}, other),
      ];
      const batchId = await confirm(["op1"], 2);
      for (const request of requests)
        await expect(services.scopeSyncBatches.confirm(request)).rejects.toMatchObject(refusal(batchId));
      expect(await stored()).toEqual([batchId]);
      expect(await units()).toBe(1);
    });

    it("lets one of two different plans for a set through at the same moment", async () => {
      const requests = [await previewed(["op1"], 2), await previewed(["op1"], 3)];
      const answers = await Promise.allSettled(requests.map((request) => services.scopeSyncBatches.confirm(request)));
      expect(answers.map((answer) => answer.status).sort()).toEqual(["fulfilled", "rejected"]);
      const [batchId] = await stored();
      expect(answers.find((answer) => answer.status === "rejected")).toMatchObject({ reason: refusal(batchId!) });
      expect(await stored()).toHaveLength(1);
    });

    it("leaves other paid sets and free imports of a shared set alone", async () => {
      const first = await confirm(["op1", "pk1"], 2);
      const second = await confirm(["op2", "pk1"], 2);
      expect((await stored()).sort()).toEqual([first, second].sort());
    });

    it("stores a new batch once the one before has ended", async () => {
      const first = await confirm(["op1"], 2);
      await services.scopeSyncBatches.cancel({ batchId: first, context });
      const second = await confirm(["op1"], 2);
      expect(second).not.toBe(first);
      await end(second, "failed");
      expect([first, second]).not.toContain(await confirm(["op1"], 2));
    });

    const statuses = async () =>
      (
        await pool.query<{ status: string }>(
          "SELECT status FROM catalog_source_observation_integration_durable_jobs WHERE job_kind='import' ORDER BY created_at",
        )
      ).rows.map((row) => row.status);
    /** Runs `work` in a transaction that stays open until `meanwhile` has run into it, and `last` before it commits. */
    async function holding(
      work: (db: PgQueryable) => Promise<unknown>,
      meanwhile: () => Promise<unknown>,
      last?: (db: PgQueryable) => Promise<unknown>,
    ) {
      const client = await pool.connect();
      let waiting: Promise<unknown> | undefined;
      try {
        await client.query("BEGIN");
        await work(client);
        waiting = meanwhile();
        await vi.waitFor(
          async () =>
            expect(
              (
                await client.query(
                  "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0",
                )
              ).rows.length,
            ).toBeGreaterThan(0),
          { timeout: 20_000, interval: 50 },
        );
        await last?.(client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      await waiting;
    }
    const start = (claim: ClaimedScopeSyncBatchUnit) =>
      services.sourceObservations.enqueueCatalogSyncRun({
        scope: claim.plan.scope,
        context: claim.context,
        creditLimitBatchId: claim.batchId,
        creditLimitAttempt: claim.attemptCount,
      });
    const cancelRows = async (db: PgQueryable, batchId: string) => {
      await db.query("UPDATE catalog_scope_sync_batch_units SET state='cancelled' WHERE batch_id=$1", [batchId]);
      await db.query("UPDATE catalog_scope_sync_batches SET status='cancelled' WHERE batch_id=$1", [batchId]);
    };

    it("starts no import for a batch that was cancelled while its worker was starting one", async () => {
      const batchId = await confirm(["op1"], 2);
      await holding(
        (db) => lockCountHeadroom(db, slot),
        () => turn(),
        (db) => cancelRows(db, batchId),
      );
      expect((await batch(batchId)).units[0]!.attemptCount).toBe(1);
      expect(await imports()).toEqual([]);
      expect((await batch(batchId)).status).toBe("cancelled");
    });

    it("leaves a cancelled batch cancelled when a worker that was starting its last set reports it", async () => {
      const batchId = await confirm(["op1", "op2"], 9);
      await pool.query("UPDATE catalog_scope_sync_batch_units SET state='completed' WHERE scope_record_id='op1'");
      await holding(
        (db) => lockCountHeadroom(db, slot),
        () => turn(),
        async (db) => {
          await db.query("UPDATE catalog_scope_sync_batch_units SET state='cancelled' WHERE scope_record_id='op2'");
          await db.query("UPDATE catalog_scope_sync_batches SET status='cancelled'");
        },
      );
      expect((await batch(batchId)).units[1]!.attemptCount).toBe(1);
      expect((await batch(batchId)).status).toBe("cancelled");
      await services.scopeSyncBatches.resume({ batchId, context });
      expect((await standing(batchId)).op2![0]).toBe("queued");
    });

    it("keeps a set that was started again from a worker that claimed it before", async () => {
      const batchId = await confirm(["op1"], 2);
      const { repository } = createScopeSyncBatchStore(pool);
      const claim = (await repository.claimNext({ claimOwnerId: "late", claimTtlMs: 30_000 }))!;
      await services.scopeSyncBatches.cancel({ batchId, context });
      await services.scopeSyncBatches.resume({ batchId, context });
      await turn();
      const [started] = (await batch(batchId)).units;
      expect(started).toMatchObject({ state: "running", attemptCount: 2, syncRunId: expect.any(String) });
      await repository.recordRunning({ claim, syncRunId: "late" });
      await repository.recordTerminal({ claim, state: "failed", errorMessage: "late" });
      expect((await batch(batchId)).units[0]).toMatchObject({
        state: "running",
        errorMessage: null,
        syncRunId: started!.syncRunId,
      });
      expect((await batch(batchId)).status).toBe("running");
    });

    it.each(["started again", "taken over", "taken over after its worker died"])(
      "starts no second import for a worker that stalled when its set was %s",
      async (how) => {
        const batchId = await confirm(["op1"], 9);
        const { repository } = createScopeSyncBatchStore(pool);
        const claim = (await repository.claimNext({ claimOwnerId: "stalled", claimTtlMs: 30_000 }))!;
        if (how === "started again") {
          await services.scopeSyncBatches.cancel({ batchId, context });
          await services.scopeSyncBatches.resume({ batchId, context });
          await turn();
        } else {
          await pool.query("UPDATE catalog_scope_sync_batch_units SET claimed_until=now()-interval '1 second'");
          const taken = (await repository.claimNext({ claimOwnerId: "next", claimTtlMs: 30_000 }))!;
          expect(taken.attemptCount).toBe(claim.attemptCount);
          const run = await start(taken);
          if (how === "taken over") await repository.recordRunning({ claim: taken, syncRunId: run.syncRunId });
        }
        expect(await imports()).toEqual(["scrydex"]);
        // The import asked and failed, and its run ended, before the batch looked at it again.
        await ended("failed");
        await pool.query(
          "UPDATE catalog_source_observation_integration_durable_jobs SET status='failed' WHERE job_kind='catalog-sync-scope'",
        );
        const late = await start(claim);
        expect(late.childJobs.map((child) => child.errorMessage)).toEqual(["This batch no longer imports the set."]);
        expect(await imports()).toEqual(["scrydex"]);

        const before = (await batch(batchId)).units[0]!;
        expect(before.syncRunId).not.toBe(late.syncRunId);
        await repository.recordRunning({ claim, syncRunId: late.syncRunId });
        for (const syncRunId of [late.syncRunId, null])
          await repository.recordTerminal({ claim: { ...claim, syncRunId }, state: "failed", errorMessage: "late" });
        expect((await batch(batchId)).units[0]).toMatchObject({
          state: "running",
          errorMessage: null,
          syncRunId: before.syncRunId,
        });
      },
    );

    it("stores a paid import once for a run, also after that import has ended", async () => {
      await confirm(["op1"], 9);
      const claim = (await createScopeSyncBatchStore(pool).repository.claimNext({
        claimOwnerId: "first",
        claimTtlMs: 30_000,
      }))!;
      const { syncRunId } = await start(claim);
      await ended("failed");
      const again = (run: string) => {
        const store = vi.fn(async () => "stored");
        const { batchId, scopeRecordId, attemptCount: attempt, plan } = claim;
        const unit = plan.participationPreview.units.find((entry) => entry.unitKey === cardUnit)!;
        const input = { batchId, scopeRecordId, attempt, syncRunId: run, unit };
        return { store, answer: storeBatchImport(pool, createCountStore(pool, slot), input, store) };
      };
      const same = again(syncRunId);
      await expect(same.answer).rejects.toThrow("This run already asked Scrydex for the set.");
      expect(same.store).not.toHaveBeenCalled();
      const other = again("another-run");
      await expect(other.answer).rejects.toThrow("This batch no longer imports the set.");
      expect(other.store).not.toHaveBeenCalled();
    });

    it("knows whose import it is when a later batch with the set was cancelled too", async () => {
      const first = await confirm(["op1"], 2);
      await services.scopeSyncBatches.cancel({ batchId: first, context });
      const second = await confirm(["op1"], 3);
      await services.scopeSyncBatches.cancel({ batchId: second, context });
      await services.scopeSyncBatches.resume({ batchId: first, context });
      await turn();
      await pool.query("UPDATE catalog_scope_sync_batch_units SET sync_run_id=NULL");
      await cancelRows(pool, first);
      await expect(services.scopeSyncBatches.resume({ batchId: second, context })).rejects.toMatchObject(
        refusal(first),
      );
      await services.scopeSyncBatches.cancel({ batchId: first, context });
      expect(await statuses()).toEqual(["failed"]);
      await services.scopeSyncBatches.resume({ batchId: second, context });
    });

    it("stops an import on cancel that its set is not linked to yet", async () => {
      const cancelled = await confirm(["op1"], 2);
      await turn();
      await pool.query("UPDATE catalog_scope_sync_batch_units SET sync_run_id=NULL");
      await services.scopeSyncBatches.cancel({ batchId: cancelled, context });
      expect(await statuses()).toEqual(["failed"]);
      expect(await confirm(["op1"], 2)).not.toBe(cancelled);
    });

    it("asks Scrydex for nothing that the operator did not confirm", async () => {
      const batchId = await confirm(["op1"], 9);
      await pool.query(
        `UPDATE catalog_provider_scope_mappings AS mapping
         SET set_id=other.set_id,set_name=other.set_name,disposition=other.disposition,disposition_reason=other.disposition_reason
         FROM catalog_provider_scope_mappings AS other
         WHERE mapping.scope_record_id='op1' AND other.scope_record_id='op1' AND other.mapping_id<>mapping.mapping_id`,
      );
      await turn();
      expect(await imports()).toEqual([]);
      expect((await standing(batchId)).op1).toEqual([
        "failed",
        "The set's sources changed after this batch was confirmed. Confirm a new batch to ask Scrydex.",
      ]);
    });

    it("asks for no page once its batch is cancelled, also when the import itself was not", async () => {
      const batchId = await confirm(["op1"], 9);
      await turn();
      await cancelRows(pool, batchId);
      await services.sourceObservations.processNextIntegrationJob({ claimOwnerId: "import", claimTtlMs: 30_000 });
      expect(otherRequests).toEqual([]);
      const { rows } = await pool.query<{ result: unknown }>(
        "SELECT result FROM catalog_source_observation_integration_durable_jobs WHERE job_kind='import'",
      );
      expect(JSON.stringify(rows)).toContain("The batch of this import was cancelled.");
    });

    it("ends an import that is given more pages than it was planned with", async () => {
      const batchId = await confirm(["op1"], 9);
      await turn();
      const usage = globalThis.fetch;
      const pages: string[] = [];
      // Nothing says how many pages there are.
      vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        if (String(input).includes("/account/v1/usage")) return usage(input);
        pages.push(String(input));
        return Response.json({
          data: [{ id: `OP01-${pages.length}`, name: "Synthetic" }],
          next_page: `cards?page=${pages.length + 1}`,
        });
      });
      await services.sourceObservations.processNextIntegrationJob({ claimOwnerId: "import", claimTtlMs: 30_000 });
      // 121 cards are two pages.
      expect(pages).toHaveLength(7);
      const { rows } = await pool.query<{ outcome: unknown; observations: number }>(
        `SELECT result->'outcomes'->0 AS outcome,
                (SELECT count(*)::integer FROM event_store_events
                 WHERE event_type='catalog.source-observation.recorded') AS observations
         FROM catalog_source_observation_integration_durable_jobs WHERE job_kind='import'`,
      );
      expect(rows).toEqual([
        {
          outcome: expect.objectContaining({
            status: "failed",
            observed: 0,
            reason: "Scrydex has more pages than were planned. It was asked 7 times and is not asked again.",
          }),
          observations: 0,
        },
      ]);
      // The worker that imports looked at the batch first.
      await pool.query("UPDATE catalog_scope_sync_batch_units SET claimed_until=now()-interval '1 second'");
      await turn();
      expect((await standing(batchId)).op1).toEqual(["failed", expect.stringContaining("ended partial")]);
    });

    it("starts nothing of a cancelled batch again until its paid import has ended", async () => {
      const batchId = await confirm(["op1", "op2"], 9);
      await turn();
      const { scopeRecordId: importing } = (await batch(batchId)).units.find((unit) => unit.syncRunId)!;
      const idle = importing === "op1" ? "op2" : "op1";
      await cancelRows(pool, batchId);
      const { resume, retryUnit } = services.scopeSyncBatches;
      const again = [
        () => resume({ batchId, context }),
        () => retryUnit({ batchId, scopeRecordId: importing, context }),
        () => retryUnit({ batchId, scopeRecordId: idle, context }),
      ];
      for (const attempt of again) await expect(attempt()).rejects.toMatchObject(refusal(batchId));
      expect((await batch(batchId)).status).toBe("cancelled");
      await services.sourceObservations.processNextIntegrationJob({ claimOwnerId: "import", claimTtlMs: 30_000 });
      expect(otherRequests).toEqual([]);
      await ended("failed");
      await retryUnit({ batchId, scopeRecordId: idle, context });
      expect((await standing(batchId))[idle]![0]).toBe("queued");
    });

    it("tries a failed set again only once its own paid import has ended", async () => {
      const batchId = await confirm(["op1", "op2"], 9);
      await turn();
      await turn();
      await pool.query("UPDATE catalog_scope_sync_batch_units SET state='failed' WHERE scope_record_id='op1'");
      const retry = () => services.scopeSyncBatches.retryUnit({ batchId, scopeRecordId: "op1", context });
      await expect(retry()).rejects.toMatchObject(refusal(batchId));
      await pool.query(
        `UPDATE catalog_source_observation_integration_durable_jobs SET status='failed'
         WHERE job_kind='import' AND payload->>'syncRunId'=(SELECT sync_run_id FROM catalog_scope_sync_batch_units WHERE scope_record_id='op1')`,
      );
      // The import of the other set still runs.
      await retry();
      expect((await standing(batchId)).op1![0]).toBe("queued");
    });

    it.each([true, false])(
      "holds the set while an import of a cancelled batch goes on (linked: %s)",
      async (linked) => {
        const request = await previewed(["op1"], 3);
        const cancelled = await confirm(["op1"], 2);
        await turn();
        if (!linked) await pool.query("UPDATE catalog_scope_sync_batch_units SET sync_run_id=NULL");
        await cancelRows(pool, cancelled);
        await expect(services.scopeSyncBatches.confirm(request)).rejects.toMatchObject(refusal(cancelled));
        await ended("failed");
        expect(await stored()).toEqual([cancelled]);
        expect(await confirm(["op1"], 9)).not.toBe(cancelled);
      },
    );

    it("keeps a batch going when one of its sets is retried while another one ends", async () => {
      const batchId = await confirm(["op1", "op2"], 9);
      await turn();
      await turn();
      await pool.query("UPDATE catalog_scope_sync_batch_units SET state='failed' WHERE scope_record_id='op2'");
      const { repository } = createScopeSyncBatchStore(pool);
      const claim = (await repository.claimNext({ claimOwnerId: "ending", claimTtlMs: 30_000 }))!;
      expect(claim.scopeRecordId).toBe("op1");
      await holding(
        async (db) => {
          await db.query("SELECT 1 FROM catalog_scope_sync_batches WHERE batch_id=$1 FOR UPDATE", [batchId]);
          await db.query("UPDATE catalog_scope_sync_batch_units SET state='queued' WHERE scope_record_id='op2'");
          await db.query("UPDATE catalog_scope_sync_batches SET status='queued'");
        },
        () =>
          withPgTransaction(pool, (tx) =>
            createScopeSyncBatchStore(tx).repository.recordTerminal({ claim, state: "completed", errorMessage: null }),
          ),
      );
      expect((await standing(batchId)).op1![0]).toBe("completed");
      expect((await standing(batchId)).op2![0]).toBe("queued");
      expect(["queued", "running"]).toContain((await batch(batchId)).status);
    });

    it("does not start an ended batch or one of its sets again while another batch holds the set", async () => {
      const cancelled = await confirm(["op1"], 2);
      await services.scopeSyncBatches.cancel({ batchId: cancelled, context });
      const failed = await confirm(["op1", "op2"], 4);
      await end(failed, "failed");
      const holder = await confirm(["op1"], 2);

      await expect(services.scopeSyncBatches.resume({ batchId: cancelled, context })).rejects.toMatchObject(
        refusal(holder),
      );
      await expect(
        services.scopeSyncBatches.retryUnit({ batchId: failed, scopeRecordId: "op1", context }),
      ).rejects.toMatchObject(refusal(holder));
      expect((await batch(cancelled)).status).toBe("cancelled");
      expect((await standing(failed)).op1![0]).toBe("failed");

      await services.scopeSyncBatches.retryUnit({ batchId: failed, scopeRecordId: "op2", context });
      expect((await standing(failed)).op2![0]).toBe("queued");
      await services.scopeSyncBatches.cancel({ batchId: holder, context });
      await services.scopeSyncBatches.retryUnit({ batchId: failed, scopeRecordId: "op1", context });
      expect((await standing(failed)).op1![0]).toBe("queued");
    });
  });
});
