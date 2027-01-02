import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { readPolicyConsoleWritePort, type PlatformOperationsServices } from "@chase-sets/platform-operations/server";
import * as platformRuntime from "@chase-sets/platform-runtime/api";
import * as pricing from "@chase-sets/pricing/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const sourceOrder = [
  ["payments", 3],
  ["identity", 1],
  ["settlement", 7],
  ["commercial-terms", 3],
  ["marketplace", 5],
  ["pricing", 11],
  ["public-presence", 2],
  ["discovery", 1],
  ["ordering", 1],
  ["channels", 9],
] as const;

function fakePool(): PgTransactionalPool {
  return {
    query: async () => ({ rows: [] }),
    connect: async () => {
      throw new Error("Unexpected transaction");
    },
  };
}

function compose(runtimeProfile: "public" | "landing", extraPools: Record<string, PgTransactionalPool> = {}) {
  const pools: Record<string, PgTransactionalPool> = {
    ...Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((context) => [context, fakePool()]),
    ),
    ...extraPools,
  };
  const runtime = createPlatformApiHost({
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  const { policyConsoleEntries } = runtime.services["platform-operations"] as PlatformOperationsServices;
  return {
    runtime,
    pools,
    entries: policyConsoleEntries.filter(({ contextName }) => contextName !== "platform-operations"),
  };
}

const context: EventStoreContext = {
  tenantId: "tnt_policy_composition" as EventStoreContext["tenantId"],
  audit: {
    performedByUserId: "usr_policy_composition" as EventStoreContext["audit"]["performedByUserId"],
    forAccountId: "acc_policy_composition" as EventStoreContext["audit"]["forAccountId"],
  },
};

describe("policy console API composition", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes only the Pricing ports, even if the bundle would overwrite the console port", () => {
    const createPricingHostPorts = pricing.createPricingHostPorts;
    const pricingSpy = vi.spyOn(pricing, "createPricingHostPorts").mockImplementationOnce((options) => {
      const pricingHostPorts = createPricingHostPorts(options);
      if (pricingHostPorts) Object.assign(pricingHostPorts, { policyConsoleCrossContext: undefined });
      return pricingHostPorts;
    });
    const apiSpy = vi.spyOn(platformRuntime, "createApiHost");
    const { entries } = compose("public");
    const bundle = pricingSpy.mock.results[0]?.value;
    const ports = apiSpy.mock.calls[0]?.[2].hostPorts;
    expect(bundle).toHaveProperty("policyConsoleCrossContext", undefined);
    expect(ports?.commercialTermsResolver).toBe(bundle?.commercialTermsResolver);
    expect(ports?.channelConnectionIdentityReader).toBe(bundle?.channelConnectionIdentityReader);
    expect(ports?.sellerMarketEvidenceSubjects).toBeDefined();
    expect(ports?.sellerMarketEvidenceSubjects).toBe(bundle?.sellerMarketEvidenceSubjects);
    expect(ports?.sellerMarketNames).toBeDefined();
    expect(ports?.sellerMarketNames).toBe(bundle?.sellerMarketNames);
    expect(ports?.channelUnitsSoldTogether).toBeDefined();
    expect(ports?.channelUnitsSoldTogether).toBe(bundle?.channelUnitsSoldTogether);
    expect(ports?.catalogCategoryAncestry).toBeTypeOf("function");
    expect(ports?.sellerListingNames).toEqual(expect.any(Function));
    expect(entries.map(({ contextName }) => contextName)).toEqual(
      sourceOrder.flatMap(([owner, count]) => Array.from({ length: count }, () => owner)),
    );
  });

  it("registers the owner groups in order and resolves every definition through its runtime", async () => {
    const { entries, pools } = compose("public");
    expect(entries.map(({ contextName }) => contextName)).toEqual(
      sourceOrder.flatMap(([owner, count]) => Array.from({ length: count }, () => owner)),
    );
    expect(new Set(entries.map(({ policyKey }) => policyKey)).size).toBe(entries.length);
    for (const { contextName, policyKey, definition, db, write } of entries) {
      expect(db).toBe(pools[contextName]);
      expect(policyKey).toBe(definition.policyKey);
      expect(contextName).toBe(definition.contextName);
      await expect(write.resolvePolicy(definition)).resolves.toMatchObject({
        policyKey,
        source: "fallback",
        value: definition.defaultValue,
      });
    }
  });

  it("looks up each owner's policy capability after startup and forwards all three calls unchanged", async () => {
    const { entries, runtime } = compose("public");
    const at = "2026-07-01T00:00:00.000Z";
    for (const [owner] of sourceOrder) {
      const entry = entries.find(({ contextName }) => contextName === owner);
      const policies = readPolicyConsoleWritePort(runtime.services[owner]);
      if (!entry || !policies) throw new Error(`Missing mounted policy runtime for ${owner}`);
      const { definition, write } = entry;
      const document = { documentId: `pol_${owner}`, version: 1 };
      const revised = { ...document, version: 2 };
      const input = {
        value: definition.defaultValue,
        status: "active" as const,
        effectiveFrom: at,
        effectiveUntil: null,
        actorUserId: "usr_policy_composition",
      };
      const resolution = {
        policyKey: definition.policyKey,
        value: definition.defaultValue,
        source: "fallback" as const,
        documentId: null,
        effectiveFrom: null,
        effectiveUntil: null,
        resolvedAt: at,
      };
      const create = vi.spyOn(policies, "createPolicyDocument").mockResolvedValue(document);
      const revise = vi.spyOn(policies, "revisePolicyDocument").mockResolvedValue(revised);
      const resolve = vi.spyOn(policies, "resolvePolicy").mockResolvedValue(resolution);

      await expect(write.createPolicyDocument(definition, input, context)).resolves.toBe(document);
      await expect(write.revisePolicyDocument(definition, document.documentId, input, context)).resolves.toBe(revised);
      await expect(write.resolvePolicy(definition, { at })).resolves.toBe(resolution);
      expect(create).toHaveBeenCalledExactlyOnceWith(definition, input, context);
      expect(revise).toHaveBeenCalledExactlyOnceWith(definition, document.documentId, input, context);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(definition, { at });
    }
  });

  it("omits contexts with no pool; an extra pool cannot substitute another mounted policy runtime", () => {
    const pricingSpy = vi.spyOn(pricing, "createPricingHostPorts");
    const apiSpy = vi.spyOn(platformRuntime, "createApiHost");
    const landing = compose("landing");
    const landingPorts = apiSpy.mock.calls[0]?.[2].hostPorts;
    expect(pricingSpy.mock.results[0]?.value).toBeUndefined();
    const upstreamResolver = pricingSpy.mock.calls[0]?.[0].commercialTermsResolver;
    expect(upstreamResolver).toBeDefined();
    expect(landingPorts?.commercialTermsResolver).toBe(upstreamResolver);
    expect(landingPorts).not.toHaveProperty("channelConnectionIdentityReader");
    expect([...new Set(landing.entries.map(({ contextName }) => contextName))]).toEqual([
      "identity",
      "settlement",
      "commercial-terms",
      "marketplace",
      "public-presence",
      "ordering",
    ]);

    const discovery = fakePool();
    const withPool = compose("landing", { discovery });
    expect(withPool.runtime.services.discovery).toBeUndefined();
    const entry = withPool.entries.find(({ contextName }) => contextName === "discovery");
    if (!entry) throw new Error("Expected a Discovery registration for the supplied pool");
    expect(entry.db).toBe(discovery);
    expect(() => entry.write.resolvePolicy(entry.definition)).toThrow("Cross-context policy runtime is unavailable.");
  });

  it("omits the console port from the host options when no source pools are supplied", () => {
    const { runtime } = compose("landing");
    const apiSpy = vi.spyOn(platformRuntime, "createApiHost").mockReturnValueOnce(runtime);
    createPlatformApiHost({ runtimeProfile: "landing", pools: {} });
    expect(apiSpy).toHaveBeenCalledOnce();
    const ports = apiSpy.mock.calls[0]?.[2].hostPorts;
    expect(ports).toBeDefined();
    expect(ports).not.toHaveProperty("policyConsoleCrossContext");
    expect(ports).not.toHaveProperty("commercialTermsResolver");
    expect(ports).not.toHaveProperty("channelConnectionIdentityReader");
  });
});
