import { describe, expect, it, vi } from "vitest";
import {
  readMarketplaceChannelInboundClampSource,
  readMarketplaceInventoryDraftListingConsumer,
  readMarketplaceOfferAcceptanceTerms,
  type MarketplaceServices,
} from "./services";

describe("mounted Marketplace service readers", () => {
  it.each([undefined, null, {}, { inventoryDraftListingConsumer: null, offers: null, channelInboundClamp: null }])(
    "returns no capability from unavailable services: %j",
    (services) => {
      expect(readMarketplaceInventoryDraftListingConsumer(services)).toBeUndefined();
      expect(readMarketplaceOfferAcceptanceTerms(services)).toBeUndefined();
      expect(readMarketplaceChannelInboundClampSource(services)).toBeUndefined();
    },
  );

  it("requires each operation on the published capabilities", () => {
    const operation = vi.fn();
    expect(
      readMarketplaceInventoryDraftListingConsumer({ inventoryDraftListingConsumer: { accept: operation } }),
    ).toBeUndefined();
    expect(
      readMarketplaceInventoryDraftListingConsumer({ inventoryDraftListingConsumer: { readReceipt: operation } }),
    ).toBeUndefined();
    expect(readMarketplaceOfferAcceptanceTerms({ offers: { previewOfferAcceptanceTerms: true } })).toBeUndefined();
    expect(readMarketplaceChannelInboundClampSource({ channelInboundClamp: { engage: operation } })).toBeUndefined();
    expect(readMarketplaceChannelInboundClampSource({ channelInboundClamp: { recover: operation } })).toBeUndefined();
  });

  it("returns the mounted receiver without replacing its operations", () => {
    const services = {
      inventoryDraftListingConsumer: {
        accept: vi.fn<MarketplaceServices["inventoryDraftListingConsumer"]["accept"]>(),
        readReceipt: vi.fn<MarketplaceServices["inventoryDraftListingConsumer"]["readReceipt"]>(),
      },
      offers: {
        previewOfferAcceptanceTerms: vi.fn<MarketplaceServices["offers"]["previewOfferAcceptanceTerms"]>(),
      },
      channelInboundClamp: {
        engage: vi.fn<MarketplaceServices["channelInboundClamp"]["engage"]>(),
        recover: vi.fn<MarketplaceServices["channelInboundClamp"]["recover"]>(),
      },
    };
    expect(readMarketplaceInventoryDraftListingConsumer(services)).toBe(services.inventoryDraftListingConsumer);
    expect(readMarketplaceOfferAcceptanceTerms(services)).toBe(services.offers);
    expect(readMarketplaceChannelInboundClampSource(services)?.channelInboundClamp).toBe(services.channelInboundClamp);
  });
});
