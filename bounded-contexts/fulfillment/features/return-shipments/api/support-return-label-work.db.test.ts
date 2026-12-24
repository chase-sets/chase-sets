import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as fulfillmentModule } from "../../../index";
import {
  claimSupportReturnLabelWork,
  finishSupportReturnLabelWork,
  queueSupportReturnLabelWork,
} from "../read-model/support-return-label-work";
import {
  recordReturnShipmentLabelOperationFailed,
  recordReturnShipmentLabelOperationPending,
} from "../read-model/label-operations";
import { FulfillmentDomainError } from "../domain/common";
import { createSupportReturnLabelWorker } from "./support-return-label-work";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_system" as never, forAccountId: "acc_buyer" as never },
};
const resolvedAt = "2026-07-15T12:00:00.000Z";

describeDb("return labels queued by support cases", () => {
  let pool: PgTransactionalPool;
  const issueForResolution = vi.fn();
  const voidForCancellation = vi.fn();
  const run = (params?: { limit?: number }) =>
    createSupportReturnLabelWorker({ db: pool, workflow: { issueForResolution, voidForCancellation } })(params);
  const issue = (supportRequestId: string) =>
    queueSupportReturnLabelWork(pool, {
      supportRequestId,
      operation: "issue",
      flowType: "return-request",
      resolvedAt,
      context,
    });
  const cancel = (supportRequestId: string) =>
    queueSupportReturnLabelWork(pool, {
      supportRequestId,
      operation: "void",
      flowType: null,
      resolvedAt: null,
      context,
    });
  const makeDue = () =>
    pool.query("UPDATE fulfillment_support_return_label_work SET due_at = now() WHERE due_at IS NOT NULL");
  const work = async () =>
    (
      await pool.query(
        `SELECT support_request_id || ':' || operation AS id, attempts,
                round(extract(epoch FROM due_at - now()) / 60)::integer AS due_in
         FROM fulfillment_support_return_label_work ORDER BY 1`,
      )
    ).rows;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["fulfillment"], "support_return_label_work");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await pool.query(composeModuleSchemaSql(fulfillmentModule));
    issueForResolution.mockReset().mockResolvedValue({ outcome: "label-ready" });
    voidForCancellation.mockReset().mockResolvedValue({ outcome: "voided" });
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  it("asks once for each case, with the facts it was queued with, however often it is queued", async () => {
    await issue("sup_1");
    await issue("sup_1");
    expect(await run()).toEqual({ checked: 1, problems: [] });
    expect(issueForResolution).toHaveBeenCalledExactlyOnceWith(
      {
        supportRequestId: "sup_1",
        flowType: "return-request",
        resolution: { resolutionType: "return-for-refund", resolvedAt },
      },
      context,
    );
    await issue("sup_1");
    expect(await run()).toEqual({ checked: 0, problems: [] });
    expect(await work()).toEqual([{ id: "sup_1:issue", attempts: 1, due_in: null }]);
  });

  it("voids only after the case's label request is settled", async () => {
    await issue("sup_1");
    await cancel("sup_1");
    await cancel("sup_2");
    issueForResolution.mockResolvedValueOnce({ outcome: "in-progress" });
    expect(await run()).toEqual({ checked: 2, problems: [] });
    expect(voidForCancellation.mock.calls.map(([input]) => input.supportRequestId)).toEqual(["sup_2"]);
    expect(await work()).toEqual([
      { id: "sup_1:issue", attempts: 1, due_in: 5 },
      { id: "sup_1:void", attempts: 0, due_in: 0 },
      { id: "sup_2:void", attempts: 1, due_in: null },
    ]);

    await makeDue();
    expect(await run()).toEqual({ checked: 2, problems: [] });
    expect(voidForCancellation).toHaveBeenLastCalledWith(
      { supportRequestId: "sup_1", reason: "support-request-cancelled" },
      context,
    );
    expect((await work()).every(({ due_in }) => due_in === null)).toBe(true);
  });

  it("tries an error again, waiting longer each time, and leaves a refusal alone", async () => {
    await issue("sup_1");
    await issue("sup_2");
    issueForResolution.mockImplementation(async ({ supportRequestId }: { supportRequestId: string }) => {
      if (supportRequestId === "sup_2") return { outcome: "failed", failureReason: "label-purchase-rejected" };
      throw new TypeError("not for the log");
    });
    expect(await run()).toEqual({
      checked: 2,
      problems: [
        { supportRequestId: "sup_1", operation: "issue", attempts: 1, problem: "error", detail: "TypeError" },
        {
          supportRequestId: "sup_2",
          operation: "issue",
          attempts: 1,
          problem: "refused",
          detail: "label-purchase-rejected",
        },
      ],
    });
    expect((await work())[0]).toEqual({ id: "sup_1:issue", attempts: 1, due_in: 1 });
    await makeDue();
    await run();
    expect(await work()).toEqual([
      { id: "sup_1:issue", attempts: 2, due_in: 2 },
      { id: "sup_2:issue", attempts: 1, due_in: null },
    ]);
  });

  it("reports a label the carrier will not take back, and does not ask again", async () => {
    await cancel("sup_1");
    voidForCancellation.mockResolvedValueOnce({ outcome: "refused", reason: "refund-refused" });
    expect(await run()).toEqual({
      checked: 1,
      problems: [
        { supportRequestId: "sup_1", operation: "void", attempts: 1, problem: "refused", detail: "refund-refused" },
      ],
    });
    expect(await work()).toEqual([{ id: "sup_1:void", attempts: 1, due_in: null }]);
  });

  it("names Fulfillment's own refusal and no other message", async () => {
    await issue("sup_1");
    issueForResolution.mockRejectedValueOnce(new FulfillmentDomainError("The outbound shipment is missing."));
    expect((await run()).problems).toMatchObject([{ problem: "error", detail: "The outbound shipment is missing." }]);
  });

  it("reserves a failed void again, and a failed purchase never", async () => {
    const reserve = (operationKind: "purchase-label" | "void-label") =>
      recordReturnShipmentLabelOperationPending(pool, {
        operationKey: operationKind,
        operationKind,
        returnShipmentId: "rsh_1",
        remedyId: "rmd_1",
        providerName: "sandbox-usps",
        providerMode: "test",
        idempotencyKey: operationKind,
      });
    for (const kind of ["purchase-label", "void-label"] as const) {
      expect(await reserve(kind)).toMatchObject({ operation_reserved: true, status: "pending" });
      expect(await reserve(kind)).toMatchObject({ operation_reserved: false, status: "pending" });
      await recordReturnShipmentLabelOperationFailed(pool, { operationKey: kind, errorMessage: "refused" });
    }
    expect(await reserve("purchase-label")).toMatchObject({
      operation_reserved: false,
      status: "failed",
      error_message: "refused",
    });
    expect(await reserve("void-label")).toMatchObject({ operation_reserved: true, status: "pending" });
  });

  it("gives work to one worker at a time, and ignores a worker whose claim was taken over", async () => {
    await issue("sup_1");
    const [first, second] = await Promise.all([claimSupportReturnLabelWork(pool), claimSupportReturnLabelWork(pool)]);
    const claimed = first ?? second;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    await makeDue();
    const taken = await claimSupportReturnLabelWork(pool);
    await finishSupportReturnLabelWork(pool, claimed!);
    expect(await work()).toEqual([{ id: "sup_1:issue", attempts: 2, due_in: 5 }]);
    await finishSupportReturnLabelWork(pool, taken!);
    expect(await work()).toEqual([{ id: "sup_1:issue", attempts: 2, due_in: null }]);
  });

  it("stops at its limit", async () => {
    await issue("sup_1");
    await issue("sup_2");
    expect(await run({ limit: 1 })).toEqual({ checked: 1, problems: [] });
    expect(await run()).toEqual({ checked: 1, problems: [] });
  });
});
