import { catalogSourceObservationsApiDetailMappingEnglishTranslations } from "../../ui/localization/locales/en/api-detail-mapping";
import type { CountSpend } from "../../../scope-sync-batches/domain/count-acquisition";
import { catalogProviderIntegrationProfileVersions } from "../provider-integration-profiles";
import type { CatalogProviderProfileVersionReview } from "../providers/provider-profile-review";
import { catalogProviderProfileEditableSectionFingerprints } from "../providers/provider-profile-section-fingerprint";
import type { loadCatalogIntegrationControlPlaneOverview } from "../route-modules/control-plane-overview-load";
import type {
  SourceObservationIntegrationJob,
  SourceObservationIntegrationJobOutcome,
} from "../source-observation-runtime-contracts";
import { buildCatalogIntegrationControlPlaneOverview } from "./admin-control-plane-overview";
import { incumbentProviderReadinessInput, providerReadinessCases } from "./provider-readiness-native.test-support";
import {
  sealedShapeIssueCodes,
  sealedShapeKinds,
  sealedShapePaths,
  sealedShapeStages,
  sealedShapeUnlistedPath,
} from "../../../operator-session/domain/extension/sealed-products/response-shape";
import { sealedAnswerEndpointCodes } from "../../../operator-session/domain/extension/sealed-products/answer-contract";

const { input } = providerReadinessCases[1];
const generatedAt = "2026-06-25T12:00:01.000Z";
const readiness = { ...incumbentProviderReadinessInput(input), rolloutControls: { generatedAt, controls: [] } };
const copy = catalogSourceObservationsApiDetailMappingEnglishTranslations;
const jobSummaryTemplate = copy["catalog.features.sourceObservations.api.adminControlPlaneOverview.job.summary"];
const profileAuditTemplates = {
  created: copy["catalog.features.sourceObservations.api.adminControlPlaneOverview.profile.created"],
  edited: copy["catalog.features.sourceObservations.api.adminControlPlaneOverview.profile.sections.edited"],
  lifecycle: copy["catalog.features.sourceObservations.api.adminControlPlaneOverview.profile.lifecycle"],
};
type OverviewInput = Parameters<typeof buildCatalogIntegrationControlPlaneOverview>[0];
type FixtureInput = OverviewInput & {
  generatedAt: string;
  jobSummaryTemplate: string;
  profileAuditTemplates: typeof profileAuditTemplates;
  providerSendWindow: Parameters<typeof loadCatalogIntegrationControlPlaneOverview>[1]["providerSendWindow"];
};

function job(jobId: string, overrides: Partial<SourceObservationIntegrationJob> = {}): SourceObservationIntegrationJob {
  return {
    jobId,
    syncRunId: "fixture-run",
    action: "import",
    scope: { provider: "scrydex", ingestionUnitKey: "first" },
    profileSnapshot: null,
    reapplyProfileMode: null,
    status: "completed",
    operatorStatus: "completed",
    consistency: {
      duplicateSubmissionPolicy: "reuse-active-job",
      profileSnapshotPolicy: "snapshotted-at-enqueue",
      retryResumePolicy: "skip-completed-outcomes",
      partialFailurePolicy: "mixed-outcomes",
      workUnitClaimPolicy: "leased-job-turns",
    },
    progress: { phase: "completed", completed: 3, total: 5, currentName: null, status: null },
    result: null,
    errorMessage: "raw diagnostic outside the job summary",
    createdAt: "2026-06-25T11:00:00.000Z",
    startedAt: "2026-06-25T11:00:02.000Z",
    completedAt: generatedAt,
    updatedAt: generatedAt,
    ...overrides,
  };
}

