import type { readAuthSessionAuthority } from "@chase-sets/auth/server";
import type { VersionedConnectionAuthority } from "@chase-sets/channels/server";
import type { ConfigurationEpochGrant } from "@chase-sets/event-core/configuration-epoch";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { createIdentityListingActivationAuthority } from "@chase-sets/identity/server";
import { ListingTargetCommandError, type ListingTargetAuthority } from "@chase-sets/marketplace/server";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { PricingEvaluationAuthority } from "@chase-sets/pricing/server";
import { describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const captured = vi.hoisted(() => ({ ports: undefined as Readonly<Record<string, unknown>> | undefined }));
vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (...args: Parameters<typeof actual.createApiHost>) => {
      captured.ports = args[2].hostPorts;
      return actual.createApiHost(...args);
    },
  };
});

const consumer = { storeId: "marketplace", incarnation: "synthetic-marketplace" };
const accountId = "acc_synthetic";
const principal = {
  userId: "usr_synthetic",
  membershipId: "mem_synthetic",
  sessionId: "session-synthetic",
  tokenHash: "synthetic-hash",
};
const context = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: principal.userId, forAccountId: accountId },
} as EventStoreContext;

function compose(runtimeProfile: "public" | "landing" = "public") {
  const unexpectedDbCall = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected owner database access.");
  });
  const query = vi.fn(async (sql: string) => ({
    rows: sql.startsWith("SELECT store_id, incarnation")
      ? [{ store_id: consumer.storeId, incarnation: consumer.incarnation }]
      : [],
  }));
  const marketplace = {
    query: unexpectedDbCall,
    connect: vi.fn(async () => ({ query: query as PgTransactionalPool["query"], release: vi.fn() })),
  } satisfies PgTransactionalPool;
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((name) => [
      name,
      name === "marketplace" ? marketplace : { query: unexpectedDbCall, connect: unexpectedDbCall },
    ]),
  );
  const runtime = createPlatformApiHost({
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  expect(query).not.toHaveBeenCalled();
  expect(marketplace.connect).not.toHaveBeenCalled();
  expect(unexpectedDbCall).not.toHaveBeenCalled();
  return { runtime, marketplace, ports: captured.ports };
}

function composeListingTargets() {
  const { runtime, ports, marketplace } = compose();
  const authority = ports?.listingTargetAuthority as ListingTargetAuthority | undefined;
  if (!authority) throw new Error("Missing Listing target authority.");
  return { runtime, authority, ports, marketplace };
}

function grant(key: string, sourceIncarnation: string): ConfigurationEpochGrant {
  return { key, sourceIncarnation, keyCreationEpoch: 1, epoch: 2, consumer, topologyRevision: 3 };
}

describe("Listing target authority host binding", () => {
  it("keeps the landing gate and initializes one shared Marketplace consumer topology", async () => {
    const landing = compose("landing");
    expect(landing.ports).not.toHaveProperty("listingTargetAuthority");
    await landing.runtime.initializeListingAuthority();
    expect(landing.marketplace.connect).not.toHaveBeenCalled();

    const { runtime, ports, marketplace } = composeListingTargets();
    const topology = ports?.identitySourceTopology;
    expect(topology).toEqual([]);
    expect(ports?.sessionConsumers).toBe(topology);
    expect(ports?.connectionConsumers).toBe(topology);
    expect(ports?.pricingEvaluationConsumers).toBe(topology);
    expect(ports?.stockReservationConsumerPool).toBe(marketplace);
    await runtime.initializeListingAuthority();
    expect(topology).toEqual([{ identity: consumer, pool: marketplace }]);
  });

  it("fails closed on unavailable required owners and registers Identity only after Auth grants", async () => {
    const { runtime, authority } = composeListingTargets();
    const input = { accountId, principal };
    const readIdentity = vi.fn((): unknown => undefined);
    Object.defineProperty(runtime.services, "identity", { get: readIdentity, configurable: true });
    Object.assign(runtime.services, { auth: undefined });

    await expect(authority.authorizeManage(input, context)).rejects.toThrow("Auth Session authority is unavailable.");
    expect(readIdentity).not.toHaveBeenCalled();

    type AuthSessionAuthority = NonNullable<ReturnType<typeof readAuthSessionAuthority>>;
    const registerSession = vi.fn<AuthSessionAuthority["registerConsumer"]>().mockResolvedValue(undefined);
    const captureSession = vi
      .fn<AuthSessionAuthority["capture"]>()
      .mockResolvedValueOnce({ kind: "denied", reason: "session-authority-unavailable" })
      .mockResolvedValue({
        kind: "granted",
        sessionId: principal.sessionId,
        userId: principal.userId,
        sessionRevision: 5,
        tokenRevision: "7",
        expiresAt: "2099-01-01T00:00:00Z",
        seal: { version: 5, storeIncarnation: "synthetic-auth" },
        grant: grant(`session/${principal.sessionId}`, "synthetic-auth"),
      });
    Object.assign(runtime.services, {
      auth: { sessionAuthority: { registerConsumer: registerSession, capture: captureSession } },
    });
    await expect(authority.authorizeManage(input, context)).rejects.toThrow("Session authority is unavailable.");
    expect(readIdentity).not.toHaveBeenCalled();
    const sessionInput = { ...principal, tenantId: context.tenantId, consumer };
    expect(registerSession).toHaveBeenCalledExactlyOnceWith(sessionInput);
    expect(captureSession).toHaveBeenCalledExactlyOnceWith(sessionInput);
    expect(registerSession).toHaveBeenCalledBefore(captureSession);

    await expect(authority.authorizeManage(input, context)).rejects.toThrow(
      "Identity Listing activation authority is unavailable.",
    );
    expect(readIdentity).toHaveBeenCalledOnce();

    type IdentityEpochs = Parameters<typeof createIdentityListingActivationAuthority>[1];
    const registerIdentity = vi.fn().mockResolvedValue(undefined);
    const ownerEpochs: IdentityEpochs = {
      source: async () => ({ registerConsumer: registerIdentity, captureGrantInTransaction: vi.fn() }),
    };
    const transaction = vi.fn(async (): Promise<never> => {
      throw new Error("Synthetic Identity capture refusal.");
    });
    readIdentity.mockReturnValue({ ownerEpochs, mutationPersistence: { transaction } });
    await expect(authority.authorizeManage(input, context)).rejects.toThrow("Synthetic Identity capture refusal.");
    expect(captureSession.mock.invocationCallOrder[2]).toBeLessThan(registerIdentity.mock.invocationCallOrder[0]!);
    expect(registerIdentity.mock.calls).toEqual([
      [`account/${accountId}`, consumer],
      [`membership/${principal.membershipId}`, consumer],
      [`user/${principal.userId}`, consumer],
    ]);
    expect(registerIdentity.mock.invocationCallOrder[2]).toBeLessThan(transaction.mock.invocationCallOrder[0]!);
  });

  it("keeps Channels refusals distinct and forwards the account-scoped capture and sealed result", async () => {
    const { runtime, authority } = composeListingTargets();
    const connectionId = "connection-synthetic";
    const input = { accountId, connectionId };
    Object.assign(runtime.services, { channels: {} });
    await expect(authority.resolveConnection(input)).rejects.toThrow("Connection authority is unavailable.");

    const connectionGrant = grant(`connection/${connectionId}`, "synthetic-channels");
    const registerConsumer = vi.fn<VersionedConnectionAuthority["registerConsumer"]>().mockResolvedValue(undefined);
    const capture = vi
      .fn<VersionedConnectionAuthority["capture"]>()
      .mockResolvedValueOnce({ kind: "denied", reason: "connection-not-found" })
      .mockResolvedValueOnce({ kind: "denied", reason: "connection-not-active" })
      .mockResolvedValueOnce({
        ...input,
        kind: "granted",
        providerKey: "synthetic-provider",
        environment: "sandbox",
        status: "active",
        version: 4,
        seal: { version: 4, storeIncarnation: connectionGrant.sourceIncarnation },
        grant: connectionGrant,
      });
    Object.assign(runtime.services, { channels: { connectionAuthority: { registerConsumer, capture } } });
    await expect(authority.resolveConnection(input)).rejects.toBeInstanceOf(ListingTargetCommandError);
    await expect(authority.resolveConnection(input)).rejects.toThrow("Connection authority is unavailable.");
    await expect(authority.resolveConnection(input)).resolves.toEqual({
      grants: [connectionGrant],
      evidence: [
        {
          owner: "channels",
          key: connectionGrant.key,
          storeIncarnation: "synthetic-channels",
          sealVersion: 4,
          epoch: 2,
        },
      ],
      connection: { connectionId, providerKey: "synthetic-provider", environment: "sandbox", identityRevision: 4 },
    });
    for (const i of [1, 2, 3]) {
      expect(registerConsumer).toHaveBeenNthCalledWith(i, { connectionId, consumer });
      expect(capture).toHaveBeenNthCalledWith(i, { ...input, consumer });
      expect(registerConsumer.mock.invocationCallOrder[i - 1]).toBeLessThan(capture.mock.invocationCallOrder[i - 1]!);
    }
  });

  it("keeps Pricing optional and looks up its current evaluation capability at use time", async () => {
    const { runtime, authority, marketplace } = composeListingTargets();
    const pricing = authority.pricing;
    if (!pricing) throw new Error("Missing optional Pricing binding.");
    const request = { requestId: "synthetic-request", commandFingerprint: "synthetic-fingerprint", target: {} };
    Object.assign(runtime.services, { pricing: undefined });
    await expect(pricing.settle(request, true)).resolves.toBeUndefined();
    Object.assign(runtime.services, { pricing: {} });
    await expect(pricing.settle(request, true)).resolves.toBeUndefined();

    const settle = vi.fn<PricingEvaluationAuthority["settle"]>().mockResolvedValue(undefined);
    const prepare = vi.fn<PricingEvaluationAuthority["prepare"]>();
    Object.assign(runtime.services, { pricing: { evaluationAuthority: { settle, prepare } } });
    await expect(pricing.settle(request, false)).resolves.toBeUndefined();
    expect(settle).toHaveBeenCalledExactlyOnceWith(request.requestId, request.commandFingerprint, false);
    expect(prepare).not.toHaveBeenCalled();
    expect(marketplace.connect).not.toHaveBeenCalled();
  });
});
