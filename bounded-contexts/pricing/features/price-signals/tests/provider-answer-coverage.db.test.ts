import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { mapProviderObservationCapture } from "../domain/provider-observation-mapper";
import {
  latestProviderMarketCapture,
  listProviderListingAskGroups,
  listProviderListingSnapshots,
  listProviderSaleEvidence,
  listProviderWeeklySaleBuckets,
} from "../read-model/provider-observation-queries";
import { commitProviderObservationCapture } from "../read-model/provider-observation-writes";
import { pricingProviderObservationsSchemaSql } from "../read-model/provider-observations-schema";
import { reducedObservationInput } from "./reduced-observation-test-support";

// Issue: https://github.com/chase-sets/chase-sets/issues/14412
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const card = { providerKey: "tcgplayer", catalogItemId: "cat_synthetic" };

describeDb("provider answers that contradict themselves", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["pricing"], "pricing_answer_coverage");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).pricing;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ pricing: pool });
    await pool.query(pricingProviderObservationsSchemaSql);
  });
  afterAll(async () => closeMultiContextTestPools({ pricing: pool }));

  const answered = async (at: string, coverage?: "inconsistent" | "unknown") => {
    const input = reducedObservationInput({ captureStartedAt: at, captureCompletedAt: at });
    const { sales, listings, history } = input.observation;
    const capture = mapProviderObservationCapture(
      coverage
        ? {
            ...input,
            observation: {
              ...input.observation,
              sales: { ...sales, coverage, rows: sales.rows.map((row) => ({ ...row, purchasePrice: "90.00" })) },
              listings: { ...listings, coverage, rows: listings.rows.map((row) => ({ ...row, price: "90.00" })) },
              history: {
                ...history,
                coverage,
                rows: history.rows.map((row) => ({
                  ...row,
                  buckets: row.buckets.map((bucket) => ({ ...bucket, marketPrice: "90.00" })),
                })),
              },
            },
          }
        : input,
    );
    expect(await commitProviderObservationCapture(pool, capture)).toBe("committed");
    return capture.header.captureId;
  };
  const evidence = async () => ({
    sales: await listProviderSaleEvidence(pool, { ...card, soldSince: "2020-01-01T00:00:00.000Z" }),
    weekly: await listProviderWeeklySaleBuckets(pool, {
      ...card,
      weekStartSince: "2020-01-01",
      asOf: "2026-09-03T00:00:00.000Z",
    }),
    snapshots: await listProviderListingSnapshots(pool, { ...card, observedSince: "2020-01-01" }),
  });

  it.each(["inconsistent", "unknown"] as const)(
    "leaves every price as it was after a later %s answer",
    async (coverage) => {
      // Alone, it prices nothing.
      await answered("2026-09-01T00:00:00.000Z", coverage);
      expect(await evidence()).toEqual({ sales: [], weekly: [], snapshots: [] });

      const good = await answered("2026-09-01T01:00:00.000Z");
      const before = await evidence();
      expect(before.sales).not.toEqual([]);
      expect(before.weekly).not.toEqual([]);
      expect(before.snapshots).not.toEqual([]);
      const contradictory = await answered("2026-09-01T02:00:00.000Z", coverage);
      expect(await evidence()).toEqual(before);

      const asOf = "2026-09-01T03:00:00.000Z";
      expect(await latestProviderMarketCapture(pool, { ...card, asOf })).toMatchObject({ captureId: contradictory });
      const usable = (usableListingsSince: string) =>
        latestProviderMarketCapture(pool, { ...card, asOf, usableListingsSince });
      expect(await usable("2026-09-01T01:00:00.000Z")).toMatchObject({ captureId: good });
      expect(await usable("2026-09-01T01:00:00.001Z")).toBeNull();
      // What was read stays on record.
      expect(await listProviderListingAskGroups(pool, { ...card, captureId: contradictory })).not.toEqual([]);
    },
  );

  it("takes the next good answer after one that contradicts itself", async () => {
    await answered("2026-09-01T01:00:00.000Z");
    await answered("2026-09-01T02:00:00.000Z", "inconsistent");
    const next = await answered("2026-09-01T03:00:00.000Z");
    const { weekly, snapshots } = await evidence();
    expect(new Set([...weekly, ...snapshots].map((row) => row.captureId))).toEqual(new Set([next]));
  });
});
