import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createApiHost } from "./api";
import { createEvidenceWindowCorrelation, createNullEvidenceWindowCorrelation } from "./evidence-window-registration";
import { createWorkerHost } from "./worker";

const WINDOW_ID = "0123456789abcdef0123456789abcdef";
type EvidenceManifest = Readonly<{
  contextName: string;
  hostPorts: readonly Readonly<{ portName: string }>[];
}>;
const paymentsManifest = readManifest("../../bounded-contexts/payments/context.json");
const settlementManifest = readManifest("../../bounded-contexts/settlement/context.json");
const orderingManifest = readManifest("../../bounded-contexts/ordering/context.json");

describe("evidence window correlation port", () => {
  it("has exactly one read member, omits version, and has a query-free null implementation", async () => {
    const current = vi.fn(async () => ({
      windowId: WINDOW_ID,
      expiresAt: "2026-09-05T21:00:00.000Z",
      version: 7,
    }));
    const configured = createEvidenceWindowCorrelation({ current });
    const absent = createNullEvidenceWindowCorrelation();
    expect(Object.keys(configured)).toEqual(["currentOpenWindow"]);
    expect(Object.keys(absent)).toEqual(["currentOpenWindow"]);
    await expect(configured.currentOpenWindow()).resolves.toEqual({
      windowId: WINDOW_ID,
      expiresAt: "2026-09-05T21:00:00.000Z",
    });
    await expect(absent.currentOpenWindow()).resolves.toBeNull();
    expect(current).toHaveBeenCalledTimes(1);
  });

  it("filters the supplied port through Payments and Settlement manifests in both public hosts, never Ordering", () => {
    const port = createNullEvidenceWindowCorrelation();
    for (const createHost of [createApiEvidenceHost, createWorkerEvidenceHost]) {
      const services = createHost(port);
      expect(services.payments).toEqual({ evidenceWindowCorrelation: port });
      expect(services.settlement).toEqual({ evidenceWindowCorrelation: port });
      expect(services.ordering).toEqual({});
    }
  });

  it("withholds the port from a context whose manifest declaration is removed", () => {
    const port = createNullEvidenceWindowCorrelation();
    for (const host of ["api", "worker"] as const) {
      for (const omittedContext of ["payments", "settlement"] as const) {
        const registry = createEvidenceRegistry(host, omittedContext);
        const services =
          host === "api"
            ? createApiHost(registry, "platform-api", {
                pools: createPools(),
                hostPorts: { evidenceWindowCorrelation: port },
              }).services
            : createWorkerHost(registry, "platform-worker", {
                pools: createPools(),
                hostPorts: { evidenceWindowCorrelation: port },
              }).services;
        expect(services[omittedContext]).toEqual({});
      }
    }
  });
});

describe("Option A structural boundary", () => {
  it("keeps registration free of recovery, provider payload, and withdrawn background capability", () => {
    const source = readFileSync(new URL("./evidence-window-registration.ts", import.meta.url), "utf8");
    const schema = source.slice(source.indexOf("INSERT INTO evidence_window"), source.indexOf("FROM authority"));
    for (const forbidden of [
      "phase_checkpoint",
      "release_obligation",
      "recordCreatedOrder",
      "order_id",
      "source_identity",
      "provider_object",
      "request_body",
      "owner_id",
      "heartbeat",
      "renewal",
      "setInterval",
      "setTimeout",
      "cron",
      "scheduler",
      "reaper",
    ]) {
      expect(source).not.toContain(forbidden);
      expect(schema).not.toContain(forbidden);
    }
    expect(orderingManifest.hostPorts.map((entry) => entry.portName)).not.toContain("evidenceWindowCorrelation");
    for (const relativePath of [
      "../../deployables/platform-api/src/main.ts",
      "../../deployables/platform-worker/src/main.ts",
    ]) {
      const composition = readFileSync(new URL(relativePath, import.meta.url), "utf8");
      expect(composition).toContain("const evidenceWindowCorrelation =");
      expect(composition).toContain("evidenceWindowCorrelation,");
      expect(composition).toContain("createNullEvidenceWindowCorrelation()");
    }
  });
});

function createApiEvidenceHost(port: unknown) {
  return createApiHost(createEvidenceRegistry("api"), "platform-api", {
    pools: createPools(),
    hostPorts: { evidenceWindowCorrelation: port },
  }).services as Record<string, unknown>;
}

function createWorkerEvidenceHost(port: unknown) {
  return createWorkerHost(createEvidenceRegistry("worker"), "platform-worker", {
    pools: createPools(),
    hostPorts: { evidenceWindowCorrelation: port },
  }).services as Record<string, unknown>;
}

function createEvidenceRegistry(host: "api" | "worker", omittedContext?: "payments" | "settlement") {
  return [paymentsManifest, settlementManifest, orderingManifest].map((manifest) => ({
    contextName: manifest.contextName,
    packageName: `@test/${manifest.contextName}`,
    manifest: {
      contextName: manifest.contextName,
      hostPorts:
        manifest.contextName === omittedContext
          ? manifest.hostPorts.filter((port) => port.portName !== "evidenceWindowCorrelation")
          : manifest.hostPorts,
      ...(host === "api" ? { apiDeployables: ["platform-api"] } : { runtimeDeployables: ["platform-worker"] }),
    },
    module: {
      contextName: manifest.contextName,
      createServices: (_pool: unknown, ports: unknown) => ports ?? {},
    },
  })) as never;
}

function createPools() {
  const query = async () => ({ rows: [], rowCount: 0 });
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  };
  return { payments: pool, settlement: pool, ordering: pool };
}

function readManifest(relativePath: string): EvidenceManifest {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8")) as EvidenceManifest;
}
