import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it, vi } from "vitest";
import { buildCatalogIntegrationControlPlaneReadiness } from "../governance/catalog-integration-control-plane-readiness";
import { createCatalogProviderCredentialReadiness } from "../governance/catalog-integration-credential-readiness";
import type { CatalogIntegrationDryRunProofRegistry } from "../governance/catalog-integration-dry-run-proofs";
import type { CatalogIntegrationDryRunResult } from "../governance/catalog-integration-engine";
import { readCatalogIntegrationReadiness } from "../governance/catalog-integration-readiness-evidence";
import type {
  CatalogIntegrationRolloutControl,
  CatalogIntegrationRolloutControlPolicy,
} from "../governance/catalog-integration-rollout-controls";
import type { CatalogIntegrationUnitKey } from "../governance/integration-unit";
import type {
  CatalogIntegrationUnitDescriptor,
  ProviderAdapter,
  ProviderUsageSnapshot,
} from "../provider-adapters/provider-adapter";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import type { SourceObservationRouteServices } from "../route";
import type { CatalogIntegrationControlPlaneReadiness } from "../source-observation-runtime-contracts";
import { buildApp } from "./route-test-harness";

const binary = process.env.CATALOG_CONTROL_PLANE_READINESS_WIRE_BINARY;
const path = "/source-observations/integration-control-plane/readiness";
const generatedAt = "2026-12-10T15:01:00.000Z";
const ownerOnly = "synthetic-owner-only-readiness-observation";
const calls: string[] = [];

function descriptor(providerKey: string, purpose: string): CatalogIntegrationUnitDescriptor {
  return {
    providerKey,
    unitKey: `${providerKey}:pokemon:single-card:${purpose}` as CatalogIntegrationUnitKey,
    displayName: `Fixture ${purpose}`,
    productDomain: "pokemon",
    productForm: "single-card",
  };
}

const proved = { ...descriptor("fixture", "reference-data"), ingestionPurpose: "reference-data", profileVersion: "v1" };
const rejected = descriptor("fixture", "source-observation-import");
const empty = descriptor("fixture", "source-observation-proof");
const unproved = descriptor("unproved-fixture", "reference-data");

function dryRun(
  unitKey: CatalogIntegrationUnitKey,
  hasRow: boolean,
  hasError: boolean,
): CatalogIntegrationDryRunResult {
  return {
    unitKey,
    profileVersion: "v1",
    diagnostics: hasError
      ? [{ code: "fixture-rejected", severity: "error", diagnosticText: "Proof has a bad field", unitKey }]
      : [],
    observations: hasRow
      ? [
          {
            unitKey,
            providerKey: proved.providerKey,
            profileVersion: "v1",
            externalKey: "pokemon:mew",
            normalizedFacts: { name: "Mew", number: "151" },
            sourceHash: "fixture-hash",
          },
        ]
      : [],
  };
}

const proofs = [
  dryRun(proved.unitKey, true, false),
  dryRun(rejected.unitKey, true, true),
  dryRun(empty.unitKey, false, false),
];
const proofRegistry: CatalogIntegrationDryRunProofRegistry = new Map(
  proofs.map((proof) => [
    proof.unitKey,
    async () => {
      calls.push(`proof:${proof.unitKey}`);
      return proof;
    },
  ]),
);
const credentials = [
  createCatalogProviderCredentialReadiness({
    providerKey: proved.providerKey,
    requirement: "required",
    sourceKind: "local-fake",
    state: "expired",
    message: "Global credential expired",
  }),
  createCatalogProviderCredentialReadiness({
    providerKey: proved.providerKey,
    unitKey: proved.unitKey,
    requirement: "required",
    sourceKind: "local-fake",
    state: "configured",
    diagnosticCode: "fixture-configured",
    message: "Unit credential configured",
    scope: { accountKey: ownerOnly },
    evidence: { fixtureNote: ownerOnly },
  }),
];
const transportDiagnostics = [
  { code: "fixture-window", severity: "warning", message: "Transport lag", retryAfterSeconds: 15 },
  { code: "fixture-other-unit", severity: "error", message: "Transport failed", unitKey: rejected.unitKey },
] as const;

const initialControl = {
  controlId: "control-plane-read-only",
  defaultState: "open",
  status: "degraded",
  severity: "info",
  capabilities: ["provider-transport", "import"],
  providerKeys: [],
  profileKeys: [],
  unitKeys: [],
  message: "First control message",
  auditEventName: "rollout-control-evaluated",
  metricKey: "fixture",
} as const satisfies CatalogIntegrationRolloutControl;
const optionControl = {
  ...initialControl,
  controlId: "provider-option-queries-cache-only",
  message: "Cache only",
} as const;
const laterControl = { ...initialControl, severity: "error", message: "Import disabled" } as const;

