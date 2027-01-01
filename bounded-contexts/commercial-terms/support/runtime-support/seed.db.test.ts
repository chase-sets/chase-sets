import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  createIsolatedPostgresTestSchema,
  type IsolatedPostgresTestSchema,
} from "@chase-sets/event-core-postgres/postgres-db-test-support";
import { buildCreatePolicyDocumentCommand } from "@chase-sets/platform-policy/commands";
import type { PolicyDefinition } from "@chase-sets/platform-policy/define-policy";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import { checkoutProcessingFeePolicy } from "../../features/checkout-processing-fee/domain/policy";
import { marketplaceSalesFeeSchedulePolicy } from "../../features/marketplace-sales-fee/domain/policy";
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
const bootstrap = (pool: IsolatedPostgresTestSchema["pool"]) =>
  seedCommercialTermsDatabase(pool, undefined, {
    enabledDataProfiles: ["critical-bootstrap"],
    environmentName: "test",
  });
const context = {
  tenantId: "tnt_first_policies" as never,
  audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_operator" as never },
};

describeDb("the first commercial terms policies", () => {
  let schema: IsolatedPostgresTestSchema;

  beforeEach(async () => {
    schema ??= await createIsolatedPostgresTestSchema(adminDatabaseUrl!, "terms_first_policies");
    await schema.reset();
    await schema.pool.query(platformPolicySchemaSql);
    await schema.pool.query("TRUNCATE TABLE platform_policy_documents, platform_policy_document_history");
  });

  afterAll(async () => {
    await schema?.close();
  });

  const storedPolicies = async () =>
    (
      await schema.pool.query<{ policy_key: string; status: string }>(
        `SELECT payload->>'policyKey' AS policy_key, payload->>'status' AS status
         FROM event_store_events
         WHERE event_type LIKE 'platform-policy.document.%'
         ORDER BY policy_key, global_position`,
      )
    ).rows.map((row) => [row.policy_key, row.status]);
  const first = policyDefinitions.map(({ policyKey }) => policyKey).sort();

  it("puts each policy in force once in a new environment", async () => {
    await bootstrap(schema.pool);
    await bootstrap(schema.pool);
    expect(await storedPolicies()).toEqual(first.map((policyKey) => [policyKey, "active"]));
  });

  it.each(["active", "inactive"] as const)(
    "adds nothing beside an operator's %s policies while the read model is empty",
    async (status) => {
      const { policies } = createCommercialTermsServices(schema.pool);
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

      await bootstrap(schema.pool);

      expect(await storedPolicies()).toEqual(first.map((policyKey) => [policyKey, status]));
    },
  );

  it("stores one policy when two bootstraps and an operator's change meet", async () => {
    const definition = marketplaceSalesFeeSchedulePolicy;
    const change = () =>
      createCommercialTermsServices(schema.pool).policies.createPolicyDocument(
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

    await Promise.allSettled([bootstrap(schema.pool), change(), bootstrap(schema.pool)]);

    expect((await storedPolicies()).filter(([policyKey]) => policyKey === definition.policyKey)).toHaveLength(1);
  });
});
