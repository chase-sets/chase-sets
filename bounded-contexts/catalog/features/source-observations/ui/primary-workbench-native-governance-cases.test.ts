import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CatalogIntegrationControlPlaneOverview } from "./contracts";
import {
  nativeWorkbenchFile,
  readNativeWorkbenchCase,
  type NativeWorkbenchSources as Stored,
} from "./primary-workbench-native-cases-test-support";
import { lifecycleImpact } from "./primary-workbench-read-model-test-support";
import {
  controlPlaneOverview,
  integrationJobSummary as job,
  profileAuthoringModel,
  profileReview,
  sourceObservationScope,
} from "./primary-workbench-test-fixtures";

// The native host's settings page is held to what this writes.
const cases = (name: string) => nativeWorkbenchFile(`cases/${name}`);
const now = "2027-01-06T07:08:09.010Z";

beforeEach(() => void vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

type Overview = CatalogIntegrationControlPlaneOverview;

const unitKey = "tcgdex:pokemon:card:import";
const plain = controlPlaneOverview();
const unit = plain.readiness.units[0]!;
const provider = plain.providerReadiness.providers[0]!;
const loosely = <T>(value: unknown) => value as T;
const at = (minute: number) => `2027-01-05T10:${String(minute).padStart(2, "0")}:00.000Z`;
const withUnit = (own: object, overview = plain) =>
  loosely<Overview>({ ...overview, readiness: { ...overview.readiness, units: [{ ...unit, ...own }] } });
const withJobs = (jobs: readonly ReturnType<typeof job>[], overview = plain) =>
  loosely<Overview>({
    ...overview,
    unitActivity: { ...overview.unitActivity, units: [{ unitKey, recentJobs: jobs }] },
  });
const quiet = withJobs([]);
const stop = (own: object) => ({
  controlId: "c",
  controlKey: "c",
  status: "blocked",
  severity: "error",
  defaultState: "disabled",
  metricKey: "catalog.stop",
  message: "Stopped",
  providerKeys: ["tcgdex"],
  unitKeys: [unitKey],
  capabilities: [],
  ...own,
});
const withStops = (...controls: readonly object[]) =>
  loosely<Overview>({
    ...quiet,
    readiness: { ...quiet.readiness, rolloutControls: { ...quiet.readiness.rolloutControls, controls } },
  });
const entry = (eventId: string, own: object = {}) => ({
  eventId,
  occurredAt: at(1),
  eventName: "profile-activated",
  category: "activation",
  providerKey: "tcgdex",
  unitKey,
  profileVersion: "2026.06.04",
  actorUserId: "usr_1",
  relatedJobId: null,
  summary: `Entry ${eventId}`,
  diagnosticCodes: [],
  ...own,
});
const withEntries = (entries: readonly object[], own: object = {}, overview = plain) =>
  loosely<Overview>({ ...overview, auditLifecycle: { ...overview.auditLifecycle, entries, ...own } });
const diagnostic = (code: string, severity: string, own: object = {}) => ({
  code,
  severity,
  source: "provider-adapter",
  message: null,
  retryAfterSeconds: null,
  ...own,
});
const active = profileReview({ active: true, lifecycle: "active" });
const everyFlow = ["normal", "partial", "stale", "changed", "ambiguous", "replay", "sealed-product", "unknown-option"];
const covered = (own: Parameters<typeof profileReview>[0]) =>
  profileReview({ fixtures: loosely({ ...active.fixtures, coveredFlows: everyFlow }), ...own });
const evidence = (own: object) =>
  loosely<ReturnType<typeof profileReview>["migrationEvidence"]>({
    evidenceText: "Seen",
    fixtureRunId: "run-1",
    mappingFingerprintBefore: "sha256:a",
    mappingFingerprintAfter: "sha256:b",
    recordedAt: at(3),
    recordedByUserId: "usr_1",
    ...own,
  });
const clean = {
  activation: lifecycleImpact("activation"),
  rollback: lifecycleImpact("rollback"),
  deprecate: lifecycleImpact("deprecate"),
  retire: lifecycleImpact("retire"),
};
const blocker = (code: string) =>
  loosely<ReturnType<typeof lifecycleImpact>["blockers"][number]>(diagnostic(code, "error", { source: "profile" }));
const source = (own: Partial<Stored>): Stored => ({
  scopes: [sourceObservationScope()],
  profiles: [profileReview({ profileVersion: "2026.05.01" }), active],
  overview: plain,
  canManage: true,
  model: null,
  impacts: {},
  ...own,
});
const entries = [
  entry("section", { eventName: "profile-section-edited", category: "profile-section", occurredAt: at(9) }),
  entry("created", { eventName: "profile-created", category: "profile", actorUserId: null }),
  entry("fixture", { eventName: "fixture-validated", category: "fixture-validation", diagnosticCodes: ["a", "b"] }),
  entry("dry", { eventName: "dry-run-executed", category: "dry-run", unitKey: null }),
  entry("job", { eventName: "import-job-started", category: "import-job", relatedJobId: "job_001", occurredAt: at(5) }),
  entry("jobless", { eventName: "import-job-started", category: "import-job" }),
  entry("again", {
    eventName: "reapply-run-executed",
    category: "reapply",
    relatedJobId: "job_002",
    profileVersion: null,
  }),
  entry("observed", { eventName: "source-observation-recorded", category: "source-observation" }),
  entry("promoted", { eventName: "promotion-executed", category: "promotion", occurredAt: at(5) }),
  entry("control", { eventName: "rollout-changed", category: "rollout-control", profileVersion: "settings" }),
  entry("versionless", { category: "rollout-control", profileVersion: null }),
  entry("elsewhere", { providerKey: "tcgplayer", unitKey: "tcgplayer:mtg:single-card:import" }),
  entry("otherUnit", { unitKey: "tcgdex:mtg:card:import" }),
  entry("section", { summary: "Told before" }),
  ...Array.from({ length: 6 }, (_, index) => entry(`more-${index}`, { occurredAt: at(20 + index) })),
];
const stored: Readonly<Record<string, Stored>> = {
  plain: source({}),
  quiet: source({ overview: quiet, impacts: clean }),
  viewer: source({ canManage: false, impacts: clean }),
  nothing: source({ scopes: null, profiles: null, overview: null }),
  overviewless: source({ overview: null, impacts: clean }),
  scopeless: source({ scopes: null }),
  profileless: source({ profiles: [], overview: quiet }),
  failedProfiles: source({ profiles: null }),
  modelled: source({
    overview: quiet,
    model: profileAuthoringModel({ review: active }),
    impacts: { activation: clean.activation, retire: lifecycleImpact("retire", { impactedJobCount: 3 }) },
  }),
  refused: source({
    overview: quiet,
    profiles: [covered({ lifecycle: "draft" })],
    model: loosely({
      ...profileAuthoringModel(),
      activationReadiness: {
        ...profileAuthoringModel().activationReadiness,
        status: "blocked",
        checks: [
          { ...profileAuthoringModel().activationReadiness.checks[0], status: "blocked", code: "no-dry-run" },
          { ...profileAuthoringModel().activationReadiness.checks[0], status: "warning", code: "odd" },
          { ...profileAuthoringModel().activationReadiness.checks[0], status: "blocked", code: "no-flow" },
        ],
        requiresMigrationEvidence: true,
      },
    }),
    impacts: {
      rollback: lifecycleImpact("rollback", { blockers: [blocker("profile-lifecycle-active-jobs"), blocker("odd")] }),
      retire: lifecycleImpact("retire", {
        referencedObservationCount: 4,
        sourceProfileReferenceCount: 3,
        promotionProfileReferenceCount: 1,
        blockers: [blocker("profile-retirement-referenced-observations")],
      }),
    },
  }),
  draft: source({
    overview: withUnit({ dryRunStatus: "completed", dryRunEvidence: [] }, quiet),
    profiles: [covered({ lifecycle: "draft", referenceCount: 5, migrationEvidence: evidence({ evidenceText: "" }) })],
    impacts: clean,
  }),
  proven: source({
    overview: quiet,
    profiles: [
      covered({
        lifecycle: "draft",
        referenceCount: 2,
        migrationEvidence: evidence({}),
        authoringAudit: loosely({ updatedAt: at(2), updatedByUserId: "usr_1" }),
      }),
    ],
  }),
  faulty: source({
    overview: withUnit(
      {
        fixtureValidationStatus: "blocked",
        dryRunStatus: "blocked",
        dryRunEvidence: [
          {
            externalKey: "en:1",
            sourceUrl: "https://a.example/1",
            sourceHash: "sha256:x",
            normalizedFacts: { name: "a", number: "1" },
          },
          { externalKey: "en:2", sourceUrl: null, sourceHash: "", normalizedFacts: {} },
          { externalKey: "en:1", sourceUrl: null, sourceHash: null, normalizedFacts: { name: "again" } },
        ],
      },
      quiet,
    ),
    profiles: [
      covered({
        lifecycle: "deprecated",
        validation: loosely({
          status: "invalid",
          diagnostics: [
            { path: "a", diagnosticText: "Wrong", severity: "error" },
            { path: "b", diagnosticText: "Odd", severity: "warning" },
          ],
        }),
      }),
    ],
  }),
  retired: source({ profiles: [covered({ lifecycle: "retired" })], overview: quiet, impacts: clean }),
  // A retirement that is refused for references nobody counted keeps the page from being told.
  uncounted: source({
    impacts: {
      retire: lifecycleImpact("retire", { blockers: [blocker("profile-retirement-referenced-observations")] }),
    },
  }),
  audited: source({ overview: withEntries(entries) }),
  crowded: source({
    overview: withEntries(
      Array.from({ length: 55 }, (_, index) => entry(`e${index}`, { occurredAt: at(index % 7) })),
      { projectionStatus: "ready", statusMessage: null },
    ),
  }),
  unaudited: source({ overview: withEntries([entry("a")], { projectionStatus: "unavailable", statusMessage: null }) }),
  // Evidence that speaks of whole documents is not told, so the page does without the overview.
  documents: source({ overview: withEntries([entry("a", { summary: "The raw JSON of it" })]) }),
  secret: source({
    overview: withJobs([
      job({
        operatorStatus: "failed",
        phase: "failed",
        result: loosely({
          requested: 1,
          imported: 0,
          observed: 0,
          reapplied: 0,
          skipped: 0,
          failed: 1,
          redactedFailureReasons: ["password: abc"],
        }),
      }),
    ]),
  }),
  oddUnit: source({ overview: withUnit({ unitKey: "" }) }),
  oddScope: source({ scopes: [sourceObservationScope({ expansion_name: "Base\nSet" })] }),
  oddBoth: source({
    scopes: [sourceObservationScope({ expansion_name: "Base\nSet" })],
    overview: withUnit({ unitKey: "" }),
  }),
  jobs: source({
    overview: withJobs(
      Array.from({ length: 14 }, (_, index) =>
        job({
          jobId: `j${index}`,
          action: index % 3 === 0 ? "reapply" : "import",
          startedAt: index % 4 === 0 ? null : at(index),
          operatorStatus: loosely(["running", "failed", "completed", "queued", "partial"][index % 5]),
          phase: loosely(["processing", "failed", "completed", "enqueued", "completed"][index % 5]),
          unitKey: index === 13 ? null : unitKey,
        }),
      ),
    ),
  }),
  stopped: source({
    overview: withStops(
      stop({ controlId: "import", capabilities: ["source-observation-import"] }),
      stop({ controlId: "both", capabilities: ["promotion-command-plan", "Reapply"] }),
      stop({ controlId: "replay", capabilities: ["replay"], defaultState: "quarantined" }),
      stop({ controlId: "open", status: "open", capabilities: ["reapply"] }),
    ),
  }),
  stoppedElsewhere: source({
    overview: withStops(stop({ providerKeys: ["tcgplayer"], unitKeys: ["tcgplayer:mtg:single-card:import"] })),
  }),
  staged: source({
    overview: withStops(
      stop({ status: "open" }),
      stop({ controlId: "d", status: "degraded", capabilities: ["promote"] }),
    ),
  }),
  unwell: source({
    overview: loosely<Overview>({
      ...withUnit(
        {
          semanticReadiness: "blocked",
          credentialReadiness: "blocked",
          credentialReadinessState: "expired",
          credentialDiagnosticCode: "key-expired",
          transportReadiness: "blocked",
          diagnosticCounts: { info: 1, warning: 1, error: 1 },
          diagnostics: [
            diagnostic("x", "error", { message: "Bad" }),
            diagnostic("y", "warning"),
            diagnostic("z", "info"),
          ],
          latestDiagnosticText: "Bad",
        },
        quiet,
      ),
      providerReadiness: {
        ...plain.providerReadiness,
        providers: [
          {
            ...provider,
            readiness: "blocked",
            credentialReadiness: "blocked",
            credentialReadinessState: "expired",
            rateLimitStatus: { status: "degraded", diagnosticCodes: ["rate", "quota"], message: "Slow" },
            usageBudget: { limit: 10, used: 9, remaining: 1 },
            diagnostics: [diagnostic("quota", "error"), diagnostic("throttle", "warning", { message: "Later" })],
          },
          {
            ...provider,
            providerKey: "tcgplayer",
            readiness: "degraded",
            payloadAcquisition: { status: "blocked", diagnosticCodes: ["stale"], message: null },
            countSpend: [{ quoteId: "q1", credits: 3 }],
            diagnostics: [diagnostic("provider-retired", "info")],
          },
        ],
      },
    }),
  }),
};

const settings = "/catalog/integrations/settings";
const named = `providerKey=tcgdex&unitKey=${encodeURIComponent(unitKey)}&profileVersion=2026.06.04`;
const evidenceOf = (reference: string) => `evidenceRef=${encodeURIComponent(reference)}`;
const asked: readonly (readonly [string, readonly string[]])[] = [
  ["plain", [settings, `${settings}?${named}`]],
  ["oddScope", [`${settings}?providerKey=tcgdex&importScope=en:3:base:base1`]],
  ["oddBoth", [`${settings}?providerKey=tcgdex&importScope=en:3:base:base1`]],
  ...Object.keys(stored)
    .filter((name) => name !== "plain")
    .map((name) => [name, [`${settings}?${named}`]] as const),
  [
    "plain",
    [
      `${settings}?providerKey=tcgplayer`,
      `${settings}?providerKey=tcgdex&profileVersion=gone&unitKey=${encodeURIComponent(unitKey)}`,
      `${settings}?providerKey=tcgdex&profileVersion=gone`,
      `${settings}?source=%20tcgdex%20&language=en&setId=%20`,
      `${settings}?${named}&selectedObservationIds=a,b&promotionPreviewId=p1&jobId=j1&filter.actor=x&filter.since=y`,
      `${settings}?${named}&selectedObservationIds=a%3Fb`,
      `/catalog/integrations/governance?section=governance-controls&${named}&returnPath=%2Fcatalog%2Fproviders`,
      `/catalog/providers/tcgdex?section=audit-evidence&${named}`,
      `/catalog/scopes/s1?scopeRecordId=s1&${named}&importScope=en:3:base:base1`,
      `/catalog/elsewhere?${named}#there`,
    ],
  ],
  [
    "audited",
    [
      settings,
      `${settings}?providerKey=tcgplayer`,
      ...[
        "provider/tcgdex",
        "provider/nobody",
        "provider-profile/2026.06.04/tcgdex",
        "provider-profile/gone/tcgdex",
        "import-job/job_001",
        "import-job/other",
        "control-plane/settings",
        "candidate/c1",
        "nothing",
      ].map((reference) => `${settings}?providerKey=tcgdex&${evidenceOf(reference)}`),
      `${settings}?section=governance-controls&${evidenceOf("control-plane/settings")}`,
      `/catalog/scopes/s1?scopeRecordId=s1&importScope=en:3:base:base1&providerKey=tcgdex&${evidenceOf("scope/s1")}`,
      `/catalog/scopes/s1?scopeRecordId=s1&${evidenceOf("scope/s2")}`,
    ],
  ],
];

/**
 * What differs from the first document: "=" where a part says the same. An item of a list is told by what differs from
 * the item before it.
 */
function shorter(value: unknown, first: unknown, depth: number): unknown {
  if (JSON.stringify(value) === JSON.stringify(first)) return "=";
  if (depth === 0 || typeof value !== "object" || typeof first !== "object" || value === null || first === null) {
    return value;
  }
  if (Array.isArray(value) !== Array.isArray(first)) return value;
  const known = first as Readonly<Record<string, unknown>>;
  if (Array.isArray(value))
    return value.map((item, index) =>
      JSON.stringify(item) === JSON.stringify(known[index])
        ? "="
        : shorter(item, value[index - 1] ?? known[index], depth - 1),
    );
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shorter(item, known[name], depth - 1)]));
}

