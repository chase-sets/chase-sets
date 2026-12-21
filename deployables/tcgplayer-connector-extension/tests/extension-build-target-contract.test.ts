import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildConnectorManifest } from "@chase-sets/channels";

vi.hoisted(() => {
  vi.stubEnv("VITE_PLATFORM_API_URL", "");
  vi.stubEnv("PLATFORM_API_URL", "");
  vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", "");
});

import { connectorBuildManifest, connectorManifestInput, connectorTargets, connectorViteConfig } from "../vite.config";

beforeEach(() => {
  vi.stubEnv("VITE_PLATFORM_API_URL", "");
  vi.stubEnv("PLATFORM_API_URL", "");
  vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", "");
});
afterEach(() => vi.unstubAllEnvs());

const clientId = "cc_client_12345678-1234-1234-1234-123456789abc";

describe("extension-build-target-contract", () => {
  it("binds deployed modes to generated marketplace origins and the public client", () => {
    vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", clientId);
    expect(connectorViteConfig("connector-staging").define?.["import.meta.env.VITE_PLATFORM_API_URL"]).toBe(
      JSON.stringify(connectorTargets.staging),
    );
    expect(connectorViteConfig("connector-production").define?.["import.meta.env.VITE_PLATFORM_API_URL"]).toBe(
      JSON.stringify(connectorTargets.production),
    );
    expect(connectorViteConfig("connector-production").define?.["import.meta.env.VITE_CONNECTOR_CLIENT_ID"]).toBe(
      JSON.stringify(clientId),
    );
    expect(buildConnectorManifest(connectorManifestInput("connector-staging")).host_permissions).toContain(
      `${connectorTargets.staging}/*`,
    );
  });

  it("admits external messages from each build's one marketplace origin, plus the admin origins in platform builds", () => {
    vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", clientId);
    const admin = ["https://admin.staging.chasesets.com/*", "https://admin.chasesets.com/*"];
    const marketplace = {
      local: "http://localhost:6182/*",
      staging: `${connectorTargets.staging}/*`,
      production: `${connectorTargets.production}/*`,
    };
    for (const target of ["local", "staging", "production"] as const) {
      const seller = connectorBuildManifest(`connector-${target}`);
      expect(seller.externally_connectable).toEqual({ matches: [marketplace[target]] });
      // The seller build is otherwise exactly the closed base manifest.
      expect(seller).toEqual(buildConnectorManifest(connectorManifestInput(`connector-${target}`)));
      const platform = connectorBuildManifest(`platform-${target}`);
      expect(platform.externally_connectable).toEqual({ matches: [marketplace[target], ...admin] });
    }
    // A deployed build never admits a loopback page, another environment's marketplace, or a pattern.
    for (const mode of [
      "connector-staging",
      "connector-production",
      "platform-staging",
      "platform-production",
    ] as const)
      for (const match of connectorBuildManifest(mode).externally_connectable.matches) {
        expect(match).toMatch(/^https:\/\/[a-z0-9.-]+\.chasesets\.com\/\*$/);
        expect(match.slice(0, -2)).not.toContain("*");
      }
    expect(connectorBuildManifest("platform-production").externally_connectable.matches).not.toContain(
      marketplace.staging,
    );
    expect(connectorBuildManifest("platform-staging").externally_connectable.matches).not.toContain(
      marketplace.production,
    );
    expect(marketplace.staging).not.toBe(marketplace.production);
    for (const mode of ["connector-local", "connector-production", "platform-production"] as const)
      expect(connectorBuildManifest(mode)).not.toHaveProperty("externally_connectable.ids");
  });

  it("accepts a deployed environment only when its explicit origin matches", () => {
    vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", clientId);
    vi.stubEnv("VITE_PLATFORM_API_URL", connectorTargets.production);
    expect(connectorViteConfig("connector-production").define?.["import.meta.env.VITE_PLATFORM_API_URL"]).toBe(
      JSON.stringify(connectorTargets.production),
    );
    vi.stubEnv("VITE_PLATFORM_API_URL", connectorTargets.staging);
    expect(() => connectorViteConfig("connector-production")).toThrow("connector-deployed-origin-refused");
  });

  it.each([
    ["production", "connector-build-mode-refused"],
    ["unknown", "connector-build-mode-refused"],
  ])("refuses mode mutant %s before emit", (mode, error) => {
    expect(() => connectorViteConfig(mode as never)).toThrow(error);
  });

  it.each([
    ["", "connector-client-id-refused"],
    ["not-a-client", "connector-client-id-refused"],
  ])("refuses deployed client-id mutant %s", (value, error) => {
    vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", value);
    expect(() => connectorViteConfig("connector-production")).toThrow(error);
  });

  it("refuses an inherited deployed origin and non-loopback local origin", () => {
    vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", clientId);
    vi.stubEnv("PLATFORM_API_URL", "https://wrong.example");
    expect(() => connectorViteConfig("connector-production")).toThrow("connector-deployed-origin-refused");
    vi.stubEnv("VITE_PLATFORM_API_URL", "https://wrong.example/path");
    expect(() => connectorViteConfig("connector-local")).toThrow("connector-local-origin-refused");
  });

  it.each([
    ["http://localhost:6182/path", "path"],
    ["http://localhost:6182?query=1", "query"],
    ["http://127.0.0.1:6182/*", "wildcard"],
    ["https://localhost:6182", "https"],
    ["http://localhost", "missing-port"],
  ])("refuses one local origin mutant (%s)", (value) => {
    vi.stubEnv("VITE_PLATFORM_API_URL", value);
    expect(() => connectorViteConfig("connector-local")).toThrow("connector-local-origin-refused");
  });

  it("does not use PLATFORM_API_URL as a local fallback", () => {
    vi.stubEnv("PLATFORM_API_URL", "http://localhost:9999");
    vi.stubEnv("VITE_PLATFORM_API_URL", "");
    expect(connectorViteConfig("connector-local").define?.["import.meta.env.VITE_PLATFORM_API_URL"]).toBe(
      JSON.stringify("http://localhost:6182"),
    );
  });

  it("platform replacement boots both profiles against the retained operator store", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../src/platform-background.ts"), "utf8");
    expect(source).toContain("createOperatorBackground(adapters)");
    expect(source).toContain("operatorExtensionId");
    expect(source).toContain("background.status()");
    expect(source).toMatch(/message\.type === "request-optional-hosts"/);
    expect(source).toMatch(/message\.type === "start-pairing"[\s\S]*message\.type === "request-optional-hosts"/);
  });
});
