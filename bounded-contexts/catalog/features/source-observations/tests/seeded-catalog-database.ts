import { afterAll, beforeAll, beforeEach } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import type { TestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import { seedCatalogDatabase } from "../../../support/authoring-support/seed";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";

export type SeededCatalogDatabase = Readonly<{
  databaseUrl: string;
  pool: PgTransactionalPool;
  services: CatalogServices;
}>;

export type ProvisionCatalogSnapshot = (
  prepare: (pool: PgTransactionalPool) => Promise<unknown>,
) => Promise<TestDatabaseSnapshot>;

/**
 * Gives every test a bootstrapped Catalog database seeded with catalog-integration-bootstrap, and
 * services created on it.
 */
export function useSeededCatalogDatabase(
  provisionSnapshot: ProvisionCatalogSnapshot,
  bind: (fresh: SeededCatalogDatabase) => void,
): void {
  let snapshot: TestDatabaseSnapshot | undefined;

  beforeAll(async () => {
    snapshot = await provisionSnapshot(async (pool) => {
      await bootstrapContextDatabase(catalogModule, pool);
      await seedCatalogDatabase(pool, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
    });
  });

  beforeEach(async () => {
    const pool = await snapshot!.restore();
    bind({
      databaseUrl: snapshot!.databaseUrl,
      pool,
      services: createCatalogServices(createProjectionAwarePool(pool)),
    });
  });

  afterAll(async () => snapshot?.close());
}
