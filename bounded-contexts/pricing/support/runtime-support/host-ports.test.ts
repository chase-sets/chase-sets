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
});
