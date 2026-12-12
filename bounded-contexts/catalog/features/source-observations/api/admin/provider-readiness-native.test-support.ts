import type { ProviderUsageSnapshot } from "../provider-adapters/provider-adapter";
import type {
  CatalogIntegrationControlPlaneDiagnostic,
  CatalogIntegrationControlPlaneReadiness,
  CatalogIntegrationControlPlaneUnitReadiness,
} from "../source-observation-runtime-contracts";

const now = "2026-06-25T12:00:00.000Z";
const diagnostic = (
  code: string,
  severity: CatalogIntegrationControlPlaneDiagnostic["severity"],
  message: string,
  overrides: Partial<CatalogIntegrationControlPlaneDiagnostic> = {},
): CatalogIntegrationControlPlaneDiagnostic => ({
  code,
  severity,
  message,
  unitKey: null,
  retryAfterSeconds: null,
  source: "provider-adapter",
  ...overrides,
});
const unit = (providerKey: string, unitKey: string, patch: Partial<CatalogIntegrationControlPlaneUnitReadiness> = {}) =>
  ({
    providerKey,
    unitKey,
    credentialReadiness: "not-required",
    credentialReadinessState: "not-required",
    credentialRequirement: "not-required",
    transportReadiness: "ready",
    diagnostics: [],
    ...patch,
  }) satisfies Pick<
    CatalogIntegrationControlPlaneUnitReadiness,
    | "providerKey"
    | "unitKey"
    | "credentialReadiness"
    | "credentialReadinessState"
    | "credentialRequirement"
    | "transportReadiness"
    | "diagnostics"
  >;
const observation: ProviderUsageSnapshot = {
  providerKey: "scrydex",
  creditUnit: "credits",
  creditState: "available",
  totalCredits: 100,
  remainingCredits: 0,
  usedCredits: 100,
  billingPeriod: { startsAt: "2026-06-01T00:00:00Z", endsAt: "2026-07-01T00:00:00Z", overageCreditsConsumed: 1 },
  observedAt: now,
  attemptedAt: now,
  attemptState: "checked",
  providerUpdatedAt: null,
  lagCategory: "within-provider-window",
  diagnosticCode: null,
  diagnostic: null,
  freshWithinSeconds: 60,
  unavailableAfterSeconds: 600,
};
const cooldown = diagnostic("throttle", "warning", "Cooldown", { retryAfterSeconds: 2 });
const queryInfo = diagnostic("option-query", "info", "Option query is supported");
const readinessUnits = [
  unit("tcgdex", "free", { diagnostics: [diagnostic("catalog-network", "error", "Ignored", { source: "catalog" })] }),
  unit("reference-cards", "fixture", { diagnostics: [diagnostic("fixture-ready", "info", "Fixture available")] }),
  unit("scrydex", "first", {
    diagnostics: [cooldown, queryInfo, diagnostic("option-fetch", "error", "Option fetch unavailable")],
  }),
  unit("scrydex", "required", {
    credentialReadiness: "ready",
    credentialReadinessState: "configured",
    credentialRequirement: "required",
    diagnostics: [cooldown, { ...cooldown, retryAfterSeconds: 3 }],
  }),
  unit("scrydex", "blocked", {
    credentialReadiness: "blocked",
    credentialReadinessState: "missing",
    transportReadiness: "blocked",
    diagnostics: [diagnostic("http-authentication", "error", "HTTP authentication required")],
  }),
];

export const providerReadinessCases = [
  { name: "empty", input: { generatedAt: now, units: [], providerUsage: [] } },
  { name: "grouping and diagnostics", input: { generatedAt: now, units: readinessUnits, providerUsage: [] } },
  { name: "required credential", input: { generatedAt: now, units: readinessUnits.slice(0, 4), providerUsage: [] } },
  {
    name: "transport-only block",
    input: {
      generatedAt: now,
      units: [unit("scrydex", "blocked", { transportReadiness: "blocked" })],
      providerUsage: [],
    },
  },
  ...[
    ["fresh at boundary", { observedAt: "2026-06-25T11:59:00.000Z" }],
    ["stale after boundary", { observedAt: "2026-06-25T11:58:59.999Z" }],
    ["stale at expiry boundary", { observedAt: "2026-06-25T11:50:00.000Z" }],
    ["unavailable after expiry", { observedAt: "2026-06-25T11:49:59.999Z" }],
    ["future is unavailable", { observedAt: "2026-06-25T12:00:00.001Z" }],
    ["invalid observation", { observedAt: "invalid-fixture-time" }],
    ["offset timestamp", { observedAt: "2026-06-25T12:59:00.000+01:00" }],
    ["never observed", { observedAt: null, attemptedAt: null }],
    ["attempt without observation", { observedAt: null, attemptState: "unavailable" }],
    ["partial allowance", { totalCredits: null }],
    ["low credits", { creditState: "low" }],
    ["unobserved exhausted", { creditState: "exhausted", observedAt: null, attemptedAt: null }],
    ["unknown credits", { creditState: "unknown" }],
  ].map(([name, patch]) => ({
    name: name as string,
    input: {
      generatedAt: now,
      units: [unit("scrydex", "one"), unit("tcgdex", "unreported")],
      providerUsage: [
        { ...observation, ...(patch as Partial<ProviderUsageSnapshot>) },
        { ...observation, totalCredits: 5 },
      ],
    },
  })),
] as const;

export function incumbentProviderReadinessInput(input: (typeof providerReadinessCases)[number]["input"]) {
  // The projection only consumes these Catalog readiness fields; the source
  // that loads dry-run evidence and credentials is not invoked by the fixture.
  return input as Pick<CatalogIntegrationControlPlaneReadiness, "generatedAt" | "units" | "providerUsage">;
}
