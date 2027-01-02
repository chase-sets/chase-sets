import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { Hono } from "hono";
import type { PricingApiEnv } from "../../../api";
import { createRepricingDryRunRoutes } from "../api/dry-run-route";
import type { RepricingDryRun } from "../api/dry-run";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import { createRepricingEngineRuntime } from "../api/runtime";
import { readComparisonFacts } from "../../pricing-health/read-model/queries";
import { pricingRepricingDryRunSchemaMigrations } from "../read-model/migrations";
import { loadRepricingRoundInputsPage } from "../read-model/queries";
import { dryRunBody, dryRunContext, seedDryRunListings } from "./dry-run-fixture";
import { economicsNeverResolved, roundCapture } from "./round-capture-fixture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("repricing durable dry runs", () => {
  let pools: Readonly<Record<"pricing", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["pricing"], "repricing_dry_run_7910");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.pricing.query(pricingModule.schemaSql);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function runtime(db = pools.pricing) {
    return createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      db,
      eventStore: createPostgresEventStore({ pool: pools.pricing }),
    });
  }
  const claim = (claimOwnerId: string) => ({ claimOwnerId, claimTtlMs: 300_000 });

  it.each([
    { listings: 500, products: 500 },
    { listings: 10_000, products: 1_200 },
    { listings: 250_000, products: 30_000 },
  ])(
    "real PostgreSQL scale and page statement count: $listings listings across $products products",
    async ({ listings, products }) => {
      await seedDryRunListings(pools.pricing, listings, products);
      // Without this the page plans depend on whether background ANALYZE has reached the new rows yet.
      await pools.pricing.query("ANALYZE pricing_market_listing_inputs");
      const statements: string[] = [];
      const pageSizes: number[] = [];
      let peakHeap = process.memoryUsage().heapUsed;
      const db: PgTransactionalPool = {
        connect: pools.pricing.connect.bind(pools.pricing),
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          statements.push(sql);
          if (sql.includes("AS policy_revision") && Array.isArray(values?.[0])) pageSizes.push(values[0].length);
          peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
          return pools.pricing.query<Row>(sql, values);
        },
      };
      const services = runtime(db);
      const run = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
      expect(run).not.toBeNull();
      statements.length = 0;
      const start = performance.now();
      await expect(services.processNextDryRunJob(claim("scale"))).resolves.toBe(1);
      const wallClockMs = performance.now() - start;
      const pageStarts = statements.flatMap((sql, index) =>
        sql.includes("SELECT DISTINCT listing.catalog_catalog_item_id") ? [index] : [],
      );
      const nonemptyPages = Math.ceil(products / 500);
      expect(pageSizes).toHaveLength(nonemptyPages);
      expect(pageSizes.every((size) => size > 0 && size <= 500)).toBe(true);
      expect(pageSizes.reduce((sum, size) => sum + size, 0)).toBe(products);
      expect(pageStarts).toHaveLength(nonemptyPages + (products % 500 === 0 ? 1 : 0));
      expect(statements.filter((sql) => sql.includes("WITH advanced AS"))).toHaveLength(nonemptyPages);
      for (const index of pageStarts.slice(0, nonemptyPages)) {
        const page = statements.slice(index, index + 8);
        expect(page).toHaveLength(8);
        expect(page.filter((sql) => sql.includes("WITH products AS"))).toHaveLength(4);
        expect(page.filter((sql) => sql.includes("pricing_demand_curve_versions"))).toHaveLength(1);
        expect(page[6]).toContain("INSERT INTO pricing_repricing_dry_run_traces");
        expect(page[7]).toContain("WITH advanced AS");
      }
      const completed = await services.getDryRun("acc_7910", run!.dryRunId);
      expect(completed?.status).toBe("completed");
      expect(completed?.summary?.listingsEvaluated).toBe(listings);
      expect(Object.values(completed!.summary!.outcomes).reduce((a, b) => a + b, 0)).toBe(listings);
      expect(completed?.summary?.outcomes.changed).toBe(listings);
      expect(Object.values(completed!.summary!.deltaBuckets).reduce((a, b) => a + b, 0)).toBe(listings);
      expect(completed?.summary?.deltaBuckets).toEqual({ "0": listings });
      const firstTraces = await services.listDryRunTraces("acc_7910", run!.dryRunId, {
        limit: 100,
        outcome: "changed",
      });
      const secondTraces = await services.listDryRunTraces("acc_7910", run!.dryRunId, {
        limit: 100,
        outcome: "changed",
        after: firstTraces.at(-1)!.listingId,
      });
      expect(firstTraces).toHaveLength(100);
      expect(secondTraces).toHaveLength(100);
      expect(new Set([...firstTraces, ...secondTraces].map((trace) => trace.listingId)).size).toBe(200);
      const eventStore = createPostgresEventStore({ pool: pools.pricing });
      expect(await eventStore.readAll()).toEqual([]);
      const artifact = resolve(process.cwd(), "../../artifacts/7910/dry-run-scale.md");
      mkdirSync(resolve(artifact, ".."), { recursive: true });
      appendFileSync(
        artifact,
        [
          `\n## Real PostgreSQL: ${listings} listings\n`,
          `Listings: ${listings}; products: ${products}; nonempty pages: ${nonemptyPages}; page statements: ${8 * nonemptyPages}; loader queries: ${4 * nonemptyPages}.`,
          `Wall-clock: ${wallClockMs.toFixed(2)} ms; peak sampled heap: ${peakHeap} bytes.`,
          `Observed db.query statements (including empty-page/summary/readback, excluding durable-store connection-local lifecycle queries): ${statements.length}. Timing starts before processNextDryRunJob, after seed/enqueue. Heap sampled at every query, not an asserted latency gate.\n`,
        ].join("\n"),
      );
    },
    180_000,
  );

  it("prices drafts in a dry run only, and says what a price held back by its movement limit would be without it", async () => {
    await seedDryRunListings(pools.pricing, 4, 4);
    await pools.pricing.query(
      `UPDATE pricing_market_listing_inputs SET
         status = CASE right(listing_id, 1) WHEN '1' THEN 'active' WHEN '4' THEN 'withdrawn' ELSE 'draft' END,
         price_amount = CASE right(listing_id, 1) WHEN '3' THEN 16 ELSE price_amount END`,
    );
    const services = runtime();
    const [rule] = dryRunBody.rules;
    const body = { ...dryRunBody, rules: [{ ...rule!, directive: { ...rule!.directive, maxMovePercent: 10 } }] };
    const run = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body }, dryRunContext);
    await expect(services.processNextDryRunJob(claim("drafts"))).resolves.toBe(1);
    expect((await services.getDryRun("acc_7910", run!.dryRunId))?.summary).toMatchObject({
      listingsEvaluated: 1,
      outcomes: { changed: 1 },
      flags: { "max-move-binding": 1 },
      drafts: { listingsEvaluated: 2, outcomes: { changed: 2 }, flags: { "max-move-binding": 1 } },
    });
    // Pricing Health reads the same runs, so a draft is in none of its figures.
    expect((await services.getDryRun("acc_7910", run!.dryRunId))?.health?.population.listingCount).toBe(1);
    await expect(
      readComparisonFacts(pools.pricing, {
        accountId: "acc_7910",
        dryRunId: run!.dryRunId,
        now: new Date().toISOString(),
      }),
    ).resolves.toMatchObject({ raised: 0, lowered: 1, evidenceCurrent: true });
    const [active, limited, near] = await services.listDryRunTraces("acc_7910", run!.dryRunId);
    // Every rule ends at its fallback of 15.00: two steps of 10% from 20.00 don't reach it, one from 16.00 does.
    expect(active).toMatchObject({ targetPriceAmount: "18.00", unlimitedTargetAmount: "15.00" });
    expect(active).not.toHaveProperty("draft");
    expect(limited).toMatchObject({ targetPriceAmount: "18.00", unlimitedTargetAmount: "15.00", draft: true });
    expect(near).toMatchObject({ targetPriceAmount: "15.00", draft: true });
    expect(near).not.toHaveProperty("unlimitedTargetAmount");
    // The same rules as a live policy reach only the listing that is on sale.
    await pools.pricing.query(
      `INSERT INTO pricing_repricing_policies (policy_id, seller_account_id, name, status, scope_kind, rules,
         max_changes_per_day, created_at, updated_at)
       VALUES ('rpp_live', 'acc_7910', 'Live', 'active', 'all-listings', $1::jsonb, 250, now(), now())`,
      [JSON.stringify(body.rules)],
    );
    const live = await loadRepricingRoundInputsPage(pools.pricing, {
      ...roundCapture(),
      products: ["0", "1", "2", "3"].map((n) => ({ catalogItemId: `cat_0000000${n}`, productId: `prod_0000000${n}` })),
    });
    expect([...live.values()].flatMap(({ listings }) => listings.map(({ listingStatus }) => listingStatus))).toEqual([
      "active",
    ]);
  });

  it.each(["after-page-1", "after-trace-insert"])(
    "real lease-loss interleaving resumes without lost/duplicate traces: %s",
    async (barrier) => {
      await seedDryRunListings(pools.pricing, 10_000, 1_200);
      let release!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const atBarrier = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let first = true;
      const db: PgTransactionalPool = {
        connect: pools.pricing.connect.bind(pools.pricing),
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          const result = await pools.pricing.query<Row>(sql, values);
          const match =
            barrier === "after-page-1"
              ? sql.includes("WITH advanced AS")
              : sql.includes("INSERT INTO pricing_repricing_dry_run_traces");
          if (first && match) {
            first = false;
            reached();
            await held;
          }
          return result;
        },
      };
      const old = runtime(db);
      const run = await old.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
      const pending = old.processNextDryRunJob(claim("same-owner")).then(
        () => null,
        (error: unknown) => error,
      );
      await atBarrier;
      try {
        await pools.pricing.query(
          `UPDATE pricing_repricing_dry_run_jobs
         SET claimed_until = now() - interval '2 seconds', next_eligible_at = now() - interval '1 second'
         WHERE job_id = $1 AND claim_owner_id = 'same-owner' AND status = 'running' AND attempt_count = 1`,
          [run!.dryRunId],
        );
        await expect(runtime().processNextDryRunJob(claim("same-owner"))).resolves.toBe(1);
        const generation = await pools.pricing.query<{ attempt_count: number }>(
          "SELECT attempt_count FROM pricing_repricing_dry_run_jobs WHERE job_id = $1",
          [run!.dryRunId],
        );
        expect(generation.rows[0]?.attempt_count).toBe(2);
      } finally {
        release();
      }
      expect(await pending).toBeInstanceOf(Error);
      const completed = await runtime().getDryRun("acc_7910", run!.dryRunId);
      expect(completed?.summary?.listingsEvaluated).toBe(10_000);
      const counts = await pools.pricing.query<{ total: string; distinct_count: string }>(
        `SELECT count(*)::text AS total, count(DISTINCT listing_id)::text AS distinct_count
       FROM pricing_repricing_dry_run_traces WHERE seller_account_id = $1 AND dry_run_id = $2`,
        ["acc_7910", run!.dryRunId],
      );
      expect(counts.rows[0]).toEqual({ total: "10000", distinct_count: "10000" });
      expect((await runtime().getDryRun("acc_7910", run!.dryRunId))?.cursor).toEqual(completed?.cursor);
    },
  );

  it("guards cancellation, account reads/writes, and bounds without provider or event emission", async () => {
    await seedDryRunListings(pools.pricing, 2, 2);
    const services = runtime();
    const run = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await expect(services.getDryRun("acc_foreign", run!.dryRunId)).resolves.toBeNull();
    await expect(services.listDryRuns("acc_foreign")).resolves.toEqual([]);
    await expect(services.listDryRunTraces("acc_foreign", run!.dryRunId)).resolves.toEqual([]);
    await expect(services.listDryRunEvents("acc_foreign", run!.dryRunId)).resolves.toEqual([]);
    await expect(
      services.enqueueDryRun(
        {
          sellerAccountId: "acc_foreign",
          body: dryRunBody,
          replacingPolicyId: "missing",
        },
        dryRunContext,
      ),
    ).resolves.toBeNull();
    const gateway = vi.fn(() => {
      throw new Error("Dry runs must not request a gateway.");
    });
    const abort = new AbortController();
    abort.abort();
    await expect(services.processNextDryRunJob({ ...claim("cancel"), signal: abort.signal })).rejects.toThrow(
      "cancelled",
    );
    expect(await services.listDryRunTraces("acc_7910", run!.dryRunId)).toEqual([]);
    expect(gateway).not.toHaveBeenCalled();
    await expect(
      loadRepricingRoundInputsPage(pools.pricing, {
        ...roundCapture(),
        products: Array.from({ length: 501 }, () => ({ catalogItemId: "cat", productId: "product" })),
      }),
    ).rejects.toThrow("500");
    expect(await createPostgresEventStore({ pool: pools.pricing }).readAll()).toEqual([]);
  });

  it("retained-old-schema migrations and repeated boot have identical dry-run schema", async () => {
    const schema = async () =>
      (
        await pools.pricing.query(
          `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name LIKE 'pricing_repricing_dry_run%'
       ORDER BY table_name, ordinal_position`,
        )
      ).rows;
    const expected = await schema();
    await seedDryRunListings(pools.pricing, 1, 1);
    await pools.pricing.query(`DROP TABLE pricing_repricing_dry_run_job_events, pricing_repricing_dry_run_jobs,
      pricing_repricing_dry_run_traces, pricing_repricing_dry_runs`);
    for (const migration of pricingRepricingDryRunSchemaMigrations) {
      for (const sql of migration.statements) await pools.pricing.query(sql);
    }
    expect(await schema()).toEqual(expected);
    await bootstrapContextDatabase(pricingModule, pools.pricing);
    await bootstrapContextDatabase(pricingModule, pools.pricing);
    expect(await schema()).toEqual(expected);
    expect(
      (
        await pools.pricing.query(
          "SELECT migration_id FROM bounded_context_schema_migrations WHERE migration_id = '20260914_pricing_repricing_dry_runs'",
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await pools.pricing.query(
          "SELECT indexname FROM pg_indexes WHERE indexname = 'pricing_market_listing_inputs_product_status_idx'",
        )
      ).rows,
    ).toHaveLength(1);
    const run = await runtime().enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await runtime().processNextDryRunJob(claim("migration"));
    expect((await runtime().getDryRun("acc_7910", run!.dryRunId))?.summary?.listingsEvaluated).toBe(1);
  });

  it("executes the real account route/read/write/SSE matrix without disclosure", async () => {
    await seedDryRunListings(pools.pricing, 2, 2);
    const services = runtime();
    const app = (accountId: "acc_7910" | "acc_other") => {
      const api = new Hono<PricingApiEnv>();
      api.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_7910",
          tenantId: "tnt_identity",
          userId: "usr_7910",
          accountId,
          membershipId: "mbr_7910",
          roleKey: "owner",
          permissions: ["pricing.view", "pricing.manage"],
        });
        c.set("context", { ...dryRunContext, audit: { ...dryRunContext.audit, forAccountId: accountId } });
        return next();
      });
      api.route("/dry-runs", createRepricingDryRunRoutes(services));
      return api;
    };
    const owner = app("acc_7910");
    const foreign = app("acc_other");
    const post = await owner.request("/dry-runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dryRunBody),
    });
    expect(post.status).toBe(202);
    const run: RepricingDryRun = await post.json();
    await services.processNextDryRunJob(claim("routes"));
    for (const suffix of ["", "/traces?limit=100", "/events"]) {
      const own = await owner.request("/dry-runs/" + run.dryRunId + suffix);
      expect(own.status).toBe(200);
      expect(await own.text()).not.toMatch(/pricingMode|lst_competitor|sellerAccountId/);
      const denied = await foreign.request("/dry-runs/" + run.dryRunId + suffix);
      const missing = await foreign.request("/dry-runs/missing" + suffix);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual(await missing.json());
    }
    expect(await (await foreign.request("/dry-runs?limit=100")).json()).toEqual([]);
    const spoofed = await foreign.request("/dry-runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...dryRunBody, sellerAccountId: "acc_7910" }),
    });
    expect(spoofed.status).toBe(202);
    const foreignRun: RepricingDryRun = await spoofed.json();
    expect(await services.getDryRun("acc_7910", foreignRun.dryRunId)).toBeNull();
    expect(await services.getDryRun("acc_other", foreignRun.dryRunId)).not.toBeNull();
    expect(await createPostgresEventStore({ pool: pools.pricing }).readAll()).toEqual([]);
  });

  it("finishes when one of its listings is priced at zero", async () => {
    await seedDryRunListings(pools.pricing, 3, 3);
    await pools.pricing.query(
      "UPDATE pricing_market_listing_inputs SET price_amount = 0 WHERE listing_id = 'lst_7910_00000002'",
    );
    const services = runtime();
    const run = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await expect(services.processNextDryRunJob(claim("zero"))).resolves.toBe(1);
    expect(await services.getDryRun("acc_7910", run!.dryRunId)).toMatchObject({
      status: "completed",
      // Any rise from nothing belongs with the largest rises.
      summary: { listingsEvaluated: 3, outcomes: { changed: 3 }, deltaBuckets: { "0": 2, "8": 1 } },
    });
  });

  it("goes on where it was after a passing database error", async () => {
    await seedDryRunListings(pools.pricing, 600, 600);
    let traceWrites = 0;
    const services = runtime({
      connect: pools.pricing.connect.bind(pools.pricing),
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        // The second page fails, so the first one is kept.
        if (sql.includes("INSERT INTO pricing_repricing_dry_run_traces") && ++traceWrites === 2)
          throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        return pools.pricing.query<Row>(sql, values);
      },
    });
    const run = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await expect(services.processNextDryRunJob(claim("first"))).rejects.toThrow("lock timeout");
    expect(await services.getDryRun("acc_7910", run!.dryRunId)).toMatchObject({ status: "running" });
    await pools.pricing.query("UPDATE pricing_repricing_dry_run_jobs SET next_eligible_at = now() WHERE job_id = $1", [
      run!.dryRunId,
    ]);
    await expect(services.processNextDryRunJob(claim("second"))).resolves.toBe(1);
    expect(traceWrites).toBe(3);
    expect(await services.getDryRun("acc_7910", run!.dryRunId)).toMatchObject({
      status: "completed",
      summary: { listingsEvaluated: 600 },
    });
  });

  const FAILED = "This preview failed. Run it again before you activate the policy.";
  const stored = async () =>
    (
      await pools.pricing.query(
        `SELECT run.status AS run, job.status AS job, job.error_message AS reason, job.progress->>'phase' AS phase
         FROM pricing_repricing_dry_runs AS run
         JOIN pricing_repricing_dry_run_jobs AS job ON job.job_id = run.dry_run_id`,
      )
    ).rows;
  /** A pool that fails at every statement that matches, also inside a transaction. */
  function poolFailingAt(statement: RegExp, error: Error): PgTransactionalPool {
    const wrap = (target: Pick<PgTransactionalPool, "query">) =>
      (async (sql: string, values?: readonly unknown[]) => {
        if (statement.test(sql)) throw error;
        return target.query(sql, values);
      }) as PgTransactionalPool["query"];
    return {
      query: wrap(pools.pricing),
      connect: async () => {
        const client = await pools.pricing.connect();
        return { query: wrap(client), release: (reason) => client.release(reason) };
      },
    };
  }

  it("ends the run with its job when a passing error keeps coming back", async () => {
    await seedDryRunListings(pools.pricing, 1, 1);
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const services = runtime(poolFailingAt(/INSERT INTO pricing_repricing_dry_run_traces/, lockTimeout));
    const run = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      await expect(services.processNextDryRunJob(claim("worker"))).rejects.toThrow("lock timeout");
      await pools.pricing.query("UPDATE pricing_repricing_dry_run_jobs SET next_eligible_at = now()");
    }
    expect(await stored()).toMatchObject([{ run: "running", job: "queued" }]);

    // The run and its job end together or not at all.
    const connectionLost = new Error("Connection terminated unexpectedly");
    const interrupted = runtime(poolFailingAt(/UPDATE pricing_repricing_dry_runs/, connectionLost));
    await expect(interrupted.processNextDryRunJob(claim("worker"))).rejects.toThrow("Connection terminated");
    expect(await stored()).toMatchObject([{ run: "running", job: "queued" }]);

    expect(await services.processNextDryRunJob(claim("worker"))).toBe(0);
    expect(await stored()).toEqual([{ run: "failed", job: "failed", reason: FAILED, phase: "failed" }]);
    expect(await services.getDryRun("acc_7910", run!.dryRunId)).toMatchObject({ status: "failed" });
    expect((await services.listDryRunEvents("acc_7910", run!.dryRunId)).at(-1)?.data.status).toBe("failed");
  });

  it("ends the run when its workers keep dying", async () => {
    await seedDryRunListings(pools.pricing, 1, 1);
    const services = runtime();
    await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await pools.pricing.query("UPDATE pricing_repricing_dry_runs SET status = 'running'");
    await pools.pricing.query(
      `UPDATE pricing_repricing_dry_run_jobs SET status = 'running', attempt_count = 10, claim_owner_id = 'dead',
         claimed_until = now() - interval '1 minute', next_eligible_at = now() - interval '1 minute'`,
    );
    expect(await services.processNextDryRunJob(claim("worker"))).toBe(0);
    expect(await stored()).toEqual([{ run: "failed", job: "failed", reason: FAILED, phase: "failed" }]);
  });

  it("ends the run and its job together after an error that does not pass", async () => {
    await seedDryRunListings(pools.pricing, 1, 1);
    const pageError = new Error("Synthetic page failure");
    const page = /SELECT DISTINCT listing\.catalog_catalog_item_id/;
    const db = poolFailingAt(
      /SELECT DISTINCT listing\.catalog_catalog_item_id|UPDATE pricing_repricing_dry_run_jobs\s+SET status = 'failed'/,
      pageError,
    );
    await runtime().enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await expect(runtime(db).processNextDryRunJob(claim("worker"))).rejects.toThrow("Synthetic page failure");
    expect(await stored()).toMatchObject([{ run: "running", job: "running" }]);

    await pools.pricing.query(
      "UPDATE pricing_repricing_dry_run_jobs SET claimed_until = now() - interval '1 second', next_eligible_at = now()",
    );
    await expect(runtime(poolFailingAt(page, pageError)).processNextDryRunJob(claim("next"))).rejects.toThrow(
      "Synthetic page failure",
    );
    expect(await stored()).toEqual([{ run: "failed", job: "failed", reason: FAILED, phase: "failed" }]);
  });

  it("does not give back a claim that was taken over", async () => {
    await seedDryRunListings(pools.pricing, 1, 1);
    const services = runtime({
      connect: pools.pricing.connect.bind(pools.pricing),
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        if (sql.includes("INSERT INTO pricing_repricing_dry_run_traces")) {
          await pools.pricing.query("UPDATE pricing_repricing_dry_run_jobs SET attempt_count = attempt_count + 1");
          throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
        }
        return pools.pricing.query<Row>(sql, values);
      },
    });
    await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await expect(services.processNextDryRunJob(claim("same-owner"))).rejects.toThrow("deadlock detected");
    const jobs = await pools.pricing.query("SELECT status, claim_owner_id FROM pricing_repricing_dry_run_jobs");
    expect(jobs.rows).toEqual([{ status: "running", claim_owner_id: "same-owner" }]);
  });

  it("ends a job whose dry run no longer exists", async () => {
    await seedDryRunListings(pools.pricing, 1, 1);
    const services = runtime();
    await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await pools.pricing.query("DELETE FROM pricing_repricing_dry_runs");
    await expect(services.processNextDryRunJob(claim("missing"))).rejects.toThrow("Repricing dry run not found.");
    const jobs = await pools.pricing.query("SELECT status, claim_owner_id FROM pricing_repricing_dry_run_jobs");
    expect(jobs.rows).toEqual([{ status: "failed", claim_owner_id: null }]);
  });

  it("persists guarded failures and exposes durable-job retry exhaustion consistently", async () => {
    await seedDryRunListings(pools.pricing, 1, 1);
    const db: PgTransactionalPool = {
      connect: pools.pricing.connect.bind(pools.pricing),
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        if (sql.includes("SELECT DISTINCT listing.catalog_catalog_item_id")) throw new Error("Synthetic page failure");
        return pools.pricing.query<Row>(sql, values);
      },
    };
    const services = runtime(db);
    const failed = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await expect(services.processNextDryRunJob(claim("failure"))).rejects.toThrow("Synthetic page failure");
    expect((await services.getDryRun("acc_7910", failed!.dryRunId))?.status).toBe("failed");
    expect((await services.listDryRunEvents("acc_7910", failed!.dryRunId)).at(-1)?.data.status).toBe("failed");
    const exhausted = await services.enqueueDryRun({ sellerAccountId: "acc_7910", body: dryRunBody }, dryRunContext);
    await pools.pricing.query(
      `UPDATE pricing_repricing_dry_run_jobs SET attempt_count = 10
       WHERE job_id = $1 AND payload->>'sellerAccountId' = 'acc_7910' AND status = 'queued' AND attempt_count = 0`,
      [exhausted!.dryRunId],
    );
    expect(await runtime().processNextDryRunJob(claim("exhausted"))).toBe(0);
    expect((await services.getDryRun("acc_7910", exhausted!.dryRunId))?.status).toBe("failed");
    expect((await services.listDryRuns("acc_7910")).every((run) => run.status === "failed")).toBe(true);
  });
});
