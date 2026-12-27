import { describe, expect, it } from "vitest";
import { context } from "./seeding/runtime-test-harness";
import { promotionPreviewFixture } from "./route-modules/route-test-harness";
import { promotionAdmissionHarness } from "./route-modules/promotion-admission-test-harness";

describe("bulk review job enqueue", () => {
  const harness = () => promotionAdmissionHarness({ current: promotionPreviewFixture() });
  const reject = { action: "reject", observationIds: ["obs_1", "obs_2"], reason: "Out of scope.", context } as const;

  it("writes the job and its units in one transaction", async () => {
    const { enqueueBulkReviewJob, enqueueJob, enqueueUnits, bulkReviewStoresIn, transaction, statements } = harness();
    const committedAt = () => statements.some((statement) => statement.sql === "COMMIT");
    enqueueUnits.mockImplementationOnce(async (input) => {
      expect(enqueueJob).toHaveBeenCalledTimes(1);
      expect(committedAt()).toBe(false);
      return input.units.length;
    });

    await enqueueBulkReviewJob(reject);

    expect(bulkReviewStoresIn).toHaveBeenCalledWith(transaction);
    expect(enqueueUnits).toHaveBeenCalledTimes(1);
    expect(statements.map((statement) => statement.sql)).toEqual(["BEGIN", "COMMIT"]);
    expect(transaction.release).toHaveBeenCalledTimes(1);
  });

  it("keeps no job when its units cannot be written", async () => {
    const { enqueueBulkReviewJob, enqueueUnits, statements } = harness();
    enqueueUnits.mockRejectedValueOnce(new Error("synthetic unit failure"));

    await expect(enqueueBulkReviewJob(reject)).rejects.toThrow("synthetic unit failure");

    expect(statements.map((statement) => statement.sql)).toEqual(["BEGIN", "ROLLBACK"]);
  });
});
