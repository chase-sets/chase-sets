import { describe, expect, it } from "vitest";
import {
  collectDomainHealth,
  currentHosts,
  isBlockingFailure,
  isBlockingHost,
  outputPathFromArgs,
  probeHost,
} from "./domain-health.mjs";

const registry = {
  hosts: [
    { host: "www.example.test", status: "current", environment: "production", class: "application", templated: false },
    { host: "*.preview.example.test", status: "current", environment: "preview", class: "service", templated: true },
    { host: "old.example.test", status: "retired", environment: "staging", class: "application", templated: false },
  ],
};

const tls = { subject: "www.example.test", issuer: "Test CA", expiresAt: "2027-01-01T00:00:00.000Z" };

describe("domain-health/v1", () => {
  it("rejects missing output arguments without selecting the Node executable", () => {
    expect(outputPathFromArgs(["node", "domain-health.mjs"])).toBeUndefined();
    expect(outputPathFromArgs(["node", "domain-health.mjs", "--out"])).toBeUndefined();
    expect(outputPathFromArgs(["node", "domain-health.mjs", "--out", "--summary"])).toBeUndefined();
    expect(outputPathFromArgs(["node", "domain-health.mjs", "--out", "work/health.json"])).toBe("work/health.json");
  });

  it("selects only current concrete hosts", () => {
    expect(currentHosts(registry).map((host) => host.host)).toEqual(["www.example.test"]);
  });

  it("blocks application and service hosts but keeps diagnostics observable", () => {
    expect(isBlockingHost({ class: "application" })).toBe(true);
    expect(isBlockingHost({ class: "service" })).toBe(true);
    expect(isBlockingHost({ class: "diagnostic" })).toBe(false);
    expect(isBlockingFailure({ class: "diagnostic", errorCode: "DEPTH_ZERO_SELF_SIGNED_CERT" })).toBe(false);
    expect(isBlockingFailure({ class: "diagnostic", errorCode: "ENOTFOUND" })).toBe(true);
  });

  it("treats protected 401 and 403 responses as reachable", async () => {
    const result = await probeHost(registry.hosts[0], {
      lookupImpl: async () => [{ address: "192.0.2.10" }],
      probeTlsImpl: async () => tls,
      fetchImpl: async () => new Response(null, { status: 403 }),
    });
    expect(result).toMatchObject({ status: "healthy", httpStatus: 403, httpReachable: true, tls });
  });

  it("fails on network or server errors", async () => {
    const result = await probeHost(registry.hosts[0], {
      lookupImpl: async () => [{ address: "192.0.2.10" }],
      probeTlsImpl: async () => tls,
      fetchImpl: async () => new Response(null, { status: 503 }),
    });
    expect(result).toMatchObject({ status: "failed", httpStatus: 503, httpReachable: false });
  });

  it("keeps DNS failures attributable", async () => {
    const result = await probeHost(registry.hosts[0], {
      lookupImpl: async () => {
        const error = new Error("missing");
        error.code = "ENOTFOUND";
        throw error;
      },
    });
    expect(result).toMatchObject({ status: "failed", error: "Error", errorCode: "ENOTFOUND" });
  });

  it("publishes bounded aggregate health", async () => {
    const record = await collectDomainHealth({
      registry,
      probe: async (host) => ({ host: host.host, status: "healthy" }),
    });
    expect(record).toMatchObject({
      schemaVersion: "domain-health/v1",
      hostCount: 1,
      healthyCount: 1,
      failedCount: 0,
      blockingFailedCount: 0,
    });
  });

  it("does not block delivery on a diagnostic-only failure", async () => {
    const diagnosticRegistry = {
      hosts: [
        {
          host: "doks.example.test",
          status: "current",
          environment: "production",
          class: "diagnostic",
          templated: false,
        },
      ],
    };
    const record = await collectDomainHealth({
      registry: diagnosticRegistry,
      probe: async (host) => ({ host: host.host, class: host.class, status: "failed" }),
    });
    expect(record).toMatchObject({ hostCount: 1, healthyCount: 0, failedCount: 1, blockingFailedCount: 1 });
  });

  it("allows only the known diagnostic certificate posture", async () => {
    const diagnosticRegistry = {
      hosts: [
        {
          host: "doks.example.test",
          status: "current",
          environment: "production",
          class: "diagnostic",
          templated: false,
        },
      ],
    };
    const record = await collectDomainHealth({
      registry: diagnosticRegistry,
      probe: async (host) => ({
        host: host.host,
        class: host.class,
        status: "failed",
        errorCode: "DEPTH_ZERO_SELF_SIGNED_CERT",
      }),
    });
    expect(record).toMatchObject({ hostCount: 1, healthyCount: 0, failedCount: 1, blockingFailedCount: 0 });
  });
});
