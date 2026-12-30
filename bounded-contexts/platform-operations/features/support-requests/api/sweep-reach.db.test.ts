// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as platformOperationsModule } from "../../../index";
import { listSupportEvidenceCleanupCandidates } from "../read-model/cleanup-locator";
import { readSupportSweepPosition, serveSupportSweepPage } from "../read-model/sweep-position";
import { actorContext, buyer } from "./participant-attempt.test-support";
import { createSupportRequestRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Support deadline sweep tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const now = "2027-01-10T12:00:00.000Z";
const context = actorContext(buyer);

describeDb("a deadline sweep whose oldest cases cannot move", () => {
  let pools: Readonly<Record<"platform-operations", PgTransactionalPool>>;
  const db = () => pools["platform-operations"];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["platform-operations"], "support_sweep_reach");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it.each([
    ["a silent seller's case", { status: "waiting-on-seller", seller_response_due_at: at(1) }, "escalated"],
    [
      "a reminder to the seller",
      { status: "waiting-on-seller", opened_at: at(1), seller_response_due_at: at(12) },
      "response-reminder-emitted",
    ],
    [
      "an overdue case that waits for the buyer",
      { status: "waiting-on-buyer", seller_response_due_at: at(1) },
      "escalated",
    ],
  ] as const)("reaches %s behind more stuck ones than a pass takes", async (_name, columns, outcome) => {
    // The pages say these wait. Their own events say they ended, so every command for them is refused.
    for (const id of ["sup_a", "sup_b", "sup_c", "sup_d"]) await page(id, columns);
    await openCase("sup_z");
    await page("sup_z", columns);
    const { passes } = await sweepUntil(() => recorded("sup_z", outcome));
    expect(passes).toBe(3);
  });

  it("starts from the oldest case again once it has been through the list", async () => {
    for (const id of ["sup_a", "sup_b", "sup_c"]) await page(id, { seller_response_due_at: at(1) });
    const sweep = () => runtime().sweepSupportRequestDeadlines({ now, limit: 2 }, context);
    await sweep();
    expect(await readSupportSweepPosition(db(), "seller-silence")).toMatchObject({ id: "sup_b" });
    await sweep();
    expect(await readSupportSweepPosition(db(), "seller-silence")).toBeNull();
  });

  it("goes on after a case whose events cannot be read, and names it", async () => {
    await page("sup_a", { seller_response_due_at: at(1) });
    await openCase("sup_z");
    await page("sup_z", { seller_response_due_at: at(2) });
    const store = createPostgresEventStore({ pool: db() });
    const broken: EventStore = {
      ...store,
      readStream: async (input) => {
        if (input.streamId.endsWith("sup_a")) throw new Error("unreadable");
        return store.readStream(input);
      },
    };
    const result = await runtime(broken).sweepSupportRequestDeadlines({ now }, context);
    expect(result).toMatchObject({ examined: 2, failed: 1, failedSupportRequestIds: ["sup_a"] });
    expect(await recorded("sup_z", "escalated")).toBe(true);
  });

  it("does not take a reminder that is not due yet for one that is", async () => {
    await openCase("sup_z");
    await page("sup_early", { opened_at: at(10), seller_response_due_at: at(12) });
    await page("sup_z", { opened_at: at(1), seller_response_due_at: at(13) });
    await runtime().sweepSupportRequestDeadlines({ now, limit: 1 }, context);
    expect(await recorded("sup_z", "response-reminder-emitted")).toBe(true);
  });

  it("reaches an evidence operation behind more retained ones than a run takes", async () => {
    for (const id of ["a", "b", "c", "d", "e"])
      await db().query(
        `INSERT INTO support_evidence_cleanup_locators
           (operation_stream_id, support_request_id, operation_id, state, stream_version, last_activity_at, eligible_at)
         VALUES ($1, 'sup_1', $1, 'open', 1, $2, $2)`,
        [id, at(1)],
      );
    const seen: string[] = [];
    for (let run = 0; run < 3; run++)
      await serveSupportSweepPage(db(), {
        sweep: "evidence-cleanup",
        now,
        limit: 2,
        list: (after) => listSupportEvidenceCleanupCandidates(db(), { now: new Date(now), limit: 2, after }),
        serve: async (candidate) => void seen.push(candidate.operationId),
      });
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
  });

  function at(day: number) {
    return `2027-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  }

  function runtime(eventStore: EventStore = createPostgresEventStore({ pool: db() })) {
    return createSupportRequestRuntime({
      eventStore,
      checkpointStore: { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => {} },
      db: db(),
      now: () => now,
    });
  }

  async function sweepUntil(done: () => Promise<boolean>) {
    for (let passes = 1; passes <= 5; passes++) {
      await runtime().sweepSupportRequestDeadlines({ now, limit: 2 }, context);
      if (await done()) return { passes };
    }
    return { passes: null };
  }

  async function recorded(id: string, type: string) {
    const { rows } = await db().query(
      "SELECT 1 FROM event_store_events WHERE stream_id = $1 AND event_type = 'support.support-request.' || $2",
      [`support.support-request-${id}`, type],
    );
    return rows.length > 0;
  }

  /** A case that still waits for its seller. */
  async function openCase(id: string) {
    await createPostgresEventStore({ pool: db() }).appendToStream({
      streamId: `support.support-request-${id}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "support.support-request.opened",
          payload: {
            supportRequestId: id,
            orderId: "ord_1",
            buyerAccountId: "acc_buyer",
            sellerAccountId: "acc_seller",
            openedByAccountId: "acc_buyer",
            openedByRole: "buyer",
            flowType: "missing-products",
            status: "waiting-on-seller",
            priority: "standard",
            postDeliveryOpenWindowDays: null,
            deliveredAt: null,
            orderTotalAmount: "24.00",
            checklist: [],
            orderReturnContext: [],
            returnInvestigation: null,
            sellerConditionAttestationDueAt: null,
            openedAt: at(1),
            sellerResponseDueAt: at(3),
            supportReviewDueAt: at(4),
          },
        },
      ],
    });
  }

  async function page(id: string, columns: Readonly<Record<string, string>>) {
    const row: Record<string, unknown> = {
      support_request_id: id,
      order_id: "ord_1",
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      flow_type: "missing-products",
      status: "waiting-on-seller",
      opened_at: at(1),
      updated_at: at(1),
      ...columns,
    };
    const { rows } = await db().query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_name = 'support_request_pages' AND table_schema = current_schema()
         AND is_nullable = 'NO' AND column_default IS NULL`,
    );
    for (const { column_name: name, data_type: type } of rows)
      row[name] ??= type === "jsonb" ? "[]" : type === "numeric" ? "0" : type.startsWith("timestamp") ? at(1) : "x";
    const names = Object.keys(row);
    await db().query(
      `INSERT INTO support_request_pages (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(row),
    );
  }
});