const history = Array.from({ length: 12 }, (_, index) =>
  job(`history-${index}`, {
    startedAt: new Date(Date.parse(generatedAt) - (index % 3) * 1000).toISOString(),
  }),
);
const active = job("running-{total}", {
  status: "running",
  operatorStatus: "running",
  scope: {
    provider: "tcgdex",
    language: "en",
    productLineId: "line",
    seriesId: "series",
    setId: "",
    productId: "unused",
  },
  profileSnapshot: {
    providerKey: "scrydex",
    profileKey: "profile",
    profileVersion: "v1",
    ingestionUnitKey: "required",
    lifecycle: "active",
    connectorKind: "fixture",
    connectorSourceVersion: null,
    sourceMappingFingerprint: "fixture-hash",
  },
  createdAt: generatedAt,
});
const unscoped = job("unscoped", { status: "queued", scope: {} });
const oneUnit = job("one-unit", { scope: { provider: "tcgdex", setName: "Old set" }, status: "queued" });
const ambiguous = job("ambiguous", { scope: { provider: "scrydex" } });
const missingUnit = job("explicit-unregistered", {
  status: "queued",
  scope: { provider: "tcgdex", ingestionUnitKey: "absent" },
});
const result = (
  outcomes: readonly SourceObservationIntegrationJobOutcome[],
): SourceObservationIntegrationJob["result"] => ({
  requested: outcomes.length,
  imported: 0,
  observed: 0,
  reapplied: 0,
  skipped: 0,
  failed: outcomes.length,
  outcomes,
});
const outcome = (reason: string | null, patch: Partial<SourceObservationIntegrationJobOutcome> = {}) => ({
  providerKey: "scrydex",
  languageCode: "en",
  expansionId: null,
  status: "failed" as const,
  observed: 0,
  reapplied: 0,
  reason,
  ...patch,
});
const evidence = {
  unitKey: "first",
  requestStrategy: "unknown",
  estimateState: "estimate-unavailable",
  estimatedRequestCount: null,
  estimateReason: null,
  actualRequestCount: 3,
  pageCount: 5,
  cacheHitCount: 0,
  cacheMissCount: null,
  usageCheckState: "unknown",
  creditDiagnostic: null,
  degradedDiagnostic: null,
  bulkFirstConfirmed: null,
  perRecordFallbackReason: null,
  selectedFields: [],
  pageSize: null,
} as const satisfies NonNullable<SourceObservationIntegrationJobOutcome["providerUsageEvidence"]>;

const failure = job("failure", {
  result: result([
    outcome("\uFEFFHTTP://fixture-id:fixture-secret@example.test?token=first#frag\tapi key = sample"),
    outcome("HTTP://fixture-id:fixture-secret@example.test?token=second#frag api key = other"),
    outcome("not included", { status: "imported" }),
    outcome("Bearer:failure"),
    outcome("bad http://[::broken and secret = synthetic"),
    outcome("fourth distinct failure"),
  ]),
});
const split = job("split-utf16", { result: result([outcome(`${"a".repeat(239)}😀 tail`)]) });
const completeUsage = job("complete-usage", {
  result: result([
    outcome(null, { providerUsageEvidence: evidence }),
    outcome(null, { providerUsageEvidence: { ...evidence, cacheHitCount: 4, cacheMissCount: 1 } }),
  ]),
});
const partialUsage = job("partial-usage", {
  result: result([outcome(null, { providerUsageEvidence: evidence }), outcome(null)]),
});

// Every listed path of every stage (and the unlisted marker), cycling through
// the issue codes and kinds, eight to a failed operator-extension child, each
// child with an origin and endpoint code in turn.
const extensionFailureOrigins = ["recheck-refused", "extension-reported", "sealed-parts-abandoned", "deadline-expired"];
const listedShapeIssues = sealedShapeStages
  .flatMap((stage) => [...sealedShapePaths[stage], sealedShapeUnlistedPath].map((path) => ({ stage, path })))
  .map((entry, index) => ({
    ...entry,
    issue: sealedShapeIssueCodes[index % sealedShapeIssueCodes.length]!,
    received: sealedShapeKinds[index % sealedShapeKinds.length]!,
  }));
const extensionJob = (jobId: string, ...outcomes: SourceObservationIntegrationJobOutcome[]) =>
  job(jobId, { result: result(outcomes) });
const extensionFailed = (extensionFailure: unknown, patch: Partial<SourceObservationIntegrationJobOutcome> = {}) =>
  outcome("extension child failed", { extensionFailure: extensionFailure as never, ...patch });
export const listedExtensionJobs = Array.from({ length: Math.ceil(listedShapeIssues.length / 8) }, (_, index) =>
  extensionJob(
    `extension-listed-${index}`,
    extensionFailed({
      origin: extensionFailureOrigins[index % extensionFailureOrigins.length],
      endpointCode: sealedAnswerEndpointCodes[index % sealedAnswerEndpointCodes.length],
      responseShape: listedShapeIssues.slice(index * 8, index * 8 + 8),
    }),
  ),
);
export const listedExtensionIssueCount = listedShapeIssues.length;
const validIssue = { stage: "detail", path: "skus[].sku", issue: "too_big", received: "string" };
const refusedExtensionJobs = [
  // Tokens outside the vocabularies drop their own line only.
  extensionJob(
    "extension-refused-tokens",
    extensionFailed({
      origin: "timeout",
      endpointCode: "provider-text",
      responseShape: [
        { ...validIssue, stage: "upload" },
        { ...validIssue, path: "skus[].price" },
        { ...validIssue, path: "products[].$" },
        { ...validIssue, stage: "post", path: "skus[].sku" },
        { ...validIssue, issue: "provider" },
        { ...validIssue, received: "bigint" },
        { ...validIssue, received: 1 },
        validIssue,
      ],
    }),
  ),
  // The cap reads eight issues; a valid ninth never appears.
  extensionJob(
    "extension-capped",
    extensionFailed({ origin: 7, endpointCode: null, responseShape: [...Array(8).fill("text"), validIssue] }),
  ),
  // Only the first failed outcome with a truthy detail counts, even when it yields nothing.
  extensionJob(
    "extension-first-truthy",
    outcome(null, { status: "imported", extensionFailure: { origin: "recheck-refused", endpointCode: null } }),
    extensionFailed(0),
    extensionFailed(null),
    extensionFailed("deadline-expired"),
    extensionFailed({ origin: "deadline-expired", endpointCode: "timeout" }),
  ),
  extensionJob(
    "extension-later-detail",
    extensionFailed(false),
    extensionFailed({ origin: "sealed-parts-abandoned", endpointCode: "refused", responseShape: "search" }),
  ),
  extensionJob("extension-array-detail", extensionFailed([{ origin: "recheck-refused" }])),
  extensionJob("extension-empty-detail", extensionFailed({ origin: "", endpointCode: "", responseShape: [] })),
  extensionJob("extension-absent", outcome("no detail")),
];

