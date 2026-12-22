import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as paymentsModule } from "../../../../index";
import { getPaymentAccountRiskSource } from "../../read-model/queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["payments", "settlement"] as const;
const projectionName = "payments-account-risk-source-projection";

describeDb("a rebuild of the Payments account risk source", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "payments_account_risk_rebuild");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.payments.query(composeModuleSchemaSql(paymentsModule));
    await pools.settlement.query(composeModuleSchemaSql({ schemaSql: "" }));
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("counts each fraud warning and open review once, and keeps the hold", async () => {
    await append("settlement", "settlement.payout-review-hold-1", "settlement.payout-review-hold.placed", {
      factSchemaVersion: 1,
      accountId: "acc_flagged",
      reason: "Manual review",
      source: "operator",
      sourceReference: null,
    });
    await append("payments", "payments.payment-pay_1", "payments.payment-fraud-warning-received", {
      buyerAccountId: "acc_flagged",
      receivedAt: "2026-12-01T10:00:00.000Z",
    });
    await append("payments", "payments.payment-pay_2", "payments.payment-fraud-review-opened", {
      buyerAccountId: "acc_flagged",
      openedAt: "2026-12-01T11:00:00.000Z",
    });
    await append("payments", "payments.payment-pay_3", "payments.payment-fraud-review-opened", {
      buyerAccountId: "acc_cleared",
      openedAt: "2026-12-01T12:00:00.000Z",
    });

    await rebuildProjectionGroup(group());
    const flagged = {
      manual_payout_review: true,
      stripe_fraud_flag: true,
      stripe_fraud_signal_count: 1,
      stripe_review_open_count: 1,
    };
    await expect(risk("acc_flagged")).resolves.toMatchObject(flagged);

    // The review closes after the first pass. A replay over kept rows would
    // reopen it on top of the stored count and leave the account flagged.
    await append("payments", "payments.payment-pay_3", "payments.payment-fraud-review-closed", {
      buyerAccountId: "acc_cleared",
      outcome: "approved",
      closedAt: "2026-12-01T13:00:00.000Z",
    });
    await rebuildProjectionGroup(group());
    await rebuildProjectionGroup(group());

    await expect(risk("acc_flagged")).resolves.toMatchObject(flagged);
    await expect(risk("acc_cleared")).resolves.toMatchObject({
      stripe_fraud_flag: false,
      stripe_fraud_signal_count: 0,
      stripe_review_open_count: 0,
    });
  });

  it("reports its rows as incomplete before the first replay, and from a reset or a crash, until the replay finishes", async () => {
    await append("payments", "payments.payment-pay_1", "payments.payment-fraud-warning-received", {
      buyerAccountId: "acc_flagged",
      receivedAt: "2026-12-01T10:00:00.000Z",
    });
    // A new database holds the stored fact and no row, generation or checkpoint.
    await expect(risk("acc_flagged")).resolves.toMatchObject({ source_incomplete: true, stripe_fraud_flag: false });
    await syncProjectionGroup(group());
    await expect(risk("acc_flagged")).resolves.toMatchObject({ source_incomplete: false, stripe_fraud_flag: true });
    await expect(risk("acc_unknown")).resolves.toMatchObject({ source_incomplete: false, stripe_fraud_flag: false });

    // The reset commits the emptied table and the rebuild's start together.
    await resetProjectionGroup(group());
    await expect(risk("acc_flagged")).resolves.toMatchObject({ source_incomplete: true, stripe_fraud_flag: false });
    await rebuildProjectionGroup(group());
    await expect(risk("acc_flagged")).resolves.toMatchObject({ source_incomplete: false, stripe_fraud_flag: true });

    // A database crash empties the unlogged table and the recovery markers.
    await pools.payments.query("TRUNCATE payments_account_risk_sources, event_projection_recovery_markers");
    await expect(risk("acc_flagged")).resolves.toMatchObject({ source_incomplete: true, stripe_fraud_flag: false });
    await rebuildProjectionGroup(group());
    await expect(risk("acc_flagged")).resolves.toMatchObject({ source_incomplete: false, stripe_fraud_flag: true });
  });

  const risk = (accountId: string) => getPaymentAccountRiskSource(pools.payments, accountId);

  async function append(
    contextName: (typeof contextNames)[number],
    streamId: string,
    eventType: string,
    payload: JsonObject,
  ) {
    await createPostgresEventStore({ pool: pools[contextName] }).appendToStream({
      streamId,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_test",
        audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
      } as EventStoreContext,
      events: [{ eventType, payload }],
    });
  }

  function group() {
    const services = paymentsModule.createServices(createProjectionAwarePool(pools.payments), {});
    const runners = paymentsModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === projectionName)
      .map((subscription) =>
        createSubscriptionRunner(
          "payments",
          pools.payments,
          pools[subscription.sourceContextName as (typeof contextNames)[number]],
          subscription,
        ),
      );
    const [resolved] = resolveModuleProjectionGroups(
      [
        {
          contextName: "payments",
          pool: pools.payments,
          services,
          projectionHandlerSets: [],
          module: {
            ...paymentsModule,
            eventSubscriptions: paymentsModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
            projectionGroups: paymentsModule.projectionGroups?.filter((g) => g.projectionName === projectionName),
          },
        },
      ],
      runners,
    );
    if (!resolved) throw new Error(`Missing Payments projection group ${projectionName}.`);
    return resolved;
  }
});
