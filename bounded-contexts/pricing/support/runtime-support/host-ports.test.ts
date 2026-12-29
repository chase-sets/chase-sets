import type { ChannelConnectionServices } from "@chase-sets/channels/server";
import type { CommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { describe, expect, it, vi } from "vitest";
import { createPricingHostPorts } from "./host-ports";

describe("Pricing host ports", () => {
  it("does not require a resolver or look up Channels without a Pricing pool", () => {
    const getChannelConnections = vi.fn();

    expect(
      createPricingHostPorts({
        hasPricingPool: false,
        commercialTermsResolver: undefined,
        getChannelConnections,
      }),
    ).toBeUndefined();
    expect(getChannelConnections).not.toHaveBeenCalled();
  });

  it("rejects a missing resolver before looking up Channels when Pricing has a pool", () => {
    const getChannelConnections = vi.fn();

    expect(() =>
      createPricingHostPorts({
        hasPricingPool: true,
        commercialTermsResolver: undefined,
        getChannelConnections,
      }),
    ).toThrow(new Error("Pricing cannot be mounted without the Commercial Terms resolver host port."));
    expect(getChannelConnections).not.toHaveBeenCalled();
  });

  it("contributes the exact resolver and a reader that sees Channels only when called", async () => {
    const commercialTermsResolver: CommercialTermsResolver = {
      resolveListingTerms: vi.fn(),
      resolveRecordedListingTerms: vi.fn(),
      resolveOrderTerms: vi.fn(),
      resolvePublicStandardListingTerms: vi.fn(),
      openListingTermsSession: vi.fn(),
    };
    const getChannelConnections = vi.fn<() => Pick<ChannelConnectionServices, "getConnection"> | undefined>();
    const input = { accountId: "acc_synthetic", connectionId: "conn_synthetic" };
    const identity = { connectionId: input.connectionId, providerKey: "ebay", environment: "sandbox" } as const;
    const getConnection = vi.fn<ChannelConnectionServices["getConnection"]>().mockResolvedValue({
      ...identity,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      storageLocationIds: [],
      allowedActions: [],
    });

    const ports = createPricingHostPorts({ hasPricingPool: true, commercialTermsResolver, getChannelConnections });
    if (!ports) throw new Error("Expected Pricing host ports.");
    expect(ports).toStrictEqual({
      commercialTermsResolver,
      channelConnectionIdentityReader: { resolve: expect.any(Function) },
    });
    expect(ports.commercialTermsResolver).toBe(commercialTermsResolver);
    expect(getChannelConnections).not.toHaveBeenCalled();

    await expect(ports.channelConnectionIdentityReader.resolve(input)).resolves.toBeNull();
    expect(getChannelConnections).toHaveBeenCalledTimes(1);
    expect(getConnection).not.toHaveBeenCalled();

    getChannelConnections.mockReturnValue({ getConnection });
    await expect(ports.channelConnectionIdentityReader.resolve(input)).resolves.toStrictEqual(identity);
    expect(getChannelConnections).toHaveBeenCalledTimes(2);
    expect(getConnection).toHaveBeenCalledExactlyOnceWith(input);
  });

  it("resolves seller market evidence subjects through Channels and never treats an unmounted Channels as erased", async () => {
    const commercialTermsResolver = {} as CommercialTermsResolver;
    const owner = { accountId: "acc_synthetic", connectionId: "conn_synthetic" };
    const resolve = vi.fn().mockResolvedValue(owner);
    const getSellerMarketEvidenceSubjects = vi.fn<() => typeof resolve | undefined>().mockReturnValue(undefined);
    const ports = createPricingHostPorts({
      hasPricingPool: true,
      commercialTermsResolver,
      getChannelConnections: vi.fn(),
      getSellerMarketEvidenceSubjects,
    });
    const subjects = ports?.sellerMarketEvidenceSubjects;
    if (!subjects) throw new Error("Expected the seller market evidence subject port.");
    expect(getSellerMarketEvidenceSubjects).not.toHaveBeenCalled();
    // Unavailable must retry the projection, not drop the evidence as if the seller were gone.
    await expect(subjects.resolve("subject")).rejects.toThrow("Channels is not mounted");
    getSellerMarketEvidenceSubjects.mockReturnValue(resolve);
    await expect(subjects.resolve("subject")).resolves.toBe(owner);
    expect(resolve).toHaveBeenCalledExactlyOnceWith("subject");
  });
});