const sourceProfile = catalogProviderIntegrationProfileVersions[0]!;
const sectionFingerprints = catalogProviderProfileEditableSectionFingerprints(sourceProfile);

function profileReview(
  profileVersion: string,
  overrides: Partial<CatalogProviderProfileVersionReview> = {},
): CatalogProviderProfileVersionReview {
  return {
    ...sourceProfile,
    providerKey: "scrydex",
    ingestionUnitKey: "first",
    profileVersion,
    displayName: "Source {profileVersion}",
    lifecycle: "draft",
    status: sourceProfile.profile.status,
    connectorKind: sourceProfile.profile.connector.kind,
    referenceCount: 0,
    capabilities: [],
    supportedScopes: [],
    languageOptions: [],
    sourceOptionKinds: [],
    mappingOutputKind: "unknown",
    executableMappingContract: sourceProfile.executableMappingContract,
    hasExecutableMappingContract: Boolean(sourceProfile.executableMappingContract),
    migrationEvidence: null,
    authoringAudit: null,
    sectionFingerprints,
    validation: {
      status: "invalid",
      diagnostics: [
        { code: "invalid-profile", path: "raw-path", diagnosticText: "raw-profile-diagnostic", severity: "error" },
        { code: "invalid-profile", path: "another-path", diagnosticText: "also not included", severity: "warning" },
      ],
    },
    ...overrides,
  };
}

const lifecycleProfiles = [
  profileReview("active-v1", {
    lifecycle: "active",
    active: true,
    authoringAudit: {
      createdAt: generatedAt,
      updatedAt: generatedAt,
      createdByUserId: "fixture-creator",
      updatedByUserId: "fixture-editor",
      updatedForAccountId: "raw-actor-account",
    },
  }),
  profileReview("deprecated-v1", {
    lifecycle: "deprecated",
    providerKey: "tcgdex",
    ingestionUnitKey: "",
    authoringAudit: {
      createdAt: "2026-06-25T11:00:00.000Z",
      updatedAt: "2026-06-25T11:00:02.000Z",
      createdByUserId: "fixture-creator",
    },
  }),
  profileReview("retired-v1", { lifecycle: "retired", providerKey: "tcgdex", ingestionUnitKey: "absent" }),
  profileReview("draft-v1", { ingestionUnitKey: "", authoringAudit: { updatedAt: generatedAt } }),
  profileReview("unrecorded-draft"),
];

const fixture = (patch: Partial<FixtureInput> = {}): FixtureInput => ({
  readiness,
  profiles: [],
  activeJobs: [],
  jobSummaryTemplate,
  profileAuditTemplates,
  generatedAt,
  providerSendWindow: { state: "unavailable" },
  ...patch,
});

const debit = (debitId: string, patch: Partial<CountSpend> = {}): CountSpend => ({
  debitId,
  quoteId: "fixture-quote",
  kind: "cards",
  credits: 1,
  outcome: "uncertain",
  debitedAt: "2026-06-25T11:59:59.999Z",
  observedAt: null,
  expiresAt: null,
  ...patch,
});