/** The document with the one address nearly every part of it links to told once. */
function linked(readModel: Awaited<ReturnType<typeof readNativeWorkbenchCase>>["readModel"]): unknown {
  if (!readModel) return null;
  const { auditEvidenceUrl } = readModel.governanceControls!;
  const text = JSON.stringify(readModel).replaceAll(JSON.stringify(auditEvidenceUrl), '"@"');
  return { ...(JSON.parse(text) as object), evidence: auditEvidenceUrl };
}

it("keeps what the settings page is told for the native host", async () => {
  const sources = Object.entries(stored).map(([name, known]) => `${JSON.stringify(name)}: ${JSON.stringify(known)}`);
  await expect(`{\n${sources.join(",\n")}\n}\n`).toMatchFileSnapshot(cases("governance-sources.json"));
  const lines: string[] = [];
  let first: unknown = null;
  for (const [name, locations] of asked) {
    for (const location of locations) {
      const { readModel, ...rest } = await readNativeWorkbenchCase("governance", location, stored[name]!);
      const document = linked(readModel);
      const own = first === null ? document : shorter(document, first, 5);
      first ??= document;
      lines.push(`${JSON.stringify({ stored: name, location, ...rest, readModel: own })}\n`);
    }
  }
  await expect(lines.join("")).toMatchFileSnapshot(cases("governance.ndjson"));
});
