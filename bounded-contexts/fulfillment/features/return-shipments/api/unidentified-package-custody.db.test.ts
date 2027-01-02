import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as fulfillmentModule } from "../../../index";
import { RETURN_INTAKE_EVIDENCE_RETENTION_DAYS } from "../domain/facility-intake";
import { buildFulfillmentReturnShipmentProjectionHandlers } from "../read-model/projection";
import { unidentifiedReturnPackageStreamId } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
};
const at = "2026-06-01T00:00:00.000Z";

describeDb("the custody identifier of an unidentified package", () => {
  let pool: PgTransactionalPool;

  const record = (id: string, custodyIdentifier: string, overrides: Record<string, unknown> = {}, db = pool) =>
    fulfillmentModule.createServices(db, {}).returnShipments.unidentifiedPackageCommandHandler({
      streamId: unidentifiedReturnPackageStreamId(id),
      context,
      command: {
        type: "RecordUnidentifiedReturnPackage",
        unidentifiedPackageId: id as never,
        facilityId: "fac_east",
        stationId: "stn_1",
        operatorUserId: "usr_ops",
        receivedAt: at,
        recordedAt: at,
        packageCondition: "intact",
        sealCondition: "intact",
        measuredWeightOunces: null,
        evidence: [
          {
            attachmentId: `att_${id}`,
            storageKey: `return-intake/${id}`,
            contentType: "image/png",
            byteSize: 10,
            sha256: "a".repeat(64),
            uploadedAt: at,
            retentionUntil: new Date(Date.parse(at) + RETURN_INTAKE_EVIDENCE_RETENTION_DAYS * 86_400_000).toISOString(),
            securityScanStatus: "clean",
          },
        ],
        custodyIdentifier,
        notes: null,
        owner: "usr_ops",
        nextAction: "identify",
        ...overrides,
      },
    });
  const stored = async () =>
    (
      await pool.query<{ id: string }>(
        `SELECT payload->>'unidentifiedPackageId' AS id FROM event_store_events
         WHERE event_type = 'fulfillment.unidentified-return-package.recorded.v1' ORDER BY global_position`,
      )
    ).rows.map(({ id }) => id);

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["fulfillment"], "unidentified_custody");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  it("belongs to one package, at any facility, and the refusal names it", async () => {
    await record("urp_1", "bin-1");
    await expect(record("urp_2", " bin-1 ", { facilityId: "fac_west" })).rejects.toThrow(
      "Package urp_1 already has the custody identifier bin-1. Give this package another one.",
    );
    await record("urp_2", "bin-2");
    // The same form sent again still counts as recorded.
    expect((await record("urp_1", "bin-1")).version).toBe(1);
    expect(await stored()).toEqual(["urp_1", "urp_2"]);
  });

  it.each([
    ["another package", "urp_2", "Package urp_1 already has the custody identifier"],
    ["the same form", "urp_1", "concurrency_conflict"],
  ])("is given once when %s is sent at the same moment", async (_name, second, refusal) => {
    let reachedLook = () => {};
    const looked = new Promise<void>((resolve) => (reachedLook = resolve));
    let goOn = () => {};
    const released = new Promise<void>((resolve) => (goOn = resolve));
    /** Stops the first package between the look for its identifier and its own record. */
    const held = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        return {
          release: client.release.bind(client),
          query: async (sql: string, values?: readonly unknown[]) => {
            const result = await client.query(sql, values);
            if (sql.includes("'custodyIdentifier'")) {
              reachedLook();
              await released;
            }
            return result;
          },
        };
      },
    } as unknown as PgTransactionalPool;

    const first = record("urp_1", "bin-1", {}, held);
    await looked;
    const other = record(second, "bin-1").then(
      () => "stored",
      (error: Error & { code?: string }) => `${error.code}: ${error.message}`,
    );
    await expect
      .poll(async () => {
        const { rows } = await pool.query(
          `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        return rows.length;
      })
      .toBe(1);
    goOn();
    await first;
    expect(await other).toContain(refusal);
    expect(await stored()).toEqual(["urp_1"]);
  });

  it("shared by two packages stored before keeps neither off the list", async () => {
    const recorded =
      buildFulfillmentReturnShipmentProjectionHandlers(pool)["fulfillment.unidentified-return-package.recorded.v1"]!;
    for (const id of ["urp_1", "urp_2"]) {
      await recorded(
        {
          data: {
            unidentifiedPackageId: id,
            facilityId: "fac_east",
            stationId: "stn_1",
            operatorUserId: "usr_ops",
            receivedAt: at,
            packageCondition: "intact",
            sealCondition: "intact",
            measuredWeightOunces: null,
            evidence: [],
            custodyIdentifier: "bin-1",
            notes: null,
            owner: "usr_ops",
            nextAction: "identify",
          },
        } as never,
        {} as never,
      );
    }
    const listed = await fulfillmentModule
      .createServices(pool, {})
      .returnShipments.listUnidentifiedPackages("fac_east");
    expect(listed.map((page) => page.unidentified_package_id).sort()).toEqual(["urp_1", "urp_2"]);
  });
});
