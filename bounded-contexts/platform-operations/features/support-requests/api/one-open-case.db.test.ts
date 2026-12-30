// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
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
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { module as platformOperationsModule } from "../../../index";
import { platformRemedyCapabilities } from "../domain/platform-remedy-policy";
import type { SupportFlowType } from "../domain/common";
import { actorContext, attemptId, buyer, participantFixture, responseSeller } from "./participant-attempt.test-support";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the tests of an order's open support case in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["platform-operations"] as const;
const projectionName = "support-request-projection";
const alreadyOpen = "A support case is already open for this order.";
const late = "2027-10-12T12:00:00.000Z";

describeDb("an order's open support case", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "support_one_open_case");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
    await db().query(
      `INSERT INTO support_order_sources
         (order_id, buyer_account_id, seller_account_id, status, total_amount, created_at, updated_at)
       SELECT 'ord_' || n, $1, 'acc_seller', 'ready-for-fulfillment', 24, now(), now() FROM generate_series(1, 12) n`,
      [buyer.accountId],
    );
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("refuses the other party's case before the pages show the first, and once they do", async () => {
    await open("ord_1", buyer);
    await expect(open("ord_1", responseSeller)).rejects.toThrow(alreadyOpen);
    await project();
    await expect(open("ord_1", responseSeller)).rejects.toThrow(alreadyOpen);
    await expect(open("ord_1", buyer, "second")).rejects.toThrow(alreadyOpen);
    await open("ord_2", responseSeller);
    expect(await casesPerOrder()).toEqual({ ord_1: 1, ord_2: 1 });
  });

  it("stores one case when both parties open at once, and tells the other one so", async () => {
    for (let n = 1; n <= 12; n += 1) {
      const results = await Promise.allSettled([open(`ord_${n}`, buyer), open(`ord_${n}`, responseSeller)]);
      const refused = results.filter((result) => result.status === "rejected");
      expect(refused).toHaveLength(1);
      expect(refused[0]!.reason).toMatchObject({ message: alreadyOpen });
    }
    expect(new Set(Object.values(await casesPerOrder()))).toEqual(new Set([1]));
  });

  it("answers the same attempt sent twice with one case", async () => {
    const [first, second] = await Promise.all([open("ord_1", buyer), open("ord_1", buyer)]);
    expect(second).toEqual(first);
    await project();
    expect(await open("ord_1", buyer)).toEqual(first);
    expect(await casesPerOrder()).toEqual({ ord_1: 1 });
  });

  it("keeps refusing while the pages are rebuilt, and opens a new case once the first is over", async () => {
    const first = await open("ord_1", buyer);
    await project();
    await db().query("TRUNCATE support_request_pages");
    await expect(open("ord_1", responseSeller)).rejects.toThrow(alreadyOpen);

    await fixture().executeParticipant("cancel", { reason: "Solved." }, first.id, "cancel_attempt_0123456789", buyer);
    const second = await open("ord_1", responseSeller);
    await expect(open("ord_1", buyer, "third")).rejects.toThrow(alreadyOpen);
    expect(second.id).not.toBe(first.id);
  });

  it("lets two cases that were both open before this rule be ended, and opens no third", async () => {
    const cases = [await open("ord_1", buyer)];
    await db().query("ALTER TABLE event_store_events DISABLE TRIGGER ALL");
    await db().query(
      "UPDATE event_store_events SET payload = payload || '{\"orderId\":\"ord_2\"}' WHERE event_type = 'support.support-request.opened'",
    );
    cases.push(await open("ord_2", buyer, "other"));
    await project();
    await expect(open("ord_2", responseSeller)).rejects.toThrow(alreadyOpen);
    for (const [index, { id }] of cases.entries()) {
      await expect(open("ord_2", responseSeller, `try_${index}`)).rejects.toThrow(alreadyOpen);
      await fixture().executeParticipant("cancel", { reason: "Solved." }, id, `cancel_${index}_0123456789`, buyer);
      await project();
    }
    await open("ord_2", responseSeller);
  });

  it("goes on past a case that ended after the page was read, and leaves out decided cases", async () => {
    const ended = await open("ord_1", buyer);
    const overdue = await open("ord_2", buyer);
    const decided = await open("ord_3", buyer);
    await project();
    await db().query(
      `UPDATE support_request_pages
       SET status = 'resolved', return_refund_gate_status = 'return-condition-disputed',
           seller_response_due_at = '2026-01-01T00:00:00Z'
       WHERE support_request_id = $1`,
      [decided.id],
    );
    // First in the queue, so the pass meets it before the overdue one.
    await db().query(
      "UPDATE support_request_pages SET seller_response_due_at = '2026-01-02T00:00:00Z' WHERE support_request_id = $1",
      [ended.id],
    );
    await fixture().executeParticipant("cancel", { reason: "Solved." }, ended.id, "cancel_attempt_0123456789", buyer);

    const result = await fixture().runtime.escalateOverdueSupportRequests({ now: late }, actorContext(buyer));
    expect(result).toEqual({ escalated: 1, skipped: 1, capped: false, total: 2 });
    const escalated = await db().query<{ id: string }>(
      `SELECT payload->>'supportRequestId' AS id FROM event_store_events
       WHERE event_type = 'support.support-request.escalated'`,
    );
    expect(escalated.rows).toEqual([{ id: overdue.id }]);
  });

  it("asks for two approvals of a split remedy whatever kind the proposal names", async () => {
    const { id } = await open("ord_1", buyer);
    await project();
    await db().query(
      `UPDATE support_request_pages
       SET status = 'resolved',
           resolution = '{"resolutionType":"full-refund","refundAmount":"24.00","resolvedAt":"2026-10-12T12:00:00.000Z"}'
       WHERE support_request_id = $1`,
      [id],
    );
    const preview = (sellerFundedAmount: string, platformFundedAmount: string, fundingKind: string) =>
      fixture().runtime.previewRemedyProposal({
        supportRequestId: id,
        accountId: "acc_support",
        permissions: Object.values(platformRemedyCapabilities),
        terms: {
          remedy: { kind: "full-refund", amount: "24.00", currencyCode: "usd" },
          allocation: {
            sellerFundedAmount,
            platformFundedAmount,
            currencyCode: "usd",
            fundingKind: fundingKind as never,
          },
          returnDirective: "no-return",
          refundTrigger: "immediate",
          reasonCode: "customer-protection",
          returnExceptionReasonCode: null,
        },
      });
    await expect(preview("12.00", "12.00", "split")).resolves.toMatchObject({
      requiredApprovalCount: 2,
      requiresElevatedApproval: true,
    });
    for (const kind of ["", " split", "Split", "other"])
      await expect(preview("12.00", "12.00", kind)).rejects.toThrow("Say who pays for the remedy");
    for (const kind of ["seller-funded", "platform-funded"])
      await expect(preview("12.00", "12.00", kind)).rejects.toThrow("does not match the amounts");
    await expect(preview("0.00", "24.00", "platform-funded")).resolves.toMatchObject({ requiredApprovalCount: 1 });
    await expect(preview("24.00", "0.00", "")).rejects.toThrow("Say who pays for the remedy");
  });

  const db = () => pools["platform-operations"];
  const fixture = () => participantFixture(createPostgresEventStore({ pool: db() }), db());

  /** Neither flow is bounded by delivery, so no shipments are needed. */
  function open(orderId: string, actor: ResolvedActor, attempt = "") {
    const flowType: SupportFlowType = actor === buyer ? "buyer-cancel-request" : "seller-cannot-fulfill";
    return fixture().executeParticipant(
      "open-support-request",
      { orderId, flowType },
      undefined,
      `${attemptId}_${orderId}${attempt}`,
      actor,
    );
  }

  async function casesPerOrder() {
    const result = await db().query<{ order_id: string; cases: number }>(
      `SELECT payload->>'orderId' AS order_id, count(*)::int AS cases FROM event_store_events
       WHERE event_type = 'support.support-request.opened' GROUP BY 1 ORDER BY 1`,
    );
    return Object.fromEntries(result.rows.map((row) => [row.order_id, row.cases]));
  }

  async function project() {
    const services = platformOperationsModule.createServices(createProjectionAwarePool(db()), {});
    const runners = platformOperationsModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === projectionName)
      .map((subscription) => createSubscriptionRunner("platform-operations", db(), db(), subscription));
    const [group] = resolveModuleProjectionGroups(
      [
        {
          contextName: "platform-operations",
          pool: db(),
          services,
          projectionHandlerSets: [],
          module: {
            ...platformOperationsModule,
            eventSubscriptions: platformOperationsModule.eventSubscriptions?.filter(
              (s) => s.projectionName === projectionName,
            ),
            projectionGroups: platformOperationsModule.projectionGroups?.filter(
              (g) => g.projectionName === projectionName,
            ),
          },
        },
      ],
      runners,
    );
    if (!group) throw new Error(`Missing Platform Operations projection group ${projectionName}.`);
    await syncProjectionGroup(group);
  }
});
