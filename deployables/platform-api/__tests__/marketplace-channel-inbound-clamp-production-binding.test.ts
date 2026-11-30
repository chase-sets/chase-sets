import { readFileSync } from "node:fs";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("marketplace-channel-inbound-clamp-production-binding", () => {
  it("mounts the Marketplace service behind the Channels host port without a second clamp implementation", () => {
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(source).toMatch(
      /marketplaceChannelInboundClamp:\s*createMarketplaceChannelInboundClampCapability\(\s*Boolean\(marketplacePool\),\s*\(\) => runtime\?\.services\.marketplace\b/,
    );
    expect(source).not.toContain("createPlatformApiMarketplaceChannelInboundClampBinding");
    expect(source).not.toContain("services.channelInboundClamp.engage(input, context)");
    expect(source).not.toContain("services.channelInboundClamp.recover(input, context)");
    expect(source).not.toMatch(/listingIds\.(?:slice|filter)\(/);
  });

  it("executes engage and recover through the actual API-host Channels-facing binding", async () => {
    const channelsEntry = apiContextRegistry.find((entry) => entry.contextName === "channels");
    const marketplaceEntry = apiContextRegistry.find((entry) => entry.contextName === "marketplace");
    if (!channelsEntry || !marketplaceEntry) throw new Error("Expected Channels and Marketplace in the API registry.");
    const createChannelsServices = vi.spyOn(channelsEntry.module, "createServices");
    const createMarketplaceServices = vi.spyOn(marketplaceEntry.module, "createServices");
    const unexpectedStorage = vi.fn(async (): Promise<never> => {
      throw new Error("The clamp binding must not access storage directly.");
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

    expect(createChannelsServices).toHaveBeenCalledTimes(1);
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
    } as const;
    const engage = vi.spyOn(marketplace.value.channelInboundClamp, "engage").mockResolvedValue(engaged);
    const recover = vi.spyOn(marketplace.value.channelInboundClamp, "recover").mockResolvedValue(released);
    const input = {
      accountId: "acc_synthetic_api_host",
      connectionId: "connection-synthetic-api-host",
      runId: "run-synthetic-api-host",
      listingIds: ["listing-synthetic-api-host"],
    } as const;
    const context: EventStoreContext = {
      tenantId: "tnt_synthetic_api_host",
      audit: { performedByUserId: "usr_synthetic_api_host", forAccountId: input.accountId },
    };

    Reflect.deleteProperty(runtime.services, "marketplace");
    await expect(capability.port.engage(input, context)).rejects.toThrow("service is unavailable");
    await expect(capability.port.recover(input, context)).rejects.toThrow("service is unavailable");

    Reflect.set(runtime.services, "marketplace", marketplace.value);
    await expect(capability.port.engage(input, context)).resolves.toBe(engaged);
    await expect(capability.port.recover(input, context)).resolves.toBe(released);
    expect(engage).toHaveBeenCalledExactlyOnceWith(input, context);
    expect(recover).toHaveBeenCalledExactlyOnceWith(input, context);
    expect(engage.mock.calls[0]?.[1]).toBe(context);
    expect(recover.mock.calls[0]?.[1]).toBe(context);
    expect(unexpectedStorage).not.toHaveBeenCalled();
  });
});
