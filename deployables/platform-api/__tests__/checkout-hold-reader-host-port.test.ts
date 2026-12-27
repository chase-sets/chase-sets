import { expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { OrderingServices } from "@chase-sets/ordering/server";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPlatformApiHost } from "../src/app";
import { apiContextRegistry } from "../src/context-registry";

const memory = vi.hoisted(() => ({ eventStore: undefined as unknown }));
vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/event-core-postgres")>()),
  createPostgresEventStore: () => memory.eventStore,
}));

it("the order uses Checkout's own record of its holds", async () => {
  const { eventStore } = createInMemoryEventStore();
  memory.eventStore = eventStore;
  const recordedAt = "2026-10-13T00:00:00Z";
  await eventStore.appendToStream({
    streamId: "checkout.session-chk_own",
    expectedVersion: "no_stream",
    context: { tenantId: "tnt_test", audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" } },
    events: [
      {
        eventType: "checkout.session.started",
        payload: {
          sessionId: "chk_own",
          buyerAccountId: "acc_buyer",
          sourceType: "cart",
          optimizationGoal: "lowest-total",
          fulfillmentPreviewRevision: null,
          fulfillmentPreviewSnapshot: null,
          cartReadinessSnapshot: null,
          splitGroupHandoff: null,
          shippingOption: "standard",
          lines: [],
          createdAt: recordedAt,
        },
      },
      {
        eventType: "checkout.session.reservations-recorded",
        payload: {
          sessionId: "chk_own",
          reservations: [
            {
              holdId: "hld_own",
              lineKey: "cli_card",
              sellerAccountId: "acc_seller",
              inventoryItemId: "inv_card",
              quantity: 1,
              expiresAt: "2999-01-01T00:00:00Z",
              extensionCount: 0,
              status: "active",
            },
          ],
          recordedAt,
        },
      },
    ],
  });
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] }));
  const pool = { query, connect: async () => ({ query, release: () => {} }) };
  const runtime = createPlatformApiHost({
    pools: Object.fromEntries(apiContextRegistry.map((entry) => [entry.contextName, pool])),
    runtimeProfile: "public",
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });

  await (runtime.services.ordering as OrderingServices).orders.previewCheckoutFulfillment({
    checkoutSessionId: "chk_own",
    buyerAccountId: "acc_buyer" as never,
    sourceType: "cart-checkout",
    shippingOption: "standard",
    lines: [
      {
        listingId: "lst_card",
        cartLineId: "cli_card",
        catalogItemId: "cat_card",
        productId: "cat_card::",
        itemTitle: "Card",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: "lst_card",
      },
    ],
  });

  const supply = query.mock.calls.filter(([sql]) => sql.includes("FROM ordering_market_listing_inputs"));
  expect(supply.map(([, values]) => values)).toEqual([["lst_card", ["hld_own"]]]);
});