const policy: CatalogIntegrationRolloutControlPolicy = {
  snapshot: () => ({ generatedAt: "2026-12-10T15:00:00.000Z", controls: [initialControl, optionControl] }),
  assertAllowed: unused,
  decide: ({ capability, unitKey }) => {
    const controls =
      unitKey !== proved.unitKey
        ? []
        : capability === "provider-transport"
          ? [initialControl]
          : capability === "provider-option-query"
            ? [optionControl]
            : capability === "import"
              ? [laterControl]
              : [];
    return {
      allowed: unitKey !== empty.unitKey || capability !== "provider-transport",
      capability,
      controls,
      diagnosticCode: null,
      message: null,
    };
  },
};

function unused(): never {
  throw new Error("Unexpected provider operation in the Catalog readiness fixture.");
}

function adapter(
  descriptors: readonly CatalogIntegrationUnitDescriptor[],
  observedCredentials: Awaited<ReturnType<ProviderAdapter["getCredentialReadiness"]>>,
  observedTransport: Awaited<ReturnType<ProviderAdapter["getTransportDiagnostics"]>>,
  usage: ProviderUsageSnapshot,
): ProviderAdapter {
  const providerKey = descriptors[0]!.providerKey;
  const read =
    <T>(kind: string, value: T) =>
    async () => {
      calls.push(`${providerKey}:${kind}`);
      return value;
    };
  return {
    providerKey,
    capabilities: { supportsOptionQueries: false, supportsImportPlanning: false, supportsPayloadFetch: false },
    listIntegrationUnits: read("descriptors", descriptors),
    getCredentialReadiness: read("credentials", observedCredentials),
    getTransportDiagnostics: read("diagnostics", observedTransport),
    getUsageSnapshot: read("usage", { ...usage, fixtureNote: ownerOnly }),
    listOptions: unused,
    planImport: unused,
    fetchPayloads: unused,
  };
}

const usage: ProviderUsageSnapshot = {
  providerKey: proved.providerKey,
  creditUnit: "requests",
  creditState: "available",
  totalCredits: 100,
  remainingCredits: 100,
  usedCredits: 0,
  observedAt: "2026-12-10T14:45:00.000Z",
  attemptedAt: "2026-12-10T14:45:00.000Z",
  attemptState: "checked",
  providerUpdatedAt: null,
  lagCategory: "within-provider-window",
  diagnosticCode: null,
  diagnostic: null,
  freshWithinSeconds: 1800,
  unavailableAfterSeconds: 3600,
};
const otherUsage: ProviderUsageSnapshot = {
  ...usage,
  providerKey: unproved.providerKey,
  creditState: "unknown",
  remainingCredits: null,
  usedCredits: null,
  billingPeriod: null,
  attemptState: "unavailable",
};
const registry = new ProviderAdapterRegistry([
  adapter([proved, rejected, empty], credentials, transportDiagnostics, usage),
  adapter([unproved], [], [], otherUsage),
]);

type Case = Readonly<{
  method: "GET" | "HEAD";
  permissions: ("catalog.view" | "catalog.manage")[] | null;
  query: string;
  unavailable: boolean;
}>;
const cases: readonly Case[] = [
  { method: "GET", permissions: ["catalog.view"], query: "?providerKey=ignored", unavailable: false },
  { method: "HEAD", permissions: ["catalog.view"], query: "", unavailable: false },
  { method: "GET", permissions: ["catalog.manage"], query: "", unavailable: false },
  { method: "HEAD", permissions: ["catalog.manage"], query: "", unavailable: false },
  { method: "GET", permissions: null, query: "", unavailable: false },
  { method: "HEAD", permissions: null, query: "", unavailable: false },
];

async function incumbent({ method, permissions, query }: Case) {
  let reads = 0;
  const app = buildApp(
    {
      getCatalogIntegrationControlPlaneReadiness: () => {
        reads++;
        return buildCatalogIntegrationControlPlaneReadiness(registry, proofRegistry, policy);
      },
    } as unknown as SourceObservationRouteServices,
    undefined,
    permissions === null ? null : { permissions },
  );
  const response = await app.request(path + query, { method, headers: { "x-catalog-permission": "catalog.view" } });
  const body = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    json: body ? (JSON.parse(body) as unknown) : null,
    empty: body === "",
    reads,
  };
}

const capture = () => readCatalogIntegrationReadiness(registry, proofRegistry, policy, (unit) => unit);

it("pins the mounted readiness builder's proof and credential distinctions", async () => {
  const { json, reads, status } = await incumbent(cases[0]!);
  expect([status, reads]).toEqual([200, 1]);
  const { units, providerUsage } = json as CatalogIntegrationControlPlaneReadiness;
  expect(providerUsage).toEqual([usage, otherUsage]);
  expect(providerUsage[0]).not.toHaveProperty("billingPeriod");
  expect(providerUsage[1]).toHaveProperty("billingPeriod", null);
  expect(units.map(({ unitKey }) => unitKey)).toEqual(
    [proved, rejected, empty, unproved].map(({ unitKey }) => unitKey),
  );
  expect(units[0]).toMatchObject({
    credentialReadiness: "ready",
    transportReadiness: "ready",
    semanticReadiness: "ready",
    diagnosticCounts: { info: 1, warning: 2, error: 1 },
    latestDiagnosticText: "Cache only",
  });
  expect(units[0]?.diagnostics.map(({ message }) => message)).toEqual([
    "Transport lag",
    "Unit credential configured",
    "Import disabled",
    "Cache only",
  ]);
  expect(units[1]).toMatchObject({
    credentialReadiness: "blocked",
    transportReadiness: "blocked",
    semanticReadiness: "blocked",
    fixtureValidationStatus: "ready",
    dryRunStatus: "blocked",
  });
  expect(units[2]).toMatchObject({ dryRunStatus: "completed", semanticReadiness: "blocked" });
  expect(units[3]).toMatchObject({
    dryRunStatus: "blocked",
    credentialDiagnosticCode: "adapter-authentication-failed",
    diagnostics: [],
  });
});

