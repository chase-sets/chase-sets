import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as settlementModule } from "../../../index";
import { createPayoutReconciliationJobs } from "./payout-reconciliation-jobs";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;
const context = {
  tenantId: "ten_1" as never,
  audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_seller" as never },
};

describeDb("an operator's payout reconciliation job", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "payout_reconciliation_jobs");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.settlement.query(settlementModule.schemaSql);
    await pools.settlement.query(
      `INSERT INTO settlement_payout_pages (
         payout_id, account_id, amount, requested_amount, net_amount, currency_code, status, requested_at, updated_at
       ) VALUES ('pyo_1', 'acc_seller', 5.00, 5.00, 5.00, 'usd', 'in-transit', now(), now())`,
    );
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  const jobs = () => createPayoutReconciliationJobs({ db: pools.settlement }, {} as never);
  const count = async (table: string) =>
    Number((await pools.settlement.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);

  it("is stored together with a unit for each payout", async () => {
    const job = await jobs().enqueuePayoutReconciliationJob({}, context);
    await expect(jobs().getPayoutReconciliationJob(job.jobId)).resolves.toMatchObject({ status: "queued" });
    expect(await count("settlement_payout_reconciliation_work_units")).toBe(1);
    expect(await count("settlement_payout_reconciliation_job_events")).toBe(1);
  });

  it("is not stored when its units are not", async () => {
    await pools.settlement.query(
      `CREATE FUNCTION refuse_unit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no units'; END $$;
       CREATE TRIGGER refuse_unit BEFORE INSERT ON settlement_payout_reconciliation_work_units
       FOR EACH ROW EXECUTE FUNCTION refuse_unit()`,
    );
    await expect(jobs().enqueuePayoutReconciliationJob({}, context)).rejects.toThrow("no units");
    expect(await count("settlement_payout_reconciliation_jobs")).toBe(0);
    expect(await count("settlement_payout_reconciliation_job_events")).toBe(0);
  });

  it("fails the one payout whose claims kept running out, and checks the others", async () => {
    await pools.settlement.query(
      `INSERT INTO settlement_payout_pages (
         payout_id, account_id, amount, requested_amount, net_amount, currency_code, status, requested_at, updated_at
       ) SELECT id, 'acc_seller', 5.00, 5.00, 5.00, 'usd', 'in-transit', now(), now() FROM unnest(ARRAY['pyo_2', 'pyo_3']) AS id`,
    );
    await pools.settlement.query("UPDATE settlement_payout_pages SET provider_payout_reference = 'po_' || payout_id");
    const asked: string[] = [];
    const worker = createPayoutReconciliationJobs({ db: pools.settlement }, {
      reconcileProviderPayout: async (input: { providerPayoutReference: string }) => {
        asked.push(input.providerPayoutReference);
        return { ignored: false };
      },
    } as never);
    const job = await worker.enqueuePayoutReconciliationJob({}, context);
    // Ten workers in a row died with pyo_1 and nine with pyo_2. Those that had pyo_3 gave it back each time.
    await pools.settlement.query(
      `UPDATE settlement_payout_reconciliation_work_units
       SET attempt_count = 10,
           state = CASE unit_id WHEN 'pyo_3' THEN 'queued' ELSE 'running' END,
           claim_owner_id = CASE unit_id WHEN 'pyo_3' THEN NULL ELSE 'lost-worker' END,
           claim_token = CASE unit_id WHEN 'pyo_1' THEN 'durable-job-claim_lost~9' WHEN 'pyo_2' THEN 'durable-job-claim_lost~8' END,
           claimed_until = CASE unit_id WHEN 'pyo_3' THEN NULL ELSE now() - interval '1 hour' END
       WHERE job_id = $1`,
      [job.jobId],
    );

    while ((await worker.processNextPayoutReconciliationJob({ claimOwnerId: "worker", claimTtlMs: 60_000 })) > 0);

    expect(asked).toEqual(["po_pyo_2", "po_pyo_3"]);
    const units = await pools.settlement.query(
      `SELECT unit_id, state, error_message, attempt_count FROM settlement_payout_reconciliation_work_units
       WHERE job_id = $1 ORDER BY unit_id`,
      [job.jobId],
    );
    const failed = "Payout reconciliation failed.";
    expect(units.rows).toEqual([
      { unit_id: "pyo_1", state: "failed", error_message: failed, attempt_count: 11 },
      { unit_id: "pyo_2", state: "completed", error_message: null, attempt_count: 11 },
      { unit_id: "pyo_3", state: "completed", error_message: null, attempt_count: 11 },
    ]);
    await expect(worker.getPayoutReconciliationJob(job.jobId)).resolves.toMatchObject({
      status: "completed",
      result: {
        checked: 3,
        reconciled: 2,
        errors: [{ payoutId: "pyo_1", message: failed, code: "internal" }],
      },
    });
    const runs = await pools.settlement.query("SELECT status, error_count FROM settlement_reconciliation_runs");
    expect(runs.rows).toEqual([{ status: "completed-with-errors", error_count: 1 }]);
  });
});