export const overviewCases = [
  {
    name: "full recent window and separate active snapshot",
    input: fixture({
      recentJobs: [...history, oneUnit, ambiguous, missingUnit],
      activeJobs: { items: [unscoped, active, history[0]!], completeness: "incomplete" },
    }),
  },
  {
    name: "daily window keeps ten newest per unit",
    input: fixture({ audience: "daily", recentJobs: history, activeJobs: [active, ...history] }),
  },
  {
    name: "implicit recent array and status filter",
    input: fixture({ activeJobs: [oneUnit, missingUnit, active, ...history] }),
  },
  { name: "explicit empty recent stays empty", input: fixture({ activeJobs: [active], recentJobs: [] }) },
  {
    name: "authoritative snapshot never substitutes recent work",
    input: fixture({ activeJobs: { items: [], completeness: "complete" }, recentJobs: history }),
  },
  { name: "redaction, deduplication and UTF-16 wire clipping", input: fixture({ recentJobs: [failure, split] }) },
  {
    name: "complete and partial usage evidence",
    input: fixture({ recentJobs: [completeUsage, partialUsage, job("empty-result", { result: result([]) })] }),
  },
  {
    name: "full audit timeline: stable ties, actor fallback, codes only, scoped units and recent jobs",
    input: fixture({
      profiles: lifecycleProfiles,
      activeJobs: { items: [active], completeness: "complete" },
      recentJobs: [
        job("audit-import", { startedAt: generatedAt, errorMessage: "" }),
        job("audit-reapply", { ...active, jobId: "audit-reapply", action: "reapply", startedAt: null }),
        missingUnit,
      ],
    }),
  },
  {
    name: "daily audit is unavailable even with profile and job inputs",
    input: fixture({ audience: "daily", profiles: lifecycleProfiles, activeJobs: [active, missingUnit] }),
  },
  {
    name: "Count Spend is strict, stable, Scrydex-only, and bounded by the response clock",
    input: fixture({
      readiness: {
        ...readiness,
        providerUsage: incumbentProviderReadinessInput(
          providerReadinessCases.find(({ name }) => name === "fresh at boundary")!.input,
        ).providerUsage,
      },
      providerSendWindow: { state: "disabled" },
      countSpend: [
        debit("offset-observation", {
          kind: "sealed",
          outcome: "complete",
          observedAt: "2026-06-25T13:00:01.000999+01:00",
          expiresAt: "2026-06-25T13:10:00.000+01:00",
        }),
        debit("future-debit", { debitedAt: "2026-06-25T12:00:01.001Z" }),
        debit("past-expiry", { outcome: "failed", expiresAt: "2026-06-25T11:00:00.000Z" }),
        debit("future-evidence", { observedAt: "2026-06-25T12:00:01.001Z" }),
        debit("invalid-expiry", { expiresAt: "2026-02-29T11:00:01.000Z" }),
        debit("minute-only", { observedAt: "2026-06-25T11:59Z" }),
        { ...debit("raw-field"), rawPayload: "forbidden fixture data" },
        { ...debit("wrong-count"), credits: 0 },
        { ...debit("credit-string"), credits: "1" },
        { ...debit("wrong-kind"), kind: "foreign" },
        { ...debit("wrong-outcome"), outcome: "finished" },
        { ...debit("missing-expiry"), expiresAt: undefined },
        debit(""),
        ["invalid-object"],
        null,
        debit("exact-response-clock", { debitedAt: generatedAt, outcome: "acquiring" }),
      ],
    }),
  },
  {
    name: "operator-extension diagnostics: every listed path, first chunk",
    input: fixture({ recentJobs: listedExtensionJobs.slice(0, 12) }),
  },
  {
    name: "operator-extension diagnostics: every listed path, remaining chunks",
    input: fixture({ recentJobs: listedExtensionJobs.slice(12) }),
  },
  {
    name: "operator-extension diagnostics: refused tokens, cap and first detail",
    input: fixture({ recentJobs: refusedExtensionJobs }),
  },
  {
    name: "Count Spend caps positions before dropping invalid rows",
    input: fixture({
      countSpend: [...Array.from({ length: 99 }, () => null), debit("hundredth"), debit("outside-cap")],
    }),
  },
  { name: "Count Spend non-array is empty", input: fixture({ countSpend: { item: debit("not-an-array") } }) },
  {
    name: "Count Spend invalid response clock is empty",
    input: fixture({ generatedAt: "invalid", countSpend: [debit("never-display")] }),
  },
  {
    name: "Count Spend never creates a provider readiness row",
    input: fixture({
      readiness: { ...readiness, units: readiness.units.filter(({ providerKey }) => providerKey !== "scrydex") },
      countSpend: [debit("not-attached")],
    }),
  },
];

export function incumbentOverview(input: FixtureInput) {
  return { ...buildCatalogIntegrationControlPlaneOverview(input), providerSendWindow: input.providerSendWindow };
}

export function nativeOverviewInput({ profiles, ...input }: FixtureInput) {
  return {
    ...input,
    profiles: profiles.map(
      ({ providerKey, ingestionUnitKey, profileVersion, displayName, lifecycle, authoringAudit, validation }) => ({
        providerKey,
        ingestionUnitKey,
        profileVersion,
        displayName,
        lifecycle,
        authoringAudit,
        validation,
      }),
    ),
  };
}
