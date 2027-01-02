import { expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { createSellListHandoffPreparations, type SellListHandoffPreparation } from "./handoff-preparation";
import { createSellListReviewPlans, type StoredSellListReview } from "./review-plan-store";
import { createSellListSaleClaims } from "./sale-claims";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
};
const review = {
  sellerAccountId: "acc_seller",
  assessedSnapshotId: "snap_0",
  readiness: { snapshotId: "snap_1" },
  reviewPlan: { version: 1, lines: [] },
} as unknown as StoredSellListReview;
const preparation = {
  sellerAccountId: "acc_seller",
  confirmationId: "slc_1",
  sellListVersion: 1,
  requestHash: "a".repeat(64),
  decisionsHash: "b".repeat(64),
  entry: { snapshotId: "snap_1" },
  reviewPlan: { version: 1, lines: [] },
  review: { productOfferReviews: [], inventoryItems: [] },
  estimate: { status: "complete" },
  readiness: { status: "ready", sellerReadiness: { status: "ready" } },
} as unknown as SellListHandoffPreparation;

it("does not call a review stale when it may be stored", async () => {
  const store = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
  const plans = createSellListReviewPlans(store.eventStore);
  store.loseNextAnswer("under way");
  await expect(plans.save(review, context)).rejects.toThrow("Retryable Postgres conflict.");
  await store.arrive();
  expect(await plans.save(review, context)).toEqual(review);
  expect(await store.eventStore.readAll()).toHaveLength(1);
});

it("does not say that a confirmation changed when it may be stored", async () => {
  const store = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
  await store.eventStore.appendToStream({
    streamId: "checkout.sell-list-acc_seller",
    expectedVersion: "no_stream",
    context,
    events: [{ eventType: "test.sell-list", payload: {} }],
  });
  const preparations = createSellListHandoffPreparations(store.eventStore);
  store.loseNextAnswer("under way");
  await expect(preparations.save(preparation, context)).rejects.toThrow("Retryable Postgres conflict.");
  await store.arrive();
  expect(await preparations.save(preparation, context)).toEqual(preparation);
  expect(await store.eventStore.readAll()).toHaveLength(2);
});

it("adds or takes back a sale's claim once when it may be stored", async () => {
  const store = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
  await store.eventStore.appendToStream({
    streamId: "checkout.sell-list-acc_seller",
    expectedVersion: "no_stream",
    context,
    events: [{ eventType: "test.sell-list", payload: {} }],
  });
  const claims = createSellListSaleClaims(store.eventStore);
  const sale = { sellerAccountId: "acc_seller", sellListVersion: 1, confirmationId: "slc_1" };
  const stored = async () => (await store.eventStore.readAll()).slice(1).map((event) => event.eventType);

  store.loseNextAnswer("stored");
  await expect(claims.claim(sale, context, async () => 1)).rejects.toThrow("Retryable Postgres conflict.");
  expect(await stored()).toEqual(["checkout.sell-list.sale-claimed"]);

  store.loseNextAnswer("stored");
  await expect(claims.release(sale, context)).rejects.toThrow("Retryable Postgres conflict.");
  expect(await stored()).toEqual(["checkout.sell-list.sale-claimed", "checkout.sell-list.sale-released"]);
  expect(await claims.claim({ ...sale, confirmationId: "slc_2" }, context, async () => 1)).toBe("claimed");
});
