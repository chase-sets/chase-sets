import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { describe, expect, it, vi } from "vitest";
import { createMarketplaceChannelInboundClampCapability } from "../../features/channel-inbound-clamp/api/capability";
import { bindInventoryDraftListingConsumer } from "../../features/listings/api/inventory-draft-consumer";
import { createMarketplaceOfferAcceptanceTermsSource } from "../../features/offers/api/acceptance-terms-source";
import {
  readMarketplaceChannelInboundClampSource,
  readMarketplaceInventoryDraftListingConsumer,
  readMarketplaceOfferAcceptanceTerms,
} from "./services";

const context: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
};
const clampInput = {
  accountId: "acc_synthetic",
  connectionId: "connection-synthetic",
  runId: "run-synthetic",
  listingIds: ["lst_synthetic"],
};

describe("late Marketplace bindings", () => {
  it("accepts through an accept-only Inventory consumer and fails only when the missing operation is called", async () => {
    const input = {};
    const receipt = { messageId: "imr_synthetic" };
    const accept = vi.fn(async () => receipt);
    const readAccept = vi.fn(() => accept);
    const receiver = {
      get accept() {
        return readAccept();
      },
    };
    const selectConsumer = vi.fn(() => receiver);
    const services = {
      get inventoryDraftListingConsumer() {
        return selectConsumer();
      },
    };
    const port = bindInventoryDraftListingConsumer(() => readMarketplaceInventoryDraftListingConsumer(services));

    expect(selectConsumer).not.toHaveBeenCalled();
    await expect(port.accept(input, context)).resolves.toBe(receipt);
    expect(selectConsumer).toHaveBeenCalledTimes(1);
    expect(readAccept).toHaveBeenCalledTimes(1);
    expect(selectConsumer).toHaveBeenCalledBefore(readAccept);
    expect(readAccept).toHaveBeenCalledBefore(accept);
    expect(accept).toHaveBeenCalledExactlyOnceWith(input, context);
    expect(accept.mock.contexts[0]).toBe(receiver);
    expect(() => port.readReceipt("imr_synthetic", context)).toThrow(TypeError);
    expect(readAccept).toHaveBeenCalledTimes(1);
  });

  it("engages through an engage-only clamp and fails only when the missing operation is called", async () => {
    const engaged = {
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 1,
      clampedListingCount: 1,
      recoveryListingCount: 0,
    } as const;
    const engage = vi.fn(async () => engaged);
    const readEngage = vi.fn(() => engage);
    const receiver = {
      get engage() {
        return readEngage();
      },
    };
    const selectClamp = vi.fn(() => receiver);
    const services = {
      get channelInboundClamp() {
        return selectClamp();
      },
    };
    const capability = createMarketplaceChannelInboundClampCapability(true, () =>
      readMarketplaceChannelInboundClampSource(services),
    );
    if (capability.kind !== "available") throw new Error("Expected the mounted clamp.");

    expect(selectClamp).not.toHaveBeenCalled();
    await expect(capability.port.engage(clampInput, context)).resolves.toBe(engaged);
    expect(selectClamp).toHaveBeenCalledTimes(1);
    expect(readEngage).toHaveBeenCalledTimes(1);
    expect(selectClamp).toHaveBeenCalledBefore(readEngage);
    expect(readEngage).toHaveBeenCalledBefore(engage);
    expect(engage).toHaveBeenCalledExactlyOnceWith(clampInput, context);
    expect(engage.mock.contexts[0]).toBe(receiver);
    await expect(capability.port.recover(clampInput, context)).rejects.toThrow(TypeError);
    expect(readEngage).toHaveBeenCalledTimes(1);
  });

  it.each([{}, { channelInboundClamp: null }])(
    "leaves a missing clamp on mounted services to the adapter: %j",
    async (services) => {
      const capability = createMarketplaceChannelInboundClampCapability(true, () =>
        readMarketplaceChannelInboundClampSource(services),
      );
      if (capability.kind !== "available") throw new Error("Expected the mounted clamp.");

      await expect(capability.port.engage(clampInput, context)).rejects.toThrow(TypeError);
      await expect(capability.port.recover(clampInput, context)).rejects.toThrow(TypeError);
    },
  );

  it("distinguishes a malformed offers receiver from absent services", async () => {
    let services: unknown;
    const port = createMarketplaceOfferAcceptanceTermsSource(() => readMarketplaceOfferAcceptanceTerms(services));
    const input = { offerId: "off_synthetic", sellerAccountId: "acc_synthetic", listingId: "lst_synthetic" };

    await expect(port.previewOfferAcceptanceTerms(input)).rejects.toThrow(
      "Marketplace Offer acceptance terms are unavailable.",
    );
    services = { offers: { previewOfferAcceptanceTerms: true } };
    await expect(port.previewOfferAcceptanceTerms(input)).rejects.toThrow(TypeError);
  });
});
