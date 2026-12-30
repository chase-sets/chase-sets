import { readFileSync } from "node:fs";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as fulfillmentModule } from "../../../../index";
import { buildFulfillmentPaymentDisputeSourceProjectionHandlers } from "./payment-dispute-source";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const runbook = readFileSync(
  new URL("../../../../../../docs/runbooks/fraud-operations.md", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
function documentedSqlAfter(marker: string) {
  const sql = runbook.split(marker)[1]?.split("```sql\n")[1]?.split("```")[0];
  if (!sql) throw new Error(`No SQL after "${marker}".`);
  return sql;
}
const reported = documentedSqlAfter("the disputes as last reported:");
const kept = documentedSqlAfter("the disputes it holds:");
const notLeft = documentedSqlAfter("the shipments that have not left");

type Report = Readonly<Record<string, unknown>>;
const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const report =
  (disputeLifecycleState: string, disputeMessage = "needs_response") =>
  (day: number, more: Report = {}): Report => ({
    paymentId: "pay_1",
    orderIds: ["ord_1", "ord_2"],
    amount: "24.99",
    providerDisputeId: "du_1",
    disputeLifecycleState,
    disputeMessage,
    disputedAt: at(day),
    ...more,
  });
const created = report("created");
const updated = report("updated");
const won = report("won", "won");
const lost = report("lost", "lost");
const asked = report("created", "warning_needs_response");
const askedAndClosed = report("won", "warning_closed");

describeDb("payment disputes in Fulfillment", () => {
  let pools: Readonly<Record<"fulfillment", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "fulfillment_dispute_source");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(fulfillmentModule, pools.fulfillment);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  async function project(reports: readonly Report[]) {
    const handlers = buildFulfillmentPaymentDisputeSourceProjectionHandlers(pools.fulfillment);
    for (const data of reports) {
      await handlers["payments.payment-disputed"]!({ type: "payments.payment-disputed", data } as never);
    }
  }

  /** The Payments query reads an event store, and every context has one. */
  async function record(reports: readonly Report[]) {
    await pools.fulfillment.query(
      "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ('payments.payment-1', $1, now())",
      [reports.length],
    );
    for (const [index, data] of reports.entries()) {
      await pools.fulfillment.query(
        `INSERT INTO event_store_events (
           event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload,
           occurred_at, recorded_at, performed_by_user_id, for_account_id
         ) VALUES ($1, 'payments.payment-1', $2, 'tnt_1', 'payments', 'payment', 'payments.payment-disputed', $3,
           now(), now(), 'usr_1', 'acc_1')`,
        [`evt_${index}`, index + 1, JSON.stringify(data)],
      );
    }
  }

  const rows = async (sql: string) => (await pools.fulfillment.query<Record<string, unknown>>(sql)).rows;

  async function held() {
    const day = (value: unknown) => (value ? new Date(value as string).getUTCDate() : null);
    return (await rows("SELECT * FROM fulfillment_payment_dispute_holds ORDER BY provider_dispute_id")).map((row) => [
      row.state,
      row.amount,
      day(row.disputed_at),
      day(row.ended_at),
    ]);
  }

  it.each<[string, readonly Report[], readonly unknown[]]>([
    ["it is open", [created(1)], ["open", "24.99", 1, null]],
    ["its amount changes", [created(1), updated(3, { amount: "10.00" })], ["open", "10.00", 1, null]],
    ["it is won", [created(1), won(9)], ["won", "24.99", 1, 9]],
    ["it is lost", [created(1), lost(9)], ["lost", "24.99", 1, 9]],
    ["older reports come after the end", [won(9), updated(3, { amount: "10.00" }), created(1)], ["won", "24.99", 1, 9]],
    ["the end is reported twice", [created(1), lost(9), lost(11)], ["lost", "24.99", 1, 9]],
    ["a report has the time of the end", [created(1), won(9), updated(9)], ["won", "24.99", 1, 9]],
    ["it opens again", [created(1), won(9), updated(12)], ["open", "24.99", 1, null]],
    ["the bank only asks", [asked(1)], ["inquiry", "24.99", null, null]],
    ["the bank asks and closes it", [asked(1), askedAndClosed(5)], ["won", "24.99", null, 5]],
    ["an inquiry becomes a dispute", [asked(1), created(4)], ["open", "24.99", 4, null]],
    ["an inquiry is reported after its dispute", [created(4), asked(1)], ["open", "24.99", 4, null]],
    ["an inquiry has the time of its dispute", [created(4), asked(4)], ["open", "24.99", 4, null]],
    [
      "old reports have no state and no dispute id",
      [
        created(1, { disputeLifecycleState: undefined, providerDisputeId: undefined }),
        lost(5, { disputeLifecycleState: undefined, providerDisputeId: undefined }),
      ],
      ["lost", "24.99", 1, 5],
    ],
  ])("keeps what Payments last said when %s", async (_name, reports, expected) => {
    await project(reports);
    expect(await held()).toEqual([expected]);
    // A replay over the rows changes nothing.
    await project(reports);
    expect(await held()).toEqual([expected]);
    await record(reports);
    expect(await rows(kept)).toEqual(await rows(reported));
  });

  it("compares two disputes with Payments and sees a missed report", async () => {
    const reports = [created(1), created(2, { providerDisputeId: "du_2", amount: "5.00" }), lost(8)];
    await record(reports);
    await project(reports.slice(0, 2));
    const [inPayments] = await rows(reported);
    expect(inPayments).toMatchObject({ disputes: 2, open: 1, lost: 1 });
    expect(await rows(kept)).not.toEqual([inPayments]);
    await project(reports.slice(2));
    expect(await rows(kept)).toEqual([inPayments]);
  });

  it("keeps old reports of two payments apart when neither has a dispute id", async () => {
    const reports = [
      created(1, { providerDisputeId: undefined }),
      lost(3, { providerDisputeId: undefined, paymentId: "pay_2", orderIds: ["ord_9"] }),
    ];
    await record(reports);
    await project(reports);
    expect(await rows(reported)).toMatchObject([{ disputes: 2, open: 1, lost: 1 }]);
    expect(await rows(kept)).toEqual(await rows(reported));
  });

  it("agrees with Payments when there is no dispute", async () => {
    expect(await rows(kept)).toEqual(await rows(reported));
  });

  it("counts only shipments that have not left", async () => {
    const shipment = (id: string, orderId: string, status: string, dispatchedAt: string | null = null) =>
      insertShipment(pools.fulfillment, id, orderId, status, dispatchedAt);
    await shipment("shp_1", "ord_1", "packing");
    await shipment("shp_2", "ord_2", "dispatched", at(2));
    await shipment("shp_3", "ord_3", "awaiting-package");
    await shipment("shp_4", "ord_4", "exception", at(2));
    await shipment("shp_5", "ord_5", "cancelled");
    await shipment("shp_6", "ord_6", "awaiting-package");
    await project([
      created(1),
      lost(8, { providerDisputeId: "du_2", orderIds: ["ord_3", "ord_4", "ord_5"] }),
      asked(8, { providerDisputeId: "du_3", orderIds: ["ord_6"] }),
    ]);
    expect(await rows(notLeft)).toEqual([{ open: 1, lost: 1 }]);
  });
});

async function insertShipment(
  pool: PgTransactionalPool,
  shipmentId: string,
  orderId: string,
  status: string,
  dispatchedAt: string | null,
) {
  await pool.query(
    `INSERT INTO fulfillment_shipment_pages (
       shipment_id, order_id, buyer_account_id, seller_account_id, shipping_option, status, package_status,
       created_at, updated_at, dispatched_at
     ) VALUES ($1, $2, 'acc_buyer', 'acc_seller', 'standard', $3, 'awaiting-package', now(), now(), $4)`,
    [shipmentId, orderId, status, dispatchedAt],
  );
}
