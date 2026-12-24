import { describe, expect, it, vi } from "vitest";
import { module as channelsModule } from "@chase-sets/channels";
import { module as orderingModule } from "@chase-sets/ordering";
import { module as paymentsModule } from "@chase-sets/payments";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

/**
 * The registry forwards only the host ports a context declares, so dropping `listingPhotoDelivery`
 * from Ordering's or Payments' context.json would reach the order and payment readers as undefined.
 * Those readers then drop every photo instead of republishing stored URLs (#12703), so the galleries
 * would silently go empty while typecheck still passes. No database is contacted.
 */
describe("listing photo delivery host port", () => {
  it("forwards the public photo delivery from the real host to Ordering, Payments and Channels", async () => {
    const pools = createPlatformApiPools({
      runtimeProfile: "public",
      sharedDatabaseUrl: "postgresql://localhost/shared",
      contextDatabaseUrls: {},
      port: 6182,
    });
    const createOrdering = vi.spyOn(orderingModule, "createServices");
    const createPayments = vi.spyOn(paymentsModule, "createServices");
    const createChannels = vi.spyOn(channelsModule, "createServices");
    const listingPhotoDelivery = { baseUrl: "https://photos.example.test", allowLocal: false };
    try {
      createPlatformApiHost({
        runtimeProfile: "public",
        pools,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
          listingPhotoDelivery,
        },
      });
      expect(createOrdering).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ listingPhotoDelivery }),
        expect.anything(),
      );
      expect(createPayments).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ listingPhotoDelivery }),
        expect.anything(),
      );
      expect(createChannels).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sellerListingPhotos: expect.any(Function) }),
        expect.anything(),
      );
    } finally {
      createOrdering.mockRestore();
      createPayments.mockRestore();
      createChannels.mockRestore();
      await closePlatformApiPools(pools);
    }
  });
});
