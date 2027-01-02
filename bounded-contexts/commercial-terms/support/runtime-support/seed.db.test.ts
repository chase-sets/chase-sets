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
import { buildCreatePolicyDocumentCommand } from "@chase-sets/platform-policy/commands";
import type { PolicyDefinition } from "@chase-sets/platform-policy/define-policy";
import { checkoutProcessingFeePolicy } from "../../features/checkout-processing-fee/domain/policy";
import { marketplaceSalesFeeSchedulePolicy } from "../../features/marketplace-sales-fee/domain/policy";
import { module as contextModule } from "../../index";
import { seedCommercialTermsDatabase } from "./seed";
import { createCommercialTermsServices } from "./services";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;
const policyDefinitions = [
  marketplaceSalesFeeSchedulePolicy,
  checkoutProcessingFeePolicy,
] as unknown as readonly PolicyDefinition<unknown>[];
const bootstrap = (pool: PgTransactionalPool) =>
  seedCommercialTermsDatabase(pool, undefined, {
    enabledDataProfiles: ["critical-bootstrap"],
    environmentName: "test",
  });
const context = {
  tenantId: "tnt_first_policies" as never,
  audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_operator" as never },
};

describeDb("the first commercial terms policies", () => {
  let pools: Readonly<Record<"commercial-terms", PgTransactionalPool>>;
  const pool = () => pools["commercial-terms"];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["commercial-terms"], "terms_first_policies");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(contextModule, pool());
  });

  afterAll(async () => closeMultiContextTestPools(pools));

  const storedPolicies = async () =>
    (
      await pool().query<{ policy_key: string; status: string }>(
        `SELECT payload->>'policyKey' AS policy_key, payload->>'status' AS status
         FROM event_store_events
         WHERE event_type LIKE 'platform-policy.document.%'
         ORDER BY policy_key, global_position`,
      )
    ).rows.map((row) => [row.policy_key, row.status]);
  const first = policyDefinitions.map(({ policyKey }) => policyKey).sort();

  it("puts each policy in force once in a new environment", async () => {
    await bootstrap(pool());
    await bootstrap(pool());
    expect(await storedPolicies()).toEqual(first.map((policyKey) => [policyKey, "active"]));
  });

  it.each(["active", "inactive"] as const)(
    "adds nothing beside an operator's %s policies while the read model is empty",
    async (status) => {
      const { policies } = createCommercialTermsServices(pool());
      for (const [index, definition] of policyDefinitions.entries()) {
        // A random id, as every document had before ids were derived.
        await policies.commandHandler({
          streamId: `platform-policy.document-pol_operator_${index}`,
          command: buildCreatePolicyDocumentCommand(definition, {
            documentId: `pol_operator_${index}`,
            value: definition.defaultValue,
            status,
            effectiveFrom: "2026-08-01T00:00:00.000Z",
            effectiveUntil: null,
            actorUserId: "usr_operator",
          }),
          context,
        });
      }

      await bootstrap(pool());

      expect(await storedPolicies()).toEqual(first.map((policyKey) => [policyKey, status]));
    },
  );

  it("stores one policy when two bootstraps and an operator's change meet", async () => {
    const definition = marketplaceSalesFeeSchedulePolicy;
    const change = () =>
      createCommercialTermsServices(pool()).policies.createPolicyDocument(
        definition,
        {
          value: definition.defaultValue,
          status: "active",
          effectiveFrom: "2026-08-01T00:00:00.000Z",
          effectiveUntil: null,
          actorUserId: "usr_operator",
        },
        context,
      );

    // The operator's change may be refused; neither bootstrap may fail over it.
    const [firstBootstrap, , secondBootstrap] = await Promise.allSettled([
      bootstrap(pool()),
      change(),
      bootstrap(pool()),
    ]);

    expect([firstBootstrap, secondBootstrap]).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: undefined },
    ]);

    expect((await storedPolicies()).filter(([policyKey]) => policyKey === definition.policyKey)).toHaveLength(1);
  });
});
