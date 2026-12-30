// @vitest-environment node
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  syncLocalProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as platformOperationsModule } from "../../../index";
import {
  decideSupportRequest,
  evolveSupportRequest,
  initialSupportRequestState,
  type SupportRequestCommand,
  type SupportRequestEvent,
} from "../domain/domain";
import { PLATFORM_REMEDY_LAUNCH_POLICY_VALUE } from "../domain/platform-remedy-policy";
import { buildSupportApi, type SupportApiEnv } from "./http";
import { actorContext, buyer } from "./participant-attempt.test-support";
import { createSupportRequestRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for remedy approver tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["platform-operations"] as const;
const streamId = "support.support-request-sup_1";
const platform = "acc_platform";
const permissions = ["support.platform.view", "support.remedies.propose", "support.remedies.approve-elevated"];

describeDb("who may approve a remedy that needs two approvals", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "support_remedy_approver");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
    await resolvedCase();
    await sync();
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("takes the approvals of two colleagues who work in the proposer's platform account", async () => {
    await expect(propose("usr_ann")).resolves.toMatchObject({ code: 200, status: "approval-pending" });
    await sync();
    expect(await offered("usr_ann")).toBe(false);
    expect(await offered("usr_ben")).toBe(true);
    await expect(approve("usr_ann")).resolves.toMatchObject({
      code: 400,
      error: { message: "Dual control requires an approver distinct from the proposer." },
    });

    await expect(approve("usr_ben")).resolves.toMatchObject({ code: 200, status: "approval-pending" });
    await sync();
    expect(await offered("usr_ben")).toBe(false);
    expect(await offered("usr_cat")).toBe(true);
    // A lost answer: the same person sends the same approval again.
    await expect(approve("usr_ben")).resolves.toMatchObject({ code: 200, status: "approval-pending" });
    expect(await approvers()).toEqual(["usr_ben"]);

    // The page gave both the same key.
    await expect(approve("usr_cat")).resolves.toMatchObject({ code: 200, status: "remedy-in-progress" });
    expect(await approvers()).toEqual(["usr_ben", "usr_cat"]);
  });

  it("counts one person once, whichever account they sign in to", async () => {
    await propose("usr_ann");
    await sync();
    expect(await offered("usr_ann", "acc_other")).toBe(false);
    await expect(approve("usr_ann", "acc_other")).resolves.toMatchObject({ code: 400 });

    await approve("usr_ben");
    await sync();
    expect(await offered("usr_ben", "acc_other")).toBe(false);
    await expect(approve("usr_ben", "acc_other")).resolves.toMatchObject({
      code: 400,
      error: { message: "Each required approval must come from a distinct operator." },
    });
    expect(await approvers()).toEqual(["usr_ben"]);
  });

  const db = () => pools["platform-operations"];
  const store = () => createPostgresEventStore({ pool: db() });
  const services = () =>
    createSupportRequestRuntime({
      eventStore: store(),
      checkpointStore: { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => {} },
      db: db(),
      policies: {
        resolvePolicy: (async () => ({
          value: { ...PLATFORM_REMEDY_LAUNCH_POLICY_VALUE, dualControlAtOrAboveAmount: "10.00" },
          documentId: null,
          effectiveFrom: null,
        })) as never,
      },
    });

  async function send(userId: string, accountId: string, path: string, body?: JsonObject) {
    const app = new Hono<SupportApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { userId, accountId, permissions } as never);
      c.set("context", {
        tenantId: "tnt_identity",
        audit: { performedByUserId: userId, forAccountId: accountId },
      } as never);
      await next();
    });
    app.route("/", buildSupportApi(services()));
    const response = await app.request(
      `/support-requests/ops/sup_1${path}`,
      body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    );
    return { code: response.status, ...((await response.json()) as JsonObject) };
  }
  const reviewed = { reasonCode: "customer-protection", rationale: "Reviewed.", evidenceReferences: ["evidence-1"] };
  const propose = (userId: string) =>
    send(userId, platform, "/remedy-proposals", {
      ...reviewed,
      idempotencyKey: "sup_1:platform-remedy-proposal",
      remedy: { kind: "full-refund", amount: "24.00", currencyCode: "usd" },
      allocation: {
        sellerFundedAmount: "24.00",
        platformFundedAmount: "0.00",
        currencyCode: "usd",
        fundingKind: "seller-funded",
      },
      returnDirective: "return-to-seller",
      refundTrigger: "facility-intake",
    });
  const approve = (userId: string, accountId = platform) =>
    send(userId, accountId, "/remedy-proposals/approve", { ...reviewed, idempotencyKey: "rmd_1:approval" });
  const offered = async (userId: string, accountId = platform) =>
    ((await send(userId, accountId, "")) as { remedy_offer?: { approve?: { allowed: boolean } } }).remedy_offer?.approve
      ?.allowed;

  async function approvers() {
    const result = await db().query<{ user_id: string }>(
      `SELECT payload->'approval'->>'approvedByUserId' AS user_id FROM event_store_events
       WHERE stream_id = $1 AND event_type = 'support.support-request.remedy-approved' ORDER BY stream_version`,
      [streamId],
    );
    return result.rows.map((row) => row.user_id);
  }

  async function resolvedCase() {
    const commands: readonly SupportRequestCommand[] = [
      {
        type: "OpenSupportRequest",
        supportRequestId: "sup_1" as never,
        orderId: "ord_1" as never,
        orderTotalAmount: "24.00",
        buyerAccountId: buyer.accountId as never,
        sellerAccountId: "acc_seller" as never,
        flowType: "product-damaged",
        openedByAccountId: buyer.accountId as never,
        openedByRole: "buyer",
        openedAt: "2026-08-31T12:00:00.000Z",
      },
      {
        type: "ResolveSupportRequest",
        resolutionType: "return-for-refund",
        summary: "Return the item.",
        refundAmount: "24.00",
        resolvedByAccountId: platform as never,
        resolvedByRole: "support",
        resolvedAt: "2026-09-01T12:00:00.000Z",
        responsibility: "undetermined",
        evidenceBasis: { type: "insufficient-evidence", reference: "review-1" },
        responsibilityReasonCode: "product-damaged.conflicting-evidence",
      },
    ];
    let state = initialSupportRequestState;
    const events: SupportRequestEvent[] = [];
    for (const command of commands) {
      const next = decideSupportRequest(state, command);
      events.push(...next);
      state = next.reduce(evolveSupportRequest, state);
    }
    await store().appendToStream({
      streamId,
      expectedVersion: "any",
      context: actorContext(buyer),
      events: events.map((event) => ({ eventType: event.type, payload: event.data as unknown as JsonObject })),
    });
  }

  async function sync() {
    const current = platformOperationsModule.createServices(createProjectionAwarePool(db()), {});
    await syncLocalProjectionGroups({
      contextName: "platform-operations",
      module: platformOperationsModule,
      services: current,
      pool: db(),
      projectionHandlerSets: current.projectors.filter((set) => set.projectionName === "support-request-projection"),
    });
  }
});
