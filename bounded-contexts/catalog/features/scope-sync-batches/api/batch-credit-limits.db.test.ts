import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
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
import { countAccountSlot } from "../read-model/count-store";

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

  async function confirm(scopeRecordIds: string[], limit: number, more: Record<string, number> = {}) {
    const request = {
      selection: { mode: "ids" as const, scopeRecordIds },
      budget: {
        maxScopesPerTurn: 1,
        defaultProviderConcurrency: 10,
        providerConcurrency: { scrydex: 10 },
        creditedProviderRequestLimits: { scrydex: limit },
        ...more,
      },
      context,
    };
    const { planFingerprint, blockers } = await services.scopeSyncBatches.preview(request);
    expect(blockers).toEqual([]);
    return (await services.scopeSyncBatches.confirm({ ...request, planFingerprint })).batchId;
  }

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
});
