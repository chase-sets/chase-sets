import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as fulfillmentModule } from "../../../index";
import { buildFulfillmentReturnShipmentProjectionHandlers } from "./projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const projectionName = "fulfillment-return-shipment-projection";
const returnShipmentId = "rsh_rebuild";

describeDb("a rebuild of the return shipment pages", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["fulfillment"], "return_shipment_rebuild");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await pool.query(composeModuleSchemaSql(fulfillmentModule));
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  it("keeps one entry for each milestone, exception, correction and duplicate scan", async () => {
    await append("requested.v2", {
      remedyId: "rmd_1",
      supportRequestId: "sup_1",
      orderId: "ord_1",
      outboundShipmentId: "shp_1",
      affectedOrderLineIds: ["oli_1"],
      returnDirective: "return-to-platform",
      shipFromSnapshot: {},
      destinationSnapshot: {
        destinationType: "platform-facility",
        facilityId: "fac_east",
        configVersion: "v1",
        selectionPolicyVersion: "facility-selection-v1",
        displayName: "Returns",
        displayInstructions: "Include the packing slip.",
        region: "us-east",
        postalAddress: { city: "Newark", state: "NJ" },
      },
      packageRequirements: {},
      costPayer: "platform",
      costAllocationReference: null,
      shipByDeadlineAt: "2026-06-10T00:00:00.000Z",
      returnByDeadlineAt: "2026-06-20T00:00:00.000Z",
      metadata: { policyVersion: "return-policy-v1", idempotencyKey: "idem-1" },
      requestedAt: "2026-06-01T00:00:00.000Z",
    });
    await append("in-transit-recorded.v1", { occurredAt: "2026-06-03T00:00:00.000Z", detail: "Departed" });
    await append("exception-raised.v1", {
      exceptionType: "damaged",
      notes: "Torn corner",
      raisedAt: "2026-06-04T00:00:00.000Z",
    });
    await append("facility-intake-completed.v1", {
      intake: {
        receivedAt: "2026-06-05T00:00:00.000Z",
        disposition: "completed",
        custodyIdentifier: "bin-1",
        discrepancies: [],
      },
    });
    await append("facility-intake-corrected.v1", {
      correction: {
        custodyIdentifier: "bin-2",
        owner: null,
        nextAction: null,
        correctedAt: "2026-06-06T00:00:00.000Z",
      },
    });
    await append("duplicate-intake-scan-observed.v1", { observedAt: "2026-06-07T00:00:00.000Z" });

    await rebuildProjectionGroup(group());
    const first = await pages();
    expect(first.operator).toMatchObject([
      {
        status: "received",
        milestones: [{ status: "requested" }, { status: "in-transit" }, { status: "received" }],
        exceptions: [{ exceptionType: "damaged" }],
        intake_corrections: [{ custodyIdentifier: "bin-2" }],
        facility_intake: { custodyIdentifier: "bin-2" },
        duplicate_intake_scan_count: 1,
      },
    ]);
    expect(first.customer).toMatchObject([{ status: "received" }]);

    await rebuildProjectionGroup(group());

    expect(await pages()).toEqual(first);
  });

  async function pages() {
    return {
      operator: (await pool.query("SELECT * FROM fulfillment_return_shipment_operator_pages")).rows,
      customer: (await pool.query("SELECT * FROM fulfillment_return_shipment_customer_pages")).rows,
    };
  }

  async function append(fact: string, payload: JsonObject) {
    await createPostgresEventStore({ pool }).appendToStream({
      streamId: `fulfillment.return-shipment-${returnShipmentId}`,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_test",
        audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
      } as EventStoreContext,
      events: [{ eventType: `fulfillment.return-shipment.${fact}`, payload: { returnShipmentId, ...payload } }],
    });
  }

  // The group as the worker builds it: the context's own stream, read by its own handlers.
  function group() {
    const target = createProjectionAwarePool(pool);
    const handlerSet = createProjectionHandlerSet({
      projectionName,
      handlers: buildFulfillmentReturnShipmentProjectionHandlers(target),
    });
    const projectionGroups = fulfillmentModule
      .buildProjectionGroups()
      .filter((candidate) => candidate.projectionName === projectionName);
    const [resolved] = resolveModuleProjectionGroups(
      [
        {
          contextName: "fulfillment",
          pool: target,
          services: {},
          projectionHandlerSets: [handlerSet],
          module: { ...fulfillmentModule, eventSubscriptions: [], buildProjectionGroups: () => projectionGroups },
        },
      ] as never,
      [
        createSubscriptionRunner("fulfillment", target, pool, {
          subscriptionName: `fulfillment.${projectionName}`,
          handlerKind: "projection",
          sourceContextName: "fulfillment",
          projectionName,
          subscriptionVersion: 1,
          handlers: handlerSet.handlers,
          inlineApply: false,
          eventTypes: handlerSet.eventTypes,
          streamPrefixes: ["fulfillment."],
          errorPolicy: handlerSet.errorPolicy,
          order: 0,
        }),
      ],
    );
    if (!resolved) throw new Error(`Missing Fulfillment projection group ${projectionName}.`);
    return resolved;
  }
});
