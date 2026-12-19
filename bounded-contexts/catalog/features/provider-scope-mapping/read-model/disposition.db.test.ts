import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildProviderScopeMappingProjectionHandlers } from "./projection";
import { catalogProviderScopeMappingSchemaSql } from "./schema";

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeDb("provider scope mapping no-equivalent read model", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      process.env.TEST_DATABASE_URL!,
      ["catalog"],
      "provider_scope_mapping_disposition",
    );
    await ensureMultiContextTestDatabases(process.env.TEST_DATABASE_URL!, urls);
    pool = createMultiContextTestPools(urls).catalog;
    await pool.query(catalogProviderScopeMappingSchemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools({ catalog: pool });
  });

  it("projects an accepted no-equivalent disposition without coordinates", async () => {
    const handlers = buildProviderScopeMappingProjectionHandlers(pool);
    await handlers["catalog.provider-scope-mapping.proposed"]?.({
      streamId: "catalog.provider-scope-mapping-map-no-equivalent",
      data: {
        mappingId: "map-no-equivalent",
        scopeRecordId: "scope-ocg",
        providerKey: "ygoprodeck",
        unitKey: "ygoprodeck:yugioh:single-card:reference-data",
        coordinates: {
          productLineId: null,
          seriesId: null,
          setId: null,
          setName: null,
          language: {},
        },
        confidence: "manual",
        reviewStatus: "proposed",
        provenance: { source: "operator" },
        evidence: {},
        disposition: "no-equivalent",
        dispositionReason: "OCG-only set has no equivalent.",
        actor: "operator",
        policyVersion: "provider-scope-mapping-v1",
      },
      timing: { recordedAt: "2026-12-18T00:00:00.000Z" },
    } as never);
    await handlers["catalog.provider-scope-mapping.accepted"]?.({
      streamId: "catalog.provider-scope-mapping-map-no-equivalent",
      data: {
        reviewStatus: "accepted",
        actor: "operator",
        reason: "confirmed",
        policyVersion: "provider-scope-mapping-v1",
      },
      timing: { recordedAt: "2026-12-18T00:01:00.000Z" },
    } as never);

    const result = await pool.query(
      "SELECT review_status, disposition, disposition_reason, set_id FROM catalog_provider_scope_mappings WHERE mapping_id = $1",
      ["map-no-equivalent"],
    );
    expect(result.rows[0]).toMatchObject({
      review_status: "accepted",
      disposition: "no-equivalent",
      disposition_reason: "OCG-only set has no equivalent.",
      set_id: null,
    });
  });
});
