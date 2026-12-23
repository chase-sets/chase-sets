import { isChannelsServices } from "@chase-sets/channels/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { module as pricingModule } from "@chase-sets/pricing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const input = { accountId: "acc_synthetic", connectionId: "conn_synthetic" };
const identity = { connectionId: input.connectionId, providerKey: "ebay", environment: "sandbox" };

function fixture(runtimeProfile: "public" | "landing") {
  const channelsQuery = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
  const unexpectedStorage = async (): Promise<never> => {
    throw new Error("Only the Channels projection may be queried.");
  };
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((name) => [
      name,
      { query: name === "channels" ? channelsQuery : unexpectedStorage, connect: unexpectedStorage },
    ]),
  );
  const options = {
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  };
  return { options, pools, channelsQuery };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Pricing channel connection identity in the platform API", () => {
  it("reads late-registered Channels once through its default projection and returns only identity", async () => {
    const { options, channelsQuery } = fixture("public");
    const createPricingServices = vi.spyOn(pricingModule, "createServices");
    const runtime = createPlatformApiHost(options);
    expect(createPricingServices).toHaveBeenCalledTimes(1);
    const reader = createPricingServices.mock.calls[0]![1].channelConnectionIdentityReader;
    expect(channelsQuery).not.toHaveBeenCalled();

    const channels = runtime.services.channels;
    if (!isChannelsServices(channels)) throw new Error("Channels services missing from the public host.");
    const getConnection = vi.spyOn(channels.connections, "getConnection");

    Reflect.set(runtime.services, "channels", undefined);
    await expect(reader.resolve(input)).resolves.toBeNull();
    Reflect.set(runtime.services, "channels", { ...channels, connectionAttention: {} });
    await expect(reader.resolve(input)).resolves.toBeNull();
    expect(getConnection).not.toHaveBeenCalled();
    expect(channelsQuery).not.toHaveBeenCalled();

    Reflect.set(runtime.services, "channels", channels);
    channelsQuery.mockResolvedValueOnce({
      rows: [
        {
          account_id: input.accountId,
          connection_id: identity.connectionId,
          provider_key: identity.providerKey,
          environment: identity.environment,
          status: "active",
          created_at: "2026-01-01T00:00:00.000Z",
          bindings: [{ storageLocationId: "loc_synthetic", revision: 1 }],
        },
      ],
    });
    await expect(reader.resolve(input)).resolves.toStrictEqual(identity);
    expect(getConnection).toHaveBeenCalledExactlyOnceWith(input);
    expect(channelsQuery).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/FROM channel_connections\s+WHERE account_id = \$1 AND connection_id = \$2/),
      [input.accountId, input.connectionId],
    );

    getConnection.mockClear();
    channelsQuery.mockClear();
    await expect(reader.resolve(input)).resolves.toBeNull();
    expect(getConnection).toHaveBeenCalledExactlyOnceWith(input);
    expect(channelsQuery).toHaveBeenCalledTimes(1);
  });

  it("does not mount Pricing in the landing profile without a Pricing pool", () => {
    const { options } = fixture("landing");
    const createPricingServices = vi.spyOn(pricingModule, "createServices");
    const runtime = createPlatformApiHost(options);
    expect(runtime.services.pricing).toBeUndefined();
    expect(createPricingServices).not.toHaveBeenCalled();
  });

  it("still requires the separate Commercial Terms resolver when Pricing has a pool", () => {
    const { options, pools } = fixture("public");
    delete pools.checkout;
    delete pools["commercial-terms"];
    expect(() => createPlatformApiHost(options)).toThrow(
      "Pricing cannot be mounted without the Commercial Terms resolver host port.",
    );
  });
});
