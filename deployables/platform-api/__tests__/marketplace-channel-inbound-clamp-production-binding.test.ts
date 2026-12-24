import { readFileSync } from "node:fs";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { MarketplaceChannelInboundClampPort } from "@chase-sets/marketplace/server";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";

afterEach(() => {
  vi.restoreAllMocks();
});

function mountApiHost() {
  const unexpectedStorage = vi.fn(async (): Promise<never> => {
    throw new Error("The binding must not access storage directly.");
  });
  const runtime = createPlatformApiHost({
    runtimeProfile: "public",
    pools: Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile("public").map((name) => [
        name,
        { query: unexpectedStorage, connect: unexpectedStorage },
      ]),
    ),
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  return { runtime, unexpectedStorage };
}

const clampInput = {
  accountId: "acc_synthetic_api_host",
  connectionId: "connection-synthetic-api-host",
  runId: "run-synthetic-api-host",
  listingIds: ["listing-synthetic-api-host"],
} as const;
const clampContext: EventStoreContext = {
  tenantId: "tnt_synthetic_api_host",
  audit: { performedByUserId: "usr_synthetic_api_host", forAccountId: clampInput.accountId },
};

async function expectClampUnavailable(port: MarketplaceChannelInboundClampPort) {
  await Promise.all([
    expect(port.engage(clampInput, clampContext)).rejects.toThrow(
      "Marketplace Channel Inbound Clamp service is unavailable.",
    ),
    expect(port.recover(clampInput, clampContext)).rejects.toThrow(
      "Marketplace Channel Inbound Clamp service is unavailable.",
    ),
  ]);
}

describe("marketplace-channel-inbound-clamp-production-binding", () => {
  it("mounts the Marketplace service behind the Channels host port without a second clamp implementation", () => {
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(
      /marketplaceChannelInboundClamp:\s*createMarketplaceChannelInboundClampCapability\(\s*Boolean\(marketplacePool\),\s*\(\) =>\s*readMarketplaceChannelInboundClampSource\(runtime\?\.services\.marketplace\)/.test(
        source,
      ),
    ).toBe(true);
    expect(source).not.toMatch(/runtime\?\.services\.marketplace\s+as\b/);
    expect(source).not.toContain("createPlatformApiMarketplaceChannelInboundClampBinding");
    expect(source).not.toContain("services.channelInboundClamp.engage(input, context)");
    expect(source).not.toContain("services.channelInboundClamp.recover(input, context)");
    expect(source).not.toMatch(/listingIds\.(?:slice|filter)\(/);
  });

  it("executes engage and recover through the actual API-host Channels-facing binding", async () => {
    const channelsEntry = apiContextRegistry.find((entry) => entry.contextName === "channels");
    const marketplaceEntry = apiContextRegistry.find((entry) => entry.contextName === "marketplace");
    if (!channelsEntry || !marketplaceEntry) throw new Error("Expected Channels and Marketplace in the API registry.");
    const createChannels = channelsEntry.module.createServices;
    const duringComposition: Promise<void>[] = [];
    const createChannelsServices = vi.spyOn(channelsEntry.module, "createServices").mockImplementation((...args) => {
      const capability = args[1].marketplaceChannelInboundClamp;
      if (capability?.kind !== "available") throw new Error("Expected the Marketplace clamp in Channels host ports.");
      duringComposition.push(expectClampUnavailable(capability.port));
      return createChannels(...args);
    });
    const createMarketplaceServices = vi.spyOn(marketplaceEntry.module, "createServices");
    const { runtime, unexpectedStorage } = mountApiHost();

    expect(createChannelsServices).toHaveBeenCalledTimes(1);
    expect(duringComposition).toHaveLength(1);
    await Promise.all(duringComposition);
    const capability = createChannelsServices.mock.calls[0]?.[1].marketplaceChannelInboundClamp;
    if (capability?.kind !== "available") throw new Error("Expected the Marketplace clamp in Channels host ports.");

    expect(createMarketplaceServices).toHaveBeenCalledTimes(1);
    const marketplace = createMarketplaceServices.mock.results[0];
    if (marketplace?.type !== "return") throw new Error("Expected Marketplace services from the registry.");
    expect(runtime.services.marketplace).toBe(marketplace.value);
    const engaged = {
      kind: "engaged",
      requestedListingCount: 1,
      affectedListingCount: 1,
      clampedListingCount: 1,
      recoveryListingCount: 0,
    } as const;
    const released = {
      kind: "released",
      examinedListingCount: 1,
      releasedListingCount: 1,
      retainedListingCount: 0,
      recoveryListingCount: 0,
      heldListingCount: 0,
    } as const;
    const engage = vi.spyOn(marketplace.value.channelInboundClamp, "engage").mockResolvedValue(engaged);
    const recover = vi.spyOn(marketplace.value.channelInboundClamp, "recover").mockResolvedValue(released);

    Reflect.deleteProperty(runtime.services, "marketplace");
    await expectClampUnavailable(capability.port);

    Reflect.set(runtime.services, "marketplace", marketplace.value);
    await expect(capability.port.engage(clampInput, clampContext)).resolves.toBe(engaged);
    await expect(capability.port.recover(clampInput, clampContext)).resolves.toBe(released);
    expect(engage).toHaveBeenCalledExactlyOnceWith(clampInput, clampContext);
    expect(recover).toHaveBeenCalledExactlyOnceWith(clampInput, clampContext);
    expect(engage.mock.calls[0]?.[1]).toBe(clampContext);
    expect(recover.mock.calls[0]?.[1]).toBe(clampContext);
    expect(unexpectedStorage).not.toHaveBeenCalled();
  });
});

describe("marketplace-offer-acceptance-terms-production-binding", () => {
  it("late binds the Marketplace preview through the installed Checkout host port", async () => {
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(
      /offerAcceptanceTermsSource:\s*createMarketplaceOfferAcceptanceTermsSource\(\s*\(\) =>\s*readMarketplaceOfferAcceptanceTerms\(runtime\?\.services\.marketplace\),/.test(
        source,
      ),
    ).toBe(true);

    const checkoutEntry = apiContextRegistry.find((entry) => entry.contextName === "checkout");
    const marketplaceEntry = apiContextRegistry.find((entry) => entry.contextName === "marketplace");
    if (!checkoutEntry || !marketplaceEntry) throw new Error("Expected Checkout and Marketplace in the API registry.");
    const input = {
      offerId: "off_synthetic_api_host",
      sellerAccountId: "acc_synthetic_api_host",
      listingId: "lst_synthetic_api_host",
    };
    const unavailable = "Marketplace Offer acceptance terms are unavailable.";
    const createCheckout = checkoutEntry.module.createServices;
    const duringComposition: Promise<unknown>[] = [];
    const createCheckoutServices = vi.spyOn(checkoutEntry.module, "createServices").mockImplementation((...args) => {
      const port = args[1].offerAcceptanceTermsSource;
      if (!port) throw new Error("Expected the offer terms source in Checkout host ports.");
      duringComposition.push(expect(port.previewOfferAcceptanceTerms(input)).rejects.toThrow(unavailable));
      return createCheckout(...args);
    });
    const createMarketplaceServices = vi.spyOn(marketplaceEntry.module, "createServices");
    const { runtime, unexpectedStorage } = mountApiHost();

    expect(createCheckoutServices).toHaveBeenCalledTimes(1);
    expect(duringComposition).toHaveLength(1);
    await Promise.all(duringComposition);
    const port = createCheckoutServices.mock.calls[0]?.[1].offerAcceptanceTermsSource;
    const marketplace = createMarketplaceServices.mock.results[0];
    if (!port || marketplace?.type !== "return") throw new Error("Expected the real Checkout and Marketplace seam.");
    expect(runtime.services.marketplace).toBe(marketplace.value);
    const terms = {
      account_type: "personal",
      basis_amount: "10.00",
      marketplace_sales_fee_unit_amount: "1.00",
      seller_net_unit_amount: "9.00",
      marketplace_sales_fee_percentage_bps: 1000,
      marketplace_sales_fee_fixed_amount: "0.00",
      marketplace_sales_fee_cap_amount: null,
      shipping_allowance_percentage_bps: 0,
      schedule_id: "synthetic_schedule",
      agreement_id: null,
      resolved_at: "2026-01-01T00:00:00.000Z",
      fee_quote_fingerprint: "synthetic_fingerprint",
    } as const;
    const preview = vi.spyOn(marketplace.value.offers, "previewOfferAcceptanceTerms").mockResolvedValue(terms);

    Reflect.deleteProperty(runtime.services, "marketplace");
    await expect(port.previewOfferAcceptanceTerms(input)).rejects.toThrow(unavailable);
    Reflect.set(runtime.services, "marketplace", marketplace.value);
    await expect(port.previewOfferAcceptanceTerms(input)).resolves.toBe(terms);
    expect(preview).toHaveBeenCalledExactlyOnceWith(input);
    expect(unexpectedStorage).not.toHaveBeenCalled();
  });
});
