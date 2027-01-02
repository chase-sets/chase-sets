import { expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { testContext } from "../../connections/tests/test-support";
import { createChannelListingCompositionRuntime } from "../api/runtime";
import { createChannelCompositionProfileRegistry } from "../domain/canonical";
import { defaultShippedMessageTemplate } from "../domain/shipped-message";
import { syntheticProfile } from "./test-support";

it("does not say that settings or a link changed when this change may be stored", async () => {
  const store = storeThatLosesAnswers(createInMemoryEventStore().eventStore);
  const services = createChannelListingCompositionRuntime({
    db: {
      query: async (sql: string) => ({ rows: sql.includes("SELECT 1 FROM channels_connection_facts") ? [{}] : [] }),
    } as never,
    eventStore: store.eventStore as never,
    profiles: createChannelCompositionProfileRegistry([syntheticProfile]),
  });
  const message = (expectedStreamVersion: number) =>
    services.replaceChannelConnectionShippedMessageSettings(
      {
        accountId: "account-1",
        connectionId: "connection-1",
        shippedMessage: { enabled: true, template: defaultShippedMessageTemplate },
        expectedStreamVersion,
      },
      testContext,
    );
  store.loseNextAnswer("under way");
  await expect(message(0)).rejects.toThrow("Retryable Postgres conflict.");
  await store.arrive();
  expect(await message(1)).toMatchObject({ kind: "unchanged" });

  const link = () =>
    services.linkExistingChannelListing(
      { connectionId: "connection-1", listingId: "lst_1", inventoryItemId: "inv_1", externalListingId: "external-1" },
      testContext,
    );
  store.loseNextAnswer("under way");
  await expect(link()).rejects.toThrow("Retryable Postgres conflict.");
  await store.arrive();
  expect(await link()).toMatchObject({ kind: "unchanged" });
});
