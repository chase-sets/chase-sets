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
});
