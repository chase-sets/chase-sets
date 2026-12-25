import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import { module as fulfillment } from "../../../index";
import { createChannelShippingPreferences, type ChannelShippingPreferencesView } from "../api/shipping-preferences";

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;
const mine = {
  maxLetterCards: 15,
  envelopeWeightOunces: 0.5,
  parcelPackingWeightOunces: 2.5,
  expeditedService: "GroundAdvantage",
} as const;
const seller = (accountId: string) => ({
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: accountId as never },
});

/** Hosted PostgreSQL coverage. Never run this file on a workstation. */
describeDb("channel shipping preferences (hosted DB)", () => {
  let pool: PgTransactionalPool;
  // A service per call, as separate requests on separate servers have.
  const service = () =>
    createChannelShippingPreferences({
      store: createPostgresEventStore({ pool }),
      policy: async () => defaultPostagePolicy,
    });

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["fulfillment"], "channel_shipping_preferences");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillment, pool);
  });

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ fulfillment: pool });
  });

  it("keeps what each account saved, and refuses a save that missed a change", async () => {
    expect(await service().read("acc_one")).toMatchObject({ saved: false, version: 0 });
    const first = (await service().save(seller("acc_one"), {
      version: 0,
      preferences: mine,
    })) as ChannelShippingPreferencesView;
    expect(first).toMatchObject({ saved: true, preferences: mine });
    expect(await service().read("acc_one")).toEqual(first);
    expect(await service().read("acc_two")).toMatchObject({ saved: false });

    const next = { ...mine, maxLetterCards: 12, envelopeWeightOunces: 0.3 };
    const second = await service().save(seller("acc_one"), { version: first.version, preferences: next });
    expect(second).toMatchObject({ preferences: next });
    expect(
      await service().save(seller("acc_one"), {
        version: first.version,
        preferences: { ...mine, expeditedService: "Priority" },
      }),
    ).toEqual({ error: "preferences_changed" });
    expect(await service().read("acc_one")).toEqual(second);
  });

  it("stores one of two saves made at once, and one event for the same save sent twice", async () => {
    const twice = await Promise.all(
      [0, 1].map(() => service().save(seller("acc_one"), { version: 0, preferences: mine })),
    );
    expect(twice[0]).toMatchObject({ saved: true, preferences: mine });
    expect(twice[1]).toEqual(twice[0]);

    const rivals = await Promise.all(
      [3, 4].map((maxLetterCards) =>
        service().save(seller("acc_two"), { version: 0, preferences: { ...mine, maxLetterCards } }),
      ),
    );
    expect(rivals.filter((result) => "error" in result)).toEqual([{ error: "preferences_changed" }]);
    const kept = rivals.find((result) => !("error" in result));
    expect(await service().read("acc_two")).toEqual(kept);
  });
});