it("collects once in owner order and excludes adapter-only credential and usage details", async () => {
  const start = calls.length;
  const evidence = await capture();
  expect(calls.slice(start)).toEqual([
    "fixture:descriptors",
    "fixture:diagnostics",
    "fixture:credentials",
    "fixture:usage",
    `proof:${proved.unitKey}`,
    `proof:${rejected.unitKey}`,
    `proof:${empty.unitKey}`,
    "unproved-fixture:descriptors",
    "unproved-fixture:diagnostics",
    "unproved-fixture:credentials",
    "unproved-fixture:usage",
  ]);
  expect(JSON.stringify(evidence)).not.toContain(ownerOnly);
  expect(evidence.units[0]?.credentialReadiness[1]).toEqual({
    unitKey: proved.unitKey,
    requirement: "required",
    state: "configured",
    importBlocking: false,
    diagnosticCode: "fixture-configured",
    message: "Unit credential configured",
  });
  expect(evidence.providerUsage).toEqual([usage, otherUsage]);
});

it("drops adapter, proof and rollout policy fields that readiness does not own", async () => {
  const billedUsage: ProviderUsageSnapshot = {
    ...usage,
    billingPeriod: {
      startsAt: "2026-12-01T00:00:00.000Z",
      endsAt: "2027-01-01T00:00:00.000Z",
      overageCreditsConsumed: 0,
    },
  };
  async function read(tagged: boolean) {
    const tag = <T extends object>(value: T): T => (tagged ? ({ ...value, adapterOnly: ownerOnly } as T) : value);
    const source = new ProviderAdapterRegistry([
      adapter(
        [proved, rejected, empty].map(tag),
        credentials.map(tag),
        transportDiagnostics.map(tag),
        tag({ ...billedUsage, billingPeriod: tag(billedUsage.billingPeriod!) }),
      ),
    ]);
    const taggedProofs: CatalogIntegrationDryRunProofRegistry = new Map(
      proofs.map((proof) => [
        proof.unitKey,
        async () =>
          tag({ ...proof, diagnostics: proof.diagnostics.map(tag), observations: proof.observations.map(tag) }),
      ]),
    );
    const taggedPolicy: CatalogIntegrationRolloutControlPolicy = {
      ...policy,
      snapshot: () => {
        const snapshot = policy.snapshot();
        return tag({ ...snapshot, controls: snapshot.controls.map(tag) });
      },
      decide: (input) => {
        const decision = policy.decide(input);
        return tag({ ...decision, controls: decision.controls.map(tag) });
      },
    };
    const readiness = await buildCatalogIntegrationControlPlaneReadiness(source, taggedProofs, taggedPolicy);
    return JSON.stringify({ ...readiness, generatedAt: generatedAt });
  }
  const plain = await read(false);
  const tagged = await read(true);
  expect(tagged).not.toContain(ownerOnly);
  expect(tagged).toBe(plain);
  expect((JSON.parse(plain) as CatalogIntegrationControlPlaneReadiness).providerUsage[0]?.billingPeriod).toEqual(
    billedUsage.billingPeriod,
  );
});

it.skipIf(binary === undefined)(
  "matches the mounted Hono and Corten readiness documents and admission on GET and HEAD",
  async () => {
    if (!binary || !isAbsolute(binary) || /^[/\\]{2}/u.test(binary))
      throw new Error("Expected an absolute local probe.");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(generatedAt));
    try {
      const expected = await Promise.all(cases.map(incumbent));
      expect(expected.map(({ status, empty, reads }) => [status, empty, reads])).toEqual([
        [200, false, 1],
        [200, true, 1],
        [403, false, 0],
        [403, true, 0],
        [401, false, 0],
        [401, true, 0],
      ]);
      const observed = JSON.parse(
        execFileSync(binary, [], {
          input: JSON.stringify({
            evidence: await capture(),
            cases: [...cases, { ...cases[0], unavailable: true }],
          }),
          env: {},
          encoding: "utf8",
          timeout: 10_000,
          maxBuffer: 128 * 1024,
        }),
      ) as (typeof expected)[number][];
      expect(observed.slice(0, cases.length)).toStrictEqual(expected);
      expect(observed.slice(cases.length)).toEqual([
        {
          status: 500,
          contentType: "application/json",
          json: { error: { code: "internal_error", message: "Internal server error." } },
          empty: false,
          reads: 1,
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  },
);
