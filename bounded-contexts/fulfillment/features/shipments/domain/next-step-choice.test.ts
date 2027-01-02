import { expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { chooseNextShipmentStep } from "./next-step-choice";
import { SHIPMENT_ACTION_NAMES } from "./shipment-action";

it("does not call a shipment's history damaged when its next step may be stored", async () => {
  const store = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
  const choose = (action: number) =>
    chooseNextShipmentStep({
      eventStore: store.eventStore,
      context: {
        tenantId: "tnt_test" as never,
        audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
      },
      key: "7d3d2c8f-963e-4e4b-b6d9-9c5092403b07",
      shipmentId: "shp_1",
      sellerAccountId: "acc_seller",
      request: {},
      choose: () => SHIPMENT_ACTION_NAMES[action]!,
    });
  store.loseNextAnswer("under way");
  await expect(choose(0)).rejects.toThrow("Retryable Postgres conflict.");
  await store.arrive();
  // The same key still stands for the step chosen first.
  expect(await choose(1)).toBe(SHIPMENT_ACTION_NAMES[0]);
});
