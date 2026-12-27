import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type OutgoingHttpHeaders } from "node:http";
import { dirname } from "node:path";
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
  type Request,
  type Response,
  type Route,
} from "@playwright/test";
import {
  startWholeGameCredentialProbe,
  wholeGameProbeCredentials,
  wholeGameProbeSessionMarker,
} from "./support/whole-game-credential-probe-test-support";
import {
  buildCatalogPrimaryWorkbenchReadModelForSurface,
  buildScopeSyncBatchPreviewProbeReceipt,
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
  catalogProviderSourceMappingFingerprint,
  classifyScopeSyncBatchPreviewProbeRefresh,
  classifyScopeSyncBatchPreviewProbeRequest,
  deriveScopeSyncBatchPreviewProbeRoster,
  readScopeSyncBatchPreviewProbeDeployedRoster,
  scopeSyncBatchPreviewProbeArtifactPath,
  scopeSyncBatchPreviewProbeCredentialGate,
  scopeSyncBatchPreviewProbeFormIntent,
  scopeSyncBatchPreviewProbeJourneyScope,
  scopeSyncBatchPreviewProbeOriginGate,
  scopeSyncBatchPreviewProbeRows,
  scopeSyncBatchPreviewProbeSupportSafeText,
  sourceObservationLinkExternalKey,
  summarizeScopeSyncBatchPreviewProbeInbox,
  summarizeScopeSyncBatchPreviewProbePreview,
  validateScopeSyncBatchPreviewProbeReceipt,
  type ScopeSyncBatchPreview,
  type ScopeSyncBatchPreviewProbeIdentity,
  type ScopeSyncBatchPreviewProbeInboxObservation,
  type ScopeSyncBatchPreviewProbeReceipt,
  type ScopeSyncBatchPreviewProbeRefreshResult,
  type ScopeSyncBatchPreviewProbeRoster,
  type ScopeSyncBatchPreviewProbeRowCapture,
  type ScopeSyncBatchPreviewProbeRowDefinition,
  type ScopeSyncBatchPreviewProbeScheduleState,
} from "@chase-sets/catalog/server";
import type {
  CatalogProviderSourceObservationMappingContract,
  SourceObservationBulkJob,
  SourceObservationListItem,
} from "@chase-sets/catalog/server";
import {
  RepresentativeBudget,
  EvidenceUnknown,
  activeMemberProfile,
  assertExactMembers,
  collectCatalogCensus,
  catalogReadDigest,
  evaluateCausalReadback,
  executableMemberPartition,
  inventoryDigest,
  memberPromotionPlan,
  mapMemberPayload,
  readCatalogBaseline,
  runRepresentativeMembers,
  validateRepresentativeReceipt,
  previewIdentityDigest,
  compareRepresentativeReceipts,
  type RepresentativeCoordinate,
  type CatalogPage,
  type CatalogScope,
  type ItemInstant,
  type CatalogReadItem,
} from "./support/representative-catalog-evidence";
import {
  WholeGameRehearsalRefusal,
  WholeGameDeadlineReached,
  assertWholeGameOrigin,
  readBeforeWholeGameDeadline,
  wholeGameStagingOrigin,
  assertPaidWholeGameConfirmation,
  assertPaidWholeGamePreview,
  assertPublishPreviewGuard,
  assertRequestedBatch,
  parseApprovedWholeGameFingerprint,
  parseProviderParticipation,
  parseWholeGameSettleInput,
  parseWholeGameStartInput,
  planScopePromotion,
  planWholeGameSettle,
  scopePromotionCheckpoint,
  promotedCatalogItems,
  readAllCompletedPromoteJobs,
  startConfirmationRefusal,
  validateWholeGameReceipt,
  wholeGameJourneyScopes,
  wholeGameReceiptPath,
  wholeGameReceiptSchemaVersion,
  wholeGamePromotionFailure,
  wholeGamePublishReasonCodes,
  type WholeGameBatchView,
  type WholeGameJobPage,
  type WholeGameJourneyScope,
  type WholeGamePreviewRecord,
  type WholeGamePromoteJob,
  type WholeGamePublishDraft,
  type WholeGamePublishPreview,
  type WholeGamePublishReasonCode,
  type WholeGameReceipt,
  type WholeGameScopeProgress,
  type WholeGameSettleInput,
  type WholeGameStartInput,
  type WholeGameProjectedApplication,
} from "./support/whole-game-rehearsal";

// Intentionally typed here; paired contract tests in scripts/catalog-admin-origin-generate-receipt.test.mjs pin drift.
const catalogAdminOriginGenerateJourneyScope = "admin-origin-generate-probe";
const catalogAdminOriginGeneratePath = "/api/catalog/source-observations/merge-candidates/generate";
const catalogAdminOriginGeneratePagePath = "/catalog/integrations";
const catalogAdminOriginGenerateArtifactPath = "artifacts/catalog-admin-origin-generate/receipt.json";
const catalogAdminOriginGenerateReservedParents = [
  "job_01M5N5MCJ3JET0GSZ32EJ63BA0",
  "job_01M5ZZ47714K5B1MVKSTYB2BNB",
  "job_01M60J47A1643F0NMN020WC3S3",
  "ref_seed_set_time_spiral",
];

function isCatalogAdminOriginGenerateScratchParent(value: string): boolean {
  return /^job_[A-Z0-9]{26}$/.test(value) && !catalogAdminOriginGenerateReservedParents.includes(value);
}

function catalogAdminOriginGenerateRequestBody(scratchParent: string): string {
  return JSON.stringify({ syncRunId: scratchParent });
}

type AdminOriginGenerateGuardInput = Readonly<{
  retry: number;
  runAttempt: string;
  adminWebUrl: string;
  expectedSha: string;
  scratchParent: string;
  admitted: boolean;
  credentials: SignInCredentials;
}>;

function catalogAdminOriginGenerateGuard(input: AdminOriginGenerateGuardInput): string | null {
  if (input.retry !== 0) return "automatic-retry-refused";
  if (input.runAttempt !== "1") return "run-attempt-refused";
  if (input.adminWebUrl !== "https://admin.staging.chasesets.com") return "origin-mismatch";
  if (!/^[a-f0-9]{40}$/.test(input.expectedSha)) return "expected-sha-missing-or-invalid";
  if (!isCatalogAdminOriginGenerateScratchParent(input.scratchParent)) return "scratch-parent-invalid-or-reserved";
  if (!input.admitted) return "uat-admission-missing";
  if (!input.credentials.email || !input.credentials.password) return "admin-credentials-missing";
  return null;
}

type AdminOriginGenerateRequest = Readonly<{
  url: string;
  method: string;
  body: string | null;
  phase: "sign-in" | "generate";
  requestCount: number;
  scratchParent: string;
}>;

function catalogAdminOriginGenerateRequestAllowed(input: AdminOriginGenerateRequest): boolean {
  const url = new URL(input.url);
  if (url.origin !== "https://admin.staging.chasesets.com" || /tcgplayer/i.test(input.url)) return false;
  if (url.pathname === catalogAdminOriginGeneratePath)
    return (
      input.phase === "generate" &&
      input.method === "POST" &&
      !url.search &&
      !url.hash &&
      input.requestCount === 0 &&
      isCatalogAdminOriginGenerateScratchParent(input.scratchParent) &&
      input.body === catalogAdminOriginGenerateRequestBody(input.scratchParent)
    );
  if (["GET", "HEAD"].includes(input.method)) return true;
  return (
    input.phase === "sign-in" &&
    input.method === "POST" &&
    (url.pathname.startsWith("/access/") || url.pathname.startsWith("/api/auth/"))
  );
}

type AdminOriginGenerateReceiptInput = AdminOriginGeneratePageResult &
  Readonly<{
    runId: string;
    expectedSha: string;
    adminWebUrl: string;
    origin: string;
    scratchParent: string;
    hostClockBeforeEvaluate: string;
    hostClockAfterEvaluate: string;
  }>;

function buildCatalogAdminOriginGenerateReceipt(input: AdminOriginGenerateReceiptInput) {
  let json: unknown = null;
  let jsonParse: "success" | "failure" = "failure";
  try {
    json = JSON.parse(input.body) as unknown;
    jsonParse = "success";
  } catch {
    /* Preserve the exact non-JSON body. */
  }
  const count = (key: string): number | null => {
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const value = (json as Record<string, unknown>)[key];
    return typeof value === "number" ? value : null;
  };
  return {
    schemaVersion: "catalog-admin-origin-generate/v1",
    journeyScope: catalogAdminOriginGenerateJourneyScope,
    runId: input.runId,
    expectedSha: input.expectedSha,
    adminWebUrl: input.adminWebUrl,
    origin: input.origin,
    pagePath: catalogAdminOriginGeneratePagePath,
    scratchParent: input.scratchParent,
    requestBody: catalogAdminOriginGenerateRequestBody(input.scratchParent),
    hostClockBeforeEvaluate: input.hostClockBeforeEvaluate,
    requestStartedAt: input.requestStartedAt,
    responseCompletedAt: input.responseCompletedAt,
    hostClockAfterEvaluate: input.hostClockAfterEvaluate,
    clientTiming: { performanceElapsedMs: input.performanceElapsedMs },
    url: input.url,
    status: input.status,
    headers: input.headers.map(({ name, value }) => ({
      name,
      value: /(?:authorization|cookie|set-cookie|token|secret|password|api[-_]key)/i.test(value) ? "[redacted]" : value,
    })),
    bodyBytes: Buffer.byteLength(input.body, "utf8"),
    bodySha256: createHash("sha256").update(input.body, "utf8").digest("hex"),
    body: input.body,
    jsonParse,
    json,
    observationCount: count("observationCount"),
    candidateCount: count("candidateCount"),
    creditedProviderSpend: 0,
    error: input.error,
  };
}

const catalogWorkbenchCommand = {
  sync: "scope.sync",
  import: "scope.import",
  promote: "observation.promote",
  reapply: "observation.reapply",
} as const;

const sourceScopeWorksetDataContract = readFileSync(
  "bounded-contexts/catalog/features/source-observations/ui/primary-workbench-source-scope-workset.ts",
  "utf8",
);
// The Corten admin's daily page renders each source-scope unit's commands from the read model's action keys and
// the scope's sync form with its canonical command.
const catalogDailyPageRenderContract = readFileSync(
  "deployables/corten-pilot/admin/src/catalog/views/daily_page.rs",
  "utf8",
);

const runStagingProviderUat = process.env.CATALOG_STAGING_PROVIDER_UAT === "true";
const providerUatJourneyScope = process.env.CATALOG_STAGING_PROVIDER_UAT_SCOPE?.trim() || "one-piece-launch";
const adminOriginGenerateScratchParent = process.env.CATALOG_ADMIN_ORIGIN_GENERATE_SCRATCH_PARENT ?? "";
const catalogAdminEmail = process.env.CATALOG_ADMIN_E2E_EMAIL?.trim() ?? "";
const catalogAdminPassword = process.env.CATALOG_ADMIN_E2E_PASSWORD?.trim() ?? "";
const pageReadyTimeoutMs = 90_000;
const sourceOptionTimeoutMs = 90_000;
const syncTimeoutMs = 120_000;
const terminalSyncTimeoutMs = 720_000;
const downstreamProjectionTimeoutMs = 300_000;
const controlActionTimeoutMs = 10_000;
const supportSafeDiagnosticMaxLength = 2_000;
const uatTestTimeoutMs =
  Number.parseInt(process.env.CATALOG_STAGING_PROVIDER_UAT_TEST_TIMEOUT_MS?.trim() ?? "", 10) || 3_000_000;
const supportedProviderUatJourneyScopes = [
  "one-piece-launch",
  "lorcana-launch",
  "all-provider-regression",
  "staging-representative-catalog",
  "pokemon-matrix",
  "mtg-matrix",
  "yugioh-matrix",
  "one-piece-matrix",
  "lorcana-matrix",
  "full-matrix-uat",
  catalogAdminOriginGenerateJourneyScope,
  ...wholeGameJourneyScopes,
] as const;

type SelectChoice = Readonly<{
  labels?: readonly string[];
  values?: readonly string[];
  fallbackToFirstAvailableOption?: Readonly<{
    valuePattern?: RegExp;
  }>;
}>;

type SelectedScopeChoice = Readonly<{
  label: string | RegExp;
  values: readonly string[];
}>;

type SelectedGuidedScopeChoice = SelectedScopeChoice &
  Readonly<{
    fieldName: string;
    selectedValue: string;
    selectedOptionLabel?: string;
  }>;

type SelectedOptionIdentity = Readonly<{
  label: string;
  value: string;
}>;

type ScopeSelection = Readonly<{
  label: string | RegExp;
  choice: SelectChoice;
}>;

/** What the representative run checks on a promoted item (`GET /api/catalog/items/:id`). */
type CatalogItemReadback = Readonly<{
  catalog_item_id: string;
  language_code: string;
  updated_at: string;
  field_values: readonly Readonly<{ reference?: Readonly<{ referenceId: string }> | null }>[];
  external_catalog_item_references: readonly Readonly<{ providerKey: string; externalKey: string }>[];
  external_product_references: readonly Readonly<{ providerKey: string; externalKey: string }>[];
}>;

type ProviderSyncJourney = Readonly<{
  name: string;
  providerKey: string;
  unitKey: string;
  scope: readonly ScopeSelection[];
  preflight?: ImportPreflightExpectation;
  requiresTerminalSync?: boolean;
  allowPartialWithReview?: boolean;
  requiredSetName?: string;
}>;

type ImportPreflightExpectation = Readonly<{
  requestStrategy?: string;
  allowedUsageStates?: readonly string[];
  visibleText: readonly (string | RegExp)[];
}>;

type SelectedProviderScope = Readonly<{
  providerKey: string;
  importScope: string | null;
  displayLabel: string;
  fields: readonly SelectedProviderScopeField[];
  choices?: readonly SelectedGuidedScopeChoice[];
}>;

type SelectedProviderScopeField = Readonly<{
  name: string;
  value: string;
}>;

const selectedProviderScopeFieldNames = [
  "productId",
  "languageCode",
  "productLineId",
  "productLineName",
  "seriesId",
  "seriesName",
  "expansionId",
  "expansionName",
  "setId",
  "setCode",
  "setName",
] as const;

type ProviderSyncAttempt = Readonly<{
  previousJobRows: readonly string[];
}>;

type CatalogSyncAttempt = Readonly<{
  previousJobRows: readonly string[];
}>;

type LorcanaDownstreamSmokeResult = Readonly<{
  mode: "promote" | "reapply";
  providerKey: string;
  unitKey: string;
  selectedScope: string;
  selectedObservationIds: readonly string[];
  promotionPreviewId: string | null;
  jobId: string | null;
}>;

type MissingOptionRecovery = () => Promise<boolean>;

function commandFormMarkup(importScope: string, languageCode: string, expansionId: string): string {
  return `<form><input name="providerKey" value="tcgplayer"><input name="importScope" value="${importScope}"><input name="languageCode" value="${languageCode}"><input name="expansionId" value="${expansionId}"></form>`;
}

const preferredYugiohSetLabels = [
  "25th Anniversary Rarity Collection",
  "2-Player Starter Set",
  "Starter Deck: Yugi",
  "Legend of Blue Eyes White Dragon",
] as const;

const yugiohSetChoice: SelectChoice = {
  labels: preferredYugiohSetLabels,
};

const ygojsonSetChoice: SelectChoice = {
  labels: preferredYugiohSetLabels,
  fallbackToFirstAvailableOption: {
    valuePattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  },
};

const tcgplayerYugiohSetChoice: SelectChoice = {
  labels: ["Ancient Sanctuary", "Absolute Powerforce", "Bonds Beyond Time Movie Pack"],
  fallbackToFirstAvailableOption: {},
};

const onePieceScrydexSetChoice: SelectChoice = {
  labels: ["Romance Dawn"],
  values: ["op-01", "OP01", "OP-01"],
  fallbackToFirstAvailableOption: { valuePattern: /^(?:OP|ST|EB|PRB)-?\d+$/i },
};

const onePieceScrydexSealedSetChoice: SelectChoice = {
  labels: ["Emperors In The New World", "Romance Dawn"],
  values: ["OP09", "op-01", "OP01", "OP-01"],
  fallbackToFirstAvailableOption: { valuePattern: /^OP-?0?9$/i },
};

const tcgplayerOnePieceSetChoice: SelectChoice = {
  labels: ["Romance Dawn"],
  fallbackToFirstAvailableOption: {},
};

const mtgjsonMtgSetChoice: SelectChoice = {
  labels: ["Fifth Dawn", "Time Spiral"],
  values: ["5DN", "TSP"],
  fallbackToFirstAvailableOption: { valuePattern: /^[A-Z0-9]+$/ },
};

const lorcanaSetChoice: SelectChoice = {
  labels: ["The First Chapter"],
  values: ["TFC", "1"],
};

const tcgplayerLorcanaSetChoice: SelectChoice = {
  labels: ["The First Chapter"],
};

const lorcanaFloodbornSetChoice: SelectChoice = {
  labels: ["Rise of the Floodborn"],
  values: ["ROTF", "2"],
};

const tcgplayerLorcanaFloodbornSetChoice: SelectChoice = {
  labels: ["Rise of the Floodborn"],
};

const tcgplayerLorcanaProductLineChoice: SelectChoice = {
  labels: ["Disney Lorcana", "Lorcana"],
  fallbackToFirstAvailableOption: {},
};

const tcgdexSurgingSparksExpansionChoice: SelectChoice = {
  labels: ["Surging Sparks"],
  values: ["SV08", "SV8"],
  fallbackToFirstAvailableOption: { valuePattern: /^SV0?8$/i },
};

const tcgdexKoreanTwilightMasqueradeExpansionChoice: SelectChoice = {
  labels: ["변환의 가면"],
  values: ["SV6"],
};

const tcgdexBattlePartnersExpansionChoice: SelectChoice = {
  labels: ["Battle Partners"],
  values: ["SV09", "SV9"],
  fallbackToFirstAvailableOption: { valuePattern: /^SV0?9$/i },
};

const scryfallFifthDawnSetChoice: SelectChoice = {
  labels: ["Fifth Dawn"],
  values: ["5DN"],
  fallbackToFirstAvailableOption: { valuePattern: /^5DN$/i },
};

const scryfallTimeSpiralSetChoice: SelectChoice = {
  labels: ["Time Spiral"],
  values: ["TSP"],
  fallbackToFirstAvailableOption: { valuePattern: /^TSP$/i },
};

const tcgplayerMtgProductLineChoice: SelectChoice = {
  labels: ["Magic", "Magic: The Gathering"],
  values: ["1"],
  fallbackToFirstAvailableOption: {},
};

const tcgplayerFifthDawnSetChoice: SelectChoice = {
  labels: ["Fifth Dawn"],
  fallbackToFirstAvailableOption: {},
};

const tcgplayerTimeSpiralSetChoice: SelectChoice = {
  labels: ["Time Spiral"],
  fallbackToFirstAvailableOption: {},
};

// --- Full provider x product-line x form matrix option selectors ---------------
// The matrix proves every current provider and product line through at least two
// expansions AND a sealed form per game, plus Pokemon English + Japanese with
// localization matching. These selectors declare the preferred set/expansion for
// each cell; live staging option lists resolve the concrete id via the shared
// label -> value -> fallback resolution, and any substitution the operator makes
// against live selectors is recorded on the tracking issue during preflight.

// Pokemon English: two Scarlet & Violet-era expansions synced through both TCGdex
// and TCGplayer so cross-provider candidates merge into one Catalog Item per card.
const tcgplayerPokemonProductLineChoice: SelectChoice = { labels: ["Pokemon"], values: ["3"] };
const tcgplayerPokemonSurgingSparksSetChoice: SelectChoice = {
  labels: ["Surging Sparks"],
  fallbackToFirstAvailableOption: {},
};
const tcgplayerPokemonBattlePartnersSetChoice: SelectChoice = {
  labels: ["Battle Partners", "Journey Together"],
  fallbackToFirstAvailableOption: {},
};

// Pokemon Japanese: the same two expansions as the English rows, addressed by
// their Japanese-language editions so set-equivalent aliases link EN <-> JA.
const tcgdexJapaneseSurgingSparksExpansionChoice: SelectChoice = {
  labels: ["Super Electric Breaker", "Surging Sparks"],
  values: ["SV8", "SV08"],
  fallbackToFirstAvailableOption: { valuePattern: /^SV0?8[a-z]?$/i },
};
const tcgdexJapaneseBattlePartnersExpansionChoice: SelectChoice = {
  labels: ["Battle Partners"],
  values: ["SV9", "SV09"],
  fallbackToFirstAvailableOption: { valuePattern: /^SV0?9[a-z]?$/i },
};

// MTG: split the MTGJSON set-reference pull into two explicit expansions so the
// reference-data, image-evidence, and source-observation roles all participate in
// the same per-game sync run across two expansions.
const mtgjsonFifthDawnSetChoice: SelectChoice = {
  labels: ["Fifth Dawn"],
  values: ["5DN"],
  fallbackToFirstAvailableOption: { valuePattern: /^5DN$/i },
};
const mtgjsonTimeSpiralSetChoice: SelectChoice = {
  labels: ["Time Spiral"],
  values: ["TSP"],
  fallbackToFirstAvailableOption: { valuePattern: /^TSP$/i },
};

// Yu-Gi-Oh!: a second expansion per provider so pack-reference and sealed kinds
// promote cleanly alongside single-card imports.
const yugiohSecondSetChoice: SelectChoice = {
  labels: ["Metal Raiders", "Pharaoh's Servant"],
  fallbackToFirstAvailableOption: {},
};
const ygojsonSecondSetChoice: SelectChoice = {
  labels: ["Metal Raiders", "Pharaoh's Servant"],
  fallbackToFirstAvailableOption: {
    valuePattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  },
};
const tcgplayerYugiohSecondSetChoice: SelectChoice = {
  labels: ["Metal Raiders", "Pharaoh's Servant"],
  fallbackToFirstAvailableOption: {},
};

// One Piece: a second expansion so the credit-aware bulk-first preflight is proven
// across more than a single Scrydex expansion.
const onePieceScrydexSecondSetChoice: SelectChoice = {
  labels: ["Paramount War"],
  values: ["op-02", "OP02", "OP-02"],
  fallbackToFirstAvailableOption: { valuePattern: /^(?:OP|ST|EB|PRB)-?0?2$/i },
};
const onePieceScrydexSecondSealedSetChoice: SelectChoice = {
  labels: ["Paramount War"],
  values: ["op-02", "OP02", "OP-02"],
  fallbackToFirstAvailableOption: { valuePattern: /^(?:OP|ST|EB|PRB)-?0?2$/i },
};
const tcgplayerOnePieceSecondSetChoice: SelectChoice = {
  labels: ["Paramount War"],
  fallbackToFirstAvailableOption: {},
};

const tcgplayerPokemonUnitKey = "tcgplayer:pokemon:single-card:source-observation-import";

const tcgplayerPokemonProviderSyncJourney: ProviderSyncJourney = {
  name: "Pokemon set through the shared TCGplayer provider",
  providerKey: "tcgplayer",
  unitKey: tcgplayerPokemonUnitKey,
  scope: [
    { label: "Product Line", choice: { labels: ["Pokemon"], values: ["3"] } },
    { label: "Set Name", choice: { labels: ["Base Set"], fallbackToFirstAvailableOption: {} } },
  ],
  requiresTerminalSync: true,
};

const onePieceLaunchProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "One Piece card set through Scrydex bulk-first shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:one-piece:single-card:source-observation-import",
    scope: [{ label: "Set", choice: onePieceScrydexSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: [
        "Import preflight",
        "250",
        "id, name, number, printed_number, rarity, rarity_code, type, images, language, language_code, expansion, printings, variants",
        "Bulk-first",
        /Scrydex One Piece cards .*max page size/i,
        /scrydex:one-piece:expansion:[a-z0-9-]+:cards/i,
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "One Piece sealed products through Scrydex bulk-first shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:one-piece:sealed-product:source-observation-import",
    scope: [{ label: "Set", choice: onePieceScrydexSealedSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: [
        "Import preflight",
        "100",
        "id, name, type, images, language, language_code, expansion",
        "Bulk-first",
        "Fetch Scrydex One Piece expansion sealed products with max page size",
        /scrydex:one-piece:expansion:[a-z0-9-]+:sealed/i,
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "One Piece set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:one-piece:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["One Piece Card Game"], values: ["68"] } },
      { label: "Set Name", choice: tcgplayerOnePieceSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "Pokemon set regression through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["Japanese"], values: ["ja"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: { labels: ["Super Electric Breaker"], values: ["SV8"] } },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "MTG set regression through MTGJSON shared importer",
    providerKey: "mtgjson",
    unitKey: "mtgjson:mtg:set:reference-data",
    scope: [{ label: "Set", choice: mtgjsonMtgSetChoice }],
    requiresTerminalSync: true,
  },
];

const lorcanaLaunchProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "Lorcana card set through Scrydex bulk-first shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:lorcana:single-card:source-observation-import",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: [
        "Import preflight",
        "250",
        "id, name, number, printed_number, rarity, rarity_code, type, ink, ink_color, images, language, language_code, expansion, printings, variants, tcgplayer_id",
        "Bulk-first",
        /Scrydex Lorcana cards .*max page size/i,
        /scrydex:lorcana:expansion:[a-z0-9-]+:cards/i,
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "Lorcana set reference through Scrydex shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:lorcana:set:reference-data",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "single-record",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: [
        "Import preflight",
        "1",
        "Fetch Scrydex Lorcana expansion by id",
        "Selected set-reference import uses the Scrydex expansion detail endpoint.",
        /scrydex:lorcana:set:[a-z0-9-]+$/i,
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "Lorcana card set through LorcanaJSON bulk-first shared importer",
    providerKey: "lorcanajson",
    unitKey: "lorcanajson:lorcana:single-card:reference-data",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["not-supported", "unknown"],
      visibleText: [
        "Import preflight",
        "1",
        "Bulk-first",
        "Fetch LorcanaJSON set file",
        "Select all card payloads from the selected set",
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "Lorcana set reference through LorcanaJSON bulk-first shared importer",
    providerKey: "lorcanajson",
    unitKey: "lorcanajson:lorcana:set:reference-data",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["not-supported", "unknown"],
      visibleText: [
        "Import preflight",
        "1",
        "Bulk-first",
        "Fetch LorcanaJSON set file",
        "Use allCards.json only for option discovery",
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "Lorcana card set through Lorcast bulk-first shared importer",
    providerKey: "lorcast",
    unitKey: "lorcast:lorcana:single-card:reference-data",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["not-supported", "unknown"],
      visibleText: [
        "Import preflight",
        "1",
        "Bulk-first",
        "Fetch Lorcast set cards endpoint",
        "Prefer cached set payloads for repeat diagnostics",
      ],
    },
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "Lorcana set reference through Lorcast bulk-first shared importer",
    providerKey: "lorcast",
    unitKey: "lorcast:lorcana:set:reference-data",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["not-supported", "unknown"],
      visibleText: [
        "Import preflight",
        "1",
        "Bulk-first",
        "Fetch Lorcast selected set endpoint",
        "Prefer cached set payloads for repeat diagnostics",
      ],
    },
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "Lorcana card set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:lorcana:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerLorcanaProductLineChoice },
      { label: "Set Name", choice: tcgplayerLorcanaSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "Lorcana sealed products through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:lorcana:sealed-product:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerLorcanaProductLineChoice },
      { label: "Set Name", choice: tcgplayerLorcanaSetChoice },
    ],
    requiresTerminalSync: true,
  },
];

const yugiohProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "Yu-Gi-Oh set through YGOPRODeck",
    providerKey: "ygoprodeck",
    unitKey: "ygoprodeck:yugioh:single-card:reference-data",
    scope: [{ label: "Set", choice: yugiohSetChoice }],
  },
  {
    name: "Yu-Gi-Oh set through YGOJSON / YAML Yugi upstream data",
    providerKey: "ygojson",
    unitKey: "ygojson:yugioh:set:reference-data",
    scope: [{ label: "Set", choice: ygojsonSetChoice }],
  },
  {
    name: "Yu-Gi-Oh set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:yugioh:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["Yu-Gi-Oh!", "Yu-Gi-Oh", "YuGiOh"], values: ["2"] } },
      { label: "Set Name", choice: tcgplayerYugiohSetChoice },
    ],
  },
];

const tcgdexRepresentativePokemonJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "Pokemon English Surging Sparks through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["English"], values: ["en"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexSurgingSparksExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon Traditional Chinese Surging Sparks through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["Traditional Chinese", "Chinese Traditional"], values: ["zh-tw"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexSurgingSparksExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon Korean Twilight Masquerade through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["Korean"], values: ["ko"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexKoreanTwilightMasqueradeExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon Japanese Battle Partners through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["Japanese"], values: ["ja"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexBattlePartnersExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
];

const scryfallRepresentativeMtgJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "MTG Fifth Dawn card prints through Scryfall",
    providerKey: "scryfall",
    unitKey: "scryfall:mtg:single-card:reference-data",
    scope: [{ label: "Set", choice: scryfallFifthDawnSetChoice }],
    requiresTerminalSync: true,
  },
  {
    name: "MTG Time Spiral card prints through Scryfall",
    providerKey: "scryfall",
    unitKey: "scryfall:mtg:single-card:reference-data",
    scope: [{ label: "Set", choice: scryfallTimeSpiralSetChoice }],
    requiresTerminalSync: true,
  },
];

const tcgplayerRepresentativeMtgJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "MTG Fifth Dawn single cards through TCGplayer",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:mtg:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerMtgProductLineChoice },
      { label: "Set Name", choice: tcgplayerFifthDawnSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "MTG Time Spiral single cards through TCGplayer",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:mtg:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerMtgProductLineChoice },
      { label: "Set Name", choice: tcgplayerTimeSpiralSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "MTG Fifth Dawn sealed products through TCGplayer",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:mtg:sealed-product:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerMtgProductLineChoice },
      { label: "Set Name", choice: tcgplayerFifthDawnSetChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "MTG Time Spiral sealed products through TCGplayer",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:mtg:sealed-product:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerMtgProductLineChoice },
      { label: "Set Name", choice: tcgplayerTimeSpiralSetChoice },
    ],
    requiresTerminalSync: true,
  },
];

const lorcanaFloodbornProviderSyncJourneys: readonly ProviderSyncJourney[] = lorcanaLaunchProviderSyncJourneys.map(
  (journey) => ({
    ...journey,
    name: journey.name.replace("Lorcana", "Lorcana Rise of the Floodborn"),
    scope: journey.scope.map((selection) => ({
      ...selection,
      choice:
        journey.providerKey === "tcgplayer" && selection.label === "Set Name"
          ? tcgplayerLorcanaFloodbornSetChoice
          : selection.label === "Set"
            ? lorcanaFloodbornSetChoice
            : selection.choice,
    })),
  }),
);

const stagingRepresentativeCatalogProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  ...lorcanaLaunchProviderSyncJourneys,
  ...lorcanaFloodbornProviderSyncJourneys,
  ...onePieceLaunchProviderSyncJourneys.map((journey) =>
    journey.providerKey === "mtgjson"
      ? withRequiredSet(journey, mtgjsonFifthDawnSetChoice)
      : journey.unitKey === "scrydex:one-piece:sealed-product:source-observation-import"
        ? withRequiredSet(journey, { labels: ["Emperors In The New World"], values: ["OP09", "op-09", "OP-09"] })
        : journey,
  ),
  ...yugiohProviderSyncJourneys.map((journey) =>
    withRequiredSet(journey, { labels: ["Legend of Blue Eyes White Dragon"] }),
  ),
  ...tcgdexRepresentativePokemonJourneys,
  ...scryfallRepresentativeMtgJourneys,
  ...tcgplayerRepresentativeMtgJourneys,
  {
    name: "Pokemon English Base Set through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["English"], values: ["en"] } },
      { label: "Series", choice: { labels: ["Base"], values: ["base"] } },
      { label: "Expansion", choice: { labels: ["Base Set"], values: ["base1"] } },
    ],
    requiresTerminalSync: true,
  },
  tcgplayerPokemonProviderSyncJourney,
  {
    ...withRequiredSet(tcgplayerPokemonProviderSyncJourney, tcgplayerPokemonSurgingSparksSetChoice),
    name: "Pokemon English Surging Sparks through TCGplayer",
  },
  ...["Base Set", "Surging Sparks"].map((setName) => ({
    ...withRequiredSet(tcgplayerPokemonProviderSyncJourney, { labels: [setName] }),
    name: `Pokemon English ${setName} sealed products through TCGplayer`,
    unitKey: "tcgplayer:pokemon:sealed-product:source-observation-import",
  })),
  {
    ...withRequiredSet(
      onePieceLaunchProviderSyncJourneys.find((journey) => journey.providerKey === "mtgjson")!,
      mtgjsonTimeSpiralSetChoice,
    ),
    name: "MTG Time Spiral set through MTGJSON",
  },
  ...yugiohProviderSyncJourneys.map((journey) => ({
    ...withRequiredSet(journey, { labels: ["25th Anniversary Rarity Collection"] }),
    name: `${journey.name} — 25th Anniversary Rarity Collection`,
  })),
  ...["Legend of Blue Eyes White Dragon", "25th Anniversary Rarity Collection"].map((setName) => ({
    name: `Yu-Gi-Oh ${setName} boxed sealed product through YGOJSON`,
    providerKey: "ygojson",
    unitKey: "ygojson:yugioh:sealed-product:reference-data",
    requiredSetName: setName,
    scope: [{ label: "Sealed Product", choice: { labels: [`${setName} Booster Box`] } }],
    requiresTerminalSync: true,
  })),
  {
    name: "One Piece OP09 sealed products through TCGplayer",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:one-piece:sealed-product:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["One Piece Card Game"], values: ["68"] } },
      { label: "Set Name", choice: { labels: ["Emperors In The New World"] } },
    ],
    requiresTerminalSync: true,
  },
].map((journey: ProviderSyncJourney) => ({
  ...journey,
  scope: journey.scope.map((selection) => ({
    ...selection,
    choice: { labels: selection.choice.labels, values: selection.choice.values },
  })),
}));

function withRequiredSet(journey: ProviderSyncJourney, choice: SelectChoice): ProviderSyncJourney {
  return {
    ...journey,
    scope: journey.scope.map((selection) =>
      /^(Set|Set Name|Expansion)$/.test(String(selection.label)) ? { ...selection, choice } : selection,
    ),
  };
}

const representativeMembers = stagingRepresentativeCatalogProviderSyncJourneys.map((journey) => {
  const language = journey.scope.find((selection) => selection.label === "Language")?.choice.values?.[0] ?? "en";
  const domain = journey.unitKey.split(":")[1]!;
  const group =
    domain === "pokemon"
      ? language === "en"
        ? "Pokemon EN"
        : language === "ja"
          ? "Pokemon JA"
          : "Pokemon ZH-TW + KO"
      : ({ mtg: "MTG", yugioh: "Yu-Gi-Oh", "one-piece": "One Piece", lorcana: "Lorcana" } as Record<string, string>)[
          domain
        ];
  const target = journey.requiredSetName ?? journey.scope.at(-1)?.choice.labels?.[0];
  if (!group || !target) throw new Error("Representative member has no reporting group or named target.");
  return {
    id: [journey.unitKey, language, target].join("|"),
    group,
    providerKey: journey.providerKey,
    unitKey: journey.unitKey,
    language,
    target,
    journey,
  };
});

// --- Full provider x product-line x form matrix journeys -----------------------
// Each per-game array runs the scope-first journey end-to-end for every provider
// the game supports, across two expansions and the sealed form, sized to fit the
// per-game 60-minute workflow timeout. The English/Japanese Pokemon rows carry
// the localization pair the matrix links by accepted alias records.

// Pokemon EN + JA: two Scarlet & Violet-era expansions (Surging Sparks, Battle
// Partners) through TCGdex and TCGplayer, TCGplayer sealed, and the Japanese
// editions of the same two expansions through TCGdex for EN <-> JA aliasing.
const pokemonMatrixProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "Pokemon English Surging Sparks through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["English"], values: ["en"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexSurgingSparksExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon English Battle Partners through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["English"], values: ["en"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexBattlePartnersExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon English Surging Sparks through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerPokemonProductLineChoice },
      { label: "Set Name", choice: tcgplayerPokemonSurgingSparksSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "Pokemon English Battle Partners through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerPokemonProductLineChoice },
      { label: "Set Name", choice: tcgplayerPokemonBattlePartnersSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "Pokemon English Surging Sparks sealed products through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:pokemon:sealed-product:source-observation-import",
    scope: [
      { label: "Product Line", choice: tcgplayerPokemonProductLineChoice },
      { label: "Set Name", choice: tcgplayerPokemonSurgingSparksSetChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon Japanese Surging Sparks through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["Japanese"], values: ["ja"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexJapaneseSurgingSparksExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
  {
    name: "Pokemon Japanese Battle Partners through TCGdex",
    providerKey: "tcgdex",
    unitKey: "tcgdex:pokemon:single-card:source-observation-import",
    scope: [
      { label: "Language", choice: { labels: ["Japanese"], values: ["ja"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: tcgdexJapaneseBattlePartnersExpansionChoice },
    ],
    requiresTerminalSync: true,
  },
];

// MTG: MTGJSON set-reference, Scryfall single-card reference + image-evidence, and
// TCGplayer single-card + sealed, all across two expansions (Fifth Dawn, Time
// Spiral) so reference-data and image-evidence roles ride the same sync run.
const mtgMatrixProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "MTG Fifth Dawn set reference through MTGJSON shared importer",
    providerKey: "mtgjson",
    unitKey: "mtgjson:mtg:set:reference-data",
    scope: [{ label: "Set", choice: mtgjsonFifthDawnSetChoice }],
    requiresTerminalSync: true,
  },
  {
    name: "MTG Time Spiral set reference through MTGJSON shared importer",
    providerKey: "mtgjson",
    unitKey: "mtgjson:mtg:set:reference-data",
    scope: [{ label: "Set", choice: mtgjsonTimeSpiralSetChoice }],
    requiresTerminalSync: true,
  },
  ...scryfallRepresentativeMtgJourneys,
  {
    name: "MTG Fifth Dawn card images through Scryfall image-evidence role",
    providerKey: "scryfall",
    unitKey: "scryfall:mtg:single-card:image-evidence",
    scope: [{ label: "Set", choice: scryfallFifthDawnSetChoice }],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  ...tcgplayerRepresentativeMtgJourneys,
];

// Yu-Gi-Oh!: YGOPRODeck and TCGplayer single-card, plus YGOJSON set-reference,
// pack-reference, and sealed kinds, across two expansions so pack-reference kinds
// promote cleanly alongside single cards.
const yugiohMatrixProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  {
    name: "Yu-Gi-Oh set through YGOPRODeck",
    providerKey: "ygoprodeck",
    unitKey: "ygoprodeck:yugioh:single-card:reference-data",
    scope: [{ label: "Set", choice: yugiohSetChoice }],
  },
  {
    name: "Yu-Gi-Oh second set through YGOPRODeck",
    providerKey: "ygoprodeck",
    unitKey: "ygoprodeck:yugioh:single-card:reference-data",
    scope: [{ label: "Set", choice: yugiohSecondSetChoice }],
  },
  {
    name: "Yu-Gi-Oh set through YGOJSON / YAML Yugi upstream data",
    providerKey: "ygojson",
    unitKey: "ygojson:yugioh:set:reference-data",
    scope: [{ label: "Set", choice: ygojsonSetChoice }],
  },
  {
    name: "Yu-Gi-Oh second set through YGOJSON / YAML Yugi upstream data",
    providerKey: "ygojson",
    unitKey: "ygojson:yugioh:set:reference-data",
    scope: [{ label: "Set", choice: ygojsonSecondSetChoice }],
  },
  {
    name: "Yu-Gi-Oh pack reference through YGOJSON",
    providerKey: "ygojson",
    unitKey: "ygojson:yugioh:pack:reference-data",
    scope: [{ label: "Set", choice: ygojsonSetChoice }],
    allowPartialWithReview: true,
  },
  {
    name: "Yu-Gi-Oh sealed products through YGOJSON",
    providerKey: "ygojson",
    unitKey: "ygojson:yugioh:sealed-product:reference-data",
    scope: [{ label: "Set", choice: ygojsonSetChoice }],
    allowPartialWithReview: true,
  },
  {
    name: "Yu-Gi-Oh set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:yugioh:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["Yu-Gi-Oh!", "Yu-Gi-Oh", "YuGiOh"], values: ["2"] } },
      { label: "Set Name", choice: tcgplayerYugiohSetChoice },
    ],
    allowPartialWithReview: true,
  },
  {
    name: "Yu-Gi-Oh second set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:yugioh:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["Yu-Gi-Oh!", "Yu-Gi-Oh", "YuGiOh"], values: ["2"] } },
      { label: "Set Name", choice: tcgplayerYugiohSecondSetChoice },
    ],
    allowPartialWithReview: true,
  },
];

// One Piece: Scrydex single-card + sealed (bulk-first, credit-aware preflight) and
// TCGplayer single-card across two expansions (Romance Dawn, Paramount War).
const onePieceMatrixProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  ...onePieceLaunchProviderSyncJourneys.filter((journey) => journey.unitKey.startsWith("scrydex:one-piece:")),
  {
    name: "One Piece Paramount War card set through Scrydex bulk-first shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:one-piece:single-card:source-observation-import",
    scope: [{ label: "Set", choice: onePieceScrydexSecondSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: [
        "Import preflight",
        "250",
        "id, name, number, printed_number, rarity, rarity_code, type, images, language, language_code, expansion, printings, variants",
        "Bulk-first",
        /Scrydex One Piece cards .*max page size/i,
        /scrydex:one-piece:expansion:[a-z0-9-]+:cards/i,
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "One Piece Paramount War sealed products through Scrydex bulk-first shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:one-piece:sealed-product:source-observation-import",
    scope: [{ label: "Set", choice: onePieceScrydexSecondSealedSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: [
        "Import preflight",
        "100",
        "id, name, type, images, language, language_code, expansion",
        "Bulk-first",
        "Fetch Scrydex One Piece expansion sealed products with max page size",
        /scrydex:one-piece:expansion:[a-z0-9-]+:sealed/i,
      ],
    },
    requiresTerminalSync: true,
  },
  {
    name: "One Piece Romance Dawn set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:one-piece:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["One Piece Card Game"], values: ["68"] } },
      { label: "Set Name", choice: tcgplayerOnePieceSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  {
    name: "One Piece Paramount War set through the shared TCGplayer provider",
    providerKey: "tcgplayer",
    unitKey: "tcgplayer:one-piece:single-card:source-observation-import",
    scope: [
      { label: "Product Line", choice: { labels: ["One Piece Card Game"], values: ["68"] } },
      { label: "Set Name", choice: tcgplayerOnePieceSecondSetChoice },
    ],
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
];

// Lorcana: the full four-provider merge (Scrydex, LorcanaJSON, Lorcast, TCGplayer)
// across two expansions (First Chapter, Rise of the Floodborn), TCGplayer + Scrydex
// sealed, exercising at least one conflict resolution during candidate review.
const lorcanaMatrixProviderSyncJourneys: readonly ProviderSyncJourney[] = [
  ...lorcanaLaunchProviderSyncJourneys,
  {
    name: "Lorcana sealed products through Scrydex bulk-first shared importer",
    providerKey: "scrydex",
    unitKey: "scrydex:lorcana:sealed-product:source-observation-import",
    scope: [{ label: "Set", choice: lorcanaSetChoice }],
    preflight: {
      requestStrategy: "bulk-first",
      allowedUsageStates: ["checked", "not-configured", "unknown"],
      visibleText: ["Import preflight", "Bulk-first"],
    },
    requiresTerminalSync: true,
    allowPartialWithReview: true,
  },
  ...lorcanaFloodbornProviderSyncJourneys,
];

// The full matrix, one entry per product line, sized to run per game inside the
// workflow timeout. `full-matrix-uat` fans this out across every game.
const providerProductLineFormMatrixJourneys: readonly ProviderSyncJourney[] = [
  ...pokemonMatrixProviderSyncJourneys,
  ...mtgMatrixProviderSyncJourneys,
  ...yugiohMatrixProviderSyncJourneys,
  ...onePieceMatrixProviderSyncJourneys,
  ...lorcanaMatrixProviderSyncJourneys,
];

// Every provider unit key the matrix is allowed to reference. Mirrors the units
// the catalog context actually registers; a matrix journey that names a unit
// outside this set is a typo or a reference to a unit that no longer exists.
const knownProviderUnitKeys = new Set<string>([
  "lorcanajson:lorcana:set:reference-data",
  "lorcanajson:lorcana:single-card:reference-data",
  "lorcast:lorcana:set:reference-data",
  "lorcast:lorcana:single-card:reference-data",
  "mtgjson:mtg:set:reference-data",
  "mtgjson:mtg:single-card:reference-data",
  "scrydex:lorcana:sealed-product:source-observation-import",
  "scrydex:lorcana:set:reference-data",
  "scrydex:lorcana:single-card:source-observation-import",
  "scrydex:one-piece:sealed-product:source-observation-import",
  "scrydex:one-piece:set:reference-data",
  "scrydex:one-piece:single-card:source-observation-import",
  "scrydex:pokemon:single-card:source-observation-import",
  "scryfall:mtg:single-card:image-evidence",
  "scryfall:mtg:single-card:reference-data",
  "scryfall:mtg:single-card:source-observation-import",
  "tcgdex:pokemon:single-card:source-observation-import",
  "tcgplayer:lorcana:sealed-product:source-observation-import",
  "tcgplayer:lorcana:single-card:source-observation-import",
  "tcgplayer:mtg:sealed-product:source-observation-import",
  "tcgplayer:mtg:single-card:source-observation-import",
  "tcgplayer:one-piece:sealed-product:source-observation-import",
  "tcgplayer:one-piece:single-card:source-observation-import",
  "tcgplayer:pokemon:sealed-product:source-observation-import",
  "tcgplayer:pokemon:single-card:source-observation-import",
  "tcgplayer:yugioh:single-card:source-observation-import",
  "ygojson:yugioh:pack:reference-data",
  "ygojson:yugioh:sealed-product:reference-data",
  "ygojson:yugioh:set:reference-data",
  "ygoprodeck:yugioh:set:reference-data",
  "ygoprodeck:yugioh:single-card:reference-data",
]);

// A matrix row is the acceptance contract for one product line: the providers that
// must all participate, the minimum expansions, the providers whose sealed form
// must be exercised, the localization editions (Pokemon EN/JA), and the extra
// verification the redesign must prove for that game.
type ProviderProductLineFormMatrixRow = Readonly<{
  productLine: string;
  journeys: readonly ProviderSyncJourney[];
  scope: (typeof supportedProviderUatJourneyScopes)[number];
  requiredProviders: readonly string[];
  minExpansions: number;
  sealedProviders: readonly string[];
  localizations?: readonly string[];
  extraVerification: string;
}>;

const providerProductLineFormMatrix: readonly ProviderProductLineFormMatrixRow[] = [
  {
    productLine: "pokemon",
    journeys: pokemonMatrixProviderSyncJourneys,
    scope: "pokemon-matrix",
    requiredProviders: ["tcgdex", "tcgplayer"],
    minExpansions: 2,
    sealedProviders: ["tcgplayer"],
    localizations: ["english", "japanese"],
    extraVerification:
      "cross-provider candidates merge into one Catalog Item per card; EN and JA editions linked by set-equivalent alias",
  },
  {
    productLine: "mtg",
    journeys: mtgMatrixProviderSyncJourneys,
    scope: "mtg-matrix",
    requiredProviders: ["mtgjson", "scryfall", "tcgplayer"],
    minExpansions: 2,
    sealedProviders: ["tcgplayer"],
    extraVerification: "reference-data and image-evidence roles participate in the same sync run",
  },
  {
    productLine: "yugioh",
    journeys: yugiohMatrixProviderSyncJourneys,
    scope: "yugioh-matrix",
    requiredProviders: ["ygojson", "ygoprodeck", "tcgplayer"],
    minExpansions: 2,
    sealedProviders: ["ygojson"],
    extraVerification: "pack-reference kinds promote cleanly",
  },
  {
    productLine: "one-piece",
    journeys: onePieceMatrixProviderSyncJourneys,
    scope: "one-piece-matrix",
    requiredProviders: ["scrydex", "tcgplayer"],
    minExpansions: 2,
    sealedProviders: ["scrydex"],
    extraVerification: "credit-aware bulk-first preflight asserted (no per-record fallback without reason)",
  },
  {
    productLine: "lorcana",
    journeys: lorcanaMatrixProviderSyncJourneys,
    scope: "lorcana-matrix",
    requiredProviders: ["scrydex", "lorcanajson", "lorcast", "tcgplayer"],
    minExpansions: 2,
    sealedProviders: ["tcgplayer", "scrydex"],
    extraVerification: "four-provider merge exercised incl. at least one conflict resolution",
  },
];

// The support-safe evidence packet contract (one packet per game): only these
// fields are posted on the tracking issue. Nothing here can carry raw provider
// payloads, credentials, or provider URLs.
const providerUatEvidencePacketFields = [
  "providerKey",
  "unitKey",
  "profileVersion",
  "setLabel",
  "jobTerminalState",
  "observationCount",
  "candidateCount",
  "promotionCount",
  "conflictOutcome",
  "aliasOutcome",
] as const;

const forbiddenEvidencePacketFields = ["rawPayload", "credential", "authorization", "providerUrl", "cookie"] as const;

const unitFormLabelKinds = new Set(["set", "set name", "expansion"]);

function providerUnitFormOf(unitKey: string): string {
  return unitKey.split(":")[2] ?? "";
}

function providerUnitRoleOf(unitKey: string): string {
  return unitKey.split(":")[3] ?? "";
}

function providerUnitProductLineOf(unitKey: string): string {
  return unitKey.split(":")[1] ?? "";
}

function expansionKeyOfProviderSyncJourney(journey: ProviderSyncJourney): string | null {
  const selection = [...journey.scope]
    .reverse()
    .find((candidate) => unitFormLabelKinds.has(scopeSelectionLabelText(candidate)));
  return scopeSelectionChoiceKey(selection ?? journey.scope[journey.scope.length - 1]);
}

function localizationOfProviderSyncJourney(journey: ProviderSyncJourney): string | null {
  const selection = journey.scope.find((candidate) => scopeSelectionLabelText(candidate) === "language");
  return scopeSelectionChoiceKey(selection)?.toLowerCase() ?? null;
}

function distinctExpansionKeysForJourneys(journeys: readonly ProviderSyncJourney[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const journey of journeys) {
    const key = expansionKeyOfProviderSyncJourney(journey);
    if (key) {
      keys.add(key.toLowerCase());
    }
  }
  return keys;
}

function providerJourneysForScope(scope: string): readonly ProviderSyncJourney[] {
  if (previewProbeScopeSkipsMutatingJourney(scope)) return [];
  return scope === "all-provider-regression"
    ? [...lorcanaLaunchProviderSyncJourneys, ...onePieceLaunchProviderSyncJourneys, ...yugiohProviderSyncJourneys]
    : scope === "lorcana-launch"
      ? lorcanaLaunchProviderSyncJourneys
      : scope === "staging-representative-catalog"
        ? stagingRepresentativeCatalogProviderSyncJourneys
        : scope === "pokemon-matrix"
          ? pokemonMatrixProviderSyncJourneys
          : scope === "mtg-matrix"
            ? mtgMatrixProviderSyncJourneys
            : scope === "yugioh-matrix"
              ? yugiohMatrixProviderSyncJourneys
              : scope === "one-piece-matrix"
                ? onePieceMatrixProviderSyncJourneys
                : scope === "lorcana-matrix"
                  ? lorcanaMatrixProviderSyncJourneys
                  : scope === "full-matrix-uat"
                    ? providerProductLineFormMatrixJourneys
                    : onePieceLaunchProviderSyncJourneys;
}
const providerSyncJourneys = providerJourneysForScope(providerUatJourneyScope);

const lorcanaDownstreamCatalogItemsJourney: ProviderSyncJourney = {
  name: "Lorcana downstream Catalog Items projection through LorcanaJSON",
  providerKey: "lorcanajson",
  unitKey: "lorcanajson:lorcana:single-card:reference-data",
  scope: [{ label: "Set", choice: lorcanaSetChoice }],
};

// Canonical-scope dispatch grouping: several journeys pull the SAME real-world
// scope (a TCG + language edition + set/expansion) through different provider
// units (single-card imports, set-reference-data pulls, sealed products) — the
// operator thinks in terms of "sync the Lorcana First Chapter scope", not "sync
// scrydex:lorcana:single-card, then lorcanajson:lorcana:single-card, then...".
// Derive a canonical scope key from data the journey already declares (the
// unit's product domain, an explicit "Language" scope selection when the
// journey carries one, and the most specific remaining scope selection) rather
// than parsing the free-text `name`, so distinct language editions of the same
// set (which ARE distinct canonical scopes) never collapse onto one group.
function canonicalScopeKeyForProviderSyncJourney(journey: ProviderSyncJourney): string {
  const productDomain = journey.unitKey.split(":")[1] ?? journey.providerKey;
  const languageSelection = journey.scope.find((selection) => scopeSelectionLabelText(selection) === "language");
  const languageKey = scopeSelectionChoiceKey(languageSelection) ?? "en";
  const referenceSelection =
    [...journey.scope]
      .reverse()
      .find((selection) => scopeReferenceLabelKinds.has(scopeSelectionLabelText(selection))) ??
    journey.scope[journey.scope.length - 1];
  const referenceKey = scopeSelectionChoiceKey(referenceSelection) ?? journey.unitKey;
  return `${slugifyScopeKeyPart(productDomain)}:${slugifyScopeKeyPart(languageKey)}:${slugifyScopeKeyPart(referenceKey)}`;
}

const scopeReferenceLabelKinds = new Set(["set", "set name", "expansion", "product line"]);

function scopeSelectionLabelText(selection: ScopeSelection | undefined): string {
  if (!selection) {
    return "";
  }
  return (typeof selection.label === "string" ? selection.label : selection.label.source).toLowerCase();
}

function scopeSelectionChoiceKey(selection: ScopeSelection | undefined): string | null {
  if (!selection) {
    return null;
  }
  // Prefer the human-readable preferred label over the raw `values` entry: the
  // label ("The First Chapter") is the cross-provider-consistent join key,
  // while `values` is each provider's own opaque internal id/code (a numeric
  // TCGplayer product-line id, a Scrydex set code, a tcgdex expansion code) and
  // differs per provider for the identical real-world scope — some journeys
  // (e.g. TCGplayer's set-name choices) declare no `values` at all and resolve
  // the id only at runtime via `fallbackToFirstAvailableOption`.
  return selection.choice.labels?.[0] ?? selection.choice.values?.[0] ?? null;
}

function slugifyScopeKeyPart(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function groupProviderSyncJourneysByCanonicalScope(
  journeys: readonly ProviderSyncJourney[],
): ReadonlyMap<string, readonly ProviderSyncJourney[]> {
  const groups = new Map<string, ProviderSyncJourney[]>();
  for (const journey of journeys) {
    const scopeKey = canonicalScopeKeyForProviderSyncJourney(journey);
    const existing = groups.get(scopeKey);
    if (existing) {
      existing.push(journey);
    } else {
      groups.set(scopeKey, [journey]);
    }
  }
  return groups;
}

test.describe("catalog staging provider sync UAT helpers", () => {
  test("Source option missing fails closed control", async ({ page }) => {
    const panel = `
      <section data-catalog-source-options-status="true"><div data-source-option-page><span>Set</span>
        <button type="button" onclick="document.documentElement.dataset.refreshClicks = (Number(document.documentElement.dataset.refreshClicks || 0) + 1).toString()">Force refresh</button>
        <button type="button" onclick="document.documentElement.dataset.refreshClicks = (Number(document.documentElement.dataset.refreshClicks || 0) + 1).toString()">Reload</button>
        <button type="button" onclick="document.documentElement.dataset.refreshClicks = (Number(document.documentElement.dataset.refreshClicks || 0) + 1).toString()">Refresh all</button>
      </div></section>`;
    const counters = `
      <a href="/catalog/integrations" onclick="document.documentElement.dataset.retryClicks = (Number(document.documentElement.dataset.retryClicks || 0) + 1).toString(); event.preventDefault()">Retry</a>`;
    const observe = async (call: Promise<unknown>) =>
      Promise.race([
        call.then(
          (value) => value,
          (error) => error,
        ),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 10_000)),
      ]);
    const run = async (
      html: string,
      call: (
        recover: MissingOptionRecovery,
        frameNavigated: () => number,
        reload: () => number,
        recoveryCalls: readonly number[],
      ) => Promise<unknown>,
    ) => {
      await page.setContent(html);
      let navigations = 0;
      const onNavigate = () => {
        navigations += 1;
      };
      page.on("framenavigated", onNavigate);
      let reloads = 0;
      const originalReload = page["reload"].bind(page);
      const pageWithReload = page as Page & { reload: Page["reload"] };
      pageWithReload.reload = (async (...args: Parameters<Page["reload"]>) => {
        reloads += 1;
        return originalReload(...args);
      }) as Page["reload"];
      const recoveryCalls: number[] = [];
      const recover: MissingOptionRecovery = () => {
        recoveryCalls.push(Date.now());
        return recoverSourceOptionSelection(page, "Set");
      };
      try {
        const outcome = await call(
          recover,
          () => navigations,
          () => reloads,
          recoveryCalls,
        );
        return { outcome, recoveryCalls };
      } finally {
        pageWithReload.reload = originalReload as Page["reload"];
        page.off("framenavigated", onNavigate);
      }
    };
    const assertNoActions = async (
      outcome: unknown,
      recoveryCalls: readonly number[],
      navigations: number,
      reloads: number,
    ) => {
      expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
      expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
      expect(navigations).toBe(0);
      expect(reloads).toBe(0);
      expect(recoveryCalls).toHaveLength(1);
      expect(outcome).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("Source option Set is hidden or lacks the requested option"),
        }),
      );
    };

    let t0 = 0;
    const n1 = await run(
      `${panel}<select aria-label="Set"><option value="other-8443">Other</option></select>`,
      async (recover, navigations, reloads, recoveryCalls) => {
        t0 = Date.now();
        const outcome = await observe(
          waitForOption(page.getByRole("combobox", { name: "Set" }), { values: ["missing-8443"] }, recover),
        );
        expect(recoveryCalls[0] - t0).toBeGreaterThanOrEqual(5_000);
        await assertNoActions(outcome, recoveryCalls, navigations(), reloads());
        return outcome;
      },
    );
    expect(n1.outcome).not.toBe("pending");

    const n2 = await run(
      `${panel}<select aria-label="Set" style="display:none"><option value="missing-8443">Missing</option></select>`,
      async (recover, navigations, reloads, recoveryCalls) => {
        const outcome = await observe(
          selectOption(page.locator('select[aria-label="Set"]'), { values: ["missing-8443"] }, recover),
        );
        await assertNoActions(outcome, recoveryCalls, navigations(), reloads());
        expect(await page.locator('select[aria-label="Set"]').inputValue()).toBe("missing-8443");
        return outcome;
      },
    );
    expect(n2.outcome).not.toBe("pending");

    const ae = await run(
      `<main><h1>Admin Error</h1><details open><summary>Technical detail</summary>boom-8443</details>${counters}${panel}<select aria-label="Set"><option value="other-8443">Other</option></select></main>`,
      async (recover, navigations, reloads, recoveryCalls) => {
        t0 = Date.now();
        const outcome = await observe(
          waitForOption(page.getByRole("combobox", { name: "Set" }), { values: ["missing-8443"] }, recover),
        );
        expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
        expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
        expect(navigations()).toBe(0);
        expect(reloads()).toBe(0);
        expect(recoveryCalls[0] - t0).toBeGreaterThanOrEqual(5_000);
        expect(outcome).toEqual(
          expect.objectContaining({
            message: expect.stringMatching(/Catalog importer rendered Admin Error while loading.*boom-8443/),
          }),
        );
        return outcome;
      },
    );
    expect(ae.outcome).not.toBe("pending");

    const hit = await run(
      `${panel}<select aria-label="Set"><option value="">Choose</option><option value="hit-8443">The First Chapter</option></select>`,
      async (recover, navigations, reloads) => {
        const outcome = await observe(
          selectOption(page.getByRole("combobox", { name: "Set" }), { labels: ["The First Chapter"] }, recover),
        );
        expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
        expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
        expect(navigations()).toBe(0);
        expect(reloads()).toBe(0);
        expect(outcome).toEqual({ label: "The First Chapter", value: "hit-8443" });
        expect(await page.getByRole("combobox", { name: "Set" }).inputValue()).toBe("hit-8443");
        return outcome;
      },
    );
    expect(hit.recoveryCalls).toHaveLength(0);

    const fb = await run(
      `${panel}<select aria-label="Set"><option value="">Choose</option><option value="fb-8443">Fallback Set</option></select>`,
      async (recover, navigations, reloads) => {
        t0 = Date.now();
        const outcome = await observe(
          waitForOption(
            page.getByRole("combobox", { name: "Set" }),
            { labels: ["Absent"], fallbackToFirstAvailableOption: {} },
            recover,
          ),
        );
        expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
        expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
        expect(navigations()).toBe(0);
        expect(reloads()).toBe(0);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(5_000);
        expect(outcome).toEqual({ label: "Fallback Set", value: "fb-8443" });
        return outcome;
      },
    );
    expect(fb.recoveryCalls).toHaveLength(0);
    expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
  });

  test("Admin Error fail closed control @catalog-admin-integrations", async ({ page }) => {
    let frameNavigatedCount = 0;
    const frameNavigatedHandler = () => {
      frameNavigatedCount += 1;
    };
    page.on("framenavigated", frameNavigatedHandler);
    let reloadCount = 0;
    const originalReload = page["reload"].bind(page);
    const pageWithReload = page as Page & { reload: Page["reload"] };
    pageWithReload.reload = (async (...args: Parameters<Page["reload"]>) => {
      reloadCount += 1;
      return originalReload(...args);
    }) as Page["reload"];

    const counters = `
      <a href="/catalog/integrations" onclick="document.documentElement.dataset.retryClicks = (Number(document.documentElement.dataset.retryClicks || 0) + 1).toString(); event.preventDefault()">Retry</a>
      <button type="button" onclick="document.documentElement.dataset.refreshClicks = (Number(document.documentElement.dataset.refreshClicks || 0) + 1).toString()">Force refresh</button>
      <button type="button" onclick="document.documentElement.dataset.refreshClicks = (Number(document.documentElement.dataset.refreshClicks || 0) + 1).toString()">Reload</button>
      <button type="button" onclick="document.documentElement.dataset.refreshClicks = (Number(document.documentElement.dataset.refreshClicks || 0) + 1).toString()">Refresh all</button>`;
    const adminError = (includeRetry: boolean, includeOptions = false) => `
      <main><h1>Admin Error</h1><details open><summary>Technical detail</summary>boom-8442</details>
      ${includeRetry ? counters.split("<button")[0] : ""}
      ${includeOptions ? `<section data-catalog-source-options-status="true"><div data-source-option-page><span>Set</span>${counters.slice(counters.indexOf("<button"))}</div></section><label>Set<select aria-label="Set"><option value="existing-8442">Existing</option></select></label>` : ""}
      </main>`;

    try {
      await page.setContent(adminError(true));
      await expect(recoverImporterFromAdminError(page)).rejects.toThrow(
        /Catalog importer rendered Admin Error while loading.*boom-8442/,
      );
      expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
      expect(reloadCount).toBe(0);
      expect(frameNavigatedCount).toBe(0);

      await page.setContent(
        adminError(true).replace("boom-8442", "Catalog provider-send window stopped (quota-exhausted)."),
      );
      await expect(recoverSourceOptionSelection(page, "Set")).rejects.toThrow(/quota-exhausted/);
      expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
      expect(reloadCount).toBe(0);
      expect(frameNavigatedCount).toBe(0);

      reloadCount = 0;
      frameNavigatedCount = 0;
      await page.setContent(adminError(false));
      await expect(recoverImporterFromAdminError(page)).rejects.toThrow(/boom-8442/);
      expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
      expect(reloadCount).toBe(0);
      expect(frameNavigatedCount).toBe(0);

      reloadCount = 0;
      frameNavigatedCount = 0;
      await page.setContent(adminError(true, true));
      await expect(
        waitForOption(page.getByRole("combobox", { name: "Set" }), { values: ["missing-8442"] }, () =>
          recoverSourceOptionSelection(page, "Set"),
        ),
      ).rejects.toThrow(/Catalog importer rendered Admin Error while loading.*boom-8442/);
      expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
      expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
      expect(reloadCount).toBe(0);
      expect(frameNavigatedCount).toBe(0);

      reloadCount = 0;
      frameNavigatedCount = 0;
      await page.setContent("<main><p>Healthy importer</p></main>");
      await expect(recoverImporterFromAdminError(page)).resolves.toBe(false);
      expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
      expect(await page.locator("html").getAttribute("data-refresh-clicks")).toBeNull();
      expect(reloadCount).toBe(0);
      expect(frameNavigatedCount).toBe(0);
    } finally {
      pageWithReload.reload = originalReload as Page["reload"];
      page.off("framenavigated", frameNavigatedHandler);
    }
  });

  test("import preflight state control", async ({ page }) => {
    const unitKey = "tcgplayer:pokemon:sealed-product:source-observation-import";
    const selectedScope: SelectedProviderScope = {
      providerKey: "tcgplayer",
      importScope: "en:TFC",
      displayLabel: "The First Chapter",
      fields: [
        { name: "languageCode", value: "en" },
        { name: "expansionId", value: "TFC" },
      ],
    };
    const fixture = (body: string, outsidePanel = "") => `
      <section data-catalog-primary-workbench="true">
        <button data-catalog-import-workflow-stage="run-sync" aria-controls="run-sync-panel" aria-expanded="true">Run sync</button>
        <div data-catalog-import-context-bar="true"><button type="button" onclick="document.documentElement.dataset.selectClicks = (Number(document.documentElement.dataset.selectClicks || 0) + 1).toString()">Select source scope</button></div>
        <div id="run-sync-panel">${body}</div>
        ${outsidePanel}
      </section>`;
    const commandForm = (provider = "tcgplayer") => `
      <section><form data-catalog-primary-workbench-command="scope.import" data-catalog-source-scope-unit="${unitKey}">
        <input name="providerKey" value="${provider}"><input name="importScope" value="en:TFC"><input name="languageCode" value="en"><input name="expansionId" value="TFC">
        <button type="button">Sync scope</button><button type="button" onclick="document.documentElement.dataset.retryClicks = (Number(document.documentElement.dataset.retryClicks || 0) + 1).toString()">Retry</button>
      </form></section>`;
    const degraded = `<section><form data-catalog-primary-workbench-command="scope.sync"></form></section><section><div role="status" data-catalog-deferred-panel="unavailable" tone="warning">Preview unavailable</div></section>`;
    const ready = `<div data-catalog-import-preview="ready" data-catalog-import-preview-provider="tcgplayer" data-catalog-import-preview-unit="${unitKey}" data-catalog-import-preview-scope="en:TFC" data-catalog-import-preview-strategy="bulk-first"><span>ready evidence</span></div>`;

    await page.setContent(fixture(`${commandForm()}${ready}`));
    await expectImportPreflight(page, unitKey, selectedScope, {
      requestStrategy: "bulk-first",
      visibleText: ["ready evidence"],
    }).then((state) => expect(state).toBe("ready"));

    await page.setContent(fixture(`${commandForm()}${degraded}`));
    let frameNavigatedCount = 0;
    const frameNavigatedHandler = () => {
      frameNavigatedCount += 1;
    };
    page.on("framenavigated", frameNavigatedHandler);
    const capturedLogs: string[] = [];
    const originalConsoleLog = console.log;
    console.log = (...args: unknown[]) => {
      capturedLogs.push(args.map((arg) => String(arg)).join(" "));
      originalConsoleLog(...args);
    };
    try {
      await expectImportPreflight(page, unitKey, selectedScope, { visibleText: [] }).then((state) =>
        expect(state).toBe("degraded"),
      );
    } finally {
      console.log = originalConsoleLog;
    }
    expect(frameNavigatedCount).toBe(0);
    page.off("framenavigated", frameNavigatedHandler);
    expect(
      capturedLogs.filter(
        (line) =>
          line.includes("state=degraded") &&
          line.includes(`unit=${unitKey}`) &&
          line.includes("scope=The First Chapter"),
      ),
    ).toHaveLength(1);
    expect(await page.locator("html").getAttribute("data-retry-clicks")).toBeNull();
    expect(await page.locator("html").getAttribute("data-select-clicks")).toBeNull();

    const negatives = [
      `${commandForm()}<section><form data-catalog-primary-workbench-command="scope.sync"></form><div role="status" data-catalog-deferred-panel="unavailable">Sibling unavailable</div></section>`,
      `${commandForm()}${degraded}${degraded}`,
      `${commandForm("other-provider")}${degraded}`,
      `${commandForm()}<div role="status">Preview unavailable</div>`,
      `${commandForm()}<div data-catalog-deferred-panel="unavailable">Preview unavailable</div>`,
      commandForm(),
    ];
    for (const body of negatives) {
      await page.setContent(fixture(body));
      await expect(expectImportPreflight(page, unitKey, selectedScope, { visibleText: [] }, 150)).rejects.toThrow();
    }
    await page.setContent(
      fixture(
        commandForm(),
        '<section><div role="status" data-catalog-deferred-panel="unavailable">Outside panel</div></section>',
      ),
    );
    await expect(expectImportPreflight(page, unitKey, selectedScope, { visibleText: [] }, 150)).rejects.toThrow();
  });

  test("derives all 46 representative members from the real selector and independently refuses every omitted member", () => {
    const selected = providerJourneysForScope("staging-representative-catalog");
    expect(selected).toHaveLength(46);
    expect(representativeMembers.map((member) => member.journey)).toEqual(selected);
    const ids = representativeMembers.map((member) => member.id);
    assertExactMembers(representativeMembers, ids, ids);
    expect(new Set(representativeMembers.map((member) => member.group)).size).toBe(7);
    for (const omitted of representativeMembers) {
      const remaining = ids.filter((id) => id !== omitted.id);
      expect(() => assertExactMembers(representativeMembers, remaining, ids)).toThrow("incomplete-member-set");
      expect(() => assertExactMembers(representativeMembers, ids, remaining)).toThrow("incomplete-member-set");
    }
    for (const target of ["Base Set", "Surging Sparks"]) {
      const omitted = representativeMembers.find(
        (member) =>
          member.unitKey === "tcgplayer:pokemon:sealed-product:source-observation-import" && member.target === target,
      )!;
      const rest = representativeMembers.filter((member) => member.id !== omitted.id);
      expect(new Set(rest.map((member) => member.group)).size).toBe(7);
      expect(rest.filter((member) => member.unitKey.includes(":single-card:")).length).toBe(
        representativeMembers.filter((member) => member.unitKey.includes(":single-card:")).length,
      );
      expect(() =>
        assertExactMembers(
          representativeMembers,
          rest.map((member) => member.id),
          rest.map((member) => member.id),
        ),
      ).toThrow();
    }
    expect(() =>
      assertExactMembers(
        representativeMembers,
        providerProductLineFormMatrixJourneys.map((journey) => journey.name),
        ids,
      ),
    ).toThrow();
    expect(
      selected.every((journey) => journey.scope.every((selection) => !selection.choice.fallbackToFirstAvailableOption)),
    ).toBe(true);
    for (const sealed of representativeMembers.filter((member) => member.journey.requiredSetName)) {
      expect(
        representativeMembers.findIndex(
          (member) => member.unitKey === "ygojson:yugioh:set:reference-data" && member.target === sealed.target,
        ),
      ).toBeLessThan(representativeMembers.indexOf(sealed));
    }
  });

  test("partitions every representative unit using the active registry, executable fixture mapper and real planner", async () => {
    const partitions = [];
    for (const member of representativeMembers) {
      await expect(executableMemberPartition(member), member.id).resolves.toBeDefined();
      partitions.push({ member, result: await executableMemberPartition(member) });
    }
    expect(partitions).toHaveLength(46);
    console.log(
      `[representative-catalog-inventory] ${JSON.stringify(partitions.map(({ member, result }) => ({ id: member.id, group: member.group, providerKey: member.providerKey, unitKey: result.unitKey, language: member.language, target: member.target, profileKey: result.version.profileKey, profileVersion: result.version.profileVersion, kind: result.normalized.kind, partition: result.partition })))}`,
    );
    for (const { member, result } of partitions) {
      expect(result.unitKey).toBe(member.unitKey);
      expect(() => activeMemberProfile(member, [{ ...result.version, active: false }])).toThrow();
      expect(() =>
        activeMemberProfile(member, [
          { ...result.version, profile: { ...result.version.profile, providerKey: "synthetic-other-provider" } },
        ]),
      ).toThrow();
      if (member.unitKey === "tcgplayer:pokemon:sealed-product:source-observation-import") {
        expect(result.normalized.kind).toBe("pokemon-sealed-product");
        expect(result.partition).toBe("catalog-item");
        expect(member.language).toBe("en");
      }
      if (member.journey.requiredSetName) {
        expect(result.partition).toBe("catalog-item");
        expect((await memberPromotionPlan(member, result.normalized, ["synthetic_set"])).status).toBe("planned");
        expect((await memberPromotionPlan(member, result.normalized, [])).status).toBe("blocked");
        await expect(memberPromotionPlan(member, result.normalized, ["synthetic_a", "synthetic_b"])).rejects.toThrow();
      }
    }
    expect(() =>
      activeMemberProfile({ ...representativeMembers[0]!, unitKey: "synthetic:missing:unit:import" }),
    ).toThrow();
  });

  test("reconciles every 50-item page and rejects capped, duplicate, unstable, hidden-total and wrong-scope reads", async () => {
    const scope: CatalogScope = { source: "synthetic", tag: "magic", language: "en", status: "draft" };
    const snapshot = (total: number, page: number): CatalogPage => ({
      pathname: "/catalog/catalog-items",
      heading: true,
      settled: true,
      error: false,
      page,
      scope,
      urlScope: scope,
      total,
      totalVisible: true,
      ids: Array.from(
        { length: Math.min(50, Math.max(0, total - page * 50)) },
        (_, index) => `synthetic_${page * 50 + index}`,
      ),
      nextPage: (page + 1) * 50 < total ? page + 1 : null,
    });
    for (const total of [0, 1, 50, 51, 100])
      expect(
        await collectCatalogCensus(scope, async (page) => snapshot(total, page), new RepresentativeBudget(30_000)),
      ).toHaveLength(total);
    for (const mutate of [
      (page: CatalogPage) => ({ ...page, ids: page.ids.slice(0, -1) }),
      (page: CatalogPage) => ({ ...page, totalVisible: false }),
      (page: CatalogPage) => ({ ...page, total: null }),
      (page: CatalogPage) => ({ ...page, pathname: "/sign-in" }),
      (page: CatalogPage) => ({ ...page, heading: false }),
      (page: CatalogPage) => ({ ...page, error: true }),
      (page: CatalogPage) => ({ ...page, settled: false }),
      (page: CatalogPage) => ({ ...page, scope: { ...scope, language: "ja" } }),
      (page: CatalogPage) => ({ ...page, urlScope: { ...scope, source: "sibling" } }),
      (page: CatalogPage) => ({ ...page, ids: ["", ...page.ids.slice(1)] }),
      (page: CatalogPage) => ({ ...page, nextPage: 0 }),
    ])
      await expect(
        collectCatalogCensus(scope, async (page) => mutate(snapshot(51, page)), new RepresentativeBudget(30_000)),
      ).rejects.toThrow();
    await expect(
      collectCatalogCensus(scope, async (page) => snapshot(101, page), new RepresentativeBudget(30_000), 2),
    ).rejects.toThrow("census-cap-reached");
    await expect(
      collectCatalogCensus(scope, async (page) => snapshot(100, page), new RepresentativeBudget(30_000), 2),
    ).rejects.toThrow("census-cap-reached");
    await expect(
      collectCatalogCensus(
        scope,
        async (page) => ({ ...snapshot(51, page), ids: page ? ["synthetic_0"] : snapshot(51, page).ids }),
        new RepresentativeBudget(30_000),
      ),
    ).rejects.toThrow("duplicate-paging-identity");
    await expect(
      collectCatalogCensus(scope, async (page) => snapshot(page ? 52 : 51, page), new RepresentativeBudget(30_000)),
    ).rejects.toThrow("unstable-server-total");
    await expect(
      collectCatalogCensus(
        scope,
        async () => {
          throw new Error("synthetic locator failure");
        },
        new RepresentativeBudget(30_000),
      ),
    ).rejects.toThrow("locator failure");
  });

  test("maps both exact Pokemon sealed targets and refuses an unresolved, ambiguous or set-shaped YGOJSON product", async () => {
    for (const member of representativeMembers.filter(
      (candidate) => candidate.unitKey === "tcgplayer:pokemon:sealed-product:source-observation-import",
    )) {
      const payload = {
        observationId: "synthetic_pokemon_sealed_observation",
        externalKey: "synthetic-product",
        sourceUrl: "https://synthetic.example/product/synthetic-product",
        sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
        productId: "synthetic-product",
        productName: `${member.target} Booster Box`,
        setCode: "SYNTHETIC",
        setId: "synthetic-set",
        setName: member.target,
        productLineId: 3,
        productLineName: "Pokemon",
        productTypeName: "Sealed Products",
        customAttributes: { number: "SYNTHETIC", releaseDate: "2026-01-01" },
        releaseYear: 2026,
        productForm: "sealed",
        sealedProductForm: "booster-box",
        packCount: 36,
        barcode: "synthetic-barcode",
        imageUrls: [],
        skuReferences: [],
        externalCatalogItemReferences: [],
        externalProductReferences: [],
        catalogHashMaterial: { synthetic: true },
        sourcePayload: { synthetic: true },
      };
      const mapped = mapMemberPayload(member, payload);
      expect(mapped.normalized).toMatchObject({
        kind: "pokemon-sealed-product",
        languageCode: "en",
        setName: member.target,
      });
      expect(
        (await memberPromotionPlan(member, mapped.normalized, ["synthetic-expansion"])).plan?.commands.length,
      ).toBeGreaterThan(0);
    }
    for (const member of representativeMembers.filter((candidate) => candidate.journey.requiredSetName)) {
      const payload = {
        kind: "sealed-product-reference",
        sealedProduct: {
          id: "synthetic-product",
          name: { en: `${member.target} Booster Box` },
          boxOf: ["synthetic-set"],
          locales: { en: { language: "en", date: "2026-01-01" } },
          contents: [],
        },
        sourceUrl: "https://synthetic.example/sealed/synthetic-product",
        sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      };
      const mapped = mapMemberPayload(member, payload);
      const version = activeMemberProfile(member);
      const observation: SourceObservationListItem = {
        observation_id: mapped.observationId,
        provider_key: member.providerKey,
        external_key: mapped.externalKey,
        source_url: mapped.sourceUrl,
        language_code: mapped.languageCode,
        source_record_hash: mapped.sourceRecordHash,
        source_updated_at: mapped.sourceUpdatedAt,
        observed_at: mapped.observedAt,
        source_profile_key: version.profileKey,
        source_profile_version: version.profileVersion,
        source_mapping_fingerprint: mapped.sourceMappingFingerprint,
        normalized: mapped.normalized,
        status: "observed",
        status_reason: null,
        promoted_catalog_item_id: null,
        promoted_reference_record_id: null,
        promoted_at: null,
        promotion_profile_key: null,
        promotion_profile_version: null,
        promotion_plan_fingerprint: null,
        updated_at: mapped.observedAt,
      };
      const selected: SelectedProviderScope = {
        providerKey: member.providerKey,
        importScope: "en:synthetic-product",
        displayLabel: member.target,
        fields: [{ name: "productId", value: "synthetic-product" }],
      };
      const refs = new Map([[member.target, { setId: "synthetic-set", referenceRecordId: "synthetic-reference" }]]);
      expect(() => assertMemberObservation(member, observation, selected, refs)).not.toThrow();
      expect(() => assertMemberObservation(member, observation, selected, new Map())).toThrow(
        "unresolved-boxed-set-relation",
      );
      expect(() =>
        assertMemberObservation(
          member,
          { ...observation, external_key: "synthetic-set" },
          { ...selected, fields: [{ name: "productId", value: "synthetic-set" }] },
          refs,
        ),
      ).toThrow("unresolved-boxed-set-relation");
      const ambiguous = mapMemberPayload(member, {
        ...payload,
        sealedProduct: { ...payload.sealedProduct, boxOf: ["synthetic-set", "synthetic-other-set"] },
      });
      expect(() =>
        assertMemberObservation(member, { ...observation, normalized: ambiguous.normalized }, selected, refs),
      ).toThrow("unresolved-boxed-set-relation");
      expect((await memberPromotionPlan(member, mapped.normalized, [])).status).toBe("blocked");
      expect((await memberPromotionPlan(member, mapped.normalized, ["synthetic-reference"])).status).toBe("planned");
      const providerProduct = (
        await executableMemberPartition(
          representativeMembers.find(
            (candidate) => candidate.unitKey === "tcgplayer:yugioh:single-card:source-observation-import",
          )!,
        )
      ).normalized;
      expect((await memberPromotionPlan(member, providerProduct, ["synthetic-reference"])).status).toBe("blocked");
    }
  });

  test("representative catalog causal joins create, refresh, retry and reapply and refuses stale, queued, wrong-item and skew violations", () => {
    const now = Date.parse("2026-01-01T00:00:10.000Z");
    const iso = (delta: number) => new Date(now + delta).toISOString();
    const before: ItemInstant[] = [{ id: "synthetic_item", updatedAt: iso(-10_000) }];
    const valid = {
      before,
      after: [{ id: "synthetic_item", updatedAt: iso(0) }],
      watermark: iso(0),
      completedAt: iso(1_000),
      observationId: "synthetic_observation",
      outcomeObservationId: "synthetic_observation",
      catalogItemId: "synthetic_item",
      promotedAt: iso(0),
      commandState: "completed",
      successful: true,
      exactTarget: true,
      competingMutation: false,
    };
    expect(evaluateCausalReadback(valid)).toBe("refreshed");
    expect(evaluateCausalReadback({ ...valid, before: [] })).toBe("created");
    const comparisons: unknown[] = [];
    expect(() => evaluateCausalReadback({ ...valid, before: valid.after }, (value) => comparisons.push(value))).toThrow(
      "unchanged-preexisting-item",
    );
    expect(() =>
      evaluateCausalReadback({ ...valid, catalogItemId: "synthetic_wrong" }, (value) => comparisons.push(value)),
    ).toThrow("missing-causal-item");
    expect(comparisons).toEqual([
      { catalogItemId: "synthetic_item", verdict: "refused", code: "unchanged-preexisting-item" },
      { catalogItemId: "synthetic_wrong", verdict: "refused", code: "missing-causal-item" },
    ]);
    for (const change of [
      { commandState: "queued" },
      { successful: false },
      { exactTarget: false },
      { competingMutation: true },
      { outcomeObservationId: "synthetic_other" },
      { catalogItemId: "synthetic_other" },
      { after: [] },
      { after: before },
      { promotedAt: "bad" },
      { after: [{ id: "synthetic_item", updatedAt: iso(-2_001) }] },
      { after: [{ id: "synthetic_item", updatedAt: iso(3_001) }] },
    ])
      expect(() => evaluateCausalReadback({ ...valid, ...change })).toThrow();
    expect(
      evaluateCausalReadback({
        ...valid,
        after: [{ id: "synthetic_item", updatedAt: iso(-2_000) }],
        promotedAt: iso(-2_000),
      }),
    ).toBe("refreshed");
    expect(
      evaluateCausalReadback({
        ...valid,
        after: [{ id: "synthetic_item", updatedAt: iso(3_000) }],
        promotedAt: iso(3_000),
      }),
    ).toBe("refreshed");
    expect(
      evaluateCausalReadback({
        ...valid,
        before: valid.after,
        after: [{ id: "synthetic_item", updatedAt: iso(2_000) }],
        watermark: iso(2_000),
        completedAt: iso(2_000),
        promotedAt: iso(2_000),
      }),
    ).toBe("refreshed");
  });

  test("representative catalog receipt digests every census status and Updated tuple without raw text", () => {
    const rows: CatalogReadItem[] = [
      { id: "synthetic_draft", status: "draft", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "synthetic_active", status: "active", updatedAt: "2026-01-01T00:00:01.000Z" },
    ];
    const original = catalogReadDigest(rows);
    expect(catalogReadDigest([...rows].reverse())).toEqual(original);
    const updated = catalogReadDigest([{ ...rows[0]!, updatedAt: "2026-01-01T00:00:02.000Z" }, rows[1]!]);
    expect(updated.census).toBe(original.census);
    expect(updated.updated).not.toBe(original.updated);
    const moved = catalogReadDigest([{ ...rows[0]!, status: "active" }, rows[1]!]);
    expect(moved.census).not.toBe(original.census);
    expect(moved.updated).toBe(original.updated);
    for (const changed of [rows.slice(1), [...rows, { ...rows[0]!, id: "synthetic_extra" }]]) {
      expect(catalogReadDigest(changed).census).not.toBe(original.census);
      expect(catalogReadDigest(changed).updated).not.toBe(original.updated);
    }
    expect(catalogReadDigest([]).count).toBe(0);
    expect(() => catalogReadDigest([rows[0]!, rows[0]!])).toThrow("duplicate-read-identity");
    expect(() => catalogReadDigest([{ ...rows[0]!, updatedAt: "raw provider text" }])).toThrow();
    expect(JSON.stringify(original)).not.toContain("synthetic_draft");
    expect(JSON.stringify(original)).not.toContain("2026-01-01");
  });

  test("representative catalog receipt binds created, refreshed and refused comparisons to command-timed reads and retries", async () => {
    const identity = { runId: "synthetic-receipt", attempt: "1", retry: 0, sha: "b".repeat(40) };
    const old: CatalogReadItem = { id: "synthetic_item", status: "draft", updatedAt: "2026-01-01T00:00:00.000Z" };
    const current: CatalogReadItem = { ...old, updatedAt: "2026-01-01T00:00:10.000Z" };
    const scenarios = [
      "created",
      "refreshed",
      "stale",
      "wrong-identity",
      "before-only",
      "both-reads",
      "unreached",
    ] as const;
    const produce = (retry: number) =>
      runRepresentativeMembers(
        representativeMembers,
        new RepresentativeBudget(30_000),
        async (member, progress) => {
          const scenario = scenarios[representativeMembers.indexOf(member) % scenarios.length]!;
          if (scenario === "unreached") throw new EvidenceUnknown("deadline-exhausted");
          progress.current = {
            ...progress.current,
            selected: true,
            executed: true,
            observationId: "synthetic_observation",
            commandJobId: `synthetic_command_${member.id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
            watermark: current.updatedAt,
          };
          const before = scenario === "created" ? [] : [old];
          progress.current = { ...progress.current, before: catalogReadDigest(before) };
          if (scenario === "before-only") throw new EvidenceUnknown("synthetic-post-read-failed");
          const after = [scenario === "stale" ? old : current];
          progress.current = { ...progress.current, after: catalogReadDigest(after), absoluteCount: after.length };
          if (scenario === "both-reads") throw new EvidenceUnknown("unmatched-item-command-provenance");
          const state = evaluateCausalReadback(
            {
              before,
              after,
              watermark: current.updatedAt,
              completedAt: current.updatedAt,
              observationId: "synthetic_observation",
              outcomeObservationId: scenario === "wrong-identity" ? "synthetic_other" : "synthetic_observation",
              catalogItemId: current.id,
              promotedAt: current.updatedAt,
              commandState: "completed",
              successful: true,
              exactTarget: true,
              competingMutation: false,
            },
            (comparison) => {
              progress.current = { ...progress.current, comparison };
            },
          );
          return {
            ...progress.current,
            state,
            catalogItemId: current.id,
            updatedAt: current.updatedAt,
            causalCount: 1,
          };
        },
        { ...identity, retry },
      );
    const receipt = await produce(0);
    expect(receipt.members).toHaveLength(46);
    expect(receipt.groups).toHaveLength(7);
    const [created, refreshed, stale, wrong, partial, failed, unreached] = receipt.members;
    expect(created).toMatchObject({
      state: "created",
      before: { count: 0 },
      after: { count: 1 },
      comparison: { verdict: "created", code: null },
    });
    expect(refreshed).toMatchObject({ state: "refreshed", before: { count: 1 }, comparison: { verdict: "refreshed" } });
    expect(stale).toMatchObject({
      state: "failed",
      causalCount: 0,
      comparison: { verdict: "refused", code: "outside-causal-interval" },
    });
    expect(wrong).toMatchObject({
      state: "failed",
      comparison: { verdict: "refused", code: "unproven-command-causality" },
    });
    expect(partial).toMatchObject({ state: "failed", after: null, comparison: { verdict: "not-evaluated" } });
    expect(partial!.before).not.toBeNull();
    expect(failed).toMatchObject({ state: "failed", after: { count: 1 }, comparison: { verdict: "not-evaluated" } });
    expect(unreached).toMatchObject({
      state: "unreached",
      before: null,
      after: null,
      comparison: { verdict: "not-evaluated" },
    });
    for (const retry of [1, 2]) {
      const repeated = await produce(retry);
      expect(repeated.attempt).toBe(receipt.attempt);
      expect(repeated.retry).toBe(retry);
      expect(repeated.members[0]!.before).toEqual(created!.before);
      expect(repeated.members[0]!.readbackDigest).not.toBe(created!.readbackDigest);
    }
    for (const field of ["runId", "attempt", "retry", "sha"] as const) {
      const changed = { ...receipt, [field]: field === "retry" ? 1 : field === "sha" ? "c".repeat(40) : "2" };
      expect(() => validateRepresentativeReceipt(changed, representativeMembers)).toThrow("readback-digest-mismatch");
    }
    for (const field of ["commandJobId", "observationId", "previewId", "watermark"] as const) {
      const changed = {
        ...receipt,
        members: receipt.members.map((row, index) =>
          index
            ? row
            : {
                ...row,
                [field]:
                  field === "previewId" ? "d".repeat(64) : field === "watermark" ? old.updatedAt : "synthetic_other",
              },
        ),
      };
      expect(() => validateRepresentativeReceipt(changed, representativeMembers)).toThrow("readback-digest-mismatch");
    }
    const swap = {
      ...receipt,
      members: receipt.members.map((row, index) => (index === 0 ? { ...row, before: refreshed!.before } : row)),
    };
    expect(() => validateRepresentativeReceipt(swap, representativeMembers)).toThrow("readback-digest-mismatch");
    const crossedMember = {
      ...receipt,
      members: receipt.members.map((row, index) =>
        index === 1 ? { ...row, readbackDigest: created!.readbackDigest } : row,
      ),
    };
    expect(() => validateRepresentativeReceipt(crossedMember, representativeMembers)).toThrow(
      "readback-digest-mismatch",
    );
    const reversed = {
      ...receipt,
      members: receipt.members.map((row, index) => (index ? row : { ...row, before: row.after, after: row.before })),
    };
    expect(() => validateRepresentativeReceipt(reversed, representativeMembers)).toThrow();
    const serialized = JSON.stringify(receipt);
    for (const member of representativeMembers) {
      expect(() =>
        validateRepresentativeReceipt(
          { ...receipt, members: receipt.members.filter((row) => row.id !== member.id) },
          representativeMembers,
        ),
      ).toThrow("incomplete-member-set");
    }
    expect(serialized).not.toContain("raw provider text");
    expect(serialized).not.toContain("synthetic-post-read-failed:");

    // JSON controls deliberately exercise the wire schema, not TypeScript's shape.
    for (const field of ["retry", "before", "after", "comparison", "readbackDigest"]) {
      const malformed = JSON.parse(serialized);
      Reflect.deleteProperty(field === "retry" ? malformed : malformed.members[0], field);
      expect(() => validateRepresentativeReceipt(malformed, representativeMembers)).toThrow();
    }
    for (const retry of [-1, 0.5, "1", null]) {
      expect(() =>
        validateRepresentativeReceipt(JSON.parse(JSON.stringify({ ...receipt, retry })), representativeMembers),
      ).toThrow();
    }
    for (const patch of [
      { before: { ...created!.before, census: "raw provider text" } },
      { before: { ...created!.before, updated: "0".repeat(64) } },
      { before: { ...created!.before, count: -1 } },
      { before: { ...created!.before, extra: "unsafe" } },
      { after: null },
      { comparison: { ...created!.comparison, verdict: "not-evaluated" } },
      { comparison: { ...created!.comparison, catalogItemId: "synthetic_wrong" } },
      { comparison: { ...created!.comparison, code: "raw provider text" } },
      { comparison: { ...created!.comparison, extra: true } },
      { comparison: null },
      { readbackDigest: "0".repeat(64) },
    ]) {
      const malformed = JSON.parse(serialized);
      Object.assign(malformed.members[0], patch);
      expect(() => validateRepresentativeReceipt(malformed, representativeMembers)).toThrow();
    }
    for (const field of ["census", "updated", "count"]) {
      const malformed = JSON.parse(serialized);
      Reflect.deleteProperty(malformed.members[0].before, field);
      expect(() => validateRepresentativeReceipt(malformed, representativeMembers)).toThrow();
    }
    for (const field of ["catalogItemId", "verdict", "code"]) {
      const malformed = JSON.parse(serialized);
      Reflect.deleteProperty(malformed.members[0].comparison, field);
      expect(() => validateRepresentativeReceipt(malformed, representativeMembers)).toThrow();
    }
  });

  test("representative catalog receipt contains first and last failures, exhausted reads and rejects truncation", async () => {
    const identity = { runId: "synthetic-helper", attempt: "1", retry: 0, sha: "a".repeat(40) };
    for (const failAt of [0, representativeMembers.length - 1]) {
      const receipt = await runRepresentativeMembers(
        representativeMembers,
        new RepresentativeBudget(30_000),
        async (member, progress) => {
          if (member === representativeMembers[failAt]) throw new Error("synthetic failure");
          return { ...progress.current, selected: true, executed: true, state: "reference-imported" };
        },
        identity,
      );
      expect(receipt.members).toHaveLength(46);
      expect(receipt.groups).toHaveLength(7);
      expect(receipt.members[failAt]?.state).toBe("failed");
      expect(() =>
        validateRepresentativeReceipt({ ...receipt, members: receipt.members.slice(0, -1) }, representativeMembers),
      ).toThrow();
    }
    let now = 0;
    const budget = new RepresentativeBudget(6_000, () => now);
    const receipt = await runRepresentativeMembers(
      representativeMembers,
      budget,
      async (_member, progress) => {
        for (let detail = 0; detail < 1_000; detail++)
          await budget.run(async (remaining) => {
            expect(remaining).toBeLessThanOrEqual(1_000);
            now += 100;
          });
        return progress.current;
      },
      identity,
    );
    expect(receipt.members.every((member) => member.state === "unreached")).toBe(true);
    expect(() => budget.remaining()).toThrow("deadline-exhausted");
    const boundary = new RepresentativeBudget(30_000, () => now);
    now = boundary.deadline - 1;
    await expect(boundary.run(() => new Promise<never>(() => undefined))).rejects.toThrow("deadline-exhausted");
    expect(boundary.deadline + boundary.emissionMarginMs - now).toBeGreaterThan(0);
    const complete = await runRepresentativeMembers(
      representativeMembers,
      new RepresentativeBudget(30_000),
      async (_member, progress) => ({
        ...progress.current,
        selected: true,
        executed: true,
        state: "reference-imported",
      }),
      identity,
    );
    expect(complete.digest).toBe(inventoryDigest(representativeMembers));
    expect(() => compareRepresentativeReceipts(representativeMembers, complete, complete)).not.toThrow();
    expect(() =>
      compareRepresentativeReceipts(representativeMembers, complete, {
        ...complete,
        members: complete.members.map((member, index) =>
          index ? member : { ...member, selectedProductId: "synthetic-other-product" },
        ),
      }),
    ).toThrow("repeat-member-drift");
  });

  test("uses the canonical commands rendered by the Catalog workbench", async ({ page }) => {
    const unitKey = "scrydex:lorcana:single-card:source-observation-import";
    await page.setContent(
      `<form data-catalog-primary-workbench-command="scope.import" data-catalog-source-scope-unit="${unitKey}"><button>Sync scope</button></form>`,
    );

    await expect(sourceScopeSyncForms(page, unitKey)).toHaveCount(1);
    expect(catalogDailyPageRenderContract).toContain("data-catalog-primary-workbench-command={&state.key}");
    expect(catalogDailyPageRenderContract).toContain(
      `data-catalog-primary-workbench-command="${catalogWorkbenchCommand.sync}"`,
    );
    for (const command of [
      catalogWorkbenchCommand.import,
      catalogWorkbenchCommand.promote,
      catalogWorkbenchCommand.reapply,
    ]) {
      expect(sourceScopeWorksetDataContract).toContain(`"${command}"`);
    }
  });

  test("recognizes a no-promotable settled operator state", () => {
    expect(
      promotionPreviewHasNoPromotableBlocker(
        "Resolve before continuing. Blockers across this provider context and the promotion command plan: 1. No promotable observations. Pull provider data or review rows.",
      ),
    ).toBe(true);
  });

  test("settles the traced Scrydex scope when the structured route has no execution identity", () => {
    const commandScope: SelectedProviderScope = {
      providerKey: "scrydex",
      importScope: "en:TFC",
      displayLabel: "scrydex / en / Disney Lorcana / The First Chapter",
      fields: [
        { name: "languageCode", value: "en" },
        { name: "productLineName", value: "Disney Lorcana" },
        { name: "expansionId", value: "TFC" },
        { name: "expansionName", value: "The First Chapter" },
      ],
    };
    const routeScope = selectedProviderScopeFromRouteSearchParams(
      new URLSearchParams(
        "providerKey=scrydex&unitKey=scrydex%3Alorcana%3Asingle-card%3Asource-observation-import&expansionId=TFC&expansionName=&profileVersion=&sourceOptionAction=force-refresh-all",
      ),
      "scrydex",
    );

    expect(routeScope).toEqual({
      providerKey: "scrydex",
      importScope: null,
      displayLabel: "scrydex / TFC",
      fields: [{ name: "expansionId", value: "TFC" }],
    });
    expect(
      selectedProviderScopeDisplayLabelCandidates(
        commandScope.providerKey,
        commandScope.importScope,
        commandScope.fields,
      ),
    ).toEqual(expect.arrayContaining(["scrydex / en / Disney Lorcana / The First Chapter", "scrydex / en / TFC"]));

    expect(
      selectedProviderScopeHasSettled(
        commandScope,
        routeScope!,
        [{ label: "Set", values: ["TFC", "The First Chapter", "1"] }],
        "scrydex:lorcana:single-card:source-observation-import",
      ),
    ).toBe(true);
  });

  test("does not equate provider scopes that share a label but have different execution identities", () => {
    const scope = (importScope: string): SelectedProviderScope => ({
      providerKey: "lorcast",
      importScope,
      displayLabel: "lorcast · en / The First Chapter",
      fields: [
        { name: "languageCode", value: "en" },
        { name: "setName", value: "The First Chapter" },
      ],
    });

    expect(selectedProviderScopeMatchesSelectedScope(scope("en:1"), scope("en:1"))).toBe(true);
    expect(
      selectedProviderScopeMatchesSelectedScope(scope("en:set_7ecb0e0c71af496a9e0110e23824e0a5"), scope("en:1")),
    ).toBe(false);
  });

  test("matches a settled native Pokemon scope to its provider-scoped command form", () => {
    const fields: readonly SelectedProviderScopeField[] = [
      { name: "languageCode", value: "en" },
      { name: "seriesId", value: "sv" },
      { name: "expansionId", value: "sv08" },
    ];
    const scope = (importScope: string, scopeFields = fields): SelectedProviderScope => ({
      providerKey: "tcgdex",
      importScope,
      displayLabel: `tcgdex / ${importScope}`,
      fields: scopeFields,
    });

    expect(selectedProviderScopeMatchesSelectedScope(scope("en:3:sv:sv08"), scope("en:sv:sv08"))).toBe(true);
    expect(
      selectedProviderScopeMatchesSelectedScope(
        scope("en:sv:sv09", [
          { name: "languageCode", value: "en" },
          { name: "seriesId", value: "sv" },
          { name: "expansionId", value: "sv09" },
        ]),
        scope("en:sv:sv08"),
      ),
    ).toBe(false);
  });

  test("does not treat a three-segment MTGJSON product-line scope as native", () => {
    const mtgjsonScope: SelectedProviderScope = {
      providerKey: "mtgjson",
      importScope: "en:1:5DN",
      displayLabel: "mtgjson / en / 1 / 5DN",
      fields: [
        { name: "languageCode", value: "en" },
        { name: "productLineId", value: "1" },
        { name: "setCode", value: "5DN" },
      ],
    };

    expect(selectedProviderScopeHasNativeImportScope(mtgjsonScope)).toBe(false);
  });

  test("matches provider-scoped command forms by their settled execution identity", () => {
    const fields: readonly SelectedProviderScopeField[] = [
      { name: "languageCode", value: "en" },
      { name: "productLineId", value: "3" },
      { name: "seriesId", value: "sv" },
      { name: "expansionId", value: "sv08" },
    ];
    const scope = (importScope: string): SelectedProviderScope => ({
      providerKey: "tcgdex",
      importScope,
      displayLabel: `tcgdex / ${importScope}`,
      fields,
    });

    expect(selectedProviderScopeMatchesSelectedScope(scope("en:3:sv:sv08"), scope("en:3:sv:sv08"))).toBe(true);
    expect(selectedProviderScopeMatchesSelectedScope(scope("en:3:sv:sv09"), scope("en:3:sv:sv08"))).toBe(false);
  });

  test("allows rerunnable no-promotable coverage for launch and regression scopes", () => {
    expect(providerUatScopeAcceptsSettledNoPromotableCoverage("lorcana-launch")).toBe(true);
    expect(providerUatScopeAcceptsSettledNoPromotableCoverage("all-provider-regression")).toBe(true);
    expect(providerUatScopeAcceptsSettledNoPromotableCoverage("one-piece-launch")).toBe(false);
  });

  test("keeps Lorcast Lorcana partial imports reviewable", () => {
    expect(lorcanaLaunchProviderSyncJourneys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerKey: "lorcast",
          unitKey: "lorcast:lorcana:single-card:reference-data",
          allowPartialWithReview: true,
        }),
        expect.objectContaining({
          providerKey: "lorcast",
          unitKey: "lorcast:lorcana:set:reference-data",
          allowPartialWithReview: true,
        }),
      ]),
    );
  });

  test("keeps Admin Error diagnostics support-safe", () => {
    const sanitized = sanitizeSupportSafeEvidence(
      "Technical detail Error: boom authorization=Bearer fake-token session=session_fake user@example.test",
    );

    expect(sanitized).toContain("Technical detail Error: boom");
    expect(sanitized).toContain("authorization:[redacted]");
    expect(sanitized).toContain("session:[redacted]");
    expect(sanitized).toContain("[email redacted]");
    expect(sanitized).not.toContain("fake-token");
    expect(sanitized).not.toContain("user@example.test");
  });

  test("dispatches canonical-scope-first: groups the Lorcana First Chapter journey across every provider unit", () => {
    const groups = groupProviderSyncJourneysByCanonicalScope(lorcanaLaunchProviderSyncJourneys);
    const firstChapterGroup = [...groups.values()].find((journeysInGroup) =>
      journeysInGroup.some((journey) => journey.name === "Lorcana card set through Scrydex bulk-first shared importer"),
    );

    expect(firstChapterGroup).toBeTruthy();
    expect(firstChapterGroup!.map((journey) => journey.providerKey).sort()).toEqual([
      "lorcanajson",
      "lorcanajson",
      "lorcast",
      "lorcast",
      "scrydex",
      "scrydex",
      "tcgplayer",
      "tcgplayer",
    ]);
    // Every unit-kind pulling the First Chapter scope (card imports AND
    // set-reference-data pulls, single-card AND sealed products) lands in the
    // same canonical-scope group — this is the "dispatch by scope, not by
    // per-unit" property the group must have.
    expect(firstChapterGroup!.map((journey) => journey.unitKey).sort()).toEqual([
      "lorcanajson:lorcana:set:reference-data",
      "lorcanajson:lorcana:single-card:reference-data",
      "lorcast:lorcana:set:reference-data",
      "lorcast:lorcana:single-card:reference-data",
      "scrydex:lorcana:set:reference-data",
      "scrydex:lorcana:single-card:source-observation-import",
      "tcgplayer:lorcana:sealed-product:source-observation-import",
      "tcgplayer:lorcana:single-card:source-observation-import",
    ]);
  });

  test("keeps distinct language-edition Pokemon scopes from collapsing onto one canonical-scope group", () => {
    const groups = groupProviderSyncJourneysByCanonicalScope(tcgdexRepresentativePokemonJourneys);

    // English and Traditional Chinese Surging Sparks are the SAME expansion in
    // TWO different canonical scopes (language is part of scope identity), so
    // canonical-scope dispatch must keep them apart, not merge them because
    // they share a provider/unit/expansion.
    expect(groups.size).toBe(tcgdexRepresentativePokemonJourneys.length);
    for (const [scopeKey, journeysInGroup] of groups) {
      expect(journeysInGroup, scopeKey).toHaveLength(1);
    }
  });

  test("derives a stable canonical scope key from scope selections, not from the free-text journey name", () => {
    const englishSurgingSparks = tcgdexRepresentativePokemonJourneys.find(
      (journey) => journey.name === "Pokemon English Surging Sparks through TCGdex",
    )!;
    const traditionalChineseSurgingSparks = tcgdexRepresentativePokemonJourneys.find(
      (journey) => journey.name === "Pokemon Traditional Chinese Surging Sparks through TCGdex",
    )!;

    expect(canonicalScopeKeyForProviderSyncJourney(englishSurgingSparks)).toBe("pokemon:english:surging-sparks");
    expect(canonicalScopeKeyForProviderSyncJourney(traditionalChineseSurgingSparks)).toBe(
      "pokemon:traditional-chinese:surging-sparks",
    );
    expect(canonicalScopeKeyForProviderSyncJourney(englishSurgingSparks)).not.toBe(
      canonicalScopeKeyForProviderSyncJourney(traditionalChineseSurgingSparks),
    );
  });

  test("covers the staging representative catalog provider matrix", () => {
    expect(supportedProviderUatJourneyScopes).toContain("staging-representative-catalog");
    expect(stagingRepresentativeCatalogProviderSyncJourneys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ providerKey: "tcgdex", name: expect.stringContaining("English") }),
        expect.objectContaining({ providerKey: "tcgdex", name: expect.stringContaining("Traditional Chinese") }),
        expect.objectContaining({ providerKey: "tcgdex", name: expect.stringContaining("Korean") }),
        expect.objectContaining({ providerKey: "tcgdex", name: expect.stringContaining("Battle Partners") }),
        expect.objectContaining({ providerKey: "scryfall", unitKey: "scryfall:mtg:single-card:reference-data" }),
        expect.objectContaining({
          providerKey: "tcgplayer",
          unitKey: "tcgplayer:mtg:single-card:source-observation-import",
        }),
        expect.objectContaining({
          providerKey: "tcgplayer",
          unitKey: "tcgplayer:mtg:sealed-product:source-observation-import",
        }),
        expect.objectContaining({ providerKey: "lorcanajson", name: expect.stringContaining("Floodborn") }),
        expect.objectContaining({ providerKey: "lorcast", name: expect.stringContaining("Floodborn") }),
        expect.objectContaining({ providerKey: "scrydex", name: expect.stringContaining("Floodborn") }),
        expect.objectContaining({ providerKey: "tcgplayer", name: expect.stringContaining("Floodborn") }),
      ]),
    );
  });

  test("pins the Korean representative journey to the live TCGdex option", () => {
    const koreanJourney = tcgdexRepresentativePokemonJourneys.find(
      (journey) => journey.name === "Pokemon Korean Twilight Masquerade through TCGdex",
    );

    expect(koreanJourney?.scope).toEqual([
      { label: "Language", choice: { labels: ["Korean"], values: ["ko"] } },
      { label: "Series", choice: { labels: ["Scarlet & Violet"], values: ["SV"] } },
      { label: "Expansion", choice: { labels: ["변환의 가면"], values: ["SV6"] } },
    ]);
  });

  test("builds the full native guided import scope only from the settled field order", () => {
    const choices: readonly SelectedGuidedScopeChoice[] = [
      { label: "Language", fieldName: "languageCode", selectedValue: "ja", values: ["ja", "Japanese"] },
      { label: "Series", fieldName: "seriesId", selectedValue: "SV", values: ["SV", "Scarlet & Violet"] },
      { label: "Expansion", fieldName: "expansionId", selectedValue: "SV8", values: ["SV8"] },
    ];

    expect(expectedNativeGuidedImportScope(choices)).toBe("ja:SV:SV8");
    expect(expectedNativeGuidedImportScope(choices.slice(0, 2))).toBeNull();
  });

  test("does not admit the checked option text as a requested scope identity", () => {
    expect(selectedScopeChoiceValues({ label: "Floodborn", value: "2" })).toEqual(["2"]);
  });

  test("keeps an atomic command-form snapshot when the form is replaced before assertion", async ({ page }) => {
    await page.setContent(commandFormMarkup("en:TFC", "en", "TFC"));
    const snapshot = await selectedProviderScopeFromCommandForm(page.locator("form"));

    await page.setContent(commandFormMarkup("en:ROTF", "en", "ROTF"));

    // Assertions use the captured command-form values, never the replacement
    // locator that may have appeared after a route revalidation.
    expect(snapshot.importScope).toBe("en:TFC");
    expect(snapshot.fields).toEqual(expect.arrayContaining([{ name: "expansionId", value: "TFC" }]));
  });

  test("rejects a checked but unrequested option identity", async ({ page }) => {
    await page.setContent(
      '<select aria-label="Set"><option value="1">The First Chapter</option><option value="2" selected>Floodborn</option></select>',
    );

    await expect(
      waitForOption(page.getByRole("combobox", { name: "Set" }), { labels: ["The First Chapter"] }),
    ).resolves.toEqual({
      label: "The First Chapter",
      value: "1",
    });
    expect(selectedScopeChoiceValues({ label: "The First Chapter", value: "1" })).not.toContain("Floodborn");
  });

  for (const { from, to } of [
    { from: "en", to: "ja" },
    { from: "ja", to: "en" },
  ]) {
    test(`selects shared SV from the slow-resolving refreshed ${from}-to-${to} child slice`, async ({ page }) => {
      await page.setContent(
        '<div data-catalog-source-options-status="available" data-source-options-request-id="1">old slice</div>',
      );
      const refreshedSlice = sourceOptionSliceAfterParentCommit(page);
      await expect(page.locator("[data-catalog-source-options-status]")).toBeVisible();

      await page.evaluate(
        ({ from, to }) => {
          document.documentElement.dataset.committedParent = to;
          document.body.innerHTML = `
          <div data-catalog-deferred-panel="loading">Loading source options</div>
          <fieldset aria-label="Source scope" data-slice-parent="${from}">
            <select aria-label="Series"><option value="">Select</option><option value="SV">Scarlet &amp; Violet</option></select>
          </fieldset>
        `;
        },
        { from, to },
      );
      await expect(page.locator('[data-catalog-deferred-panel="loading"]')).toBeVisible();
      await page.evaluate((to) => {
        document.body.innerHTML = `
          <div data-catalog-source-options-status="available" data-source-options-request-id="2">${to} slice</div>
          <fieldset aria-label="Source scope" data-slice-parent="${to}">
            <select aria-label="Series" onchange="document.documentElement.dataset.selectedSliceParent = this.closest('fieldset').dataset.sliceParent"><option value="">Select</option><option value="SV">Scarlet &amp; Violet</option></select>
          </fieldset>
        `;
      }, to);

      await refreshedSlice;
      const sourceScope = page.getByRole("group", { name: "Source scope" });
      await selectOption(sourceScope.getByRole("combobox", { name: "Series" }), { values: ["SV"] });

      await expect(sourceScope).toHaveAttribute("data-slice-parent", to);
      await expect(page.locator("html")).toHaveAttribute("data-selected-slice-parent", to);
    });
  }

  test("accepts a refreshed child slice that settles before the first loading poll", async ({ page }) => {
    await page.setContent(
      '<div data-catalog-source-options-status="available" data-source-options-request-id="1">Japanese slice</div>',
    );
    const refreshedSlice = sourceOptionSliceAfterParentCommit(page);
    await expect(page.locator("[data-catalog-source-options-status]")).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.dataset.committedParent = "en";
      document.body.innerHTML = `
        <div data-catalog-source-options-status="available" data-source-options-request-id="2">English slice</div>
        <fieldset aria-label="Source scope" data-slice-parent="en">
          <select aria-label="Series" onchange="document.documentElement.dataset.selectedSliceParent = 'en'"><option value="">Select</option><option value="SV">Scarlet &amp; Violet</option></select>
        </fieldset>
      `;
    });

    await refreshedSlice;
    await selectOption(page.getByRole("combobox", { name: "Series" }), { values: ["SV"] });

    await expect(page.locator("html")).toHaveAttribute("data-selected-slice-parent", "en");
  });

  test("accepts a warm refreshed slice that updates the settled panel in place", async ({ page }) => {
    await page.setContent(
      '<div data-catalog-source-options-status="available" data-source-options-request-id="1">Japanese slice</div>',
    );
    const previousPanel = await page.locator("[data-catalog-source-options-status]").first().elementHandle();
    const refreshedSlice = sourceOptionSliceAfterParentCommit(page);

    await page.evaluate(() => {
      const panel = document.querySelector("[data-catalog-source-options-status]");
      panel?.setAttribute("data-source-options-request-id", "2");
      panel!.textContent = "English slice";
    });

    await refreshedSlice;
    expect(await previousPanel?.evaluate((panel) => panel.isConnected)).toBe(true);
  });

  test("does not select a repeated scalar from a delayed stale child slice after the parent route commits", async ({
    page,
  }) => {
    await page.setContent(
      '<div data-catalog-source-options-status="available" data-source-options-request-id="1">Japanese slice</div>',
    );
    const refreshedSlice = sourceOptionSliceAfterParentCommit(page);
    await expect(page.locator("[data-catalog-source-options-status]")).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.dataset.committedParent = "en";
      document.body.innerHTML = `
        <div data-catalog-deferred-panel="loading">Loading source options</div>
        <fieldset aria-label="Source scope" data-slice-parent="ja">
          <select aria-label="Series" onchange="document.documentElement.dataset.selectedSliceParent = 'ja'"><option value="">Select</option><option value="SV">Scarlet &amp; Violet</option></select>
        </fieldset>
      `;
    });
    await expect(page.locator('[data-catalog-deferred-panel="loading"]')).toBeVisible();
    await page.evaluate(() => {
      document.body.innerHTML = `
        <div data-catalog-source-options-status="available" data-source-options-request-id="2">English slice</div>
        <fieldset aria-label="Source scope" data-slice-parent="en">
          <select aria-label="Series" onchange="document.documentElement.dataset.selectedSliceParent = 'en'"><option value="">Select</option><option value="SV">Scarlet &amp; Violet</option></select>
        </fieldset>
      `;
    });

    await refreshedSlice;
    await selectOption(page.getByRole("combobox", { name: "Series" }), { values: ["SV"] });

    await expect(page.locator("html")).toHaveAttribute("data-selected-slice-parent", "en");
  });

  test("clears stale descendants even when their current value is blank", async ({ page }) => {
    await page.setContent(`
      <fieldset aria-label="Source scope">
        <select aria-label="Series" onchange="document.documentElement.dataset.seriesCleared = 'true'"><option value="" selected>Select</option><option value="SV">Scarlet &amp; Violet</option></select>
        <select aria-label="Expansion" onchange="document.documentElement.dataset.expansionCleared = 'true'"><option value="" selected>Select</option><option value="SV8">Surging Sparks</option></select>
      </fieldset>
    `);
    await page.locator("html").evaluate((html) => html.setAttribute("data-admin-web-hydrated", "true"));

    await clearUnverifiedGuidedScopeDescendants(page, page.getByRole("group", { name: "Source scope" }), [
      { label: "Series", choice: { values: ["SV"] } },
      { label: "Expansion", choice: { values: ["SV8"] } },
    ]);

    await expect(page.locator("html")).toHaveAttribute("data-series-cleared", "true");
    await expect(page.locator("html")).toHaveAttribute("data-expansion-cleared", "true");
  });

  test("registers a dispatchable per-game scope for every matrix row and one full-matrix fan-out", () => {
    for (const row of providerProductLineFormMatrix) {
      expect(supportedProviderUatJourneyScopes, row.productLine).toContain(row.scope);
      expect(row.journeys.length, row.productLine).toBeGreaterThan(0);
    }
    expect(supportedProviderUatJourneyScopes).toContain("full-matrix-uat");
    // The full-matrix fan-out is exactly the concatenation of every game so a
    // single dispatch proves the whole matrix, and each per-game scope stays
    // runnable on its own inside the 60-minute workflow timeout.
    expect(providerProductLineFormMatrixJourneys).toEqual(
      providerProductLineFormMatrix.flatMap((row) => [...row.journeys]),
    );
  });

  test("every matrix journey references a real registered provider unit key", () => {
    for (const journey of providerProductLineFormMatrixJourneys) {
      expect(knownProviderUnitKeys, `${journey.name} (${journey.unitKey})`).toContain(journey.unitKey);
    }
  });

  test("each matrix row runs every required provider through at least two expansions", () => {
    for (const row of providerProductLineFormMatrix) {
      const providers = new Set(row.journeys.map((journey) => journey.providerKey));
      for (const requiredProvider of row.requiredProviders) {
        expect(providers, `${row.productLine} is missing provider ${requiredProvider}`).toContain(requiredProvider);
      }
      for (const journey of row.journeys) {
        expect(providerUnitProductLineOf(journey.unitKey), journey.name).toBe(row.productLine);
      }
      const expansions = distinctExpansionKeysForJourneys(row.journeys);
      expect(expansions.size, `${row.productLine} covers ${[...expansions].join(", ")}`).toBeGreaterThanOrEqual(
        row.minExpansions,
      );
    }
  });

  test("each matrix row exercises the sealed form through its designated providers", () => {
    for (const row of providerProductLineFormMatrix) {
      for (const sealedProvider of row.sealedProviders) {
        const sealedJourney = row.journeys.find(
          (journey) =>
            journey.providerKey === sealedProvider && providerUnitFormOf(journey.unitKey) === "sealed-product",
        );
        expect(sealedJourney, `${row.productLine} is missing a ${sealedProvider} sealed-product journey`).toBeTruthy();
      }
    }
  });

  test("Pokemon matrix covers English and Japanese with matching expansion counts for alias linking", () => {
    const pokemon = providerProductLineFormMatrix.find((row) => row.productLine === "pokemon")!;
    expect(pokemon.localizations).toEqual(["english", "japanese"]);
    const englishJourneys = pokemon.journeys.filter(
      (journey) => localizationOfProviderSyncJourney(journey) === "english",
    );
    const japaneseJourneys = pokemon.journeys.filter(
      (journey) => localizationOfProviderSyncJourney(journey) === "japanese",
    );
    const englishExpansions = distinctExpansionKeysForJourneys(englishJourneys);
    const japaneseExpansions = distinctExpansionKeysForJourneys(japaneseJourneys);
    expect(englishExpansions.size).toBeGreaterThanOrEqual(2);
    // JA carries the same number of expansions as EN so every English edition has
    // a Japanese counterpart to link by accepted set-equivalent alias.
    expect(japaneseExpansions.size).toBe(englishExpansions.size);
  });

  test("Pokemon matrix merges TCGdex and TCGplayer cards for the shared Surging Sparks expansion", () => {
    const pokemon = providerProductLineFormMatrix.find((row) => row.productLine === "pokemon")!;
    const surgingSparksProviders = new Set(
      pokemon.journeys
        .filter(
          (journey) =>
            providerUnitFormOf(journey.unitKey) === "single-card" &&
            expansionKeyOfProviderSyncJourney(journey)?.toLowerCase() === "surging sparks",
        )
        .map((journey) => journey.providerKey),
    );
    expect(surgingSparksProviders).toContain("tcgdex");
    expect(surgingSparksProviders).toContain("tcgplayer");
  });

  test("MTG matrix runs reference-data and image-evidence roles in the same sync run", () => {
    const mtg = providerProductLineFormMatrix.find((row) => row.productLine === "mtg")!;
    expect(mtg.journeys.some((journey) => providerUnitRoleOf(journey.unitKey) === "reference-data")).toBe(true);
    expect(mtg.journeys.some((journey) => providerUnitRoleOf(journey.unitKey) === "image-evidence")).toBe(true);
  });

  test("Yu-Gi-Oh matrix promotes pack-reference and sealed kinds through YGOJSON", () => {
    const yugioh = providerProductLineFormMatrix.find((row) => row.productLine === "yugioh")!;
    expect(yugioh.journeys.some((journey) => providerUnitFormOf(journey.unitKey) === "pack")).toBe(true);
    expect(
      yugioh.journeys.some(
        (journey) => journey.providerKey === "ygojson" && providerUnitFormOf(journey.unitKey) === "sealed-product",
      ),
    ).toBe(true);
  });

  test("One Piece matrix asserts credit-aware bulk-first preflight on every Scrydex journey", () => {
    const onePiece = providerProductLineFormMatrix.find((row) => row.productLine === "one-piece")!;
    const scrydexJourneys = onePiece.journeys.filter((journey) => journey.providerKey === "scrydex");
    expect(scrydexJourneys.length).toBeGreaterThan(0);
    for (const journey of scrydexJourneys) {
      expect(journey.preflight?.requestStrategy, journey.name).toBe("bulk-first");
    }
  });

  test("Lorcana matrix exercises the four-provider merge across two expansions", () => {
    const lorcana = providerProductLineFormMatrix.find((row) => row.productLine === "lorcana")!;
    const providers = new Set(lorcana.journeys.map((journey) => journey.providerKey));
    expect([...providers].sort()).toEqual(["lorcanajson", "lorcast", "scrydex", "tcgplayer"]);
    expect(distinctExpansionKeysForJourneys(lorcana.journeys).size).toBeGreaterThanOrEqual(2);
  });

  test("keeps the per-game evidence packet contract support-safe", () => {
    // The packet documents only support-safe fields and never a raw-payload,
    // credential, or provider-URL field.
    for (const forbidden of forbiddenEvidencePacketFields) {
      expect(providerUatEvidencePacketFields as readonly string[]).not.toContain(forbidden);
    }
    expect(providerUatEvidencePacketFields).toEqual(
      expect.arrayContaining([
        "providerKey",
        "unitKey",
        "jobTerminalState",
        "observationCount",
        "candidateCount",
        "promotionCount",
        "conflictOutcome",
        "aliasOutcome",
      ]),
    );
  });

  test("matrix scopes accept already-settled no-promotable coverage", () => {
    for (const row of providerProductLineFormMatrix) {
      expect(providerUatScopeAcceptsSettledNoPromotableCoverage(row.scope), row.scope).toBe(true);
    }
    expect(providerUatScopeAcceptsSettledNoPromotableCoverage("full-matrix-uat")).toBe(true);
  });
});

type AdminOriginGeneratePageResult = Readonly<{
  requestStartedAt: string;
  responseCompletedAt: string;
  performanceElapsedMs: number;
  url: string;
  status: number | null;
  headers: readonly { name: string; value: string }[];
  body: string;
  error: string | null;
}>;

function writeAdminOriginGenerateReceipt(receipt: ReturnType<typeof buildCatalogAdminOriginGenerateReceipt>): void {
  mkdirSync(dirname(catalogAdminOriginGenerateArtifactPath), { recursive: true });
  writeFileSync(catalogAdminOriginGenerateArtifactPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
}

function adminOriginGenerateError(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return "request-timeout";
  if (error instanceof Error && error.name) return `request-failed:${error.name}`;
  return "request-failed:unknown";
}

function buildAdminOriginGenerateFailureReceipt(
  input: Pick<AdminOriginGenerateReceiptInput, "runId" | "expectedSha" | "adminWebUrl" | "scratchParent"> & {
    startedAt: string;
    now: string;
    requestCount: number;
    error: string;
  },
) {
  return buildCatalogAdminOriginGenerateReceipt({
    runId: input.runId,
    expectedSha: input.expectedSha,
    adminWebUrl: input.adminWebUrl,
    origin: input.adminWebUrl,
    scratchParent: input.scratchParent,
    hostClockBeforeEvaluate: input.startedAt,
    requestStartedAt: input.now,
    responseCompletedAt: input.now,
    hostClockAfterEvaluate: input.now,
    performanceElapsedMs: 0,
    url: `${input.adminWebUrl}${catalogAdminOriginGeneratePath}`,
    status: null,
    headers: [],
    body: "",
    error: input.requestCount === 0 ? `not-sent:${input.error}` : input.error,
  });
}

async function runAdminOriginGenerateProbe(page: Page, testInfo: { retry: number }): Promise<void> {
  const startedAt = new Date().toISOString();
  const adminWebUrl = process.env.ADMIN_WEB_URL ?? "";
  const expectedSha = (process.env.EXPECTED_SHA?.trim() || process.env.GITHUB_SHA?.trim() || "").toLowerCase();
  const runId = process.env.GITHUB_RUN_ID?.trim() || "local-admin-origin-generate";
  const scratchParent = adminOriginGenerateScratchParent;
  const requestBody = catalogAdminOriginGenerateRequestBody(scratchParent);
  const requests: { method: string; body: string | null }[] = [];
  const failureReceipt = (error: string) =>
    buildAdminOriginGenerateFailureReceipt({
      runId,
      expectedSha,
      adminWebUrl,
      scratchParent,
      startedAt,
      now: new Date().toISOString(),
      requestCount: requests.length,
      error,
    });

  const refuse = (reason: string): never => {
    writeAdminOriginGenerateReceipt(failureReceipt(reason));
    throw new Error(`Admin-origin generate probe refused: ${reason}.`);
  };

  if (testInfo.retry > 0) throw new Error("Admin-origin generate probe refuses automatic retries.");
  if (existsSync(catalogAdminOriginGenerateArtifactPath))
    throw new Error("Admin-origin generate probe receipt already exists; no request sent.");
  const guard = catalogAdminOriginGenerateGuard({
    retry: testInfo.retry,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
    adminWebUrl,
    expectedSha,
    scratchParent,
    admitted: process.env.CATALOG_STAGING_PROVIDER_UAT === "true",
    credentials: { email: catalogAdminEmail, password: catalogAdminPassword },
  });
  if (guard) refuse(guard);

  const providerViolations: string[] = [];
  let phase: "sign-in" | "generate" = "sign-in";
  let unsafeReceipt = false;
  const fence = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const allowed = catalogAdminOriginGenerateRequestAllowed({
      url: request.url(),
      method,
      body: request.postData(),
      phase,
      requestCount: requests.length,
      scratchParent,
    });
    if (!allowed) {
      providerViolations.push("request-fence-refused");
      await route.abort("blockedbyclient");
      return;
    }
    if (url.pathname === catalogAdminOriginGeneratePath) requests.push({ method, body: request.postData() });
    await route.continue();
  };
  try {
    await page.context().route("**/*", fence);
    await page.context().routeWebSocket("**/*", (socket) => socket.close());
    await signInThroughVisibleForm(
      page,
      (url) => {
        const current = new URL(url);
        if (current.origin !== adminWebUrl) throw new Error("admin-origin-generate-origin-drift");
      },
      undefined,
      adminWebUrl,
    );
    const current = new URL(page.url());
    expect(current.origin).toBe(adminWebUrl);
    expect(current.pathname).toBe(catalogAdminOriginGeneratePagePath);
    if (providerViolations.length) throw new Error("admin-origin-generate-sign-in-fence-refused");
    phase = "generate";

    const hostClockBeforeEvaluate = new Date().toISOString();
    const result: AdminOriginGeneratePageResult = await page.evaluate(
      async ({ expectedOrigin, pagePath, path, body }): Promise<AdminOriginGeneratePageResult> => {
        if (location.origin !== expectedOrigin || location.pathname !== pagePath)
          throw new Error("admin-origin-generate-page-guard");
        const requestStartedAt = new Date().toISOString();
        const started = performance.now();
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 120_000);
        let status: number | null = null;
        let responseUrl = `${expectedOrigin}${path}`;
        let headers: { name: string; value: string }[] = [];
        try {
          const response = await fetch(path, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body,
            redirect: "error",
            cache: "no-store",
            signal: controller.signal,
          });
          status = response.status;
          responseUrl = response.url || responseUrl;
          headers = [...response.headers.entries()]
            .filter(([name]) => !/(authorization|cookie|set-cookie|token|secret|password|api[-_]key)/i.test(name))
            .map(([name, value]) => ({ name: name.toLowerCase(), value }))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          const responseBody = await response.text();
          return {
            requestStartedAt,
            responseCompletedAt: new Date().toISOString(),
            performanceElapsedMs: performance.now() - started,
            url: responseUrl,
            status,
            headers,
            body: responseBody,
            error: response.ok ? null : `http-${response.status}`,
          };
        } catch (error) {
          return {
            requestStartedAt,
            responseCompletedAt: new Date().toISOString(),
            performanceElapsedMs: performance.now() - started,
            url: responseUrl,
            status,
            headers,
            body: "",
            error: error instanceof DOMException && error.name === "AbortError" ? "request-timeout" : "request-failed",
          };
        } finally {
          window.clearTimeout(timeout);
        }
      },
      {
        expectedOrigin: adminWebUrl,
        pagePath: catalogAdminOriginGeneratePagePath,
        path: catalogAdminOriginGeneratePath,
        body: requestBody,
      },
    );
    const hostClockAfterEvaluate = new Date().toISOString();
    const receipt = buildCatalogAdminOriginGenerateReceipt({
      runId,
      expectedSha,
      adminWebUrl,
      origin: current.origin,
      scratchParent,
      hostClockBeforeEvaluate,
      requestStartedAt: result.requestStartedAt,
      responseCompletedAt: result.responseCompletedAt,
      hostClockAfterEvaluate,
      performanceElapsedMs: result.performanceElapsedMs,
      url: result.url,
      status: result.status,
      headers: result.headers,
      body: result.body,
      error: result.error,
    });
    const forbiddenValues = [
      catalogAdminEmail,
      catalogAdminPassword,
      ...(await page.context().cookies()).map((cookie) => cookie.value),
    ].filter(Boolean);
    const serialized = JSON.stringify(receipt);
    if (
      forbiddenValues.some(
        (marker) => serialized.includes(marker) || serialized.includes(JSON.stringify(marker).slice(1, -1)),
      )
    ) {
      unsafeReceipt = true;
      throw new Error("admin-origin-generate-receipt-unsafe; upload refused");
    }
    writeAdminOriginGenerateReceipt(receipt);
    execFileSync(
      process.execPath,
      [
        "scripts/catalog-admin-origin-generate-receipt.mjs",
        "validate",
        "--file",
        catalogAdminOriginGenerateArtifactPath,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    console.log("[catalog-admin-origin-generate] database-only creditedProviderSpend=0");
    expect(providerViolations).toEqual([]);
    expect(requests).toEqual([{ method: "POST", body: requestBody }]);
    if (result.error) throw new Error(`Admin-origin generate request failed: ${result.error}.`);
    expect(receipt.jsonParse).toBe("success");
    expect(receipt.observationCount).not.toBeNull();
    expect(receipt.candidateCount).not.toBeNull();
  } catch (error) {
    if (!unsafeReceipt && !existsSync(catalogAdminOriginGenerateArtifactPath)) {
      writeAdminOriginGenerateReceipt(failureReceipt(adminOriginGenerateError(error)));
    }
    throw error;
  } finally {
    await page.context().unroute("**/*", fence);
  }
}

test.describe("catalog staging provider sync UAT", () => {
  test("admin-origin generate guards refuse every reserved parent before navigation", () => {
    const input: AdminOriginGenerateGuardInput = {
      retry: 0,
      runAttempt: "1",
      adminWebUrl: "https://admin.staging.chasesets.com",
      expectedSha: "a".repeat(40),
      scratchParent: "job_01M5N5MCJ3JET0GSZ32EJ63BA1",
      admitted: true,
      credentials: { email: "synthetic-admin@example.invalid", password: "synthetic-password-marker" },
    };
    expect(catalogAdminOriginGenerateGuard(input)).toBeNull();
    for (const scratchParent of [
      ...catalogAdminOriginGenerateReservedParents,
      "",
      `${input.scratchParent} `,
      "job_lowercase00000000000000000",
    ])
      expect(catalogAdminOriginGenerateGuard({ ...input, scratchParent })).toBe("scratch-parent-invalid-or-reserved");
    for (const change of [
      { retry: 1 },
      { runAttempt: "2" },
      { runAttempt: "" },
      { admitted: false },
      { expectedSha: "main" },
      { adminWebUrl: `${input.adminWebUrl}/` },
      { credentials: { email: "", password: "" } },
    ])
      expect(catalogAdminOriginGenerateGuard({ ...input, ...change })).not.toBeNull();
  });

  test("admin-origin generate transport admits one exact request and blocks provider and unrelated mutations", () => {
    const scratchParent = "job_01M5N5MCJ3JET0GSZ32EJ63BA1";
    const input: AdminOriginGenerateRequest = {
      url: `https://admin.staging.chasesets.com${catalogAdminOriginGeneratePath}`,
      method: "POST",
      body: catalogAdminOriginGenerateRequestBody(scratchParent),
      phase: "generate",
      requestCount: 0,
      scratchParent,
    };
    expect(catalogAdminOriginGenerateRequestAllowed(input)).toBe(true);
    for (const change of [
      { requestCount: 1 },
      { method: "GET" },
      { body: '{"scope":{}}' },
      { url: `${input.url}?scope=all` },
      { url: "https://tcgplayer.com" },
      { url: "https://admin.staging.chasesets.com/api/catalog/providers/tcgplayer" },
      { url: "https://admin.staging.chasesets.com/api/catalog/scope-sync-batches" },
    ])
      expect(catalogAdminOriginGenerateRequestAllowed({ ...input, ...change })).toBe(false);
    expect(catalogAdminOriginGenerateRequestAllowed({ ...input, phase: "sign-in" })).toBe(false);
  });

  test("admin-origin generate producer retains exact UTF-8 responses and failure receipts", ({}, testInfo) => {
    const scratchParent = "job_01M5N5MCJ3JET0GSZ32EJ63BA1";
    for (const [index, response] of [
      { status: 202, body: '{"observationCount":4,"candidateCount":2,"label":"\u00e9\ud83c\udfb4"}', error: null },
      { status: 502, body: "gateway failure", error: "http-502" },
      { status: null, body: "", error: "request-timeout" },
    ].entries()) {
      const receipt = buildCatalogAdminOriginGenerateReceipt({
        runId: "synthetic-generate-run",
        expectedSha: "a".repeat(40),
        adminWebUrl: "https://admin.staging.chasesets.com",
        origin: "https://admin.staging.chasesets.com",
        scratchParent,
        hostClockBeforeEvaluate: "2026-10-29T18:00:00.000Z",
        requestStartedAt: "2026-10-29T18:00:00.001Z",
        responseCompletedAt: "2026-10-29T18:00:00.010Z",
        hostClockAfterEvaluate: "2026-10-29T18:00:00.011Z",
        performanceElapsedMs: 9,
        url: `https://admin.staging.chasesets.com${catalogAdminOriginGeneratePath}`,
        headers: [{ name: "vary", value: "Cookie" }],
        ...response,
      });
      expect(receipt.body).toBe(response.body);
      expect(receipt.bodyBytes).toBe(Buffer.byteLength(response.body, "utf8"));
      expect(receipt.creditedProviderSpend).toBe(0);
      expect(receipt.headers).toEqual([{ name: "vary", value: "[redacted]" }]);
      const file = testInfo.outputPath(`synthetic-generate-receipt-${index}.json`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(receipt), "utf8");
      const output = execFileSync(
        process.execPath,
        ["scripts/catalog-admin-origin-generate-receipt.mjs", "validate", "--file", file],
        {
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...process.env,
            EXPECTED_SHA: receipt.expectedSha,
            GITHUB_RUN_ID: receipt.runId,
            GITHUB_RUN_ATTEMPT: "1",
            ADMIN_WEB_URL: receipt.adminWebUrl,
            CATALOG_STAGING_PROVIDER_UAT_SCOPE: receipt.journeyScope,
            CATALOG_ADMIN_ORIGIN_GENERATE_SCRATCH_PARENT: scratchParent,
          },
        },
      );
      expect(JSON.parse(output).ok).toBe(true);
    }
    const failureInput = {
      runId: "synthetic-generate-run",
      expectedSha: "a".repeat(40),
      adminWebUrl: "https://admin.staging.chasesets.com",
      scratchParent,
      startedAt: "2026-10-29T18:00:00.000Z",
      now: "2026-10-29T18:00:45.000Z",
      requestCount: 0,
      error: "request-failed:TimeoutError",
    };
    const unsent = buildAdminOriginGenerateFailureReceipt(failureInput);
    expect(unsent.requestStartedAt).toBe(failureInput.now);
    expect(unsent.responseCompletedAt).toBe(failureInput.now);
    expect(unsent.hostClockBeforeEvaluate).toBe(failureInput.startedAt);
    expect(unsent.hostClockAfterEvaluate).toBe(failureInput.now);
    expect(unsent.clientTiming.performanceElapsedMs).toBe(0);
    expect(unsent.status).toBeNull();
    expect(unsent.error).toBe("not-sent:request-failed:TimeoutError");
    expect(buildAdminOriginGenerateFailureReceipt({ ...failureInput, requestCount: 1 }).error).toBe(
      "request-failed:TimeoutError",
    );
    const file = testInfo.outputPath("synthetic-unsent-receipt.json");
    mkdirSync(dirname(file), { recursive: true });
    const validate = (receipt: typeof unsent) => {
      writeFileSync(file, JSON.stringify(receipt), "utf8");
      return execFileSync(
        process.execPath,
        ["scripts/catalog-admin-origin-generate-receipt.mjs", "validate", "--file", file],
        {
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...process.env,
            EXPECTED_SHA: unsent.expectedSha,
            GITHUB_RUN_ID: unsent.runId,
            GITHUB_RUN_ATTEMPT: "1",
            ADMIN_WEB_URL: unsent.adminWebUrl,
            CATALOG_STAGING_PROVIDER_UAT_SCOPE: unsent.journeyScope,
            CATALOG_ADMIN_ORIGIN_GENERATE_SCRATCH_PARENT: scratchParent,
          },
        },
      );
    };
    expect(JSON.parse(validate(unsent)).ok).toBe(true);
    expect(() => validate({ ...unsent, requestStartedAt: failureInput.startedAt })).toThrow();
  });

  test("admin-origin generate receipt and workflow reject unsafe evidence", async () => {
    expect(
      execFileSync(process.execPath, ["scripts/catalog-admin-origin-generate-receipt.mjs", "test"], {
        encoding: "utf8",
        timeout: 30_000,
      }),
    ).toContain("contract tests passed");
  });
  test("admin-origin generate probe contract is admitted and provider-fenced", () => {
    expect(supportedProviderUatJourneyScopes).toContain(catalogAdminOriginGenerateJourneyScope);
    expect(catalogAdminOriginGenerateRequestBody("job_01M5N5MCJ3JET0GSZ32EJ63BA1")).toBe(
      '{"syncRunId":"job_01M5N5MCJ3JET0GSZ32EJ63BA1"}',
    );
    expect(catalogAdminOriginGenerateReservedParents).toContain("ref_seed_set_time_spiral");
    expect(isCatalogAdminOriginGenerateScratchParent("ref_seed_set_time_spiral")).toBe(false);
    expect(catalogAdminOriginGeneratePath).toBe("/api/catalog/source-observations/merge-candidates/generate");
  });

  test("operator syncs provider scopes from the shared importer UI @catalog-staging-provider-uat", async ({
    page,
  }, testInfo) => {
    const startedAt = Date.now();
    test.setTimeout(uatTestTimeoutMs);
    test.skip(!runStagingProviderUat, "Set CATALOG_STAGING_PROVIDER_UAT=true to run the staging provider sync UAT.");
    test.skip(
      previewProbeScopeSkipsMutatingJourney(providerUatJourneyScope),
      "The Scope Sync Batch preview probe runs only in its isolated, non-mutating journey.",
    );
    test.skip(
      !supportedProviderUatJourneyScopes.includes(
        providerUatJourneyScope as (typeof supportedProviderUatJourneyScopes)[number],
      ),
      `Unsupported CATALOG_STAGING_PROVIDER_UAT_SCOPE: ${providerUatJourneyScope}.`,
    );
    if (providerUatJourneyScope === catalogAdminOriginGenerateJourneyScope) {
      await runAdminOriginGenerateProbe(page, testInfo);
      return;
    }
    test.skip(
      !catalogAdminEmail || !catalogAdminPassword,
      "CATALOG_ADMIN_E2E_EMAIL and CATALOG_ADMIN_E2E_PASSWORD are required for staging provider sync UAT.",
    );

    if (providerUatJourneyScope === "staging-representative-catalog") {
      await runRepresentativeCatalog(page, testInfo.timeout - (Date.now() - startedAt), testInfo.retry);
      return;
    }

    if (isWholeGameJourneyScope(providerUatJourneyScope)) {
      if (testInfo.retry > 0) throw new WholeGameRehearsalRefusal("automatic-retry-refused");
      if (providerUatJourneyScope === "full-game-confirm" && process.env.GITHUB_RUN_ATTEMPT !== "1") {
        throw new WholeGameRehearsalRefusal("paid-confirm-rerun-refused");
      }
      await signInWholeGame(page, process.env.ADMIN_WEB_URL ?? "");
      // Live-run boundary receipts (#9957): emitted only here, never from shared sign-in helpers.
      const boundary = `[catalog-staging-provider-uat] journey=${providerUatJourneyScope} run=${process.env.GITHUB_RUN_ID ?? ""} sha=${process.env.GITHUB_SHA ?? ""}`;
      console.log(`${boundary} sign-in-settlement-boundary=success`);
      console.log(`${boundary} catalog-importer-boundary=reached`);
      const receipt = await runWholeGameJourney(
        page,
        providerUatJourneyScope,
        startedAt + testInfo.timeout - wholeGameDeadlineMarginMs,
        writeWholeGameReceipt,
      );
      writeWholeGameReceipt(receipt);
      return;
    }

    await signInThroughVisibleForm(page);
    await openCatalogImporter(page);
    await assertSharedImporterSurface(page);

    // Dispatch by canonical scope, not by per-unit: journeys pulling the SAME
    // real-world scope through different provider units are grouped and run
    // together under one "Scope: <key>" step. Each provider import is executed
    // once. Settled-job reuse belongs to the parent scope.sync fan-out contract;
    // a direct scope.import intentionally starts a new job after completion.
    for (const [scopeKey, journeysInScope] of groupProviderSyncJourneysByCanonicalScope(providerSyncJourneys)) {
      await test.step(`Scope: ${scopeKey}`, async () => {
        for (const journey of journeysInScope) {
          await test.step(journey.name, async () => {
            const selectedScope = await selectProviderScope(page, journey);
            if (journey.preflight) {
              await expectImportPreflight(page, journey.unitKey, selectedScope, journey.preflight);
            }
            const syncAttempt = await syncSelectedProviderUnit(page, journey.unitKey, selectedScope);
            if (journey.requiresTerminalSync) {
              await expectImportJobSettledForSelectedUnit(
                page,
                journey.unitKey,
                selectedScope,
                syncAttempt.previousJobRows,
                { allowPartialWithReview: journey.allowPartialWithReview },
              );
            }
          });
        }
      });
    }

    if (providerUatJourneyScope === "lorcana-launch" || providerUatJourneyScope === "all-provider-regression") {
      await test.step("Lorcana Catalog Items downstream projection through shared UI", async () => {
        await expectLorcanaCatalogItemsDownstreamProjection(page);
      });
    }
  });
});

type RepresentativeMember = (typeof representativeMembers)[number];

function selectedRepresentativeIdentity(member: RepresentativeMember, selected: SelectedProviderScope): string {
  const language = selected.fields.find((field) => field.name === "languageCode")?.value;
  const chosen = selected.choices?.at(-1);
  const required = member.journey.scope.at(-1)?.choice;
  const permitted = [...(required?.labels ?? []), ...(required?.values ?? [])];
  if (
    selected.providerKey !== member.providerKey ||
    language !== member.language ||
    !chosen ||
    ![...chosen.values, chosen.selectedOptionLabel ?? ""].some((value) =>
      permitted.some(
        (candidate) => normalizeWhitespace(candidate).toLowerCase() === normalizeWhitespace(value).toLowerCase(),
      ),
    )
  )
    throw new EvidenceUnknown("selected-member-identity-mismatch");
  const field = selected.fields.find((candidate) => candidate.name === chosen.fieldName);
  if (field?.value !== chosen.selectedValue) throw new EvidenceUnknown("selected-coordinate-not-committed");
  return [member.unitKey, language, member.target].join("|");
}

async function readCatalogJson<T>(page: Page, path: string, budget: RepresentativeBudget): Promise<T> {
  if (!path.startsWith("/api/catalog/") || path.includes("..")) throw new EvidenceUnknown("unsafe-catalog-read");
  const response = await budget.run((timeout) => page.request.get(path, { timeout, maxRedirects: 0 }));
  if (!response.ok()) throw new EvidenceUnknown("catalog-read-failed");
  return budget.run(() => response.json()) as Promise<T>;
}

async function selectedMemberObservations(
  page: Page,
  member: RepresentativeMember,
  selected: SelectedProviderScope,
  budget: RepresentativeBudget,
): Promise<readonly SourceObservationListItem[]> {
  const version = activeMemberProfile(member);
  const fields = new Map(selected.fields.map((field) => [field.name, field.value]));
  const query = new URLSearchParams({ provider: member.providerKey, language: member.language, limit: "50" });
  if (!fields.get("productId")) {
    const set = fields.get("expansionId") || fields.get("expansionName");
    if (set) query.set("setId", set);
  }
  const observations = new Map<string, SourceObservationListItem>();
  let total: number | null = null;
  for (let offset = 0; offset < 10_000; offset += 50) {
    query.set("offset", String(offset));
    const result = await readCatalogJson<{ items: SourceObservationListItem[]; total: number; count: number }>(
      page,
      `/api/catalog/source-observations?${query}`,
      budget,
    );
    if (
      !Number.isSafeInteger(result.total) ||
      result.total < 0 ||
      (total !== null && total !== result.total) ||
      result.count !== result.items.length ||
      result.items.length !== Math.min(50, Math.max(0, result.total - offset))
    )
      throw new EvidenceUnknown("incomplete-observation-census");
    total = result.total;
    for (const observation of result.items) {
      if (observations.has(observation.observation_id)) throw new EvidenceUnknown("duplicate-observation-page");
      observations.set(observation.observation_id, observation);
    }
    if (observations.size === total) {
      return [...observations.values()].filter(
        (observation) =>
          observation.provider_key === member.providerKey &&
          observation.language_code === member.language &&
          observation.source_profile_key === version.profileKey &&
          observation.source_profile_version === version.profileVersion &&
          (!fields.get("productId") || observation.normalized.ygojsonId === fields.get("productId")),
      );
    }
  }
  throw new EvidenceUnknown("observation-census-cap");
}

function assertMemberObservation(
  member: RepresentativeMember,
  observation: SourceObservationListItem,
  selected: SelectedProviderScope,
  references: ReadonlyMap<string, { setId: string; referenceRecordId: string }>,
): void {
  const version = activeMemberProfile(member);
  if (
    !version.executableMappingContract?.sourceObservation ||
    observation.source_mapping_fingerprint !==
      catalogProviderSourceMappingFingerprint(
        version.executableMappingContract as CatalogProviderSourceObservationMappingContract,
      )
  )
    throw new EvidenceUnknown("observation-mapper-drift");
  if (
    observation.provider_key !== member.providerKey ||
    observation.language_code !== member.language ||
    observation.source_profile_key !== version.profileKey ||
    observation.source_profile_version !== version.profileVersion ||
    observation.normalized.kind !== version.executableMappingContract?.normalizedObservation.outputKind
  )
    throw new EvidenceUnknown("wrong-observation-identity");
  const productId = selected.fields.find((field) => field.name === "productId")?.value;
  if (member.journey.requiredSetName) {
    const reference = references.get(member.target);
    const normalized = observation.normalized;
    if (
      !productId ||
      !reference ||
      productId === reference.setId ||
      normalized.ygojsonId !== productId ||
      normalized.kind !== "yugioh-sealed-product" ||
      normalized.boxOfSetEvidence?.length !== 1 ||
      normalized.boxOfSetEvidence[0] !== reference.setId
    )
      throw new EvidenceUnknown("unresolved-boxed-set-relation");
  } else {
    const names = [observation.normalized.expansionName, observation.normalized.setName].filter(Boolean);
    const selectedValues = member.journey.scope.at(-1)?.choice;
    if (
      !names.some((name) => name === member.target) &&
      !selectedValues?.values?.some((value) =>
        [observation.normalized.expansionId, observation.normalized.setId, observation.normalized.setCode].some(
          (identity) => typeof identity === "string" && identity.toLowerCase() === value.toLowerCase(),
        ),
      )
    )
      throw new EvidenceUnknown("wrong-observation-target");
  }
}

async function assertNoCompetingCatalogJobs(
  page: Page,
  budget: RepresentativeBudget,
  ownJobId: string | null = null,
): Promise<void> {
  for (const route of ["bulk-jobs/active", "integration-jobs/active"]) {
    const jobs = await readCatalogJson<{ items: { jobId: string }[]; total: number; count: number }>(
      page,
      `/api/catalog/source-observations/${route}`,
      budget,
    );
    if (
      jobs.count !== jobs.items.length ||
      jobs.total !== jobs.items.length ||
      jobs.items.some((job) => job.jobId !== ownJobId)
    )
      throw new EvidenceUnknown("competing-catalog-mutation");
  }
}

async function representativeCommandForm(
  page: Page,
  observationId: string,
  mode: "promote" | "reapply",
  budget: RepresentativeBudget,
  phase?: "preview" | "execute",
): Promise<Locator> {
  const forms = page.locator(
    `form[data-catalog-primary-workbench-command="observation.${mode}"]:not([data-catalog-source-scope-unit])`,
  );
  for (let i = 0, count = await budget.run(() => forms.count()); i < count; i++) {
    const form = forms.nth(i);
    const ids = await budget.run(() => selectedObservationIdsFromForm(form));
    if (ids.length !== 1 || ids[0] !== observationId) continue;
    if (phase && (await budget.run(() => hiddenInputValue(form, "promotionPhase"))) !== phase) continue;
    const button = form.getByRole("button").first();
    if ((await budget.run(() => button.isVisible())) && (await budget.run(() => button.isEnabled()))) return form;
  }
  throw new EvidenceUnknown("missing-exact-observation-command");
}

async function waitRepresentativeCommand(
  page: Page,
  jobId: string,
  observationId: string,
  budget: RepresentativeBudget,
) {
  for (;;) {
    const job = await readCatalogJson<SourceObservationBulkJob>(
      page,
      `/api/catalog/source-observations/bulk-jobs/${encodeURIComponent(jobId)}`,
      budget,
    );
    if (job.jobId !== jobId || job.observationIds.length !== 1 || job.observationIds[0] !== observationId)
      throw new EvidenceUnknown("wrong-command-observation");
    if (job.status === "failed") throw new EvidenceUnknown("command-failed");
    if (job.status === "completed") {
      if (
        !job.completedAt ||
        !job.result ||
        job.result.requested !== 1 ||
        job.result.failed !== 0 ||
        job.result.outcomes.length !== 1
      )
        throw new EvidenceUnknown("incomplete-command-result");
      const outcome = job.result.outcomes[0]!;
      if (outcome.observationId !== observationId || !["promoted", "reapplied"].includes(outcome.status))
        throw new EvidenceUnknown("zero-command-outcome");
      return { job, outcome };
    }
    await budget.run((remaining) => page.waitForTimeout(Math.min(1_000, remaining)));
  }
}

async function runRepresentativeCatalog(page: Page, remainingMs: number, retry: number): Promise<void> {
  const budget = new RepresentativeBudget(remainingMs);
  const references = new Map<string, { setId: string; referenceRecordId: string }>();
  let initialized = false;
  try {
    await budget.run(() => signInThroughVisibleForm(page));
    await budget.run(() => openCatalogImporter(page));
    await budget.run(() => assertSharedImporterSurface(page));
    initialized = true;
  } catch {
    /* The receipt records initialization failure for every unreached member. */
  }
  const selectedIds: string[] = [];
  const executedIds: string[] = [];
  const receipt = await runRepresentativeMembers(
    representativeMembers,
    budget,
    async (member, progress) => {
      if (!initialized) throw new EvidenceUnknown("initialization-unavailable");
      const partition = await executableMemberPartition(member);
      await budget.run(() => openCatalogImporter(page));
      const selected = await budget.run(() => selectProviderScope(page, member.journey));
      const selectedId = selectedRepresentativeIdentity(member, selected);
      selectedIds.push(selectedId);
      progress.current = {
        ...progress.current,
        selected: true,
        selectedProductId: selected.fields.find((field) => field.name === "productId")?.value ?? null,
      };
      if (member.journey.preflight)
        await budget.run(() => expectImportPreflight(page, member.unitKey, selected, member.journey.preflight!));
      const sync = await budget.run(() => syncSelectedProviderUnit(page, member.unitKey, selected));
      executedIds.push(selectedId);
      progress.current = { ...progress.current, executed: true, importJobId: currentSearchParam(page, "jobId") };
      await budget.run(() =>
        expectImportJobSettledForSelectedUnit(page, member.unitKey, selected, sync.previousJobRows, {
          allowPartialWithReview: member.journey.allowPartialWithReview,
        }),
      );
      const observations = await selectedMemberObservations(page, member, selected, budget);
      const observation = observations.find((candidate) =>
        ["observed", "changed", "promoted"].includes(candidate.status),
      );
      if (!observation) throw new EvidenceUnknown("required-target-unavailable");
      assertMemberObservation(member, observation, selected, references);
      progress.current = { ...progress.current, observationId: observation.observation_id };
      const needsSetReference = member.unitKey === "ygojson:yugioh:set:reference-data";
      if (partition.partition === "reference-only" && !needsSetReference)
        return {
          ...progress.current,
          state: "reference-imported",
          referenceRecordId: observation.promoted_reference_record_id,
        };
      if (needsSetReference && observation.promoted_reference_record_id) {
        if (typeof observation.normalized.ygojsonId !== "string") throw new EvidenceUnknown("missing-set-identity");
        references.set(member.target, {
          setId: observation.normalized.ygojsonId,
          referenceRecordId: observation.promoted_reference_record_id,
        });
        return {
          ...progress.current,
          state: "reference-imported",
          referenceRecordId: observation.promoted_reference_record_id,
        };
      }
      if (partition.partition === "catalog-item") {
        const reference = member.journey.requiredSetName
          ? references.get(member.target)?.referenceRecordId
          : "synthetic-partition-reference";
        const plan = await memberPromotionPlan(member, observation.normalized, reference ? [reference] : []);
        if (plan.status !== "planned" || !plan.plan.commands.length)
          throw new EvidenceUnknown("promotion-plan-refused");
      }
      const mode = observation.status === "promoted" ? "reapply" : "promote";
      const reviewUrl = new URL(page.url());
      reviewUrl.searchParams.set("selectedObservationIds", observation.observation_id);
      reviewUrl.searchParams.delete("jobId");
      reviewUrl.searchParams.delete("promotionPreviewId");
      await budget.run((timeout) => page.goto(reviewUrl.toString(), { waitUntil: "domcontentloaded", timeout }));
      await budget.run(() => expandWorkflowStage(page, "review-changes"));
      if (mode === "promote") {
        const preview = await representativeCommandForm(page, observation.observation_id, mode, budget, "preview");
        await budget.run((timeout) => preview.getByRole("button").first().click({ timeout }));
        progress.current = {
          ...progress.current,
          previewId: previewIdentityDigest(await budget.run(() => expectPromotionPreviewReady(page))),
        };
      }
      const executeHref = page.url();
      const before = needsSetReference ? [] : await readCatalogBaseline(page, member, budget);
      if (!needsSetReference) progress.current = { ...progress.current, before: catalogReadDigest(before) };
      await budget.run((timeout) => page.goto(executeHref, { waitUntil: "domcontentloaded", timeout }));
      await assertNoCompetingCatalogJobs(page, budget);
      await budget.run(() => expandWorkflowStage(page, mode === "promote" ? "create-items" : "review-changes"));
      if (mode === "promote") {
        const confirmation = page.getByRole("checkbox", { name: /^I confirm this will promote/i });
        await budget.run((timeout) => confirmation.check({ timeout }));
      }
      const command = await representativeCommandForm(
        page,
        observation.observation_id,
        mode,
        budget,
        mode === "promote" ? "execute" : undefined,
      );
      const watermark = new Date().toISOString();
      progress.current = { ...progress.current, watermark };
      await budget.run((timeout) => command.getByRole("button").first().click({ timeout }));
      const jobId = await budget.run((remaining) =>
        waitForSearchParam(page, "jobId", Math.min(syncTimeoutMs, remaining)),
      );
      progress.current = { ...progress.current, commandJobId: jobId };
      const result = await waitRepresentativeCommand(page, jobId, observation.observation_id, budget);
      const updatedObservation = await readCatalogJson<SourceObservationListItem>(
        page,
        `/api/catalog/source-observations/${encodeURIComponent(observation.observation_id)}`,
        budget,
      );
      assertMemberObservation(member, updatedObservation, selected, references);
      if (needsSetReference) {
        const referenceRecordId = result.outcome.referenceRecordId;
        if (!referenceRecordId || referenceRecordId !== updatedObservation.promoted_reference_record_id)
          throw new EvidenceUnknown("missing-set-reference-outcome");
        if (typeof observation.normalized.ygojsonId !== "string") throw new EvidenceUnknown("missing-set-identity");
        references.set(member.target, { setId: observation.normalized.ygojsonId, referenceRecordId });
        return { ...progress.current, state: "reference-imported", referenceRecordId };
      }
      await assertNoCompetingCatalogJobs(page, budget, jobId);
      const after = await readCatalogBaseline(page, member, budget);
      progress.current = { ...progress.current, after: catalogReadDigest(after), absoluteCount: after.length };
      if (updatedObservation.promoted_catalog_item_id !== result.outcome.catalogItemId)
        throw new EvidenceUnknown("wrong-promoted-item");
      const item = await readCatalogJson<CatalogItemReadback>(
        page,
        `/api/catalog/items/${encodeURIComponent(result.outcome.catalogItemId ?? "")}`,
        budget,
      );
      const sourceKey = sourceObservationLinkExternalKey(member.language, updatedObservation.external_key);
      if (
        item.catalog_item_id !== result.outcome.catalogItemId ||
        item.language_code !== member.language ||
        item.updated_at !== after.find((row) => row.id === item.catalog_item_id)?.updatedAt ||
        ![...item.external_catalog_item_references, ...item.external_product_references].some(
          (reference) => reference.providerKey === member.providerKey && reference.externalKey === sourceKey,
        )
      )
        throw new EvidenceUnknown("unmatched-item-command-provenance");
      if (
        member.journey.requiredSetName &&
        !item.field_values.some(
          (field) => field.reference?.referenceId === references.get(member.target)?.referenceRecordId,
        )
      )
        throw new EvidenceUnknown("wrong-boxed-set-reference");
      const state = evaluateCausalReadback(
        {
          before,
          after,
          watermark,
          completedAt: result.job.completedAt!,
          observationId: observation.observation_id,
          outcomeObservationId: result.outcome.observationId,
          catalogItemId: result.outcome.catalogItemId,
          promotedAt: updatedObservation.promoted_at,
          commandState: result.job.status,
          successful: true,
          exactTarget: true,
          competingMutation: false,
        },
        (comparison) => {
          progress.current = { ...progress.current, comparison };
        },
      );
      return {
        ...progress.current,
        state,
        catalogItemId: result.outcome.catalogItemId,
        updatedAt: after.find((item) => item.id === result.outcome.catalogItemId)!.updatedAt,
        absoluteCount: after.length,
        causalCount: 1,
      };
    },
    {
      runId: process.env.GITHUB_RUN_ID ?? "",
      attempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
      retry,
      sha: process.env.GITHUB_SHA ?? "",
    },
  );
  let closeFailed = false;
  if (Date.now() >= budget.deadline) {
    try {
      await budget.finish(() => page.close({ runBeforeUnload: false }));
    } catch {
      closeFailed = true;
    }
  }
  validateRepresentativeReceipt(receipt, representativeMembers);
  console.log(`[representative-catalog-receipt] ${JSON.stringify(receipt)}`);
  if (closeFailed) throw new EvidenceUnknown("browser-close-deadline");
  assertExactMembers(representativeMembers, selectedIds, executedIds);
  expect(receipt.members.every((member) => !["failed", "unreached"].includes(member.state))).toBe(true);
}

type SignInCredentials = Readonly<{ email: string; password: string }>;

async function signInThroughVisibleForm(
  page: Page,
  assertOrigin?: (url: string) => void,
  credentials: SignInCredentials = { email: catalogAdminEmail, password: catalogAdminPassword },
  fixtureOrigin = "",
): Promise<void> {
  const fillCredential = async (input: Locator, value: string) => {
    if (!fixtureOrigin) return input.fill(value);
    // Even trace-off HTML reports retain fill() values in API step titles.
    // The native loopback form needs input events, not a credential-bearing step title.
    await input.evaluate((element, value) => {
      if (!(element instanceof HTMLInputElement)) throw new Error("Expected a fixture credential input.");
      element.value = value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  };
  await page.goto(`${fixtureOrigin}/access/sign-in?returnTo=%2Fcatalog%2Fintegrations`, {
    waitUntil: "domcontentloaded",
    timeout: pageReadyTimeoutMs,
  });

  const importer = importerHeading(page);
  const passwordInput = page.locator('input[name="password"], input[type="password"]').first();
  const passwordChoice = page.getByRole("radio", { name: /^Password$/ }).first();
  const emailInput = page.getByRole("textbox", { name: /email|phone/i });
  // One combined wait per pass; separate timed waits would each spend their
  // full timeout on every control the current step does not render. Hidden
  // controls stay in the DOM between steps, so only visible ones count.
  const signInStep = importer.or(passwordInput).or(passwordChoice).or(emailInput).filter({ visible: true }).first();

  const deadline = Date.now() + pageReadyTimeoutMs;
  while (Date.now() < deadline) {
    assertOrigin?.(page.url());
    await signInStep
      .waitFor({ state: "visible", timeout: Math.max(1, Math.min(3_000, deadline - Date.now())) })
      .catch(() => undefined);
    assertOrigin?.(page.url());
    if (await importer.isVisible().catch(() => false)) {
      return;
    }

    if (await passwordInput.isVisible().catch(() => false)) {
      assertOrigin?.(page.url());
      await fillCredential(passwordInput, credentials.password);
      assertOrigin?.(page.url());
      await submitSignInUntilSettled(
        page,
        () => page.getByRole("button", { name: /^sign in$/i }).click(),
        deadline,
        assertOrigin,
      );
      assertOrigin?.(page.url());
      await openCatalogImporter(page, assertOrigin);
      return;
    }

    if (
      (await passwordChoice.isVisible().catch(() => false)) &&
      !(await passwordChoice.isChecked().catch(() => false))
    ) {
      await passwordChoice.click();
      continue;
    }

    if (await emailInput.isVisible().catch(() => false)) {
      assertOrigin?.(page.url());
      await fillCredential(emailInput, credentials.email);
      assertOrigin?.(page.url());
      await page.getByRole("button", { name: /^continue$/i }).click();
    }

    await page.waitForTimeout(1_000);
  }

  throw new Error("The staging admin sign-in form did not reach the password step or importer before the timeout.");
}

const signInSettlementPollMs = 250;

// Leaving the sign-in page before its submission settles cancels the client
// action that carries the session cookie (#9957), so nothing may navigate
// until the submission's own response or the shipped failure title is seen.
async function submitSignInUntilSettled(
  page: Page,
  submit: () => Promise<void>,
  deadline: number,
  assertOrigin?: (url: string) => void,
): Promise<void> {
  const settled: Response[] = [];
  const observe = (response: Response) => {
    void isSignInSettlement(page, response).then(
      (settlement) => {
        if (settlement) settled.push(response);
      },
      () => undefined,
    );
  };
  // ValidationSummary title, key auth.features.signIn.ui.signInPage.sign.in.failed.
  const failure = page.getByRole("alert").getByRole("heading", { name: "Sign-in failed", exact: true }).first();
  page.on("response", observe);
  try {
    await submit();
    while (Date.now() < deadline) {
      assertOrigin?.(page.url());
      if (settled.length > 0) return;
      const failed = await failure
        .waitFor({ state: "visible", timeout: Math.max(1, Math.min(signInSettlementPollMs, deadline - Date.now())) })
        .then(
          () => true,
          () => false,
        );
      if (failed)
        throw new Error("The staging admin sign-in was rejected (Sign-in failed); the importer was not opened.");
    }
    assertOrigin?.(page.url());
    throw new Error("The staging admin sign-in submission did not settle before the timeout.");
  } finally {
    page.off("response", observe);
  }
}

// Settlement is the submission's own response: a main-frame document reached
// from the form POST, with or without a cookie, or React Router's client action
// redirect on the route's `.data` URL (202, or 204 plus X-Remix-Redirect) that
// sets a cookie. Auth API JSON, such as /api/auth/password-sign-in, is neither.
async function isSignInSettlement(page: Page, response: Response): Promise<boolean> {
  const request = response.request();
  let submission = request;
  for (let hop = request.redirectedFrom(); hop; hop = hop.redirectedFrom()) submission = hop;
  if (submission.method() !== "POST" || request.frame() !== page.mainFrame()) return false;
  const status = response.status();
  if (request.isNavigationRequest()) return status < 300 || status >= 400;
  if (!new URL(request.url()).pathname.endsWith(".data")) return false;
  const redirected = status === 202 || (status === 204 && (await response.headerValue("x-remix-redirect")) !== null);
  return redirected && Boolean(await response.headerValue("set-cookie"));
}

async function openCatalogImporter(page: Page, assertOrigin?: (url: string) => void): Promise<void> {
  const deadline = Date.now() + pageReadyTimeoutMs;
  let nextNavigationAt = Date.now();

  while (Date.now() < deadline) {
    assertOrigin?.(page.url());
    if (await isImporterVisible(page, 2_000)) {
      await expectAdminPageReady(page, 30_000);
      return;
    }

    await recoverImporterFromAdminError(page);

    if (Date.now() >= nextNavigationAt) {
      assertOrigin?.(page.url());
      await page.goto("/catalog/integrations", { waitUntil: "domcontentloaded", timeout: pageReadyTimeoutMs });
      nextNavigationAt = Date.now() + 10_000;
      continue;
    }

    await page.waitForTimeout(1_000);
  }

  await recoverImporterFromAdminError(page);
  assertOrigin?.(page.url());
  if (!(await isImporterVisible(page, 1_000))) {
    await page.goto("/catalog/integrations", { waitUntil: "domcontentloaded", timeout: pageReadyTimeoutMs });
  }
  await expectImporterVisible(page);
  await expectAdminPageReady(page, 30_000);
}

async function assertSharedImporterSurface(page: Page): Promise<void> {
  await expect(page.locator("[data-catalog-import-context-bar='true']")).toHaveCount(1);
  await expect(page.getByRole("button", { name: /Step 0 · Choose import scope/ })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Lorcana.*sync|Magic.*sync|Yu-Gi-Oh.*sync|Pokemon.*sync/i }),
  ).toHaveCount(0);
}

async function selectProviderScope(page: Page, journey: ProviderSyncJourney): Promise<SelectedProviderScope> {
  const contextBar = page.locator("[data-catalog-import-context-bar='true']");
  await expandImportContextBar(contextBar);

  const provider = contextBar.getByRole("combobox", { name: "Provider" });
  await selectOption(provider, { values: [journey.providerKey] }, () => recoverImporterFromAdminError(page));
  await expect(provider).toHaveValue(journey.providerKey, { timeout: pageReadyTimeoutMs });

  const unit = contextBar.getByRole("combobox", { name: "Unit" });
  await selectOption(unit, { values: [journey.unitKey] }, () => recoverImporterFromAdminError(page));
  await expect(unit).toHaveValue(journey.unitKey, { timeout: pageReadyTimeoutMs });

  return selectGuidedScope({ page, contextBar, journey });
}

async function selectGuidedScope({
  page,
  contextBar,
  journey,
}: Readonly<{
  page: Page;
  contextBar: Locator;
  journey: ProviderSyncJourney;
}>): Promise<SelectedProviderScope> {
  const selectedChoices: SelectedGuidedScopeChoice[] = [];

  for (let index = 0; index < journey.scope.length; index += 1) {
    const selection = journey.scope[index];
    if (!selection) {
      continue;
    }

    const sourceScope = page.getByRole("group", { name: "Source scope" });
    await expect(sourceScope).toBeVisible({ timeout: sourceOptionTimeoutMs });
    const scopeSelect = sourceScope.getByRole("combobox", { name: selection.label });
    const fieldName = await guidedScopeFieldName(scopeSelect, selection.label);
    const dependentSelections = journey.scope.slice(index + 1);
    // The source-options boundary is intentionally streamed. Capture its next
    // generation before the parent submit: the URL commits before that boundary
    // replaces the old child-option slice.
    const nextSourceOptionSlice = dependentSelections.length > 0 ? sourceOptionSliceAfterParentCommit(page) : null;

    // Each change performs a client GET revalidation. Do not touch the next
    // control until the current value has committed to the route and every
    // child has either cleared or proven its preserved value is still valid in
    // the revalidated option slice.
    const selectedOption = await selectOption(scopeSelect, selection.choice, () =>
      recoverSourceOptionSelection(page, selection.label),
    );
    await expect(scopeSelect).toHaveValue(selectedOption.value, { timeout: sourceOptionTimeoutMs });
    const expectedRouteFields = [
      ...selectedChoices.map((choice) => ({ fieldName: choice.fieldName, value: choice.selectedValue })),
      { fieldName, value: selectedOption.value },
    ];
    await page.waitForURL(
      (url) =>
        expectedRouteFields.every(
          ({ fieldName: expectedFieldName, value }) => url.searchParams.get(expectedFieldName) === value,
        ),
      { timeout: sourceOptionTimeoutMs },
    );

    const settledSourceScope = page.getByRole("group", { name: "Source scope" });
    for (const selectedChoice of selectedChoices) {
      await expect(settledSourceScope.getByRole("combobox", { name: selectedChoice.label })).toHaveValue(
        selectedChoice.selectedValue,
        { timeout: sourceOptionTimeoutMs },
      );
    }
    await expect(settledSourceScope.getByRole("combobox", { name: selection.label })).toHaveValue(
      selectedOption.value,
      {
        timeout: sourceOptionTimeoutMs,
      },
    );
    // Descendant values are not identities: e.g. TCGdex's `SV` occurs under
    // both English and Japanese. This driver has no parent-qualified option
    // identity to prove that a retained descendant belongs to the new chain,
    // so it fails closed by clearing it and letting the following iterations
    // reselect the requested option from the revalidated slice.
    if (nextSourceOptionSlice) {
      await nextSourceOptionSlice;
    }
    await clearUnverifiedGuidedScopeDescendants(page, settledSourceScope, dependentSelections);

    const childSelection = journey.scope[index + 1];
    if (childSelection) {
      const childSelect = settledSourceScope.getByRole("combobox", { name: childSelection.label });
      await waitForOption(childSelect, childSelection.choice, () =>
        recoverSourceOptionSelection(page, childSelection.label),
      );
    }

    selectedChoices.push({
      label: selection.label,
      fieldName,
      selectedValue: selectedOption.value,
      selectedOptionLabel: selectedOption.label,
      values: selectedScopeChoiceValues(selectedOption),
    });
  }

  await contextBar.getByRole("button", { name: "Select source scope" }).click();
  const settled = await waitForSelectedProviderScope(page, journey, selectedChoices);
  if (!settled.importScope) {
    throw new Error(`Selected source scope command form for ${journey.unitKey} did not expose a full importScope.`);
  }
  const expansionChoice = selectedChoices.find((choice) => choice.fieldName === "expansionId");
  if (expansionChoice) {
    expect(settled.displayLabel).toContain(expansionChoice.selectedOptionLabel);
    const expansionName = new URL(page.url()).searchParams.get("expansionName")?.trim() ?? "";
    if (expansionName) {
      expect(expansionName).toBe(expansionChoice.selectedOptionLabel);
    }
  }
  const expectedImportScope = expectedNativeGuidedImportScope(selectedChoices) ?? settled.importScope;
  // `settled` is an atomic command-form snapshot. Do not read the live
  // locator here: a route revalidation can replace it between observation and
  // assertion.
  expect(settled.importScope).toBe(expectedImportScope);
  return { ...settled, choices: selectedChoices };
}

function expectedNativeGuidedImportScope(selectedChoices: readonly SelectedGuidedScopeChoice[]): string | null {
  const nativeFieldOrder = ["languageCode", "seriesId", "expansionId"];
  if (
    selectedChoices.length !== nativeFieldOrder.length ||
    !selectedChoices.every((choice, index) => choice.fieldName === nativeFieldOrder[index])
  ) {
    return null;
  }
  return selectedChoices.map((choice) => choice.selectedValue).join(":");
}

async function guidedScopeFieldName(scopeSelect: Locator, label: string | RegExp): Promise<string> {
  await expectSelectVisible(scopeSelect);
  const fieldName = await scopeSelect.getAttribute("name");
  if (!fieldName) {
    throw new Error(`Guided source scope field ${String(label)} did not expose its structured route field name.`);
  }
  return fieldName;
}

async function waitForSelectedProviderScope(
  page: Page,
  journey: ProviderSyncJourney,
  selectedChoices: readonly SelectedScopeChoice[],
): Promise<SelectedProviderScope> {
  const commandForms = sourceScopeSyncForms(page, journey.unitKey);
  await expect(commandForms.first()).toBeVisible({ timeout: sourceOptionTimeoutMs });

  const deadline = Date.now() + sourceOptionTimeoutMs;
  let lastScope: SelectedProviderScope | null = null;
  let lastRouteScope: SelectedProviderScope | null = null;
  while (Date.now() < deadline) {
    lastRouteScope = selectedProviderScopeFromCurrentRoute(page, journey.providerKey);
    const count = await commandForms.count();
    for (let index = 0; index < count; index += 1) {
      const commandForm = commandForms.nth(index);
      if (!(await commandForm.isVisible().catch(() => false))) {
        continue;
      }
      const selectedScope = await selectedProviderScopeFromCommandForm(commandForm).catch(() => null);
      if (!selectedScope) {
        continue;
      }
      lastScope = selectedScope;
      if (
        lastRouteScope &&
        selectedProviderScopeHasSettled(selectedScope, lastRouteScope, selectedChoices, journey.unitKey)
      ) {
        return selectedScope;
      }
    }

    await page.waitForTimeout(250);
  }

  throw new Error(
    `Selected source scope command form for ${journey.unitKey} did not settle on the current structured route scope for ${
      journey.name
    }. Route scope: ${lastRouteScope?.displayLabel ?? "none"}. Route import scope: ${
      lastRouteScope?.importScope ?? "none"
    }. Last observed command scope: ${lastScope?.importScope ?? lastScope?.displayLabel ?? "none"}.`,
  );
}

function selectedScopeChoiceValues(selectedOption: SelectedOptionIdentity): readonly string[] {
  // The selected option's value is the only identity the driver can carry
  // forward. Declared labels/values are lookup alternatives, not aliases for a
  // settled scope; specifically, a stale checked option's text is never one.
  return [selectedOption.value];
}

async function clearUnverifiedGuidedScopeDescendants(
  page: Page,
  sourceScope: Locator,
  dependentSelections: readonly ScopeSelection[],
): Promise<void> {
  for (const dependent of dependentSelections) {
    const dependentSelect = sourceScope.getByRole("combobox", { name: dependent.label });
    // A blank value does not make an old option list safe. Submit the explicit
    // clear for every descendant so the next route generation cannot retain a
    // stale slice behind an apparently empty control.
    await dependentSelect.selectOption({ value: "" });
    await expect(dependentSelect).toHaveValue("", { timeout: sourceOptionTimeoutMs });
    await waitForSourceOptionsToSettle(page);
  }
}

async function sourceOptionSliceAfterParentCommit(page: Page): Promise<void> {
  // Each loader revalidation carries a new deferred promise identity. The
  // settled panel publishes its matching request id, which works whether React
  // shows a fallback, hides it during a transition, or updates the same node.
  const panel = page.locator("[data-catalog-source-options-status]").first();
  const previousRequestId = await panel.getAttribute("data-source-options-request-id");
  if (!previousRequestId) {
    throw new Error("Expected the prior source-options request id before committing a parent scope.");
  }

  await expect
    .poll(
      async () =>
        (await panel.getAttribute("data-source-options-request-id")) !== previousRequestId &&
        (await panel.isVisible().catch(() => false)),
      { timeout: sourceOptionTimeoutMs },
    )
    .toBe(true);
}

async function expandImportContextBar(contextBar: Locator): Promise<void> {
  const trigger = contextBar.getByRole("button", { name: /Step 0 · Choose import scope/ });
  await expect(trigger).toBeVisible({ timeout: pageReadyTimeoutMs });
  for (let attempt = 0; attempt < 3 && !(await isImportContextBarExpanded(trigger)); attempt += 1) {
    await trigger.click();
    if (await isImportContextBarExpanded(trigger)) {
      return;
    }
  }
  await expect(trigger).toHaveAttribute("aria-expanded", "true", { timeout: pageReadyTimeoutMs });
}

async function isImportContextBarExpanded(trigger: Locator): Promise<boolean> {
  return expect(trigger)
    .toHaveAttribute("aria-expanded", "true", { timeout: 5_000 })
    .then(
      () => true,
      () => false,
    );
}

async function syncSelectedProviderUnit(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
): Promise<ProviderSyncAttempt> {
  await expandWorkflowStage(page, "run-sync");
  const commandForm = await selectedSourceScopeSyncForm(page, unitKey, selectedScope);
  const previousJobRows = await visibleImportJobRowTexts(page, unitKey, selectedScope);

  const syncButton = commandForm.getByRole("button", { name: /^Sync / });
  const deadline = Date.now() + sourceOptionTimeoutMs;
  while (Date.now() < deadline) {
    if (await syncButton.isEnabled().catch(() => false)) {
      await syncButton.click();
      await expectCommandQueuedOrActiveImport(page, unitKey, selectedScope);
      return { previousJobRows };
    }

    if (await hasActiveImportJobForSelectedUnit(page, unitKey, selectedScope, 1_000)) {
      await expectActiveImportJobForSelectedUnit(page, unitKey, selectedScope);
      return { previousJobRows };
    }

    await page.waitForTimeout(1_000);
  }

  throw new Error(
    `Sync action for ${unitKey} was neither enabled nor represented by a queued/running/completed import job row for the selected or covering scope in the shared UI.`,
  );
}

async function selectCatalogSyncParticipationRow(participationRow: Locator, checkbox: Locator): Promise<void> {
  await checkCheckboxThroughVisibleLabel(participationRow, checkbox);
}

async function checkCheckboxThroughVisibleLabel(container: Locator, checkbox: Locator): Promise<void> {
  const checkboxId = await checkbox.getAttribute("id");
  const visibleToggle = checkboxId
    ? container.locator(`label[for="${cssAttrValue(checkboxId)}"]`).first()
    : container.locator("label").filter({ has: checkbox }).first();
  if (await visibleToggle.isVisible({ timeout: 1_000 }).catch(() => false)) {
    await visibleToggle.click({ timeout: controlActionTimeoutMs });
    return;
  }

  await checkbox.check({ timeout: controlActionTimeoutMs });
}

function sanitizeSupportSafeEvidence(value: string, maxLength = supportSafeDiagnosticMaxLength): string {
  const sanitized = normalizeWhitespace(value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(password|secret|token|authorization|api[-_\s]?key|cookie|session)\s*[:=]\s*\S+/gi, "$1:[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email redacted]");
  return sanitized.length > maxLength ? `${sanitized.slice(0, maxLength)}... [truncated]` : sanitized;
}

async function expectImportPreflight(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  expectation: ImportPreflightExpectation,
  timeoutMs = sourceOptionTimeoutMs,
): Promise<"ready" | "degraded"> {
  const { panel, previewState } = await waitForSelectedImportPreflightPanel(page, unitKey, selectedScope, timeoutMs);
  if (previewState === "degraded") {
    console.log(
      `[catalog-staging-provider-uat] import preflight state: unit=${unitKey}, scope=${selectedScope.displayLabel}, state=degraded`,
    );
    return previewState;
  }
  if (expectation.requestStrategy) {
    await expect(panel).toHaveAttribute("data-catalog-import-preview-strategy", expectation.requestStrategy, {
      timeout: timeoutMs,
    });
  }
  const usageState = (await panel.getAttribute("data-catalog-import-preview-usage-state")) ?? "none";
  if (expectation.allowedUsageStates && !expectation.allowedUsageStates.includes(usageState)) {
    throw new Error(
      `Import preflight usage state ${usageState} was not one of ${expectation.allowedUsageStates.join(", ")}.`,
    );
  }
  for (const text of expectation.visibleText) {
    await expect(panel.getByText(text).filter({ visible: true }).first()).toBeVisible({
      timeout: timeoutMs,
    });
  }
  return previewState;
}

function cssAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function waitForSelectedImportPreflightPanel(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  timeoutMs = sourceOptionTimeoutMs,
): Promise<{ panel: Locator; previewState: "ready" | "degraded" }> {
  const panels = importPreflightPanelsForSelectedScope(page, unitKey, selectedScope.providerKey);
  const scopeCandidates = selectedScope.importScope ? importPreflightScopeCandidates(selectedScope.importScope) : [];
  const deadline = Date.now() + timeoutMs;
  let nextRecoveryAttemptAt = Date.now() + 10_000;
  let observedScopes: readonly string[] = [];

  // Deferred review data can move the operator stepper back to Review Changes
  // after a scope change; reopen Run Sync the way an operator would.
  while (Date.now() < deadline) {
    await expandWorkflowStage(page, "run-sync");
    const panel = await firstVisibleImportPreflightPanelMatchingScope(panels, scopeCandidates);
    if (panel) {
      return { panel, previewState: "ready" };
    }
    const degradedPanel = await visibleDegradedImportPreflightPanel(page, unitKey, selectedScope, deadline);
    if (degradedPanel) {
      return { panel: degradedPanel, previewState: "degraded" };
    }
    observedScopes = await visibleImportPreflightPanelScopes(panels);
    if (observedScopes.length > 0 && Date.now() >= nextRecoveryAttemptAt) {
      await recoverSelectedImportPreflightScope(page, unitKey, selectedScope, observedScopes);
      nextRecoveryAttemptAt = Date.now() + 15_000;
    }
    await page.waitForTimeout(1_000);
  }

  throw new Error(
    `Import preflight for ${unitKey} and ${selectedScope.displayLabel} did not settle on ${
      scopeCandidates.join(", ") || "any selected scope"
    }. Observed visible preview scopes: ${observedScopes.join(", ") || "none"}.`,
  );
}

async function visibleDegradedImportPreflightPanel(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  deadline: number,
): Promise<Locator | null> {
  const trigger = page.locator('[data-catalog-import-workflow-stage="run-sync"]').first();
  const panelId = await trigger.getAttribute("aria-controls").catch(() => null);
  if (!panelId) {
    return null;
  }
  const stagePanel = page.locator(`[id="${cssAttrValue(panelId)}"]`).first();
  const candidates = stagePanel
    .locator('[role="status"][data-catalog-deferred-panel="unavailable"]')
    .filter({ visible: true });
  const count = await candidates.count().catch(() => 0);
  if (count !== 1) {
    return null;
  }
  const candidate = candidates.first();
  const syncSectionCandidates = candidate.locator(
    'xpath=ancestor::section[1][.//form[@data-catalog-primary-workbench-command="scope.sync"]]',
  );
  if ((await syncSectionCandidates.count().catch(() => 0)) > 0) {
    return null;
  }
  const remainingMs = Math.max(1, deadline - Date.now());
  await selectedSourceScopeSyncForm(page, unitKey, selectedScope, Math.min(remainingMs, 1_000));
  return candidate;
}

async function recoverSelectedImportPreflightScope(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  observedScopes: readonly string[],
): Promise<void> {
  console.log(
    `[catalog-staging-provider-uat] refreshing import preflight for ${unitKey} and ${
      selectedScope.displayLabel
    }; observed visible preview scopes: ${observedScopes.join(", ") || "none"}`,
  );
  await selectedSourceScopeSyncForm(page, unitKey, selectedScope, 5_000).catch(() => undefined);
  const contextBar = page.locator("[data-catalog-import-context-bar='true']");
  await expandImportContextBar(contextBar).catch(() => undefined);
  const selectSourceScope = contextBar.getByRole("button", { name: "Select source scope" });
  if (
    (await selectSourceScope.isVisible({ timeout: 1_000 }).catch(() => false)) &&
    (await selectSourceScope.isEnabled().catch(() => false))
  ) {
    await selectSourceScope.click();
  }
  await expandWorkflowStage(page, "run-sync").catch(() => undefined);
}

function importPreflightPanelsForSelectedScope(page: Page, unitKey: string, providerKey: string): Locator {
  return page
    .locator(
      `[data-catalog-import-preview="ready"][data-catalog-import-preview-provider="${cssAttrValue(
        providerKey,
      )}"][data-catalog-import-preview-unit="${cssAttrValue(unitKey)}"]`,
    )
    .filter({ visible: true });
}

async function firstVisibleImportPreflightPanelMatchingScope(
  panels: Locator,
  scopeCandidates: readonly string[],
): Promise<Locator | null> {
  const count = await panels.count();
  for (let index = 0; index < count; index += 1) {
    const panel = panels.nth(index);
    if (!(await panel.isVisible().catch(() => false))) {
      continue;
    }
    if (scopeCandidates.length === 0) {
      return panel;
    }
    const observedScope = await panel.getAttribute("data-catalog-import-preview-scope");
    if (observedScope && scopeCandidates.includes(observedScope)) {
      return panel;
    }
  }

  return null;
}

async function visibleImportPreflightPanelScopes(panels: Locator): Promise<readonly string[]> {
  const scopes: string[] = [];
  const count = await panels.count();
  for (let index = 0; index < count; index += 1) {
    const panel = panels.nth(index);
    if (await panel.isVisible().catch(() => false)) {
      scopes.push((await panel.getAttribute("data-catalog-import-preview-scope")) ?? "none");
    }
  }

  return [...new Set(scopes)];
}

function importPreflightScopeCandidates(importScope: string): readonly string[] {
  const candidates = new Set([importScope]);
  const segments = importScope.split(":").filter(Boolean);
  const penultimate = segments.at(-2);
  const final = segments.at(-1);
  if (segments.length >= 3 && penultimate && penultimate === final) {
    candidates.add([...segments.slice(0, -2), final].join(":"));
  }
  return [...candidates];
}

type WorkflowStageKey = "run-sync" | "review-changes" | "create-items";

const workflowStageNames: Record<WorkflowStageKey, RegExp> = {
  "run-sync": /^Run sync\b/i,
  "review-changes": /^Review changes\b/i,
  "create-items": /^Create \/ update items\b/i,
};

async function expandWorkflowStage(page: Page, stage: WorkflowStageKey, timeoutMs?: number): Promise<void> {
  // The Corten admin draws each stage as a <details>; it is open when its summary has been pressed.
  if (await isCortenAdminPage(page)) {
    const timeout = timeoutMs ?? pageReadyTimeoutMs;
    const details = page.locator(`details[data-catalog-import-workflow-stage="${stage}"]`);
    await expect(details).toHaveCount(1, { timeout });
    if ((await details.getAttribute("open", { timeout })) === null) {
      await details.locator(":scope > summary").click({ timeout });
    }
    await expect(details).toHaveAttribute("open", /.*/, { timeout });
    return;
  }
  const trigger = page
    .locator(`[data-catalog-import-workflow-stage="${stage}"]`)
    .or(page.getByRole("heading", { name: workflowStageNames[stage] }).getByRole("button"))
    .first();
  if (timeoutMs === undefined) {
    await expect(trigger).toBeVisible({ timeout: pageReadyTimeoutMs });
    const deadline = Date.now() + pageReadyTimeoutMs;
    while ((await trigger.getAttribute("aria-expanded").catch(() => null)) !== "true" && Date.now() < deadline) {
      await trigger.click();
      await page.waitForTimeout(250);
    }
    await expect(trigger).toHaveAttribute("aria-expanded", "true", { timeout: pageReadyTimeoutMs });
    return;
  }
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => {
    const value = deadline - Date.now();
    if (value <= 0) {
      const error = new Error(`${stage} stage did not expand before its deadline`);
      error.name = "TimeoutError";
      throw error;
    }
    return value;
  };
  await expect(trigger).toBeVisible({ timeout: remaining() });
  while (true) {
    const expanded = await trigger.getAttribute("aria-expanded", { timeout: remaining() });
    if (expanded === "true") break;
    await trigger.click({ timeout: remaining() });
    await page.waitForTimeout(Math.min(250, remaining()));
  }
  await expect(trigger).toHaveAttribute("aria-expanded", "true", { timeout: remaining() });
}

async function expectImportJobSettledForSelectedUnit(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  previousJobRows: readonly string[],
  options: Readonly<{ allowPartialWithReview?: boolean }> = {},
): Promise<void> {
  const previous = new Set(previousJobRows.map(normalizeWhitespace));
  const deadline = Date.now() + terminalSyncTimeoutMs;
  let observedRows: readonly string[] = [];

  while (Date.now() < deadline) {
    await expandWorkflowStage(page, "run-sync");
    observedRows = await visibleImportJobRowTexts(page, unitKey, selectedScope);
    const changedRows = observedRows.filter((row) => !previous.has(row));
    const unsuccessful = changedRows.find(importJobRowReachedUnsuccessfulTerminal);
    if (unsuccessful) {
      if (options.allowPartialWithReview && importJobRowReachedPartialTerminal(unsuccessful)) {
        const partialRow = await importJobRowLocatorForStableSummary(page, unitKey, selectedScope, unsuccessful);
        if (!partialRow) {
          throw new Error(`Partial import job row for ${unitKey} was no longer visible: ${unsuccessful}`);
        }
        await expect(partialRow.getByRole("link", { name: "Review observations" }).first()).toBeVisible({
          timeout: sourceOptionTimeoutMs,
        });
        return;
      }
      throw new Error(`Import job for ${unitKey} reached an unsuccessful terminal state: ${unsuccessful}`);
    }
    const completed = changedRows.find(importJobRowReachedCompletedTerminal);
    if (completed) {
      return;
    }
    await page.waitForTimeout(2_000);
  }

  throw new Error(
    `Import job for ${unitKey} did not reach a new completed terminal row for ${selectedScope.displayLabel}. Observed rows: ${
      observedRows.join(" | ") || "none"
    }`,
  );
}

async function expectLorcanaCatalogItemsDownstreamProjection(page: Page): Promise<void> {
  await openCatalogImporter(page);
  const selectedScope = await selectProviderScope(page, lorcanaDownstreamCatalogItemsJourney);
  const promoted =
    (await promoteFirstEligibleObservationFromReview(page, selectedScope)) ??
    (await promoteFromCompletedImportJobReview(page, selectedScope)) ??
    (await promoteSelectedScopeFromSharedImporter(page, selectedScope));
  const result = promoted ?? (await reapplyPromotedObservationFromSharedImporter(page, selectedScope));
  if (!result) {
    const operatorState = await promotionPreviewOperatorStateMessage(page, selectedScope);
    if (providerUatScopeAcceptsSettledNoPromotableCoverage() && promotionPreviewHasNoPromotableBlocker(operatorState)) {
      console.log(
        `[catalog-staging-provider-uat] Lorcana downstream Catalog Items projection skipped for already-settled no-promotable ${providerUatJourneyScope} scope: ${sanitizeSupportSafeEvidence(
          operatorState,
        )}`,
      );
      return;
    }

    throw new Error(
      `Lorcana downstream smoke could not find an eligible Source Observation to promote or reapply for ${
        selectedScope.displayLabel
      }. ${operatorState}`,
    );
  }

  await openCatalogItemsHandoff(page, result.providerKey);
  await expectCatalogItemsProjectionForProvider(page, result);

  console.log(
    `[catalog-staging-provider-uat] Lorcana downstream Catalog Items projection verified: mode=${result.mode}, provider=${result.providerKey}, unit=${result.unitKey}, scope=${result.selectedScope}, selectedObservationIds=${
      result.selectedObservationIds.join(",") || "scope"
    }, promotionPreviewId=${result.promotionPreviewId ?? "none"}, jobId=${result.jobId ?? "none"}`,
  );
}

async function promoteFromCompletedImportJobReview(
  page: Page,
  selectedScope: SelectedProviderScope,
): Promise<LorcanaDownstreamSmokeResult | null> {
  const opened = await openCompletedImportJobObservationReview(
    page,
    lorcanaDownstreamCatalogItemsJourney.unitKey,
    selectedScope,
  );
  if (!opened) {
    return null;
  }

  return promoteFirstEligibleObservationFromReview(page, selectedScope);
}

async function openCompletedImportJobObservationReview(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
): Promise<boolean> {
  await expandWorkflowStage(page, "run-sync");
  const row = await completedImportJobRowLocatorForSelectedUnit(page, unitKey, selectedScope, sourceOptionTimeoutMs);
  if (!row) {
    return false;
  }

  const review = row.getByRole("link", { name: "Review observations" }).first();
  await expect(review).toBeVisible({ timeout: sourceOptionTimeoutMs });
  await review.click();
  await page.waitForLoadState("domcontentloaded", { timeout: pageReadyTimeoutMs }).catch(() => undefined);
  await expect(page.getByRole("heading", { name: "Source Observation review" })).toBeVisible({
    timeout: sourceOptionTimeoutMs,
  });
  return true;
}

async function promoteFirstEligibleObservationFromReview(
  page: Page,
  selectedScope: SelectedProviderScope,
): Promise<LorcanaDownstreamSmokeResult | null> {
  await expandWorkflowStage(page, "review-changes");
  await expect(page.getByRole("heading", { name: "Source Observation review" })).toBeVisible({
    timeout: sourceOptionTimeoutMs,
  });

  const previewForms = page.locator(
    `form[data-catalog-primary-workbench-command="${catalogWorkbenchCommand.promote}"]:not([data-catalog-source-scope-unit])`,
  );
  const preview = await clickFirstEnabledObservationCommand(previewForms, {
    requireSelectedObservationIds: true,
  });
  if (!preview) {
    return null;
  }

  const promotionPreviewId = await expectPromotionPreviewReady(page);
  await executePromotionFromFreshPreview(page, selectedScope);
  const jobId = currentSearchParam(page, "jobId");

  return {
    mode: "promote",
    providerKey: selectedScope.providerKey,
    unitKey: lorcanaDownstreamCatalogItemsJourney.unitKey,
    selectedScope: selectedScope.displayLabel,
    selectedObservationIds: preview.selectedObservationIds,
    promotionPreviewId,
    jobId,
  };
}

async function promoteSelectedScopeFromSharedImporter(
  page: Page,
  selectedScope: SelectedProviderScope,
): Promise<LorcanaDownstreamSmokeResult | null> {
  const scopePreviewForms = sourceScopeCommandForms(
    page,
    lorcanaDownstreamCatalogItemsJourney.unitKey,
    catalogWorkbenchCommand.promote,
  ).filter({ has: page.getByRole("button", { name: /^Preview / }) });
  if (!(await clickSelectedScopeCommandForm(scopePreviewForms, selectedScope))) {
    return null;
  }

  const promotionPreviewId = await tryPromotionPreviewReady(page, 15_000);
  if (!promotionPreviewId) {
    console.log(
      `[catalog-staging-provider-uat] ${lorcanaDownstreamCatalogItemsJourney.unitKey} source-scope promotion preview did not produce an action-bound preview id for ${selectedScope.displayLabel}; trying to execute any fresh visible preview before row-level or reapply fallback.`,
    );
  }
  const freshPreview = await executePromotionFromFreshPreview(page, selectedScope, {
    allowOperatorStateFallback: true,
  });
  if (!freshPreview) {
    return null;
  }
  const jobId = currentSearchParam(page, "jobId");

  return {
    mode: "promote",
    providerKey: selectedScope.providerKey,
    unitKey: lorcanaDownstreamCatalogItemsJourney.unitKey,
    selectedScope: selectedScope.displayLabel,
    selectedObservationIds: [],
    promotionPreviewId,
    jobId,
  };
}

async function reapplyPromotedObservationFromSharedImporter(
  page: Page,
  selectedScope: SelectedProviderScope,
): Promise<LorcanaDownstreamSmokeResult | null> {
  const sourceScopeReapplyForms = sourceScopeCommandForms(
    page,
    lorcanaDownstreamCatalogItemsJourney.unitKey,
    catalogWorkbenchCommand.reapply,
  ).filter({ has: page.getByRole("button", { name: /^Reapply / }) });
  if (await clickSelectedScopeCommandForm(sourceScopeReapplyForms, selectedScope)) {
    if (!(await expectCommandQueuedOrSettledNoPromotable(page, selectedScope))) {
      return null;
    }
    return {
      mode: "reapply",
      providerKey: selectedScope.providerKey,
      unitKey: lorcanaDownstreamCatalogItemsJourney.unitKey,
      selectedScope: selectedScope.displayLabel,
      selectedObservationIds: [],
      promotionPreviewId: null,
      jobId: currentSearchParam(page, "jobId"),
    };
  }

  await expandWorkflowStage(page, "review-changes");
  const rowReapplyForms = page.locator(
    `form[data-catalog-primary-workbench-command="${catalogWorkbenchCommand.reapply}"]:not([data-catalog-source-scope-unit])`,
  );
  const reapplied = await clickFirstEnabledObservationCommand(rowReapplyForms, {
    requireSelectedObservationIds: true,
  });
  if (!reapplied) {
    if (await settledNoPromotableSkipReason(page, selectedScope)) {
      return null;
    }
    throw new Error(
      `Lorcana downstream smoke could not find an eligible Source Observation to promote or a promoted Source Observation to reapply for ${
        selectedScope.displayLabel
      }. ${await promotionPreviewOperatorStateMessage(page, selectedScope)}`,
    );
  }

  if (!(await expectCommandQueuedOrSettledNoPromotable(page, selectedScope))) {
    return null;
  }
  return {
    mode: "reapply",
    providerKey: selectedScope.providerKey,
    unitKey: lorcanaDownstreamCatalogItemsJourney.unitKey,
    selectedScope: selectedScope.displayLabel,
    selectedObservationIds: reapplied.selectedObservationIds,
    promotionPreviewId: null,
    jobId: currentSearchParam(page, "jobId"),
  };
}

async function clickFirstEnabledObservationCommand(
  forms: Locator,
  input: Readonly<{ requireSelectedObservationIds: boolean }>,
): Promise<{ selectedObservationIds: readonly string[]; promotionPreviewId: string | null } | null> {
  const deadline = Date.now() + sourceOptionTimeoutMs;
  while (Date.now() < deadline) {
    const count = await forms.count();
    for (let index = 0; index < count; index += 1) {
      const form = forms.nth(index);
      const selectedObservationIds = await selectedObservationIdsFromForm(form);
      if (input.requireSelectedObservationIds && selectedObservationIds.length === 0) {
        continue;
      }

      const promotionPreviewId = await hiddenInputValue(form, "promotionPreviewId")
        .then(emptyToNull)
        .catch(() => null);
      if (await clickCommandFormButtonIfEnabled(form)) {
        return {
          selectedObservationIds,
          promotionPreviewId,
        };
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  return null;
}

async function clickSelectedScopeCommandForm(forms: Locator, selectedScope: SelectedProviderScope): Promise<boolean> {
  const deadline = Date.now() + sourceOptionTimeoutMs;
  while (Date.now() < deadline) {
    const count = await forms.count();
    for (let index = 0; index < count; index += 1) {
      const form = forms.nth(index);
      const candidate = await selectedProviderScopeFromCommandForm(form).catch(() => null);
      if (
        candidate &&
        selectedProviderScopeMatchesSelectedScope(candidate, selectedScope) &&
        (await clickCommandFormButtonIfEnabled(form))
      ) {
        return true;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  return false;
}

async function selectedObservationIdsFromForm(form: Locator): Promise<readonly string[]> {
  return hiddenInputValue(form, "selectedObservationIds")
    .then((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .catch(() => []);
}

async function clickCommandFormButtonIfEnabled(form: Locator): Promise<boolean> {
  const button = form.getByRole("button").first();
  if (!(await button.isVisible({ timeout: 1_000 }).catch(() => false))) {
    return false;
  }
  if (!(await button.isEnabled().catch(() => false))) {
    return false;
  }

  await button.click();
  return true;
}

async function expectPromotionPreviewReady(page: Page): Promise<string> {
  const promotionPreviewId = await tryPromotionPreviewReady(page, syncTimeoutMs);
  if (!promotionPreviewId) {
    throw new Error(
      "Expected promotion preview to be ready with an action-bound promotionPreviewId before the timeout.",
    );
  }

  return promotionPreviewId;
}

async function tryPromotionPreviewReady(page: Page, timeout: number): Promise<string | null> {
  if (
    !(await page
      .getByText("Promotion preview ready")
      .first()
      .isVisible({ timeout })
      .catch(() => false))
  ) {
    return null;
  }
  await expect(
    page
      .getByText("Promotion preview is ready for the current provider, scope, filters, and selection checkpoint.")
      .first(),
  ).toBeVisible({ timeout });

  const executeForm = page
    .locator('form[data-catalog-primary-workbench-command="observation.promote"]')
    .filter({
      has: page.locator('input[name="promotionPhase"][value="execute"]'),
    })
    .first();
  await expect
    .poll(() => hiddenInputValue(executeForm, "promotionPreviewId").then(emptyToNull), { timeout })
    .not.toBeNull();
  return hiddenInputValue(executeForm, "promotionPreviewId").then(emptyToNull);
}

async function waitForFreshPromotionPreviewOrOperatorBlocker(
  page: Page,
  selectedScope: SelectedProviderScope,
  timeout: number,
): Promise<Readonly<{ fresh: boolean; operatorState: string }>> {
  const deadline = Date.now() + timeout;
  let operatorState = await promotionPreviewOperatorStateMessage(page, selectedScope);

  while (Date.now() < deadline) {
    await expandWorkflowStage(page, "create-items");
    const stageText = await createItemsStageOperatorText(page);
    if (/\bPreviewed impact is current\b/i.test(stageText)) {
      return {
        fresh: true,
        operatorState: promotionPreviewOperatorState(selectedScope, stageText),
      };
    }
    if (promotionPreviewHasTerminalOperatorBlocker(stageText)) {
      return {
        fresh: false,
        operatorState: promotionPreviewOperatorState(selectedScope, stageText),
      };
    }

    operatorState = promotionPreviewOperatorState(selectedScope, stageText);
    await page.waitForTimeout(1_000);
  }

  return {
    fresh: false,
    operatorState,
  };
}

async function promotionPreviewOperatorStateMessage(page: Page, selectedScope: SelectedProviderScope): Promise<string> {
  await expandWorkflowStage(page, "create-items").catch(() => undefined);
  return promotionPreviewOperatorState(selectedScope, await createItemsStageOperatorText(page));
}

function promotionPreviewHasTerminalOperatorBlocker(stageText: string): boolean {
  return /\bNo promotable observations\b/i.test(stageText) || /\bStale promotion preview\b/i.test(stageText);
}

function promotionPreviewHasNoPromotableBlocker(stageText: string): boolean {
  return /\bNo promotable observations\b/i.test(stageText);
}

async function createItemsStageOperatorText(page: Page): Promise<string> {
  const panel = await createItemsStagePanel(page);
  return panel
    .innerText({ timeout: 2_000 })
    .then(normalizeWhitespace)
    .catch(() => "");
}

async function createItemsStagePanel(page: Page): Promise<Locator> {
  const trigger = page.locator('[data-catalog-import-workflow-stage="create-items"]').first();
  const panelId = await trigger.getAttribute("aria-controls").catch(() => null);
  return panelId ? page.locator(`[id="${cssAttrValue(panelId)}"]`).first() : trigger;
}

function promotionPreviewOperatorState(selectedScope: SelectedProviderScope, stageText: string): string {
  return `operator state for ${selectedScope.providerKey} / ${selectedScope.displayLabel}: ${
    stageText || "Create / update items stage text was not visible"
  }`;
}

async function executePromotionFromFreshPreview(
  page: Page,
  selectedScope: SelectedProviderScope,
  input: Readonly<{ allowOperatorStateFallback?: boolean }> = {},
): Promise<boolean> {
  await expandWorkflowStage(page, "create-items");
  const readiness = await waitForFreshPromotionPreviewOrOperatorBlocker(page, selectedScope, syncTimeoutMs);
  if (!readiness.fresh) {
    const message = `Lorcana downstream smoke cannot execute promotion for ${selectedScope.displayLabel}: ${readiness.operatorState}`;
    if (input.allowOperatorStateFallback) {
      console.log(`[catalog-staging-provider-uat] ${message} Trying promoted-observation reapply fallback.`);
      return false;
    }
    throw new Error(message);
  }

  const createItemsStage = await createItemsStagePanel(page);
  const confirmation = createItemsStage.getByRole("checkbox", { name: /^I confirm this will promote/i }).first();
  await expect(confirmation).toBeEnabled({ timeout: syncTimeoutMs });
  if (!(await confirmation.isChecked().catch(() => false))) {
    await checkCheckboxThroughVisibleLabel(createItemsStage, confirmation);
    await expect(confirmation).toBeChecked({ timeout: syncTimeoutMs });
  }

  const executeForm = createItemsStage
    .locator(`form[data-catalog-primary-workbench-command="${catalogWorkbenchCommand.promote}"]`)
    .filter({ has: page.getByRole("button", { name: "Create or update Catalog Items" }) })
    .first();
  const executeButton = executeForm.getByRole("button", { name: "Create or update Catalog Items" });
  await expect(executeButton).toBeEnabled({ timeout: syncTimeoutMs });
  await executeButton.click();
  await expectCommandQueued(page);
  return true;
}

async function openCatalogItemsHandoff(page: Page, providerKey: string): Promise<void> {
  await expandWorkflowStage(page, "create-items");
  const handoff = page.getByRole("link", { name: `Open Catalog Items for ${providerKey}` }).first();
  await expect(handoff).toBeVisible({ timeout: sourceOptionTimeoutMs });
  await expect(handoff).toHaveAttribute("href", `/catalog/catalog-items?source=${providerKey}`, {
    timeout: sourceOptionTimeoutMs,
  });
  await handoff.click();
  await page.waitForLoadState("domcontentloaded", { timeout: pageReadyTimeoutMs }).catch(() => undefined);
}

async function expectCatalogItemsProjectionForProvider(
  page: Page,
  result: LorcanaDownstreamSmokeResult,
): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/catalog/catalog-items\\?source=${result.providerKey}`), {
    timeout: pageReadyTimeoutMs,
  });
  await expect(page.getByRole("heading", { name: "Catalog Items", exact: true })).toBeVisible({
    timeout: pageReadyTimeoutMs,
  });

  const deadline = Date.now() + downstreamProjectionTimeoutMs;
  let observedRows: readonly string[] = [];
  while (Date.now() < deadline) {
    await expect(page.locator("html")).toHaveAttribute("data-admin-web-hydrated", "true", { timeout: 30_000 });
    observedRows = await catalogItemProviderRowTexts(page, result.providerKey);
    const projected = observedRows.find((row) => /\b(?:draft|active)\b/i.test(row));
    if (projected) {
      console.log(`[catalog-staging-provider-uat] Lorcana Catalog Items row observed: ${projected}`);
      return;
    }

    await page.waitForTimeout(5_000);
    await page.reload({ waitUntil: "domcontentloaded", timeout: pageReadyTimeoutMs }).catch(() => undefined);
  }

  throw new Error(
    `Catalog Items did not show a ${result.providerKey} draft or active downstream projection after ${
      result.mode
    } for ${result.selectedScope}. Observed provider rows: ${observedRows.join(" | ") || "none"}`,
  );
}

async function catalogItemProviderRowTexts(page: Page, providerKey: string): Promise<readonly string[]> {
  return page
    .getByRole("row")
    .filter({ hasText: providerKey })
    .allInnerTexts()
    .then((rows) => rows.map(normalizeWhitespace).filter(Boolean))
    .catch(() => []);
}

async function waitForSearchParam(page: Page, name: string, timeout: number): Promise<string> {
  const value = await waitForSearchParamOrNull(page, name, timeout);
  if (value) {
    return value;
  }

  throw new Error(`Expected the current operator route to include ${name} before the timeout.`);
}

async function waitForSearchParamOrNull(page: Page, name: string, timeout: number): Promise<string | null> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = currentSearchParam(page, name);
    if (value) {
      return value;
    }
    if (
      await page
        .getByText("No promotable observations")
        .first()
        .isVisible({ timeout: 250 })
        .catch(() => false)
    ) {
      return null;
    }
    await page.waitForTimeout(500);
  }

  return null;
}

function currentSearchParam(page: Page, name: string): string | null {
  return emptyToNull(new URL(page.url()).searchParams.get(name) ?? "");
}

function currentRouteImportScope(page: Page): string | null {
  return currentSearchParam(page, "importScope") ?? currentSearchParam(page, "filter.importScope");
}

function selectedProviderScopeFromCurrentRoute(page: Page, fallbackProviderKey: string): SelectedProviderScope | null {
  return selectedProviderScopeFromRouteSearchParams(new URL(page.url()).searchParams, fallbackProviderKey);
}

function selectedProviderScopeFromRouteSearchParams(
  searchParams: URLSearchParams,
  fallbackProviderKey: string,
): SelectedProviderScope | null {
  const providerKey = emptyToNull(searchParams.get("providerKey") ?? "") ?? fallbackProviderKey;
  const importScope =
    emptyToNull(searchParams.get("importScope") ?? "") ?? emptyToNull(searchParams.get("filter.importScope") ?? "");
  const fields = selectedProviderScopeFieldNames
    .map((name) => ({ name, value: (searchParams.get(name) ?? "").trim() }))
    .filter((field) => field.value.length > 0);
  if (!importScope && fields.length === 0) {
    return null;
  }

  return {
    providerKey,
    importScope,
    fields,
    displayLabel: selectedProviderScopeDisplayLabel(providerKey, importScope, fields),
  };
}

function importJobRowReachedUnsuccessfulTerminal(row: string): boolean {
  return /\bimport job \S+ is (?:failed|cancelled|partial|stale)\b/i.test(row);
}

function importJobRowReachedPartialTerminal(row: string): boolean {
  return /\bimport job \S+ is partial\b/i.test(row);
}

function importJobRowReachedCompletedTerminal(row: string): boolean {
  return /\bimport job \S+ is completed\b/i.test(row);
}

function sourceScopeCommandForms(page: Page, unitKey: string, command: string): Locator {
  return page.locator(
    `form[data-catalog-primary-workbench-command="${command}"][data-catalog-source-scope-unit="${unitKey}"]`,
  );
}

function sourceScopeSyncForms(page: Page, unitKey: string): Locator {
  return sourceScopeCommandForms(page, unitKey, catalogWorkbenchCommand.import).filter({
    has: page.getByRole("button", { name: /^Sync / }),
  });
}

async function selectedSourceScopeSyncForm(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  timeoutMs = sourceOptionTimeoutMs,
): Promise<Locator> {
  const commandForms = sourceScopeSyncForms(page, unitKey);
  const deadline = Date.now() + timeoutMs;
  let observedScopes: readonly string[] = [];

  while (Date.now() < deadline) {
    await expandWorkflowStage(page, "run-sync").catch(() => undefined);
    const count = await commandForms.count().catch(() => 0);
    const observed: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const commandForm = commandForms.nth(index);
      if (!(await commandForm.isVisible().catch(() => false))) {
        continue;
      }
      const candidate = await selectedProviderScopeFromCommandForm(commandForm).catch(() => null);
      if (!candidate) {
        continue;
      }
      observed.push(candidate.displayLabel);
      if (selectedProviderScopeMatchesSelectedScope(candidate, selectedScope)) {
        return commandForm;
      }
    }
    observedScopes = [...new Set(observed)];
    await page.waitForTimeout(250);
  }

  throw new Error(
    `Sync command form for ${unitKey} did not settle on ${selectedScope.displayLabel}. Observed visible command scopes: ${
      observedScopes.join(", ") || "none"
    }.`,
  );
}

async function expectCommandQueued(page: Page): Promise<void> {
  await expect(page.getByText("Command queued").first()).toBeVisible({ timeout: syncTimeoutMs });
  await expect(
    page.getByText("The durable job is queued with this provider, scope, profile, and review context.").first(),
  ).toBeVisible({ timeout: syncTimeoutMs });
}

async function expectCommandQueuedOrActiveImport(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
): Promise<void> {
  const deadline = Date.now() + syncTimeoutMs;
  let nextExpandAt = Date.now();
  while (Date.now() < deadline) {
    if (
      await page
        .getByText("Command queued")
        .first()
        .isVisible({ timeout: 500 })
        .catch(() => false)
    ) {
      await expectCommandQueued(page);
      return;
    }
    if (await hasVisibleImportJobForSelectedUnit(page, unitKey, selectedScope, 500)) {
      return;
    }
    if (Date.now() >= nextExpandAt) {
      await expandWorkflowStage(page, "run-sync").catch(() => undefined);
      nextExpandAt = Date.now() + 5_000;
    }
    await page.waitForTimeout(500);
  }

  throw new Error(
    `Expected a queued command banner or visible import job row for ${unitKey} and ${selectedScope.displayLabel} before the timeout.`,
  );
}

async function expectCommandQueuedOrSettledNoPromotable(
  page: Page,
  selectedScope: SelectedProviderScope,
): Promise<boolean> {
  if (!providerUatScopeAcceptsSettledNoPromotableCoverage()) {
    await expectCommandQueued(page);
    return true;
  }

  const deadline = Date.now() + syncTimeoutMs;
  while (Date.now() < deadline) {
    if (
      await page
        .getByText("Command queued")
        .first()
        .isVisible({ timeout: 500 })
        .catch(() => false)
    ) {
      await expectCommandQueued(page);
      return true;
    }

    const skipReason = await settledNoPromotableSkipReason(page, selectedScope);
    if (skipReason) {
      console.log(
        `[catalog-staging-provider-uat] No promotable observations after command handoff for ${selectedScope.displayLabel}; treating the settled ${providerUatJourneyScope} scope as covered. ${skipReason}`,
      );
      return false;
    }

    await page.waitForTimeout(500);
  }

  throw new Error(
    `Expected a queued command banner or no-promotable settled state for ${selectedScope.displayLabel} before the timeout.`,
  );
}

const settledNoPromotableCoverageScopes = new Set<string>([
  "all-provider-regression",
  "lorcana-launch",
  "pokemon-matrix",
  "mtg-matrix",
  "yugioh-matrix",
  "one-piece-matrix",
  "lorcana-matrix",
  "full-matrix-uat",
]);

function providerUatScopeAcceptsSettledNoPromotableCoverage(scope: string = providerUatJourneyScope): boolean {
  return settledNoPromotableCoverageScopes.has(scope);
}

async function settledNoPromotableSkipReason(page: Page, selectedScope: SelectedProviderScope): Promise<string | null> {
  if (!providerUatScopeAcceptsSettledNoPromotableCoverage()) {
    return null;
  }

  const operatorState = await promotionPreviewOperatorStateMessage(page, selectedScope).catch(() => "");
  if (!promotionPreviewHasNoPromotableBlocker(operatorState)) {
    return null;
  }

  return sanitizeSupportSafeEvidence(operatorState);
}

async function hasVisibleImportJobForSelectedUnit(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  timeout: number,
): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const rows = await visibleImportJobRowTexts(page, unitKey, selectedScope);
    if (rows.length > 0) {
      return true;
    }
    await page.waitForTimeout(250);
  }

  return false;
}

async function hasActiveImportJobForSelectedUnit(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  timeout: number,
): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const rows = await visibleImportJobRowTexts(page, unitKey, selectedScope);
    if (rows.some((row) => /import job .*(?:queued|running)/i.test(row))) {
      return true;
    }
    await page.waitForTimeout(250);
  }

  return false;
}

async function expectActiveImportJobForSelectedUnit(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
): Promise<void> {
  await expect(page.getByText("Import already running", { exact: true }).first()).toBeVisible({
    timeout: sourceOptionTimeoutMs,
  });
  const deadline = Date.now() + sourceOptionTimeoutMs;
  while (Date.now() < deadline) {
    const rows = await visibleImportJobRowTexts(page, unitKey, selectedScope);
    const active = rows.find((row) => /import job .*(?:queued|running)/i.test(row));
    if (active) {
      return;
    }
    await page.waitForTimeout(1_000);
  }

  throw new Error(
    `Selected unit ${unitKey} should have a visible current or covering queued/running import job row for ${selectedScope.displayLabel}.`,
  );
}

async function completedImportJobRowLocatorForSelectedUnit(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  timeout: number,
): Promise<Locator | null> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const rows = importJobRowsForSelectedUnit(page, unitKey);
    const count = await rows.count();
    const scopeCandidates = selectedProviderScopeActiveJobImportScopes(selectedScope, currentRouteImportScope(page));
    for (let index = 0; index < count; index += 1) {
      const row = rows.nth(index);
      if (
        (await row.isVisible().catch(() => false)) &&
        (await importJobRowAttribute(row, "data-catalog-import-job-operator-status")) === "completed" &&
        (await importJobRowMatchesSelectedScope(row, scopeCandidates))
      ) {
        return row;
      }
    }
    await page.waitForTimeout(250);
  }

  return null;
}

async function importJobRowLocatorForStableSummary(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
  summary: string,
): Promise<Locator | null> {
  const jobId = importJobIdFromStableSummary(summary);
  if (!jobId) {
    return null;
  }

  const rows = page.locator(
    `[data-catalog-import-job-row="true"][data-catalog-import-job-unit="${cssAttrValue(
      unitKey,
    )}"][data-catalog-import-job-id="${cssAttrValue(jobId)}"]`,
  );
  const scopeCandidates = selectedProviderScopeActiveJobImportScopes(selectedScope, currentRouteImportScope(page));
  const count = await rows.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    if ((await row.isVisible().catch(() => false)) && (await importJobRowMatchesSelectedScope(row, scopeCandidates))) {
      return row;
    }
  }

  return null;
}

function importJobIdFromStableSummary(summary: string): string | null {
  return summary.match(/\bimport job (\S+) is\b/i)?.[1] ?? null;
}

function importJobRowsForSelectedUnit(page: Page, unitKey: string): Locator {
  return page.locator(`[data-catalog-import-job-row="true"][data-catalog-import-job-unit="${cssAttrValue(unitKey)}"]`);
}

async function visibleImportJobRowTexts(
  page: Page,
  unitKey: string,
  selectedScope: SelectedProviderScope,
): Promise<readonly string[]> {
  const rows = importJobRowsForSelectedUnit(page, unitKey);
  const scopeCandidates = selectedProviderScopeActiveJobImportScopes(selectedScope, currentRouteImportScope(page));
  const count = await rows.count().catch(() => 0);
  const visibleRows: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    if (!(await row.isVisible().catch(() => false))) {
      continue;
    }
    if (!(await importJobRowMatchesSelectedScope(row, scopeCandidates))) {
      continue;
    }
    visibleRows.push(await importJobRowStableSummary(row));
  }

  return [...new Set(visibleRows)];
}

async function importJobRowMatchesSelectedScope(row: Locator, scopeCandidates: readonly string[]): Promise<boolean> {
  const rowScope = await importJobRowAttribute(row, "data-catalog-import-job-scope");
  return Boolean(rowScope && scopeCandidates.includes(comparableImportScope(rowScope)));
}

async function importJobRowStableSummary(row: Locator): Promise<string> {
  const jobId = (await importJobRowAttribute(row, "data-catalog-import-job-id")) || "unknown";
  const provider = (await importJobRowAttribute(row, "data-catalog-import-job-provider")) || "unknown";
  const unit = (await importJobRowAttribute(row, "data-catalog-import-job-unit")) || "unknown";
  const scope = (await importJobRowAttribute(row, "data-catalog-import-job-scope")) || "none";
  const state = (await importJobRowAttribute(row, "data-catalog-import-job-state")) || "unknown";
  const operatorStatus =
    (await importJobRowAttribute(row, "data-catalog-import-job-operator-status")) || state || "unknown";
  const route = (await importJobRowAttribute(row, "data-catalog-import-job-scope-route")) || "unknown";
  return `import job ${jobId} is ${operatorStatus} (state=${state}; provider=${provider}; unit=${unit}; scope=${scope}; route=${route})`;
}

async function importJobRowAttribute(row: Locator, name: string): Promise<string | null> {
  return emptyToNull((await row.getAttribute(name).catch(() => null)) ?? "");
}

function selectedProviderScopeActiveJobImportScopes(
  selectedScope: SelectedProviderScope,
  routeImportScope: string | null = null,
): readonly string[] {
  const candidates = [
    selectedScope.importScope,
    routeImportScope,
    ...selectedProviderScopeCompactJobImportScopeCandidates(selectedScope),
  ]
    .filter((scope): scope is string => Boolean(scope))
    .flatMap(importScopePrefixes)
    .map(comparableImportScope);
  return [...new Set(candidates)];
}

function importScopePrefixes(importScope: string): readonly string[] {
  const segments = importScope.split(":").filter(Boolean);
  return Array.from({ length: segments.length }, (_, index) => segments.slice(0, segments.length - index).join(":"));
}

function selectedProviderScopeCompactJobImportScopeCandidates(selectedScope: SelectedProviderScope): readonly string[] {
  const value = (name: string) => selectedScope.fields.find((field) => field.name === name)?.value;
  const languageSegments = uniqueTruthy([value("languageCode")]);
  const productLineSegments = uniqueTruthy([value("productLineId"), value("productLineName")]);
  const seriesSegments = uniqueTruthy([value("seriesName"), value("seriesId")]);
  const expansionSegments = uniqueTruthy([
    value("expansionName"),
    value("expansionId"),
    value("setName"),
    value("setCode"),
    value("setId"),
  ]);
  return cartesianImportScopes([languageSegments, productLineSegments, seriesSegments, expansionSegments]);
}

function comparableImportScope(value: string): string {
  return value
    .split(":")
    .map((segment) => comparableProviderScopeValue(segment))
    .filter(Boolean)
    .join(":");
}

function cartesianImportScopes(segmentGroups: readonly (readonly string[])[]): readonly string[] {
  return segmentGroups.reduce<readonly string[]>(
    (scopes, segments) => {
      const availableSegments = segments.length > 0 ? segments : [""];
      return scopes.flatMap((scope) => availableSegments.map((segment) => [scope, segment].filter(Boolean).join(":")));
    },
    [""],
  );
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

async function selectedProviderScopeFromCommandForm(commandForm: Locator): Promise<SelectedProviderScope> {
  // Read every command-form value in one DOM evaluation. A locator can resolve
  // to a replacement form after a client revalidation, so separate locator
  // reads could construct a scope that never existed together.
  const values = await commandForm.evaluate((form, fieldNames) => {
    const valueFor = (name: string) =>
      (form.querySelector(`input[name="${name}"]`) as HTMLInputElement | null)?.value ?? "";
    return Object.fromEntries(["providerKey", "importScope", ...fieldNames].map((name) => [name, valueFor(name)]));
  }, selectedProviderScopeFieldNames);
  const providerKey = values.providerKey ?? "";
  const importScope = emptyToNull(values.importScope ?? "");
  const fields = selectedProviderScopeFieldsFromCommandFormValues(values);
  expect(
    fields.length,
    "The shared importer command form should carry the selected source scope fields.",
  ).toBeGreaterThan(0);
  return {
    providerKey,
    importScope,
    fields,
    displayLabel: selectedProviderScopeDisplayLabel(providerKey, importScope, fields),
  };
}

function selectedProviderScopeFieldsFromCommandFormValues(
  values: Readonly<Record<string, string>>,
): readonly SelectedProviderScopeField[] {
  const fields = selectedProviderScopeFieldNames.map((name) => ({
    name,
    value: (values[name] ?? "").trim(),
  }));
  return fields.filter((field) => field.value.length > 0);
}

async function hiddenInputValue(form: Locator, name: string): Promise<string> {
  return form.locator(`input[name="${name}"]`).first().inputValue();
}

function selectedProviderScopeMatchesJourneySelection(
  selectedScope: SelectedProviderScope,
  selectedChoices: readonly SelectedScopeChoice[],
): boolean {
  const scopeValues = selectedProviderScopeComparableValues(selectedScope);
  return selectedChoices.every((choice) =>
    choice.values.some((value) => scopeValues.has(comparableProviderScopeValue(value))),
  );
}

function selectedProviderScopeHasSettled(
  candidate: SelectedProviderScope,
  expectedRouteScope: SelectedProviderScope,
  selectedChoices: readonly SelectedScopeChoice[],
  unitKey: string,
): boolean {
  return (
    candidate.importScope !== null &&
    selectedProviderScopeMatchesSelectedScope(candidate, expectedRouteScope) &&
    selectedProviderScopeMatchesJourneySelection(candidate, selectedChoices) &&
    selectedProviderScopeMatchesUnitDomain(candidate, unitKey)
  );
}

function selectedProviderScopeMatchesSelectedScope(
  candidate: SelectedProviderScope,
  expected: SelectedProviderScope,
): boolean {
  if (candidate.providerKey !== expected.providerKey) {
    return false;
  }

  if (candidate.importScope && expected.importScope) {
    return (
      selectedProviderScopeMatchesImportScope(candidate, expected.importScope) ||
      selectedProviderScopeMatchesNativeSettledScope(candidate, expected)
    );
  }

  if (normalizeWhitespace(candidate.displayLabel) === normalizeWhitespace(expected.displayLabel)) {
    return true;
  }

  const candidateValues = selectedProviderScopeComparableValues(candidate);
  const expectedFieldValues = expected.fields.map((field) => comparableProviderScopeValue(field.value)).filter(Boolean);
  return expectedFieldValues.length > 0 && expectedFieldValues.every((value) => candidateValues.has(value));
}

function selectedProviderScopeMatchesNativeSettledScope(
  candidate: SelectedProviderScope,
  expected: SelectedProviderScope,
): boolean {
  if (!selectedProviderScopeHasNativeImportScope(candidate) && !selectedProviderScopeHasNativeImportScope(expected)) {
    return false;
  }

  const nativeFieldNames = ["languageCode", "seriesId", "expansionId"] as const;
  const candidateFields = new Map(candidate.fields.map((field) => [field.name, field.value]));
  const expectedFields = new Map(expected.fields.map((field) => [field.name, field.value]));
  return nativeFieldNames.every((name) => {
    const expectedValue = expectedFields.get(name);
    const candidateValue = candidateFields.get(name);
    return (
      expectedValue !== undefined &&
      candidateValue !== undefined &&
      comparableProviderScopeValue(candidateValue) === comparableProviderScopeValue(expectedValue)
    );
  });
}

function selectedProviderScopeHasNativeImportScope(scope: SelectedProviderScope): boolean {
  const fieldNames = new Set(scope.fields.map((field) => field.name));
  return fieldNames.has("seriesId") && !fieldNames.has("productLineId");
}

function selectedProviderScopeMatchesImportScope(
  candidate: SelectedProviderScope,
  expectedImportScope: string,
): boolean {
  if (!candidate.importScope) {
    return false;
  }

  const candidateScopes = importPreflightScopeCandidates(candidate.importScope).map(comparableImportScope);
  const expectedScopes = importPreflightScopeCandidates(expectedImportScope).map(comparableImportScope);
  return candidateScopes.some((scope) => expectedScopes.includes(scope));
}

function selectedProviderScopeComparableValues(selectedScope: SelectedProviderScope): ReadonlySet<string> {
  const values = new Set<string>();
  for (const segment of selectedScope.importScope?.split(":") ?? []) {
    addComparableProviderScopeValue(values, segment);
  }
  for (const field of selectedScope.fields) {
    addComparableProviderScopeValue(values, field.value);
  }
  return values;
}

function addComparableProviderScopeValue(values: Set<string>, value: string): void {
  const comparable = comparableProviderScopeValue(value);
  if (comparable) {
    values.add(comparable);
  }
}

function selectedProviderScopeMatchesUnitDomain(selectedScope: SelectedProviderScope, unitKey: string): boolean {
  const unitDomain = normalizedProductDomain(unitKey.split(":")[1] ?? "");
  if (!unitDomain) {
    return true;
  }

  const productLineDomains = selectedScope.fields
    .filter((field) => field.name === "productLineName" || field.name === "productLineId")
    .map((field) => productDomainFromProviderScopeValue(field.value))
    .filter((domain): domain is string => Boolean(domain));
  if (productLineDomains.length === 0) {
    return true;
  }

  return productLineDomains.some((domain) => productDomainsMatch(domain, unitDomain));
}

function productDomainFromProviderScopeValue(value: string): string | null {
  const normalized = normalizedProductDomain(value);
  if (!normalized || /^\d+$/.test(normalized)) {
    return null;
  }
  if (normalized.includes("pokemon")) {
    return "pokemon";
  }
  if (normalized.includes("magic") || normalized.includes("mtg")) {
    return "mtg";
  }
  if (normalized.includes("yugioh")) {
    return "yugioh";
  }

  return normalized;
}

function normalizedProductDomain(value: string): string | null {
  const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return normalized || null;
}

function productDomainsMatch(left: string, right: string): boolean {
  return left === right || left.includes(right) || right.includes(left);
}

function comparableProviderScopeValue(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function selectedProviderScopeDisplayLabel(
  providerKey: string,
  importScope: string | null,
  fields: readonly SelectedProviderScopeField[],
): string {
  return selectedProviderScopeDisplayLabelCandidates(providerKey, importScope, fields)[0] ?? providerKey;
}

function selectedProviderScopeDisplayLabelCandidates(
  providerKey: string,
  importScope: string | null,
  fields: readonly SelectedProviderScopeField[],
): readonly string[] {
  const value = (name: string) => fields.find((field) => field.name === name)?.value;
  const productLineSegments = uniqueTruthy([value("productLineName"), value("productLineId")]);
  const seriesSegments = uniqueTruthy([value("seriesName"), value("seriesId")]);
  const expansionSegments = uniqueTruthy([
    value("expansionName"),
    value("expansionId"),
    value("setName"),
    value("setCode"),
    value("setId"),
  ]);
  const structured = cartesianScopeLabels([
    [providerKey],
    uniqueTruthy([value("languageCode")]),
    productLineSegments,
    seriesSegments,
    expansionSegments,
  ]);
  const importScopeLabel = importScope ? scopeDisplayLabelFromImportScope(providerKey, importScope) : null;
  const candidates = [...structured, importScopeLabel]
    .filter((candidate): candidate is string => Boolean(candidate))
    .sort((left, right) => right.split(" / ").length - left.split(" / ").length);

  return [...new Set(candidates)];
}

function cartesianScopeLabels(segmentGroups: readonly (readonly string[])[]): readonly string[] {
  return segmentGroups.reduce<readonly string[]>(
    (labels, segments) => {
      const availableSegments = segments.length > 0 ? segments : [""];
      return labels.flatMap((label) =>
        availableSegments.map((segment) => [label, segment].filter(Boolean).join(" / ")),
      );
    },
    [""],
  );
}

function uniqueTruthy(values: readonly (string | undefined)[]): readonly string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function scopeDisplayLabelFromImportScope(providerKey: string, importScope: string): string {
  return [providerKey, ...importScope.split(":").filter(Boolean)].filter(Boolean).join(" / ");
}

function emptyToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function importerHeading(page: Page): Locator {
  return page.getByRole("heading", {
    name: "Pull provider data, review Source Observations, promote Catalog facts",
  });
}

async function expectImporterVisible(page: Page): Promise<void> {
  await expect(importerHeading(page)).toBeVisible({ timeout: pageReadyTimeoutMs });
}

// Locator.isVisible ignores its timeout, so a timed probe must really wait.
async function isImporterVisible(page: Page, timeout: number): Promise<boolean> {
  return importerHeading(page)
    .waitFor({ state: "visible", timeout })
    .then(
      () => true,
      () => false,
    );
}

async function selectOption(
  select: Locator,
  choice: SelectChoice,
  recoverMissingOptions?: MissingOptionRecovery,
): Promise<{ label: string; value: string }> {
  await expectSelectVisible(select, recoverMissingOptions);

  const option = await waitForOption(select, choice, recoverMissingOptions);
  if (await select.isDisabled()) {
    const currentValue = await select.inputValue();
    if (currentValue === option.value) {
      return option;
    }
    throw new Error(
      `Expected disabled select to already use ${option.label} (${option.value}), but current value is ${currentValue}.`,
    );
  }

  await expect(select).toBeEnabled({ timeout: sourceOptionTimeoutMs });
  await select.selectOption({ value: option.value });
  return option;
}

async function waitForOption(
  select: Locator,
  choice: SelectChoice,
  recoverMissingOptions?: MissingOptionRecovery,
): Promise<{ label: string; value: string }> {
  const labels = choice.labels ?? [];
  const values = choice.values ?? [];
  const deadline = Date.now() + sourceOptionTimeoutMs;
  const observationStartedAt = Date.now();
  let nextRecoveryAttemptAt = observationStartedAt + 5_000;
  const fallbackOptionAllowedAt = observationStartedAt + 5_000;
  let recoveryAttempts = 0;
  let observedOptions: readonly { label: string; value: string }[] = [];

  while (Date.now() < deadline) {
    observedOptions = await select
      .locator("option")
      .evaluateAll((nodes) =>
        nodes.map((node) => ({
          label: (node.textContent ?? "").trim(),
          value: (node as HTMLOptionElement).value,
        })),
      )
      .catch(() => []);
    const valueMatch = values.map((value) => observedOptions.find((option) => option.value === value)).find(Boolean);
    if (valueMatch) {
      return valueMatch;
    }
    const labelMatch = labels.map((label) => observedOptions.find((option) => option.label === label)).find(Boolean);
    if (labelMatch) {
      return labelMatch;
    }
    const fallback = choice.fallbackToFirstAvailableOption;
    const fallbackOption =
      fallback && Date.now() >= fallbackOptionAllowedAt
        ? observedOptions.find((option) => isSelectableFallbackOption(option, fallback))
        : undefined;
    if (fallbackOption) {
      return fallbackOption;
    }

    if (recoverMissingOptions && recoveryAttempts < 3 && Date.now() >= nextRecoveryAttemptAt) {
      recoveryAttempts += 1;
      nextRecoveryAttemptAt = Date.now() + 15_000;
      if (await recoverMissingOptions()) {
        await expectSelectVisible(select, recoverMissingOptions);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  throw new Error(
    `Expected select to contain one of: ${[...values, ...labels].join(", ")}. Observed: ${observedOptions
      .map((option) => `${option.label} (${option.value})`)
      .join(", ")}`,
  );
}

async function expectSelectVisible(select: Locator, recoverMissingOptions?: MissingOptionRecovery): Promise<void> {
  const deadline = Date.now() + sourceOptionTimeoutMs;
  while (Date.now() < deadline) {
    if (await select.isVisible({ timeout: 1_000 }).catch(() => false)) {
      return;
    }

    if (recoverMissingOptions && (await recoverMissingOptions())) {
      continue;
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  await expect(select).toBeVisible({ timeout: 1_000 });
}

function isSelectableFallbackOption(
  option: { label: string; value: string },
  fallback: NonNullable<SelectChoice["fallbackToFirstAvailableOption"]>,
): boolean {
  return (
    option.value.length > 0 &&
    option.label.length > 0 &&
    (!fallback.valuePattern || fallback.valuePattern.test(option.value))
  );
}

async function recoverSourceOptionSelection(page: Page, label: string | RegExp): Promise<never> {
  await recoverImporterFromAdminError(page);
  throw new Error(
    `Source option ${String(label)} is hidden or lacks the requested option; the UAT fails closed instead of refreshing source options.`,
  );
}

async function recoverImporterFromAdminError(page: Page): Promise<false> {
  const adminError = page.getByRole("heading", { name: "Admin Error" });
  if (!(await adminError.isVisible({ timeout: 1_000 }).catch(() => false))) {
    return false;
  }

  const initialDetail = await adminErrorTechnicalDetail(page);
  throw new Error(
    `Catalog importer rendered Admin Error while loading ${supportSafeCurrentPath(page)}. Technical detail: ${
      initialDetail ?? "not visible"
    }`,
  );
}

async function adminErrorTechnicalDetail(page: Page): Promise<string | null> {
  if (
    !(await page
      .getByRole("heading", { name: "Admin Error" })
      .isVisible({ timeout: 1_000 })
      .catch(() => false))
  ) {
    return null;
  }

  const details = page
    .locator("details")
    .filter({ has: page.getByText("Technical detail") })
    .first();
  const detailText = await details.textContent({ timeout: 1_000 }).catch(() => null);
  const fallbackText =
    detailText ??
    (await page
      .locator("main")
      .innerText({ timeout: 1_000 })
      .catch(() => null));
  return fallbackText ? sanitizeSupportSafeEvidence(fallbackText) : null;
}

function supportSafeCurrentPath(page: Page): string {
  try {
    const url = new URL(page.url());
    return sanitizeSupportSafeEvidence(`${url.pathname}${url.search}${url.hash}`);
  } catch {
    return "[current route unavailable]";
  }
}

async function waitForSourceOptionsToSettle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: pageReadyTimeoutMs }).catch(() => undefined);
  await expect(page.locator("html")).toHaveAttribute("data-admin-web-hydrated", "true", {
    timeout: pageReadyTimeoutMs,
  });
  await page
    .getByText("Loading source options", { exact: true })
    .waitFor({ state: "hidden", timeout: sourceOptionTimeoutMs })
    .catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Scope Sync Batch preview probe: six unconfirmed previews through the
// visible Admin controls, exported as one support-safe receipt. The journey
// signs in, derives the discovery roster from deployed profiles, clicks Run now
// once per discovery provider, reads each domain inbox and submits one preview
// per row. A request fence refuses every state-changing request other than
// preview and run-now, so an enabled Confirm can never enqueue a batch.
// ---------------------------------------------------------------------------

const previewProbeTraceControl = process.env.CATALOG_PREVIEW_PROBE_TRACE_CONTROL?.trim() ?? "";
const previewProbeScopeSelected = providerUatJourneyScope === scopeSyncBatchPreviewProbeJourneyScope;

// A trace, video or failure screenshot would capture the admin credential the
// sign-in form receives (playwright-trace-secret-exposure). These options are
// worker-scoped, so they apply file-wide, but only when the probe scope is
// selected, which skips every other journey in this file.
if (previewProbeScopeSelected || isWholeGameJourneyScope(providerUatJourneyScope))
  test.use({ trace: "off", video: "off", screenshot: "off" });
if (providerUatJourneyScope === catalogAdminOriginGenerateJourneyScope) {
  test.use({ trace: "off", video: "off", screenshot: "off", serviceWorkers: "block" });
  test.describe.configure({ retries: 0 });
}

const previewProbeClockSkewToleranceMs = 60_000;
const previewProbeDeadlineReserveMs = 120_000;
const previewProbeBudgetFieldNames = [
  "maxScopesPerTurn",
  "defaultProviderConcurrency",
  "scrydexConcurrency",
  "tcgdexRequestLimit",
  "scrydexRateRequestLimit",
  "scrydexRequestLimit",
  "providerFailureThreshold",
] as const;

type PreviewProbeFenceViolation = Readonly<{ method: string; path: string; reason: string }>;

type PreviewProbeOptions = Readonly<{
  origin: string;
  credentials: Readonly<{ email: string; password: string }>;
  identity: Readonly<{ sha: string; runId: string; runAttempt: string; retry: number }>;
  artifactPath: string;
  deadline: number;
  signIn: typeof signInThroughVisibleForm;
  refreshNavigationTimeoutMs?: number;
  refreshSettleTimeoutMs?: number;
  refreshPollMs?: number;
}>;

type PreviewProbeRouterSnapshot = Readonly<{ loaderData: unknown; actionData: unknown }>;

async function runScopeSyncBatchPreviewProbe(
  page: Page,
  options: PreviewProbeOptions,
): Promise<ScopeSyncBatchPreviewProbeReceipt> {
  const startedAt = new Date().toISOString();
  const origin = options.origin.replace(/\/+$/, "");
  const identity: ScopeSyncBatchPreviewProbeIdentity = {
    ...options.identity,
    journeyScope: scopeSyncBatchPreviewProbeJourneyScope,
    origin: previewProbeOriginLabel(origin),
  };
  const violations: PreviewProbeFenceViolation[] = [];
  const providersClicked: string[] = [];
  const captures: ScopeSyncBatchPreviewProbeRowCapture[] = [];
  let roster: ScopeSyncBatchPreviewProbeRoster | null = null;
  const build = (refusal: string | null) =>
    buildScopeSyncBatchPreviewProbeReceipt({
      identity,
      startedAt,
      finishedAt: new Date().toISOString(),
      roster,
      captures,
      providersClicked,
      fenceViolations: violations,
      refusal,
    });

  if (identity.retry > 0) {
    // A retry must never repeat paid discovery refresh or overwrite the first
    // attempt's receipt; it records an incomplete receipt only when none exists.
    if (!existsSync(options.artifactPath)) writePreviewProbeReceipt(options.artifactPath, build("retry-refused"));
    throw new Error(
      `Scope Sync Batch preview probe refuses retry ${identity.retry}; the first attempt owns the capture.`,
    );
  }

  const credentialGate = scopeSyncBatchPreviewProbeCredentialGate(options.credentials);
  const originGate = scopeSyncBatchPreviewProbeOriginGate(origin);
  const gateRefusal = !credentialGate.ok ? credentialGate.reason : !originGate.ok ? originGate.reason : null;
  if (gateRefusal) {
    writePreviewProbeReceipt(options.artifactPath, build(gateRefusal));
    throw new Error(`Scope Sync Batch preview probe refused before sign-in: ${gateRefusal}.`);
  }

  let failure: unknown = null;
  let refusal: string | null = null;
  try {
    await options.signIn(page);
    await installScopeSyncBatchPreviewProbeFence(page, violations);
    roster = await readPreviewProbeRoster(page, origin);
    const refreshes = new Map<string, ScopeSyncBatchPreviewProbeRefreshResult>();
    for (const providerKey of roster.discoveryProviders) {
      if (Date.now() >= options.deadline) {
        refusal = "deadline-exhausted";
        break;
      }
      refreshes.set(
        providerKey,
        await refreshPreviewProbeProvider(page, origin, providerKey, providersClicked, options),
      );
    }
    const inboxes = new Map<string, ReturnType<typeof summarizeScopeSyncBatchPreviewProbeInbox>>();
    for (const definition of scopeSyncBatchPreviewProbeRows) {
      if (refusal || Date.now() >= options.deadline) {
        refusal ??= "deadline-exhausted";
        break;
      }
      const inbox =
        inboxes.get(definition.productDomain) ?? (await readPreviewProbeInbox(page, origin, definition.productDomain));
      inboxes.set(definition.productDomain, inbox);
      const preview = await capturePreviewProbePreview(page, origin, definition);
      const rowProviders = [
        ...new Set(
          roster.units
            .filter(
              (unit) => unit.productDomain === definition.productDomain && unit.disposition === "discovery-target",
            )
            .map((unit) => unit.providerKey),
        ),
      ].sort();
      captures.push({
        rowKey: definition.rowKey,
        refresh: rowProviders.flatMap((providerKey) => refreshes.get(providerKey) ?? []),
        inbox,
        preview,
      });
    }
  } catch (error) {
    failure = error;
    refusal = `capture-failed:${redactPreviewProbeText(error instanceof Error ? error.message : String(error), options)}`;
  }
  const receipt = build(refusal);
  writePreviewProbeReceipt(options.artifactPath, receipt);
  if (failure) {
    throw new Error(
      `Scope Sync Batch preview probe capture failed: ${redactPreviewProbeText(
        failure instanceof Error ? failure.message : String(failure),
        options,
      )}`,
    );
  }
  return receipt;
}

async function installScopeSyncBatchPreviewProbeFence(
  page: Page,
  violations: PreviewProbeFenceViolation[],
): Promise<void> {
  await page.route("**/*", async (route) => {
    const request = route.request();
    const decision = classifyScopeSyncBatchPreviewProbeRequest({
      method: request.method(),
      url: request.url(),
      formIntent: scopeSyncBatchPreviewProbeFormIntent(request.postData(), request.headers()["content-type"] ?? null),
    });
    if (decision.allowed) {
      await route.fallback();
      return;
    }
    violations.push({ method: request.method(), path: previewProbePath(request.url()), reason: decision.reason });
    await route.abort("blockedbyclient");
  });
}

async function readPreviewProbeRouterSnapshot(page: Page): Promise<PreviewProbeRouterSnapshot | null> {
  await page
    .waitForFunction(
      () =>
        Boolean(
          (window as unknown as { __reactRouterDataRouter?: { state?: { initialized?: boolean } } })
            .__reactRouterDataRouter?.state?.initialized,
        ),
      null,
      { timeout: pageReadyTimeoutMs },
    )
    .catch(() => null);
  return page.evaluate(() => {
    const state = (
      window as unknown as { __reactRouterDataRouter?: { state?: { loaderData?: unknown; actionData?: unknown } } }
    ).__reactRouterDataRouter?.state;
    if (!state) return null;
    try {
      return JSON.parse(JSON.stringify({ loaderData: state.loaderData ?? null, actionData: state.actionData ?? null }));
    } catch {
      return null;
    }
  });
}

function previewProbeNodes(
  root: unknown,
  predicate: (node: Record<string, unknown>) => boolean,
  depth = 0,
  found: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (depth > 12 || !root || typeof root !== "object") return found;
  if (!Array.isArray(root) && predicate(root as Record<string, unknown>)) found.push(root as Record<string, unknown>);
  for (const child of Object.values(root)) previewProbeNodes(child, predicate, depth + 1, found);
  return found;
}

function isPreviewProbeRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// The daily Integrations inventory names each unit and its profile pointer; the
// visible provider-detail route at those coordinates supplies capabilities and
// option-query scopes.
async function readPreviewProbeRoster(page: Page, origin: string): Promise<ScopeSyncBatchPreviewProbeRoster> {
  await page.goto(`${origin}/catalog/integrations`, { waitUntil: "domcontentloaded", timeout: pageReadyTimeoutMs });
  const daily = await readPreviewProbeRouterSnapshot(page);
  const deployed = await readScopeSyncBatchPreviewProbeDeployedRoster(
    daily?.loaderData ?? null,
    async ({ providerKey, unitKey, profileVersion }) => {
      const url = new URL(`${origin}/catalog/providers/${encodeURIComponent(providerKey)}`);
      url.searchParams.set("unitKey", unitKey);
      if (profileVersion) url.searchParams.set("profileVersion", profileVersion);
      await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: pageReadyTimeoutMs });
      return (await readPreviewProbeRouterSnapshot(page))?.loaderData ?? null;
    },
  );
  if (deployed) return deployed;
  // The deployed Admin exposed no provider inventory: fall back to the
  // registry at the admitted SHA and keep the capture incomplete.
  return deriveScopeSyncBatchPreviewProbeRoster(
    catalogProviderIntegrationProfileVersions.map((version) => ({
      providerKey: version.providerKey,
      profileKey: version.profileKey,
      profileVersion: version.profileVersion,
      ingestionUnitKey: catalogProviderProfileVersionIngestionUnitKey(version),
      lifecycle: version.lifecycle,
      active: version.active,
      profile: version.profile,
    })),
    "registry-at-admitted-sha",
  );
}

async function readPreviewProbeSchedule(
  page: Page,
  origin: string,
  providerKey: string,
): Promise<ScopeSyncBatchPreviewProbeScheduleState | null> {
  await page.goto(`${origin}/catalog/providers/${encodeURIComponent(providerKey)}`, {
    waitUntil: "domcontentloaded",
    timeout: pageReadyTimeoutMs,
  });
  const snapshot = await readPreviewProbeRouterSnapshot(page);
  const schedules = previewProbeNodes(snapshot?.loaderData, (node) => Array.isArray(node.providerRefreshSchedules))
    .flatMap((node) => node.providerRefreshSchedules as unknown[])
    .filter(isPreviewProbeRecord);
  const schedule = schedules.find((item) => item.providerKey === providerKey);
  if (!schedule) return null;
  return {
    lastRunCompletedAt: typeof schedule.lastRunCompletedAt === "string" ? schedule.lastRunCompletedAt : null,
    lastRunStatus: ["succeeded", "failed", "skipped-no-targets"].includes(String(schedule.lastRunStatus))
      ? (schedule.lastRunStatus as ScopeSyncBatchPreviewProbeScheduleState["lastRunStatus"])
      : null,
    lastRunError: typeof schedule.lastRunError === "string" ? schedule.lastRunError : null,
  };
}

async function refreshPreviewProbeProvider(
  page: Page,
  origin: string,
  providerKey: string,
  providersClicked: string[],
  options: PreviewProbeOptions,
): Promise<ScopeSyncBatchPreviewProbeRefreshResult> {
  const before = await readPreviewProbeSchedule(page, origin, providerKey);
  const runNow = page
    .locator(`[data-catalog-provider-refresh-schedule-row="${providerKey}"]`)
    .getByRole("button", { name: "Run now", exact: true });
  if (!before || !(await runNow.isVisible({ timeout: controlActionTimeoutMs }).catch(() => false))) {
    return {
      ...classifyScopeSyncBatchPreviewProbeRefresh(
        { providerKey, clickedAt: null, before, after: before },
        previewProbeClockSkewToleranceMs,
      ),
      reason: before ? "run-now-control-unavailable" : "schedule-row-unreadable",
    };
  }
  const clickedAt = new Date().toISOString();
  providersClicked.push(providerKey);
  // Run-now executes synchronously inside the POST; its redirect proves
  // nothing because the action swallows refresh errors.
  const settled = page.waitForEvent("load", { timeout: options.refreshNavigationTimeoutMs ?? 600_000 });
  await runNow.click();
  await settled.catch(() => null);
  const settleDeadline = Math.min(options.deadline, Date.now() + (options.refreshSettleTimeoutMs ?? 600_000));
  for (;;) {
    const after = await readPreviewProbeSchedule(page, origin, providerKey);
    const result = classifyScopeSyncBatchPreviewProbeRefresh(
      { providerKey, clickedAt, before, after },
      previewProbeClockSkewToleranceMs,
    );
    if (result.status !== "unknown" || Date.now() >= settleDeadline) return result;
    await page.waitForTimeout(options.refreshPollMs ?? 15_000);
  }
}

async function readPreviewProbeInbox(page: Page, origin: string, productDomain: string) {
  await page.goto(`${origin}/catalog/scope-coverage?productDomain=${encodeURIComponent(productDomain)}`, {
    waitUntil: "domcontentloaded",
    timeout: pageReadyTimeoutMs,
  });
  const snapshot = await readPreviewProbeRouterSnapshot(page);
  const inbox = previewProbeNodes(
    snapshot?.loaderData,
    (node) =>
      typeof node.schemaVersion === "string" &&
      Array.isArray(node.groups) &&
      isPreviewProbeRecord(node.counts) &&
      typeof node.counts.totalCandidates === "number",
  )[0];
  return summarizeScopeSyncBatchPreviewProbeInbox(
    inbox ? (inbox as unknown as ScopeSyncBatchPreviewProbeInboxObservation) : null,
  );
}

async function capturePreviewProbePreview(
  page: Page,
  origin: string,
  definition: ScopeSyncBatchPreviewProbeRowDefinition,
) {
  await page.goto(`${origin}/catalog/scopes/sync-batches`, {
    waitUntil: "domcontentloaded",
    timeout: pageReadyTimeoutMs,
  });
  await readPreviewProbeRouterSnapshot(page);
  const previewButton = page.getByRole("button", { name: "Preview batch", exact: true });
  const form = page.locator("form").filter({ has: previewButton });
  await choosePreviewProbeSelect(page, form, "Selection", "selectionMode", "matching-scope", "Matching scope");
  await choosePreviewProbeSelect(page, form, "Product domain", "productDomain", definition.productDomain);
  await choosePreviewProbeSelect(page, form, "Scope kind", "scopeKind", definition.scopeKind);
  const language = form.locator('input[name="languageCode"]');
  await language.fill(definition.languageCode ?? "");
  const formBudget: Record<string, string> = {};
  for (const name of previewProbeBudgetFieldNames) {
    formBudget[name] = await form.locator(`input[name="${name}"]`).inputValue();
  }
  const submitted = {
    productDomain: await form.locator('input[type="hidden"][name="productDomain"]').inputValue(),
    scopeKind: await form.locator('input[type="hidden"][name="scopeKind"]').inputValue(),
    languageCode: (await language.inputValue()).trim() || null,
  };
  const loaded = page.waitForEvent("load", { timeout: pageReadyTimeoutMs });
  await previewButton.click();
  await loaded;
  const snapshot = await readPreviewProbeRouterSnapshot(page);
  const action = previewProbeNodes(
    snapshot?.actionData,
    (node) => Object.hasOwn(node, "preview") && Object.hasOwn(node, "error"),
  )[0];
  const response = isPreviewProbeRecord(action?.preview) ? (action.preview as unknown as ScopeSyncBatchPreview) : null;
  const rendered =
    response?.planFingerprint &&
    (await page
      .getByText(response.planFingerprint, { exact: true })
      .first()
      .isVisible()
      .catch(() => false));
  return summarizeScopeSyncBatchPreviewProbePreview({
    submitted,
    formBudget,
    response,
    error: typeof action?.error === "string" ? action.error : null,
    renderedPlanFingerprint: rendered ? (response?.planFingerprint ?? null) : null,
  });
}

async function choosePreviewProbeSelect(
  page: Page,
  form: Locator,
  label: string,
  name: string,
  value: string,
  optionLabel = value,
): Promise<void> {
  const hidden = form.locator(`input[type="hidden"][name="${name}"]`);
  if ((await hidden.inputValue()) === value) return;
  await form.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: optionLabel, exact: true }).click();
  await expect(hidden).toHaveValue(value, { timeout: controlActionTimeoutMs });
}

function writePreviewProbeReceipt(path: string, receipt: ScopeSyncBatchPreviewProbeReceipt): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

function previewProbeOriginLabel(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return "unparseable-origin";
  }
}

function previewProbePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "unparseable-url";
  }
}

function redactPreviewProbeText(value: string, options: PreviewProbeOptions): string {
  let text = value;
  for (const secret of [options.credentials.email, options.credentials.password]) {
    if (secret.trim()) text = text.split(secret.trim()).join("[credential]");
  }
  return scopeSyncBatchPreviewProbeSupportSafeText(text, 300);
}

// --- Synthetic Admin used by the local, server-less probe cases -----------

type SyntheticPreviewProbeRunNow = "succeeded" | "failed" | "swallowed-error";

type SyntheticPreviewProbeReadModelInput = Parameters<typeof buildCatalogPrimaryWorkbenchReadModelForSurface>[1];
type SyntheticPreviewProbeReview = SyntheticPreviewProbeReadModelInput["profileReviews"]["items"][number];

type SyntheticPreviewProbeAdmin = {
  // Profile reviews as the Catalog API returns them; every page renders them
  // through the canonical read-model builders the deployed loaders call.
  profiles: SyntheticPreviewProbeReview[] | null;
  // Units whose provider-detail page renders without their profile.
  omitDetailUnits: Set<string>;
  schedules: Map<string, ScopeSyncBatchPreviewProbeScheduleState>;
  runNow: Map<string, SyntheticPreviewProbeRunNow>;
  inbox: Map<string, ScopeSyncBatchPreviewProbeInboxObservation | null>;
  received: { method: string; path: string; intent: string | null }[];
};

const syntheticPreviewProbeOrigin = "https://admin.staging.chasesets.com";
const syntheticPreviewProbeIdentity = {
  sha: "0".repeat(39) + "1",
  runId: "424242",
  runAttempt: "1",
  retry: 0,
} as const;

function syntheticPreviewProbeProfile(
  providerKey: string,
  unitKey: string,
  scopes: readonly string[],
  overrides: Partial<SyntheticPreviewProbeReview> = {},
): SyntheticPreviewProbeReview {
  const capabilities = scopes.length > 0 ? ["provider-option-query"] : [];
  const productDomain = unitKey.split(":")[1] ?? "catalog";
  return {
    providerKey,
    profileKey: `${providerKey}-synthetic`,
    // One version across a provider's units, so only the unitKey coordinate
    // tells TCGplayer's five units apart on the provider-detail route.
    profileVersion: "2026.10.09",
    ingestionUnitKey: unitKey,
    displayName: `${providerKey} ${productDomain} synthetic`,
    lifecycle: "active",
    active: true,
    status: "active",
    connectorKind: "synthetic",
    profile: {
      providerKey,
      capabilities,
      optionQueries: scopes.map((scope) => ({
        queryKind: `${scope}-options`,
        displayName: `${scope} options`,
        scope,
        parentScope: null,
        operation: "list-options",
        output: { valuePath: "id", labelPath: "name" },
      })),
    } as unknown as SyntheticPreviewProbeReview["profile"],
    sourceContract: {
      owner: "chase-sets/catalog",
      repository: "chase-sets/chase-sets",
      commit: null,
      documentPath: "bounded-contexts/catalog/docs/provider-integration-profiles.md",
      fixtureSetVersion: "synthetic-v1",
    } as unknown as SyntheticPreviewProbeReview["sourceContract"],
    fixtures: {
      fixtureRoot: "synthetic",
      coveredFlows: [],
      liveProviderCallsAllowed: false,
    } as unknown as SyntheticPreviewProbeReview["fixtures"],
    retirementPlan: null,
    executableMappingContract: {} as SyntheticPreviewProbeReview["executableMappingContract"],
    referenceCount: 0,
    capabilities,
    supportedScopes: [`${productDomain}/card`],
    languageOptions: ["en"],
    sourceOptionKinds: [],
    mappingOutputKind: "provider-product",
    hasExecutableMappingContract: false,
    migrationEvidence: null,
    authoringAudit: null,
    validation: { status: "valid", diagnostics: [] },
    sectionFingerprints: {
      basics: "sha256:basics-read",
      "provider-options": "sha256:provider-options-read",
      connector: "sha256:connector-read",
      "catalog-field-mapping": "sha256:catalog-field-mapping-read",
      "source-contract": "sha256:source-contract-read",
      fixtures: "sha256:fixtures-read",
      "source-observation": "sha256:source-observation-read",
      "normalized-observation": "sha256:normalized-observation-read",
      "external-references": "sha256:external-references-read",
      "selected-options": "sha256:selected-options-read",
      "reference-hierarchy": "sha256:reference-hierarchy-read",
      "duplicate-prevention": "sha256:duplicate-prevention-read",
      "promotion-plan": "sha256:promotion-plan-read",
      "retirement-plan": "sha256:retirement-plan-read",
      "migration-evidence": "sha256:migration-evidence-read",
    },
    ...overrides,
  };
}

function syntheticPreviewProbeReadModel(
  surface: "daily" | "health",
  requestUrl: URL,
  reviews: readonly SyntheticPreviewProbeReview[],
) {
  return buildCatalogPrimaryWorkbenchReadModelForSurface(surface, {
    requestUrl,
    scopes: { items: [], total: 0, count: 0 },
    profileReviews: { items: [...reviews], total: reviews.length, count: reviews.length },
    controlPlaneOverview: null,
    canManageCatalog: true,
  } as SyntheticPreviewProbeReadModelInput);
}

function createSyntheticPreviewProbeAdmin(): SyntheticPreviewProbeAdmin {
  const earlier = {
    lastRunCompletedAt: "2026-01-01T00:00:00.000Z",
    lastRunStatus: "succeeded" as const,
    lastRunError: null,
  };
  return {
    // TCGplayer is shared by all five domains, so one Run now covers them all;
    // MTGJSON has no option query (unsupported) and the Lorcast test profile is
    // not production-capable.
    profiles: [
      ...["pokemon", "mtg", "yugioh", "one-piece", "lorcana"].map((domain) =>
        syntheticPreviewProbeProfile("tcgplayer", `tcgplayer:${domain}:single-card:source-observation-import`, [
          "set-name",
        ]),
      ),
      syntheticPreviewProbeProfile("tcgdex", "tcgdex:pokemon:single-card:source-observation-import", ["expansion"]),
      syntheticPreviewProbeProfile("scrydex", "scrydex:one-piece:single-card:source-observation-import", ["set-name"]),
      syntheticPreviewProbeProfile("mtgjson", "mtgjson:mtg:single-card:source-observation-import", []),
      syntheticPreviewProbeProfile("lorcast", "lorcast:lorcana:single-card:source-observation-import", ["set-name"], {
        lifecycle: "test",
      }),
    ],
    omitDetailUnits: new Set(),
    schedules: new Map(["tcgplayer", "tcgdex", "scrydex"].map((providerKey) => [providerKey, { ...earlier }])),
    runNow: new Map(),
    inbox: new Map(
      ["pokemon", "magic", "yugioh", "one-piece", "lorcana"].map((domain) => [
        domain,
        {
          generatedAt: "2026-10-09T00:00:00.000Z",
          counts:
            domain === "yugioh"
              ? { totalGroups: 410, totalCandidates: 1000, highConfidenceCandidates: 12 }
              : { totalGroups: 3, totalCandidates: 4, highConfidenceCandidates: 1 },
        },
      ]),
    ),
    received: [],
  };
}

function syntheticPreviewProbePreview(form: URLSearchParams): ScopeSyncBatchPreview {
  const productDomain = form.get("productDomain") ?? "";
  const scopeKind = (form.get("scopeKind") ?? "set") as "set" | "expansion";
  const languageCode = form.get("languageCode")?.trim() || null;
  const scopes = productDomain === "yugioh" ? 5000 : productDomain === "lorcana" ? 0 : 12;
  const scrydex = productDomain === "one-piece";
  const blockers: ScopeSyncBatchPreview["blockers"] =
    scopes === 0
      ? [
          {
            code: "empty-selection",
            scopeRecordId: null,
            providerKey: null,
            message: "No eligible active Catalog Scope Records matched this selection.",
          },
        ]
      : scrydex
        ? [
            {
              code: "credited-provider-budget-exceeded",
              scopeRecordId: null,
              providerKey: "scrydex",
              message: "scrydex estimated requests (24) exceed the configured batch limit (0).",
            },
          ]
        : [];
  const providers =
    productDomain === "pokemon" ? ["tcgdex", "tcgplayer"] : scrydex ? ["scrydex", "tcgplayer"] : ["tcgplayer"];
  const ready = blockers.length === 0;
  return {
    previewVersion: "scope-sync-batch-preview-v1",
    selection: { mode: "matching-scope", query: { productDomain, scopeKind, languageCode } },
    budget: {
      maxScopesPerTurn: Number(form.get("maxScopesPerTurn")),
      defaultProviderConcurrency: Number(form.get("defaultProviderConcurrency")),
      providerConcurrency: { scrydex: Number(form.get("scrydexConcurrency")) },
      providerRequestLimits: {
        tcgdex: Number(form.get("tcgdexRequestLimit")),
        scrydex: Number(form.get("scrydexRateRequestLimit")),
      },
      creditedProviderRequestLimits: { scrydex: Number(form.get("scrydexRequestLimit")) },
      providerFailureThreshold: Number(form.get("providerFailureThreshold")),
    },
    planFingerprint: `synthetic-fingerprint-${productDomain}-${languageCode ?? "unset"}`,
    status: scopes === 0 ? "empty" : ready ? "ready" : "blocked",
    confirmAllowed: ready,
    counts: {
      scopes,
      readyScopes: ready ? scopes : 0,
      blockedScopes: ready ? 0 : scopes,
      providerUnits: scopes * providers.length,
    },
    providerUnitTotals: Object.fromEntries(providers.map((provider) => [provider, scopes])),
    providerRequestEstimates: Object.fromEntries(providers.map((provider) => [provider, scopes * 2])),
    samples: [],
    blockers,
    resolvedAt: "2026-10-09T01:00:00.000Z",
  };
}

function syntheticPreviewProbeDocument(body: string, routerState: Record<string, unknown>): string {
  return `<!doctype html><html data-admin-web-hydrated="true"><body>${body}<script>window.__reactRouterDataRouter={state:${JSON.stringify(
    { initialized: true, loaderData: {}, actionData: null, ...routerState },
  )}};</script></body></html>`;
}

function syntheticPreviewProbeSelect(label: string, name: string, value: string, options: readonly string[][]): string {
  return `<label for="select-${name}">${label}</label><input type="hidden" name="${name}" value="${value}">
<button type="button" role="combobox" id="select-${name}" onclick="document.getElementById('list-${name}').hidden=false">${value}</button>
<div role="listbox" id="list-${name}" hidden>${options
    .map(
      ([optionValue, optionLabel]) =>
        `<div role="option" onclick="document.querySelector('input[name=${name}]').value='${optionValue}';this.parentElement.hidden=true">${optionLabel ?? optionValue}</div>`,
    )
    .join("")}</div>`;
}

function syntheticPreviewProbeBatchPage(preview: ScopeSyncBatchPreview | null): string {
  const budget = [
    ["maxScopesPerTurn", "1"],
    ["defaultProviderConcurrency", "1"],
    ["scrydexConcurrency", "1"],
    ["tcgdexRequestLimit", "1000"],
    ["scrydexRateRequestLimit", "1000"],
    ["scrydexRequestLimit", "0"],
    ["providerFailureThreshold", "3"],
  ];
  return `<h1>Scope Sync Batches</h1><form method="post" action="/catalog/scopes/sync-batches">
${syntheticPreviewProbeSelect("Selection", "selectionMode", "matching-scope", [
  ["matching-scope", "Matching scope"],
  ["ids", "Explicit Scope Record IDs"],
])}
${syntheticPreviewProbeSelect(
  "Product domain",
  "productDomain",
  "pokemon",
  ["pokemon", "magic", "yugioh", "one-piece", "lorcana"].map((value) => [value]),
)}
${syntheticPreviewProbeSelect(
  "Scope kind",
  "scopeKind",
  "set",
  ["product-line", "series", "expansion", "set"].map((value) => [value]),
)}
<label>Language <input name="languageCode" value="en"></label>
${budget.map(([name, value]) => `<label>${name} <input type="number" name="${name}" value="${value}"></label>`).join("")}
<button type="submit" name="intent" value="preview">Preview batch</button></form>
${
  preview
    ? `<section><p>${preview.planFingerprint}</p>${
        preview.confirmAllowed
          ? `<form method="post" action="/catalog/scopes/sync-batches"><input type="hidden" name="intent" value="confirm"><input type="hidden" name="planFingerprint" value="${preview.planFingerprint}"><button type="submit">Confirm and enqueue</button></form>`
          : ""
      }</section>`
    : ""
}
<section><form method="post" action="/catalog/scopes/sync-batches"><input type="hidden" name="intent" value="retry-unit"><input type="hidden" name="batchId" value="batch-synthetic"><button type="submit">Retry unit</button></form>
<form method="post" action="/catalog/scopes/sync-batches"><input type="hidden" name="intent" value="resume"><input type="hidden" name="batchId" value="batch-synthetic"><button type="submit">Resume batch</button></form></section>`;
}

async function installSyntheticPreviewProbeAdmin(page: Page, admin: SyntheticPreviewProbeAdmin): Promise<void> {
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const body = request.postData();
    const intent = scopeSyncBatchPreviewProbeFormIntent(body, request.headers()["content-type"] ?? null);
    admin.received.push({ method: request.method(), path: url.pathname, intent });
    const html = (content: string) => route.fulfill({ status: 200, contentType: "text/html", body: content });
    const providerMatch = url.pathname.match(/^\/catalog\/providers\/([^/]+)$/);

    // POSTs render their destination directly instead of a redirect.
    const signedIn = url.pathname === "/access/sign-in" && request.method() === "POST";
    if (url.pathname === "/access/sign-in" && !signedIn) {
      return html(
        `<!doctype html><html><body><div id="email-step"><label>Email <input type="email" name="email"></label><button type="button" onclick="document.getElementById('email-step').hidden=true;document.getElementById('password-step').hidden=false">Continue</button></div><form id="password-step" hidden method="post" action="/access/sign-in"><label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form></body></html>`,
      );
    }
    if (signedIn || url.pathname === "/catalog/integrations") {
      return html(
        syntheticPreviewProbeDocument(
          `<h1>Pull provider data, review Source Observations, promote Catalog facts</h1>`,
          {
            loaderData: {
              "catalog/catalog/integrations": admin.profiles
                ? {
                    readModel: syntheticPreviewProbeReadModel(
                      "daily",
                      new URL("/catalog/integrations", url),
                      admin.profiles,
                    ),
                  }
                : {},
            },
          },
        ),
      );
    }
    if (providerMatch && request.method() === "POST") {
      const providerKey = decodeURIComponent(providerMatch[1] ?? "");
      if (intent === "run-provider-refresh") {
        const behavior = admin.runNow.get(providerKey) ?? "succeeded";
        if (behavior !== "swallowed-error") {
          admin.schedules.set(providerKey, {
            lastRunCompletedAt: new Date().toISOString(),
            lastRunStatus: behavior,
            lastRunError:
              behavior === "failed" ? "Provider timed out at https://provider.example.invalid/v1/sets" : null,
          });
        }
      }
    }
    if (providerMatch) {
      const providerKey = decodeURIComponent(providerMatch[1] ?? "");
      const schedule = admin.schedules.get(providerKey);
      // The provider-detail loader seeds providerKey from the path before
      // composing the health surface.
      const detailUrl = new URL(url);
      detailUrl.searchParams.set("providerKey", providerKey);
      const omitted = admin.omitDetailUnits.has(url.searchParams.get("unitKey") ?? "");
      const readModel = admin.profiles
        ? syntheticPreviewProbeReadModel(
            "health",
            detailUrl,
            admin.profiles.filter(
              (profile) => !omitted || profile.ingestionUnitKey !== url.searchParams.get("unitKey"),
            ),
          )
        : null;
      return html(
        syntheticPreviewProbeDocument(
          schedule
            ? `<div data-catalog-provider-refresh-schedule-row="${providerKey}"><form method="post" action="${url.pathname}"><input type="hidden" name="_intent" value="pause-provider-refresh"><button type="submit">Pause</button></form><form method="post" action="${url.pathname}"><input type="hidden" name="_intent" value="run-provider-refresh"><button type="submit">Run now</button></form></div>`
            : "",
          {
            loaderData: {
              "catalog/catalog/providers/$providerKey": {
                ...(readModel ? { readModel } : {}),
                providerRefreshSchedules: schedule ? [{ providerKey, ...schedule }] : [],
              },
            },
          },
        ),
      );
    }
    if (url.pathname === "/catalog/scope-coverage") {
      const productDomain = url.searchParams.get("productDomain") ?? "";
      const inbox = admin.inbox.get(productDomain) ?? null;
      return html(
        syntheticPreviewProbeDocument("<h1>Unmapped scope inbox</h1>", {
          loaderData: {
            "scope-coverage": {
              data: inbox ? { schemaVersion: "scope-coverage-v1", groups: [], ...inbox } : null,
              productDomain,
            },
          },
        }),
      );
    }
    if (url.pathname === "/catalog/scopes/sync-batches" && request.method() === "POST") {
      if (intent !== "preview") return html(syntheticPreviewProbeDocument(syntheticPreviewProbeBatchPage(null), {}));
      const preview = syntheticPreviewProbePreview(new URLSearchParams(body ?? ""));
      return html(
        syntheticPreviewProbeDocument(syntheticPreviewProbeBatchPage(preview), {
          actionData: { "scope-sync-batches": { preview, heldSetResolution: null, error: null } },
        }),
      );
    }
    if (url.pathname === "/catalog/scopes/sync-batches") {
      return html(syntheticPreviewProbeDocument(syntheticPreviewProbeBatchPage(null), {}));
    }
    return route.fulfill({ status: 404, contentType: "text/plain", body: "synthetic route not found" });
  });
}

function syntheticPreviewProbeOptions(
  testInfo: { outputPath: (...segments: string[]) => string },
  overrides: Partial<PreviewProbeOptions> = {},
): PreviewProbeOptions {
  return {
    origin: syntheticPreviewProbeOrigin,
    credentials: { email: "synthetic-admin@example.invalid", password: "synthetic-admin-password" },
    identity: syntheticPreviewProbeIdentity,
    artifactPath: testInfo.outputPath("catalog-scale-probe", "preview.json"),
    deadline: Date.now() + 120_000,
    signIn: signInThroughVisibleForm,
    refreshNavigationTimeoutMs: 10_000,
    refreshSettleTimeoutMs: 1_500,
    refreshPollMs: 250,
    ...overrides,
  };
}

function readPreviewProbeReceiptFile(path: string): ScopeSyncBatchPreviewProbeReceipt {
  return JSON.parse(readFileSync(path, "utf8")) as ScopeSyncBatchPreviewProbeReceipt;
}

test.describe("catalog staging Scope Sync Batch preview probe", () => {
  // Retries would repeat paid discovery refresh and rewrite the receipt, and
  // the configured on-first-retry trace would record the sign-in credential.
  test.describe.configure({ retries: 0 });

  test("captures six unconfirmed previews through visible Admin controls @catalog-staging-preview-probe", async ({
    page,
  }, testInfo) => {
    test.skip(
      !runStagingProviderUat || providerUatJourneyScope !== scopeSyncBatchPreviewProbeJourneyScope,
      "Set CATALOG_STAGING_PROVIDER_UAT=true and CATALOG_STAGING_PROVIDER_UAT_SCOPE=scope-sync-batch-preview-probe.",
    );
    test.setTimeout(uatTestTimeoutMs);
    const receipt = await runScopeSyncBatchPreviewProbe(page, {
      origin: process.env.ADMIN_WEB_URL ?? "",
      credentials: { email: catalogAdminEmail, password: catalogAdminPassword },
      identity: {
        sha: process.env.GITHUB_SHA ?? "",
        runId: process.env.GITHUB_RUN_ID ?? "",
        runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
        retry: testInfo.retry,
      },
      artifactPath: scopeSyncBatchPreviewProbeArtifactPath,
      deadline: Date.now() + uatTestTimeoutMs - previewProbeDeadlineReserveMs,
      signIn: signInThroughVisibleForm,
    });
    expect(receipt.fence.violations).toEqual([]);
    expect(receipt.captureStatus, receipt.incompleteReasons.join("; ")).toBe("complete");
  });

  test("selector resolves only the isolated preview journey", () => {
    expect(providerJourneysForScope(scopeSyncBatchPreviewProbeJourneyScope)).toEqual([]);
    expect(supportedProviderUatJourneyScopes).not.toContain(scopeSyncBatchPreviewProbeJourneyScope);
    expect(previewProbeScopeSkipsMutatingJourney(scopeSyncBatchPreviewProbeJourneyScope)).toBe(true);
    expect(previewProbeScopeSkipsMutatingJourney("one-piece-launch")).toBe(false);
  });

  test("synthetic six-domain capture refreshes each discovery provider once and never sends an execution intent", async ({
    page,
  }, testInfo) => {
    const admin = createSyntheticPreviewProbeAdmin();
    await installSyntheticPreviewProbeAdmin(page, admin);
    const options = syntheticPreviewProbeOptions(testInfo);
    const receipt = await runScopeSyncBatchPreviewProbe(page, options);

    const posts = admin.received.filter((request) => request.method === "POST" && request.path !== "/access/sign-in");
    expect(posts.filter((request) => request.intent === "run-provider-refresh").map((request) => request.path)).toEqual(
      ["/catalog/providers/scrydex", "/catalog/providers/tcgdex", "/catalog/providers/tcgplayer"],
    );
    expect(posts.filter((request) => request.intent === "preview")).toHaveLength(6);
    expect(posts.every((request) => ["run-provider-refresh", "preview"].includes(request.intent ?? ""))).toBe(true);
    expect(receipt.fence.violations).toEqual([]);
    expect(validateScopeSyncBatchPreviewProbeReceipt(receipt, syntheticPreviewProbeIdentity)).toEqual({
      ok: true,
      errors: [],
    });
    expect(receipt.captureStatus, receipt.incompleteReasons.join("; ")).toBe("complete");
    expect(readPreviewProbeReceiptFile(options.artifactPath)).toEqual(receipt);

    const row = (key: string) => receipt.rows.find((candidate) => candidate.rowKey === key)!;
    expect(row("pokemon-en").preview.submitted).toEqual({
      productDomain: "pokemon",
      scopeKind: "expansion",
      languageCode: "en",
    });
    expect(row("pokemon-ja").preview.submitted).toEqual({
      productDomain: "pokemon",
      scopeKind: "expansion",
      languageCode: "ja",
    });
    expect(row("magic").preview.submitted).toEqual({ productDomain: "magic", scopeKind: "set", languageCode: null });
    expect(row("pokemon-ja").roster.languageCoverage).toEqual({
      requested: "ja",
      discoveryLanguages: ["en"],
      gap: true,
    });
    expect(row("pokemon-ja").gaps).toContain("discovery-language-gap:ja");
    expect(row("magic").preview.confirmAllowed).toBe(true);
    expect(row("magic").roster.units.find((unit) => unit.providerKey === "mtgjson")?.disposition).toBe("unsupported");
    expect(row("lorcana").roster.units.map((unit) => unit.providerKey)).toEqual(["tcgplayer"]);
    expect(row("lorcana").preview.eligibleScopeRecords).toMatchObject({ count: 0, completeness: "complete" });
    expect(row("lorcana").preview.eligibleScopeRecords.zeroReason).toContain(
      "No eligible active Catalog Scope Records",
    );
    expect(row("yugioh").preview.eligibleScopeRecords.completeness).toBe("capped");
    expect(row("yugioh").inbox.completeness).toBe("capped");
    expect(row("one-piece").preview.scrydex).toMatchObject({
      participating: true,
      requestEstimate: 24,
      creditLimit: 0,
    });
    expect(row("one-piece").preview.scrydex.refusal).toContain("exceed the configured batch limit (0)");
    expect(row("one-piece").preview.effectiveBudget?.creditedProviderRequestLimits).toEqual({ scrydex: 0 });
    expect(row("one-piece").preview.formBudget).toMatchObject({ scrydexRequestLimit: "0", tcgdexRequestLimit: "1000" });
    expect(receipt.spendDisclosure).toMatchObject({ scrydexRefreshClicked: true, scrydexLiveCallCount: "unknown" });
    expect(receipt.rows.every((candidate) => candidate.preview.wallClock.estimate === "unknown")).toBe(true);
    // Deployed coverage for every production-capable unit, read from the
    // canonical daily inventory and each unit's provider-detail page.
    expect(receipt.rows.every((candidate) => candidate.roster.source === "deployed-admin-profiles")).toBe(true);
    expect(receipt.rows.flatMap((candidate) => candidate.roster.unresolvedUnits)).toEqual([]);
    expect(
      [...new Set(receipt.rows.flatMap((candidate) => candidate.roster.units.map((unit) => unit.unitKey)))].sort(),
    ).toEqual([
      "mtgjson:mtg:single-card:source-observation-import",
      "scrydex:one-piece:single-card:source-observation-import",
      "tcgdex:pokemon:single-card:source-observation-import",
      "tcgplayer:lorcana:single-card:source-observation-import",
      "tcgplayer:mtg:single-card:source-observation-import",
      "tcgplayer:one-piece:single-card:source-observation-import",
      "tcgplayer:pokemon:single-card:source-observation-import",
      "tcgplayer:yugioh:single-card:source-observation-import",
    ]);
    const detailReads = admin.received.filter(
      (request) => request.method === "GET" && request.path.startsWith("/catalog/providers/"),
    );
    expect(detailReads.length).toBeGreaterThan(0);
  });

  test("an omitted provider-detail profile leaves its deployed unit unresolved and the capture incomplete", async ({
    page,
  }, testInfo) => {
    const omittedUnit = "tcgdex:pokemon:single-card:source-observation-import";
    const admin = createSyntheticPreviewProbeAdmin();
    admin.omitDetailUnits.add(omittedUnit);
    await installSyntheticPreviewProbeAdmin(page, admin);
    const receipt = await runScopeSyncBatchPreviewProbe(page, syntheticPreviewProbeOptions(testInfo));

    const posts = admin.received.filter((request) => request.method === "POST" && request.path !== "/access/sign-in");
    expect(posts.filter((request) => request.intent === "run-provider-refresh").map((request) => request.path)).toEqual(
      ["/catalog/providers/scrydex", "/catalog/providers/tcgplayer"],
    );
    for (const rowKey of ["pokemon-en", "pokemon-ja"]) {
      const row = receipt.rows.find((candidate) => candidate.rowKey === rowKey)!;
      expect(row.roster.source).toBe("deployed-admin-profiles");
      expect(row.roster.unresolvedUnits).toEqual([
        {
          providerKey: "tcgdex",
          unitKey: omittedUnit,
          productDomain: "pokemon",
          reason: "provider-detail-profile-stale-selection",
        },
      ]);
      expect(row.gaps).toContain(`roster-unresolved:${omittedUnit}`);
    }
    expect(receipt.captureStatus).toBe("incomplete");
    expect(receipt.incompleteReasons).toEqual([
      `pokemon-en:roster-unresolved:${omittedUnit}`,
      `pokemon-ja:roster-unresolved:${omittedUnit}`,
    ]);
    expect(validateScopeSyncBatchPreviewProbeReceipt(receipt, syntheticPreviewProbeIdentity)).toEqual({
      ok: true,
      errors: [],
    });
  });

  test("request fence refuses confirm, retry-unit, pause and resume; the fence-bypass control reaches the spy", async ({
    page,
  }) => {
    const intentsReaching = async (fenced: boolean) => {
      const admin = createSyntheticPreviewProbeAdmin();
      await installSyntheticPreviewProbeAdmin(page, admin);
      const violations: PreviewProbeFenceViolation[] = [];
      if (fenced) await installScopeSyncBatchPreviewProbeFence(page, violations);
      const click = async (path: string, name: string, method: "goto" | "preview" = "goto") => {
        await page.goto(`${syntheticPreviewProbeOrigin}${path}`);
        if (method === "preview") {
          await page.getByRole("combobox", { name: "Product domain", exact: true }).click();
          await page.getByRole("option", { name: "magic", exact: true }).click();
          const loaded = page.waitForEvent("load");
          await page.getByRole("button", { name: "Preview batch" }).click();
          await loaded;
        }
        await page.getByRole("button", { name, exact: true }).click();
        await page.waitForLoadState("domcontentloaded").catch(() => null);
        await page.waitForTimeout(200);
      };
      await click("/catalog/scopes/sync-batches", "Confirm and enqueue", "preview");
      await click("/catalog/scopes/sync-batches", "Retry unit");
      await click("/catalog/scopes/sync-batches", "Resume batch");
      await click("/catalog/providers/tcgplayer", "Pause");
      await page.unrouteAll({ behavior: "ignoreErrors" });
      return {
        intents: admin.received.filter((request) => request.method === "POST").map((request) => request.intent),
        violations: violations.map((violation) => violation.reason),
      };
    };

    const fenced = await intentsReaching(true);
    expect(fenced.intents).toEqual(["preview"]);
    expect(fenced.violations).toEqual([
      "forbidden-intent:confirm",
      "forbidden-intent:retry-unit",
      "forbidden-intent:resume",
      "forbidden-intent:pause-provider-refresh",
    ]);
    const bypass = await intentsReaching(false);
    expect(bypass.intents).toEqual(["preview", "confirm", "retry-unit", "resume", "pause-provider-refresh"]);
  });

  test("a swallowed or failed run-now never records a refreshed provider", async ({ page }, testInfo) => {
    const admin = createSyntheticPreviewProbeAdmin();
    admin.runNow.set("tcgdex", "swallowed-error");
    admin.runNow.set("scrydex", "failed");
    await installSyntheticPreviewProbeAdmin(page, admin);
    const receipt = await runScopeSyncBatchPreviewProbe(page, syntheticPreviewProbeOptions(testInfo));
    const pokemon = receipt.rows.find((row) => row.rowKey === "pokemon-en")!;
    const onePiece = receipt.rows.find((row) => row.rowKey === "one-piece")!;
    expect(pokemon.refresh.find((result) => result.providerKey === "tcgdex")).toMatchObject({
      status: "unknown",
      reason: "last-run-not-after-click",
      lastRunStatus: "succeeded",
    });
    expect(onePiece.refresh.find((result) => result.providerKey === "scrydex")).toMatchObject({ status: "failed" });
    expect(onePiece.refresh.find((result) => result.providerKey === "scrydex")?.reason).not.toContain("https://");
    expect(receipt.captureStatus).toBe("incomplete");
    expect(receipt.incompleteReasons).toContain("pokemon-en:refresh-unknown:tcgdex");
    expect(validateScopeSyncBatchPreviewProbeReceipt(receipt, syntheticPreviewProbeIdentity).ok).toBe(true);
  });

  test("a retry never refreshes, previews or overwrites the first attempt's receipt", async ({ page }, testInfo) => {
    const admin = createSyntheticPreviewProbeAdmin();
    await installSyntheticPreviewProbeAdmin(page, admin);
    const kept = syntheticPreviewProbeOptions(testInfo, { identity: { ...syntheticPreviewProbeIdentity, retry: 1 } });
    mkdirSync(dirname(kept.artifactPath), { recursive: true });
    writeFileSync(kept.artifactPath, "first-attempt-receipt", "utf8");
    await expect(runScopeSyncBatchPreviewProbe(page, kept)).rejects.toThrow(/refuses retry 1/);
    expect(readFileSync(kept.artifactPath, "utf8")).toBe("first-attempt-receipt");

    const fresh = { ...kept, artifactPath: testInfo.outputPath("retry-without-first", "preview.json") };
    await expect(runScopeSyncBatchPreviewProbe(page, fresh)).rejects.toThrow(/refuses retry 1/);
    const receipt = readPreviewProbeReceiptFile(fresh.artifactPath);
    expect(receipt.identity.retry).toBe(1);
    expect(receipt.captureStatus).toBe("incomplete");
    expect(receipt.incompleteReasons).toEqual(expect.arrayContaining(["retry-refused", "retry-attempt-no-capture"]));
    expect(admin.received).toEqual([]);
  });

  test("missing admin credentials and a non-staging origin fail by name before sign-in", async ({ page }, testInfo) => {
    const admin = createSyntheticPreviewProbeAdmin();
    await installSyntheticPreviewProbeAdmin(page, admin);
    const withheld = syntheticPreviewProbeOptions(testInfo, {
      credentials: { email: "withheld-marker@example.invalid", password: "" },
    });
    await expect(runScopeSyncBatchPreviewProbe(page, withheld)).rejects.toThrow(
      "Scope Sync Batch preview probe refused before sign-in: admin-credential-missing:CATALOG_ADMIN_E2E_PASSWORD.",
    );
    const receiptText = readFileSync(withheld.artifactPath, "utf8");
    expect(receiptText).not.toContain("withheld-marker");
    expect(JSON.parse(receiptText).incompleteReasons).toContain("admin-credential-missing:CATALOG_ADMIN_E2E_PASSWORD");

    const offStaging = syntheticPreviewProbeOptions(testInfo, {
      origin: "https://admin.chasesets.com",
      artifactPath: testInfo.outputPath("off-staging", "preview.json"),
    });
    await expect(runScopeSyncBatchPreviewProbe(page, offStaging)).rejects.toThrow(/origin-not-staging-admin/);
    expect(admin.received).toEqual([]);
  });

  test("trace control: the probe's failing run retains no trace and its uploaded receipt carries no credential", async ({
    page,
  }, testInfo) => {
    test.skip(
      previewProbeTraceControl !== "1" || !previewProbeScopeSelected,
      "Set CATALOG_PREVIEW_PROBE_TRACE_CONTROL=1 and the probe scope for the retained-trace negative control.",
    );
    const admin = createSyntheticPreviewProbeAdmin();
    await installSyntheticPreviewProbeAdmin(page, admin);
    await runScopeSyncBatchPreviewProbe(
      page,
      syntheticPreviewProbeOptions(testInfo, {
        credentials: { email: catalogAdminEmail, password: catalogAdminPassword },
        artifactPath: "artifacts/catalog-scale-probe-trace-control/probe/preview.json",
      }),
    );
    throw new Error("trace control: intentional failure so failure and retry evidence would be retained");
  });
});

test.describe("catalog staging Scope Sync Batch preview probe trace bypass control", () => {
  // Same synthetic sign-in under the default retained-retry trace policy: the
  // positive control proving the trace scan can see the credential markers.
  test.describe.configure({ retries: 1 });

  test("trace bypass control: default retry tracing retains the credential", async ({ page }, testInfo) => {
    test.skip(
      previewProbeTraceControl !== "1" || previewProbeScopeSelected,
      "Set CATALOG_PREVIEW_PROBE_TRACE_CONTROL=1 without the probe scope for the trace bypass control.",
    );
    const admin = createSyntheticPreviewProbeAdmin();
    await installSyntheticPreviewProbeAdmin(page, admin);
    await runScopeSyncBatchPreviewProbe(
      page,
      syntheticPreviewProbeOptions(testInfo, {
        credentials: { email: catalogAdminEmail, password: catalogAdminPassword },
        artifactPath: `artifacts/catalog-scale-probe-trace-control/bypass-${testInfo.retry}/preview.json`,
      }),
    );
    throw new Error("trace bypass control: intentional failure so the retry trace is retained");
  });
});

function previewProbeScopeSkipsMutatingJourney(scope: string): boolean {
  return scope === scopeSyncBatchPreviewProbeJourneyScope;
}

// Whole-game rehearsal (#9220): start previews and confirms without Scrydex;
// paid preview and confirm are separate dispatches. Settle advances exactly the
// requested batch through retry/resume, scope promotion and bulk publish. Every
// decision lives in ./support/whole-game-rehearsal and progress is read back
// from the server, so a killed dispatch is rerun with the same batch id.
const wholeGameDeadlineMarginMs = 120_000;
const wholeGamePollMs = 5_000;

type WholeGameRuntime = Readonly<{ deadlineAt: number; pollMs: number }>;

type WholeGameBatchSnapshot = WholeGameBatchView & Readonly<{ planFingerprint: string }>;

type WholeGameRunIdentity = Pick<WholeGameReceipt, "sha" | "runId" | "runAttempt">;
type WholeGameReceiptSink = (receipt: WholeGameReceipt) => void;
type WholeGameStartMode =
  | Readonly<{ scope: "full-game-start" | "full-game-preview" }>
  | Readonly<{ scope: "full-game-confirm"; approvedFingerprint: string }>;

type WholeGameSettleCounts = {
  -readonly [Key in Exclude<
    keyof NonNullable<WholeGameReceipt["settle"]>,
    "batchStatus" | "units" | "resumed" | "scopeProgress"
  >]: NonNullable<WholeGameReceipt["settle"]>[Key];
};

type WholeGamePublishClassification = Readonly<{
  preview: WholeGamePublishPreview;
  readyDrafts: readonly WholeGamePublishDraft[];
  blockedCount: number;
  blockedByReasonCode: Readonly<Record<WholeGamePublishReasonCode, number>>;
}>;

function isWholeGameJourneyScope(scope: string): scope is WholeGameJourneyScope {
  return (wholeGameJourneyScopes as readonly string[]).includes(scope);
}

function wholeGameRunIdentity(env: NodeJS.ProcessEnv): WholeGameRunIdentity {
  return {
    sha: env.GITHUB_SHA?.trim().toLowerCase() ?? "",
    runId: env.GITHUB_RUN_ID?.trim() ?? "",
    runAttempt: env.GITHUB_RUN_ATTEMPT?.trim() ?? "",
  };
}

async function runWholeGameJourney(
  page: Page,
  scope: WholeGameJourneyScope,
  deadlineAt: number,
  receiptSink: WholeGameReceiptSink,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WholeGameReceipt> {
  const run = wholeGameRunIdentity(env);
  if (scope === "full-game-settle") {
    return wholeGameSettle(
      page,
      parseWholeGameSettleInput(env),
      run,
      { deadlineAt, pollMs: wholeGamePollMs },
      receiptSink,
    );
  }
  const mode: WholeGameStartMode =
    scope === "full-game-confirm" ? { scope, approvedFingerprint: parseApprovedWholeGameFingerprint(env) } : { scope };
  return wholeGameStart(page, parseWholeGameStartInput(env), run, mode);
}

async function signInWholeGame(
  page: Page,
  target: string,
  fixture?: Readonly<{ origin: string; credentials: SignInCredentials }>,
): Promise<void> {
  if (target !== wholeGameStagingOrigin) throw new WholeGameRehearsalRefusal("staging-origin-required");
  if (fixture) {
    try {
      const origin = new URL(fixture.origin);
      if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.origin !== fixture.origin) {
        throw new WholeGameRehearsalRefusal("staging-origin-required");
      }
    } catch {
      throw new WholeGameRehearsalRefusal("staging-origin-required");
    }
  }
  const assertOrigin = fixture
    ? (url: string) => {
        if (new URL(url).origin !== fixture.origin) throw new WholeGameRehearsalRefusal("staging-origin-required");
      }
    : assertWholeGameOrigin;
  let originRefused = false;
  const assertAttemptOrigin = (url: string) => {
    if (originRefused) throw new WholeGameRehearsalRefusal("staging-origin-required");
    assertOrigin(url);
  };
  // Routes block intercepted requests, but HTTP redirect hops bypass routing.
  // The request-event ancestry audit detects drift and refuses the journey;
  // it cannot prevent a 307 from forwarding the credential body before refusal.
  const observeRequest = (request: Request) => {
    if (request.isNavigationRequest() || request.method() !== "GET") {
      try {
        for (let hop: Request | null = request; hop; hop = hop.redirectedFrom()) assertOrigin(hop.url());
      } catch {
        originRefused = true;
      }
    }
  };
  const fenceRequest = async (route: Route) => {
    const request = route.request();
    if (request.isNavigationRequest() || request.method() !== "GET") {
      try {
        assertAttemptOrigin(request.url());
      } catch {
        originRefused = true;
        return route.abort("blockedbyclient");
      }
    }
    return route.fallback();
  };
  page.on("request", observeRequest);
  try {
    await page.route("**/*", fenceRequest);
    await signInThroughVisibleForm(page, assertAttemptOrigin, fixture?.credentials, fixture?.origin);
    assertAttemptOrigin(page.url());
  } catch (error) {
    if (originRefused) throw new WholeGameRehearsalRefusal("staging-origin-required");
    throw error;
  } finally {
    page.off("request", observeRequest);
    await page.unroute("**/*", fenceRequest);
  }
}

function writeWholeGameReceipt(receipt: WholeGameReceipt): void {
  const errors = validateWholeGameReceipt(receipt);
  if (errors.length > 0) throw new Error(`Whole-game receipt failed schema validation: ${errors.join(", ")}.`);
  mkdirSync(dirname(wholeGameReceiptPath), { recursive: true });
  writeFileSync(wholeGameReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
}

async function gotoWholeGamePage(page: Page, path: string, runtime?: WholeGameRuntime): Promise<void> {
  if (page.url() !== "about:blank") assertWholeGameOrigin(page.url());
  const timeout = wholeGameRemainingMs(runtime, pageReadyTimeoutMs);
  await page.goto(`${wholeGameStagingOrigin}${path}`, { waitUntil: "domcontentloaded", timeout });
  assertWholeGameOrigin(page.url());
  await expectAdminPageReady(page, wholeGameRemainingMs(runtime, pageReadyTimeoutMs));
}

// admin-web marks <html data-admin-web-hydrated="true"> once React has hydrated. The Corten admin
// (a page carrying Corten's `corten-shell` meta) draws plain forms on the server, so its page is
// ready once parsed: its module scripts run before DOMContentLoaded.
async function expectAdminPageReady(page: Page, timeout: number): Promise<void> {
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.adminWebHydrated === "true" ||
      (document.readyState !== "loading" && document.querySelector('meta[name="corten-shell"]') !== null),
    undefined,
    { timeout },
  );
}

async function isCortenAdminPage(page: Page): Promise<boolean> {
  return (await page.locator('meta[name="corten-shell"]').count()) > 0;
}

// admin-web's design-system Select keeps its value in a hidden input; the Corten admin draws a
// native <select> under the same name.
async function namedFormControl(form: Locator, name: string): Promise<Locator> {
  const input = form.locator(`input[name=${cssString(name)}]`);
  return (await input.count()) > 0 ? input : form.locator(`select[name=${cssString(name)}]`);
}

// Reads through the signed-in page so the admin-web proxy, session and any
// fixture route apply exactly as they do for the UI.
function wholeGameRemainingMs(runtime: WholeGameRuntime | undefined, limit = syncTimeoutMs): number {
  const remaining = runtime ? runtime.deadlineAt - Date.now() : limit;
  if (remaining <= 0) throw new WholeGameDeadlineReached();
  return Math.min(remaining, limit);
}

async function clickWholeGameControl(page: Page, control: Locator, runtime?: WholeGameRuntime): Promise<void> {
  assertWholeGameOrigin(page.url());
  await control.click({ timeout: wholeGameRemainingMs(runtime, controlActionTimeoutMs) });
}

async function readWholeGameJson<T>(page: Page, path: string, runtime?: WholeGameRuntime): Promise<T> {
  if (!path.startsWith("/api/catalog/") || path.includes("..")) {
    throw new WholeGameRehearsalRefusal("unsafe-catalog-read");
  }
  assertWholeGameOrigin(page.url());
  const remaining = wholeGameRemainingMs(runtime);
  const result = await readBeforeWholeGameDeadline(Date.now() + remaining, () =>
    page.evaluate(
      async ({ target, remaining }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        try {
          const response = await fetch(target, {
            credentials: "same-origin",
            redirect: "error",
            signal: controller.signal,
            headers: { accept: "application/json" },
          });
          return {
            ok: response.ok,
            status: response.status,
            body: response.ok ? ((await response.json()) as unknown) : null,
          };
        } catch (error) {
          if (controller.signal.aborted) return { ok: false, status: 0, body: null };
          throw error;
        } finally {
          clearTimeout(timer);
        }
      },
      { target: path, remaining },
    ),
  );
  if (result.status === 0) throw new WholeGameDeadlineReached();
  if (!result.ok) throw new WholeGameRehearsalRefusal(`catalog-read-${result.status}`);
  return result.body as T;
}

async function readWholeGameBatch(
  page: Page,
  batchId: string,
  runtime?: WholeGameRuntime,
): Promise<WholeGameBatchSnapshot> {
  const batch = await readWholeGameJson<WholeGameBatchSnapshot>(
    page,
    `/api/catalog/scope-sync-batches/${encodeURIComponent(batchId)}`,
    runtime,
  );
  assertRequestedBatch(batchId, batch.batchId);
  return batch;
}

function wholeGameQuery(values: Readonly<Record<string, string | null>>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== null) query.set(key, value);
  return query.toString();
}

function cssString(value: string): string {
  return JSON.stringify(value);
}

async function chooseDesignSystemSelect(
  page: Page,
  form: Locator,
  label: string,
  name: string,
  value: string,
): Promise<void> {
  const selectSelector = `select[name=${cssString(name)}]`;
  const native = form.locator(selectSelector);
  if (
    (await form.locator(`input[type="hidden"][name=${cssString(name)}]`).count()) === 0 &&
    (await native.count()) === 1
  ) {
    // A filter's `has` locator is matched from inside each label, so it names only the select;
    // rooting it at the form would ask for the form below the label and match nothing.
    await expect(form.locator("label").filter({ has: page.locator(selectSelector) })).toContainText(label);
    // selectOption waits for a missing option until the test times out (the config sets no
    // actionTimeout), which outlives the job and leaves no receipt. Refuse before any POST.
    if ((await native.locator(`option[value=${cssString(value)}]`).count()) !== 1) {
      throw new WholeGameRehearsalRefusal(
        name === "productDomain" ? "product-domain-unavailable" : "form-option-unavailable",
      );
    }
    await native.selectOption(value, { timeout: controlActionTimeoutMs });
    await expect(native).toHaveValue(value);
    return;
  }
  await form.getByLabel(label, { exact: true }).click();
  await page.getByRole("option", { name: value, exact: true }).click();
  await expect(form.locator(`input[type="hidden"][name=${cssString(name)}]`)).toHaveValue(value);
}

async function wholeGameStart(
  page: Page,
  input: WholeGameStartInput,
  run: WholeGameRunIdentity,
  mode: WholeGameStartMode = { scope: "full-game-start" },
): Promise<WholeGameReceipt> {
  await gotoWholeGamePage(page, "/catalog/scopes/sync-batches");
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Preview batch", exact: true }) });
  await expect(form).toHaveCount(1, { timeout: pageReadyTimeoutMs });
  await expect(await namedFormControl(form, "selectionMode")).toHaveValue("matching-scope");
  await expect(await namedFormControl(form, "scopeKind")).toHaveValue("set");
  await chooseDesignSystemSelect(page, form, "Product domain", "productDomain", input.productDomain);
  if (input.productDomain === "pokemon") {
    await chooseDesignSystemSelect(page, form, "Scope kind", "scopeKind", "expansion");
  }
  await form
    .getByLabel("Language", { exact: true })
    .fill(input.languageCode ?? "", { timeout: controlActionTimeoutMs });
  const budgetFields: readonly (readonly [string, number])[] = [
    ["Scopes per worker turn", input.budget.maxScopesPerTurn],
    ["TCGdex request limit", input.budget.tcgdexRequestLimit],
    ["Scrydex rate request limit", input.budget.scrydexRateRequestLimit],
    ["Scrydex credit limit", input.budget.scrydexRequestLimit],
    ["Circuit-breaker failures", input.budget.providerFailureThreshold],
  ];
  for (const [label, value] of budgetFields) {
    await form.getByLabel(label, { exact: true }).fill(String(value), { timeout: controlActionTimeoutMs });
  }
  await clickWholeGameControl(page, form.getByRole("button", { name: "Preview batch", exact: true }));

  assertWholeGameOrigin(page.url());
  const preview = await readRenderedBatchPreview(page);
  const { planFingerprint, scopeCount, providers, confirmAllowed } = preview;
  const { scrydexRequestLimit } = input.budget;
  const receipt = {
    schemaVersion: wholeGameReceiptSchemaVersion,
    journeyScope: mode.scope,
    ...run,
    preview: { planFingerprint, scopeCount, providers },
    settle: null,
  } as const;
  const previewEvidence = { ...receipt.preview, confirmAllowed, scrydexRequestLimit };
  const refusal = mode.scope === "full-game-confirm" ? null : startConfirmationRefusal(preview, input.budget);
  if (refusal === "preview-not-confirmable" || (mode.scope === "full-game-preview" && !confirmAllowed)) {
    const blockerCodes = await readWholeGamePreviewBlockerCodes(page);
    const safeScopeCount = Number.isSafeInteger(scopeCount) && scopeCount <= 5000 ? scopeCount : "unavailable";
    const message = mode.scope === "full-game-preview" ? "preview not confirmable" : "start refused before confirm";
    console.log(
      `Catalog whole-game ${message}: scope count=${safeScopeCount}; blocker codes=${blockerCodes.join(",") || "unavailable"}.`,
    );
  }
  if (mode.scope === "full-game-preview") {
    const scrydex = providers.filter(({ providerKey }) => providerKey === "scrydex");
    const zeroSpend =
      scrydexRequestLimit === 0 &&
      scrydex.length <= 1 &&
      scrydex.every(({ units, plannedRequests }) => units === 0 && plannedRequests === 0);
    if (zeroSpend) {
      const emptyBlockedPreview = refusal === "preview-empty" && scopeCount === 0 && !confirmAllowed;
      if (refusal && refusal !== "preview-not-confirmable" && !emptyBlockedPreview) {
        throw new WholeGameRehearsalRefusal(refusal);
      }
    } else {
      assertPaidWholeGamePreview(preview);
    }
    return { ...receipt, batchId: null, state: "previewed", preview: previewEvidence };
  }

  let confirm = page.getByRole("button", { name: "Confirm and enqueue", exact: true });
  if (mode.scope === "full-game-confirm") {
    assertPaidWholeGameConfirmation(preview, mode.approvedFingerprint, scrydexRequestLimit);
    const confirmationForm = page.locator("form").filter({ has: confirm });
    if (
      (await confirmationForm.count()) !== 1 ||
      (await confirmationForm.locator('input[name="planFingerprint"]').inputValue()) !== planFingerprint ||
      (await confirmationForm.locator('input[name="scrydexRequestLimit"]').inputValue()) !== String(scrydexRequestLimit)
    ) {
      throw new WholeGameRehearsalRefusal("scrydex-confirm-form-mismatch");
    }
    confirm = confirmationForm.getByRole("button", { name: "Confirm and enqueue", exact: true });
  } else if (refusal) throw new WholeGameRehearsalRefusal(refusal);
  assertWholeGameOrigin(page.url());
  await clickWholeGameControl(page, confirm);
  await page.waitForURL(/[?&]batchId=/, { timeout: syncTimeoutMs });
  const batchId = new URL(page.url()).searchParams.get("batchId") ?? "";
  const batch = await readWholeGameBatch(page, batchId);
  if (batch.planFingerprint !== preview.planFingerprint) {
    throw new WholeGameRehearsalRefusal("confirmed-fingerprint-mismatch");
  }
  return {
    ...receipt,
    batchId,
    state: "confirmed",
    preview: mode.scope === "full-game-confirm" ? previewEvidence : receipt.preview,
  };
}

async function readWholeGamePreviewBlockerCodes(page: Page): Promise<readonly string[]> {
  // Log only known Catalog codes, never the adjacent blocker descriptions or HTML.
  const codes = [
    "empty-selection",
    "scope-inactive",
    "mapping-missing",
    "scope-planning-blocked",
    "provider-request-budget-exceeded",
    "credited-provider-estimate-unavailable",
    "credited-provider-budget-exceeded",
    "provider-circuit-open",
  ];
  try {
    const heading = page.getByRole("heading", { name: "Preview", exact: true });
    if ((await heading.count()) !== 1) return [];
    const banners = heading.locator("xpath=ancestor::section[1]").locator('[role="alert"], [role="status"]');
    const titles = banners.locator("xpath=(.//p)[1]");
    const present = await Promise.all(
      codes.map(
        async (code) =>
          (await titles
            .and(page.getByText(code, { exact: true }))
            .filter({ visible: true })
            .count()) > 0,
      ),
    );
    return codes.filter((_, index) => present[index]);
  } catch {
    return [];
  }
}

async function readRenderedBatchPreview(page: Page): Promise<WholeGamePreviewRecord> {
  await expect(
    page.locator("dl > div").filter({ has: page.locator("dt", { hasText: /^Plan fingerprint$/ }) }),
  ).toBeVisible({ timeout: syncTimeoutMs });
  const rows = await page
    .locator("dl > div")
    .evaluateAll((entries) =>
      entries.map((entry) => [
        entry.querySelector("dt")?.textContent?.trim() ?? "",
        entry.querySelector("dd")?.textContent?.trim() ?? "",
      ]),
    );
  const value = (key: string) => rows.find(([rowKey]) => rowKey === key)?.[1] ?? "";
  const providers = rows.flatMap(([key, rowValue]) => {
    const match = /^(.+) units \/ requests$/.exec(key ?? "");
    return match?.[1] ? [parseProviderParticipation(match[1], rowValue ?? "")] : [];
  });
  return {
    planFingerprint: value("Plan fingerprint"),
    scopeCount: /^\d+$/.test(value("Scope count")) ? Number(value("Scope count")) : Number.NaN,
    confirmAllowed: await page.getByRole("button", { name: "Confirm and enqueue", exact: true }).isVisible(),
    providers,
  };
}

async function wholeGameSettle(
  page: Page,
  input: WholeGameSettleInput,
  run: WholeGameRunIdentity,
  runtime: WholeGameRuntime,
  receiptSink: WholeGameReceiptSink,
): Promise<WholeGameReceipt> {
  const batchPath = `/catalog/scopes/sync-batches?${wholeGameQuery({ batchId: input.batchId })}`;
  let batch: WholeGameBatchSnapshot;
  try {
    await gotoWholeGamePage(page, batchPath, runtime);
    batch = await readWholeGameBatch(page, input.batchId, runtime);
  } catch (error) {
    if (
      error instanceof WholeGameDeadlineReached ||
      (error instanceof Error && error.name === "TimeoutError" && Date.now() >= runtime.deadlineAt)
    ) {
      return {
        schemaVersion: wholeGameReceiptSchemaVersion,
        journeyScope: "full-game-settle",
        ...run,
        batchId: input.batchId,
        state: "running",
        preview: null,
        settle: null,
      };
    }
    throw error;
  }
  const step = planWholeGameSettle(batch, input);
  const counts: WholeGameSettleCounts = {
    retriedUnits: 0,
    scopesPromoted: 0,
    promoteJobsSubmitted: 0,
    promoteJobsAdopted: 0,
    promotedThisDispatch: 0,
    promotedOutcomes: 0,
    promotedWithoutCatalogItem: 0,
    blueprints: 0,
    publishFilters: 0,
    publishPreviewed: 0,
    published: 0,
    readyRemaining: 0,
    draftsRemaining: null,
    draftsBlocked: null,
    draftsBlockedByReasonCode: null,
  };
  let resumed = false;
  const scopeProgress: WholeGameScopeProgress[] = [];
  const unitCount = (state: WholeGameBatchView["units"][number]["state"]) =>
    batch.units.filter((unit) => unit.state === state).length;
  const receipt = (state: WholeGameReceipt["state"]): WholeGameReceipt => ({
    schemaVersion: wholeGameReceiptSchemaVersion,
    journeyScope: "full-game-settle",
    ...run,
    batchId: input.batchId,
    state,
    preview: null,
    settle: {
      batchStatus: batch.status,
      units: {
        queued: unitCount("queued"),
        running: unitCount("running"),
        completed: unitCount("completed"),
        failed: unitCount("failed"),
        cancelled: unitCount("cancelled"),
      },
      resumed,
      ...counts,
      scopeProgress,
    },
  });

  try {
    if (step.kind === "exit-running") return receipt("running");
    if (step.kind === "exit-cancelled") return receipt("cancelled");
    if (step.kind === "resume") {
      await submitBatchCommand(page, input.batchId, { intent: "resume" }, "Resume batch", runtime);
      resumed = true;
      return receipt("running");
    }
    if (step.kind === "retry-failed-units") {
      for (const scopeRecordId of step.scopeRecordIds) {
        await gotoWholeGamePage(page, batchPath, runtime);
        await submitBatchCommand(page, input.batchId, { intent: "retry-unit", scopeRecordId }, "Retry unit", runtime);
        counts.retriedUnits += 1;
      }
      return receipt("running");
    }

    const observedJobs: WholeGamePromoteJob[] = [];
    const convergedJobs = new Map<string, WholeGamePromoteJob[]>();
    const history = new Map<string, readonly WholeGamePromoteJob[]>();
    for (const scopeRecordId of step.scopeRecordIds) {
      const progress: WholeGameScopeProgress = {
        scopeRecordId,
        state: "pending",
        completedJobsObserved: 0,
        promotedOutcomes: 0,
        jobIds: [],
        startedAt: new Date().toISOString(),
        waitStartedAt: null,
        finishedAt: null,
        deadlineAt: new Date(runtime.deadlineAt).toISOString(),
        readyRemaining: null,
        changedPromotedRemaining: null,
      };
      scopeProgress.push(progress);
      const completed = [
        ...(await readAllCompletedPromoteJobs(scopeRecordId, (cursor) =>
          readWholeGameJson<WholeGameJobPage>(page, promoteJobsPath(scopeRecordId, "completed", cursor), runtime),
        )),
      ];
      history.set(scopeRecordId, completed);
      progress.completedJobsObserved = completed.length;
      progress.promotedOutcomes = promotedCatalogItems(completed).promotedOutcomes;
      counts.promotedOutcomes = promotedCatalogItems([...history.values()].flat()).promotedOutcomes;
      let converged = false;
      while (!converged) {
        const passJobs: WholeGamePromoteJob[] = [];
        const active = await readActivePromoteJobs(page, scopeRecordId, runtime);
        const checkpoint = scopePromotionCheckpoint(scopeRecordId, completed);
        let changedCandidates = 1;
        if (active.length === 0 && checkpoint) {
          progress.readyRemaining = await readReadyCandidateCount(page, scopeRecordId, [checkpoint], runtime);
          progress.changedPromotedRemaining = await readReadyCandidateCount(
            page,
            scopeRecordId,
            [checkpoint],
            runtime,
            "promoted",
          );
          changedCandidates = progress.readyRemaining + progress.changedPromotedRemaining;
        }
        const plan = planScopePromotion(scopeRecordId, active, completed, changedCandidates);
        if (plan.kind === "reuse-completed-job") {
          progress.jobIds = plan.jobIds;
          convergedJobs.set(scopeRecordId, [checkpoint!]);
          converged = true;
          break;
        }
        const jobIds =
          plan.kind === "adopt-active-job"
            ? plan.jobIds
            : [await submitPromoteAllReady(page, scopeRecordId, active, runtime)];
        if (plan.kind === "adopt-active-job") counts.promoteJobsAdopted += jobIds.length;
        else counts.promoteJobsSubmitted += 1;
        progress.state = "promotion-running";
        progress.jobIds = jobIds;
        progress.waitStartedAt = new Date().toISOString();
        for (const jobId of jobIds) {
          const job = await waitForPromoteJob(page, jobId, runtime);
          if (!job) return receipt("running");
          if (
            job.status === "failed" ||
            !job.result ||
            job.result.failed ||
            job.result.outcomes.some((outcome) => outcome.status === "failed")
          ) {
            receiptSink({ ...receipt("failed"), promotionFailure: wholeGamePromotionFailure(job) });
            throw new WholeGameRehearsalRefusal("scope-promotion-failed");
          }
          if (job.promotionApplicationVersion !== 1)
            throw new WholeGameRehearsalRefusal("promoted-catalog-item-unresolved");
          observedJobs.push(job);
          passJobs.push(job);
          completed.push(job);
          progress.completedJobsObserved = new Set(completed.map((entry) => entry.jobId)).size;
          progress.promotedOutcomes = promotedCatalogItems(completed).promotedOutcomes;
          counts.promotedOutcomes = promotedCatalogItems([...history.values()].flat()).promotedOutcomes;
          counts.promotedThisDispatch = promotedCatalogItems(observedJobs).promotedOutcomes;
        }
        converged = passJobs.every((job) => job.result?.promoted === 0);
        if (converged) convergedJobs.set(scopeRecordId, passJobs);
      }
      progress.state = "converged";
      progress.finishedAt = new Date().toISOString();
      counts.scopesPromoted += 1;
    }

    // Publication is derived on every settle from every completed promote job of
    // the batch's scopes, including jobs from earlier dispatches.
    const jobs: WholeGamePromoteJob[] = [];
    for (const scopeRecordId of new Set(step.scopeRecordIds)) {
      jobs.push(
        ...(await readAllCompletedPromoteJobs(scopeRecordId, (cursor) =>
          readWholeGameJson<WholeGameJobPage>(page, promoteJobsPath(scopeRecordId, "completed", cursor), runtime),
        )),
      );
    }
    const projected: WholeGameProjectedApplication[] = [];
    for (const scopeRecordId of new Set(step.scopeRecordIds)) {
      projected.push(...(await readProjectedApplications(page, scopeRecordId, runtime)));
    }
    const promoted = promotedCatalogItems(jobs, projected);
    counts.promotedOutcomes = promoted.promotedOutcomes;
    counts.promotedWithoutCatalogItem = promoted.promotedWithoutCatalogItem;
    if (counts.promotedWithoutCatalogItem > 0) throw new WholeGameRehearsalRefusal("promoted-catalog-item-unresolved");
    const blueprintIds = new Set<string>();
    const createdDrafts: WholeGamePublishDraft[] = [];
    let draftsRemaining = 0;
    for (const catalogItemId of promoted.catalogItemIds) {
      const item = await readPromotedCatalogItem(page, catalogItemId, runtime);
      blueprintIds.add(item.blueprint_id);
      if (item.status !== "draft") continue;
      draftsRemaining += 1;
      if (promoted.createdCatalogItemIds.has(catalogItemId)) {
        createdDrafts.push({ catalogItemId, blueprintId: item.blueprint_id });
      }
    }
    counts.blueprints = blueprintIds.size;
    counts.draftsRemaining = draftsRemaining;
    counts.draftsBlocked = 0;
    counts.draftsBlockedByReasonCode = emptyWholeGameBlockedReasonCounts();
    // Keep Corten's form-encoded GET preview below ordinary request-line limits (232 IDs will not fit).
    const publishBatchSize = 40;
    // Preview and submit each batch in order. Publication-precondition blocks
    // are withheld; display-identity blocks remain submitted because the
    // Catalog command can repair those states.
    for (let offset = 0; offset < createdDrafts.length; offset += publishBatchSize) {
      const drafts = createdDrafts.slice(offset, offset + publishBatchSize);
      const classification = await previewWholeGameCatalogItems(page, drafts, runtime);
      counts.publishPreviewed += 1;
      counts.draftsBlocked = (counts.draftsBlocked ?? 0) + classification.blockedCount;
      const blockedByReasonCode: Record<WholeGamePublishReasonCode, number> =
        counts.draftsBlockedByReasonCode ?? emptyWholeGameBlockedReasonCounts();
      for (const reasonCode of wholeGamePublishReasonCodes) {
        blockedByReasonCode[reasonCode] += classification.blockedByReasonCode[reasonCode];
      }
      counts.draftsBlockedByReasonCode = blockedByReasonCode;
      counts.draftsRemaining! -= classification.blockedCount;
      if (classification.readyDrafts.length === 0) continue;
      // Retain the receipt field name for existing readers; it counts explicit-ID publish selections.
      counts.publishFilters += 1;
      const jobId = await submitWholeGamePublish(
        page,
        classification.readyDrafts.map((draft) => draft.catalogItemId),
        runtime,
      );
      await waitForWholeGamePublishJob(page, jobId, runtime);
      for (const { catalogItemId } of classification.readyDrafts) {
        const item = await readPublishedCatalogItem(page, catalogItemId, runtime);
        if (item.status !== "active") throw new WholeGameRehearsalRefusal("promoted-draft-not-published");
        counts.published += 1;
        counts.draftsRemaining -= 1;
      }
    }
    if (counts.draftsRemaining > 0) throw new WholeGameRehearsalRefusal("preexisting-promoted-drafts-not-selected");

    for (const scopeRecordId of step.scopeRecordIds) {
      counts.readyRemaining += await readReadyCandidateCount(
        page,
        scopeRecordId,
        convergedJobs.get(scopeRecordId) ?? [],
        runtime,
      );
    }
    if (counts.readyRemaining === 0 && counts.draftsRemaining === 0 && counts.draftsBlocked === 0) {
      return receipt("settled");
    }
    if (counts.readyRemaining === 0 && counts.draftsRemaining === 0 && (counts.draftsBlocked ?? 0) > 0) {
      const blockedReceipt = receipt("blocked");
      receiptSink(blockedReceipt);
      throw new WholeGameRehearsalRefusal("promoted-drafts-blocked");
    }
    return receipt("running");
  } catch (error) {
    if (
      error instanceof WholeGameDeadlineReached ||
      (error instanceof Error && error.name === "TimeoutError" && Date.now() >= runtime.deadlineAt)
    )
      return receipt("running");
    throw error;
  }
}

function promoteJobsPath(scopeRecordId: string, status: "active" | "completed", cursor: string | null = null): string {
  return `/api/catalog/source-observations/bulk-jobs/active?${wholeGameQuery({
    scopeRecordId,
    kind: "merge-candidate-promote",
    status: status === "completed" ? "completed" : null,
    cursor,
  })}`;
}

async function readPromotedCatalogItem(page: Page, catalogItemId: string, runtime: WholeGameRuntime) {
  const item = await readWholeGameJson<{ catalog_item_id: string; blueprint_id: string | null; status: string }>(
    page,
    `/api/catalog/items/${encodeURIComponent(catalogItemId)}`,
    runtime,
  );
  if (item.catalog_item_id !== catalogItemId) throw new WholeGameRehearsalRefusal("catalog-item-mismatch");
  if (!item.blueprint_id || !["draft", "active", "archived", "removed"].includes(item.status)) {
    throw new WholeGameRehearsalRefusal("promoted-catalog-item-unresolved");
  }
  return { blueprint_id: item.blueprint_id, status: item.status };
}

// A completed publish job can finish before the item read reflects it, so a
// draft gets a bounded number of re-reads, each still held to the settle
// deadline by readWholeGameJson; any other status answers at once.
async function readPublishedCatalogItem(page: Page, catalogItemId: string, runtime: WholeGameRuntime) {
  const attempts = 24;
  let item = await readPromotedCatalogItem(page, catalogItemId, runtime);
  for (let attempt = 1; item.status === "draft" && attempt < attempts; attempt += 1) {
    await page.waitForTimeout(runtime.pollMs);
    item = await readPromotedCatalogItem(page, catalogItemId, runtime);
  }
  return item;
}
async function readActivePromoteJobs(
  page: Page,
  scopeRecordId: string,
  runtime?: WholeGameRuntime,
): Promise<readonly WholeGamePromoteJob[]> {
  return (await readWholeGameJson<WholeGameJobPage>(page, promoteJobsPath(scopeRecordId, "active"), runtime)).items;
}

async function readReadyCandidateCount(
  page: Page,
  scopeRecordId: string,
  convergedJobs: readonly WholeGamePromoteJob[],
  runtime?: WholeGameRuntime,
  status: "ready" | "promoted" = "ready",
): Promise<number> {
  // Historical dispositions are reusable only until the candidate changes.
  // Approved candidates use the stored `promoted` status, including unapplied approvals.
  const checkpoint = scopePromotionCheckpoint(scopeRecordId, convergedJobs);
  const checkpointAt = Date.parse(checkpoint?.createdAt ?? "");
  const checkpointCandidates = new Set(checkpoint?.result?.outcomes.map((outcome) => outcome.candidateId) ?? []);
  const referenceOnly = new Map(
    convergedJobs.flatMap((job) =>
      job.scopeRecordId === scopeRecordId &&
      job.kind === "merge-candidate-promote" &&
      job.status === "completed" &&
      job.promotionApplicationVersion === 1 &&
      job.result?.promoted === 0 &&
      !job.result.failed
        ? job.result.outcomes.flatMap((outcome) =>
            outcome.status === "skipped-not-eligible" && outcome.disposition === "reference-only" && outcome.candidateId
              ? [[outcome.candidateId, Date.parse(job.createdAt ?? "")] as const]
              : [],
          )
        : [],
    ),
  );
  const seen = new Set<string>();
  let total: number | undefined;
  let remaining = 0;
  for (let offset = 0; ; ) {
    const result = await readWholeGameJson<{
      total: number;
      items: readonly { candidate_id: string; updated_at: string }[];
    }>(
      page,
      `/api/catalog/source-observations/merge-candidates?${wholeGameQuery({ scopeRecordId, status, limit: "100", offset: String(offset) })}`,
      runtime,
    );
    if (!Number.isSafeInteger(result.total) || result.total < 0 || (total !== undefined && total !== result.total))
      throw new WholeGameRehearsalRefusal("ready-candidates-incomplete");
    total = result.total;
    for (const candidate of result.items) {
      if (!candidate.candidate_id || seen.has(candidate.candidate_id))
        throw new WholeGameRehearsalRefusal("ready-candidates-incomplete");
      seen.add(candidate.candidate_id);
      // An edit after job creation invalidates its disposition; unknown dates fail closed.
      const unchanged =
        status === "promoted"
          ? checkpointCandidates.has(candidate.candidate_id) && Date.parse(candidate.updated_at) < checkpointAt
          : Date.parse(candidate.updated_at) <= (referenceOnly.get(candidate.candidate_id) ?? Number.NEGATIVE_INFINITY);
      if (!unchanged) remaining += 1;
    }
    offset += result.items.length;
    if (offset > total || (offset < total && result.items.length === 0))
      throw new WholeGameRehearsalRefusal("ready-candidates-incomplete");
    if (offset === total) return remaining;
  }
}

// Every promoted candidate's projected application in the scope. Completed
// promote jobs are age-swept, so these are what keep an application's Catalog
// Item publishable after the job that reported it is gone.
async function readProjectedApplications(
  page: Page,
  scopeRecordId: string,
  runtime?: WholeGameRuntime,
): Promise<readonly WholeGameProjectedApplication[]> {
  const rows = new Map<string, WholeGameProjectedApplication>();
  let total: number | undefined;
  for (let offset = 0; ; ) {
    const result = await readWholeGameJson<{
      total: number;
      items: readonly (WholeGameProjectedApplication & { scope_record_id?: string })[];
    }>(
      page,
      `/api/catalog/source-observations/merge-candidates?${wholeGameQuery({ scopeRecordId, status: "promoted", limit: "100", offset: String(offset) })}`,
      runtime,
    );
    if (!Number.isSafeInteger(result.total) || result.total < 0 || (total !== undefined && total !== result.total))
      throw new WholeGameRehearsalRefusal("promoted-candidates-incomplete");
    total = result.total;
    for (const candidate of result.items) {
      if (
        !candidate.candidate_id ||
        rows.has(candidate.candidate_id) ||
        (candidate.scope_record_id !== undefined && candidate.scope_record_id !== scopeRecordId)
      )
        throw new WholeGameRehearsalRefusal("promoted-candidates-incomplete");
      rows.set(candidate.candidate_id, {
        candidate_id: candidate.candidate_id,
        applied_catalog_item_id: candidate.applied_catalog_item_id ?? null,
        applied_mode: candidate.applied_mode ?? null,
        application_approval_version: candidate.application_approval_version ?? null,
        application_plan_fingerprint: candidate.application_plan_fingerprint ?? null,
      });
    }
    offset += result.items.length;
    if (offset > total || (offset < total && result.items.length === 0))
      throw new WholeGameRehearsalRefusal("promoted-candidates-incomplete");
    if (offset === total) return [...rows.values()];
  }
}

// Acts only through the form carrying the requested batch id, so another batch
// rendered on the same page is never retried or resumed.
async function submitBatchCommand(
  page: Page,
  batchId: string,
  fields: Readonly<Record<string, string>>,
  label: string,
  runtime?: WholeGameRuntime,
): Promise<void> {
  assertWholeGameOrigin(page.url());
  let form = page.locator("form").filter({ has: page.locator(`input[name="batchId"][value=${cssString(batchId)}]`) });
  for (const [name, value] of Object.entries(fields)) {
    form = form.filter({ has: page.locator(`input[name=${cssString(name)}][value=${cssString(value)}]`) });
  }
  // The batch DataTable renders a desktop and a mobile copy; act on the one shown.
  form = form.filter({ visible: true });
  await expect(form).toHaveCount(1, { timeout: pageReadyTimeoutMs });
  assertWholeGameOrigin(page.url());
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === "POST" &&
        new URL(candidate.url()).pathname.startsWith("/catalog/scopes/sync-batches"),
      { timeout: wholeGameRemainingMs(runtime) },
    ),
    clickWholeGameControl(page, form.getByRole("button", { name: label, exact: true }), runtime),
  ]);
  if (response.status() >= 400) throw new WholeGameRehearsalRefusal(`batch-command-${response.status()}`);
  const batch = await readWholeGameBatch(page, batchId, runtime);
  const effectObserved =
    fields.intent === "resume"
      ? batch.status !== "cancelled"
      : batch.units.some((unit) => unit.scopeRecordId === fields.scopeRecordId && unit.state !== "failed");
  if ((await page.getByText("Batch command blocked", { exact: true }).isVisible()) || !effectObserved)
    throw new WholeGameRehearsalRefusal("batch-command-refused");
}

async function submitPromoteAllReady(
  page: Page,
  scopeRecordId: string,
  active: readonly WholeGamePromoteJob[],
  runtime: WholeGameRuntime,
): Promise<string> {
  const readCompleted = async () =>
    await readAllCompletedPromoteJobs(scopeRecordId, (cursor) =>
      readWholeGameJson<WholeGameJobPage>(page, promoteJobsPath(scopeRecordId, "completed", cursor), runtime),
    );
  const known = new Set([...active, ...(await readCompleted())].map((job) => job.jobId));
  await gotoWholeGamePage(page, `/catalog/scopes/${encodeURIComponent(scopeRecordId)}`, runtime);
  const form = page
    .locator('form[data-catalog-merge-candidate-bulk-promote="true"]')
    .filter({ has: page.locator(`input[name="scopeRecordId"][value=${cssString(scopeRecordId)}]`) });
  await expect(form).toHaveCount(1, { timeout: pageReadyTimeoutMs });
  wholeGameRemainingMs(runtime);
  assertWholeGameOrigin(page.url());
  await expandWorkflowStage(page, "review-changes", wholeGameRemainingMs(runtime, pageReadyTimeoutMs));
  await clickWholeGameControl(page, form.getByRole("button", { name: "Promote all ready", exact: true }), runtime);

  const deadline = Math.min(runtime.deadlineAt, Date.now() + syncTimeoutMs);
  while (Date.now() < deadline) {
    const jobs = [...(await readActivePromoteJobs(page, scopeRecordId, runtime)), ...(await readCompleted())];
    const submitted = jobs.find((job) => job.kind === "merge-candidate-promote" && !known.has(job.jobId));
    if (submitted) return submitted.jobId;
    await page.waitForTimeout(Math.min(runtime.pollMs, wholeGameRemainingMs(runtime)));
  }
  throw new WholeGameRehearsalRefusal("promote-job-not-observed");
}

async function waitForPromoteJob(
  page: Page,
  jobId: string,
  runtime: WholeGameRuntime,
): Promise<WholeGamePromoteJob | null> {
  while (Date.now() < runtime.deadlineAt) {
    const job = await readWholeGameJson<WholeGamePromoteJob>(
      page,
      `/api/catalog/source-observations/bulk-jobs/${encodeURIComponent(jobId)}`,
      runtime,
    );
    if (job.jobId !== jobId) throw new WholeGameRehearsalRefusal("promote-job-mismatch");
    if (job.status === "cancelled") throw new WholeGameRehearsalRefusal("scope-promotion-cancelled");
    if (job.status === "completed" || job.status === "failed") return job;
    await page.waitForTimeout(Math.min(runtime.pollMs, wholeGameRemainingMs(runtime)));
  }
  return null;
}

async function publishThroughCatalogItems(
  page: Page,
  drafts: readonly WholeGamePublishDraft[],
  runtime?: WholeGameRuntime,
): Promise<string> {
  const classification = await previewWholeGameCatalogItems(page, drafts, runtime);
  if (classification.blockedCount > 0) throw new WholeGameRehearsalRefusal("publish-preview-blocked");
  return submitWholeGamePublish(page, classification.preview.item_ids, runtime);
}

async function previewWholeGameCatalogItems(
  page: Page,
  drafts: readonly WholeGamePublishDraft[],
  runtime?: WholeGameRuntime,
): Promise<WholeGamePublishClassification> {
  await gotoWholeGamePage(page, "/catalog/catalog-items?status=draft", runtime);
  const preview = await postWholeGamePublish<WholeGamePublishPreview>(
    page,
    "preview",
    { selection: { mode: "ids", ids: drafts.map((draft) => draft.catalogItemId) } },
    runtime,
  );
  assertPublishPreviewGuard(preview, drafts);
  const byId = new Map(drafts.map((draft) => [draft.catalogItemId, draft]));
  const readyDrafts: WholeGamePublishDraft[] = [];
  const blockedByReasonCode = emptyWholeGameBlockedReasonCounts();
  let blockedCount = 0;
  for (const candidate of preview.candidates) {
    if (candidate.outcome === "ready" || candidate.reason_code !== "publication-precondition") {
      readyDrafts.push(byId.get(candidate.catalog_item_id)!);
    } else {
      blockedCount += 1;
      blockedByReasonCode[candidate.reason_code] += 1;
    }
  }
  return {
    preview,
    readyDrafts,
    blockedCount,
    blockedByReasonCode,
  };
}

function emptyWholeGameBlockedReasonCounts(): Record<WholeGamePublishReasonCode, number> {
  return Object.fromEntries(wholeGamePublishReasonCodes.map((code) => [code, 0])) as Record<
    WholeGamePublishReasonCode,
    number
  >;
}

async function submitWholeGamePublish(
  page: Page,
  itemIds: readonly string[],
  runtime?: WholeGameRuntime,
): Promise<string> {
  if (itemIds.length === 0) throw new WholeGameRehearsalRefusal("publish-empty-ready-selection");
  if (await isCortenAdminPage(page)) return publishThroughCortenItems(page, itemIds, runtime);
  // The React list can select only rendered rows. Use its existing API with the guarded IDs.
  const job = await postWholeGamePublish<{ jobId: string }>(page, "confirm", { itemIds }, runtime);
  if (typeof job.jobId !== "string" || !job.jobId) throw new WholeGameRehearsalRefusal("publish-job-not-observed");
  return job.jobId;
}

// The pilot's server-rendered confirm form must carry exactly the fully guarded preview IDs.
async function publishThroughCortenItems(
  page: Page,
  itemIds: readonly string[],
  runtime?: WholeGameRuntime,
): Promise<string> {
  const query = new URLSearchParams({ status: "draft", action: "publish", mode: "ids" });
  for (const id of itemIds) query.append("ids", id);
  await gotoWholeGamePage(page, `/catalog/catalog-items/bulk?${query}`, runtime);
  const form = page.locator('form[method="post"][action^="/catalog/catalog-items/bulk/confirm"]');
  await expect(form).toHaveCount(1, { timeout: wholeGameRemainingMs(runtime, pageReadyTimeoutMs) });
  const action = await form.getAttribute("action", { timeout: wholeGameRemainingMs(runtime) });
  if (
    !action ||
    new URL(action, page.url()).pathname !== "/catalog/catalog-items/bulk/confirm" ||
    (await form.locator('input[type="hidden"][name="action"][value="publish"]').count()) !== 1 ||
    (await form.locator('input[type="hidden"][name="mode"][value="ids"]').count()) !== 1
  ) {
    throw new WholeGameRehearsalRefusal("publish-confirm-selection-mismatch");
  }
  const carried = await form
    .locator('input[type="hidden"][name="ids"]')
    .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  const guarded = [...itemIds].sort();
  if (carried.length !== guarded.length || [...carried].sort().some((id, index) => id !== guarded[index])) {
    throw new WholeGameRehearsalRefusal("publish-confirm-selection-mismatch");
  }
  wholeGameRemainingMs(runtime);
  assertWholeGameOrigin(page.url());
  const confirm = form.getByRole("button", { name: "Publish or recheck items", exact: true });
  if (!(await confirm.isEnabled({ timeout: wholeGameRemainingMs(runtime, pageReadyTimeoutMs) }))) {
    throw new WholeGameRehearsalRefusal("publish-confirm-unavailable");
  }
  await clickWholeGameControl(page, confirm, runtime);
  // The pilot answers a started publish with the list following its job.
  try {
    await page.waitForURL((url) => url.pathname === "/catalog/catalog-items" && Boolean(url.searchParams.get("job")), {
      timeout: wholeGameRemainingMs(runtime, terminalSyncTimeoutMs),
    });
  } catch (error) {
    wholeGameRemainingMs(runtime);
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new WholeGameRehearsalRefusal("publish-job-not-observed");
    }
    throw error;
  }
  assertWholeGameOrigin(page.url());
  return new URL(page.url()).searchParams.get("job")!;
}

async function postWholeGamePublish<T>(
  page: Page,
  action: "preview" | "confirm",
  body: unknown,
  runtime?: WholeGameRuntime,
): Promise<T> {
  assertWholeGameOrigin(page.url());
  const remaining = wholeGameRemainingMs(runtime);
  const result = await readBeforeWholeGameDeadline(Date.now() + remaining, () =>
    page.evaluate(
      async ({ action, body, remaining }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        try {
          const response = await fetch(`/api/catalog/items/bulk-publish/${action}`, {
            method: "POST",
            credentials: "same-origin",
            redirect: "error",
            signal: controller.signal,
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return {
            ok: response.ok,
            status: response.status,
            body: response.ok ? ((await response.json()) as unknown) : null,
          };
        } catch (error) {
          if (controller.signal.aborted) return { ok: false, status: 0, body: null };
          throw error;
        } finally {
          clearTimeout(timer);
        }
      },
      { action, body, remaining },
    ),
  );
  if (result.status === 0) throw new WholeGameDeadlineReached();
  if (!result.ok) throw new WholeGameRehearsalRefusal(`publish-${action}-${result.status}`);
  return result.body as T;
}

async function waitForWholeGamePublishJob(page: Page, jobId: string, runtime: WholeGameRuntime): Promise<void> {
  for (;;) {
    const job = await readWholeGameJson<{ jobId: string; kind: string; status: string }>(
      page,
      `/api/catalog/bulk-authoring-jobs/${encodeURIComponent(jobId)}`,
      runtime,
    );
    if (job.jobId !== jobId || job.kind !== "catalog.authoring.items.publish") {
      throw new WholeGameRehearsalRefusal("publish-job-mismatch");
    }
    if (job.status === "completed") return;
    if (job.status !== "queued" && job.status !== "running") {
      throw new WholeGameRehearsalRefusal("publish-job-failed");
    }
    await page.waitForTimeout(Math.min(runtime.pollMs, wholeGameRemainingMs(runtime)));
  }
}

// Fixture Admin: the whole-game journeys run against fulfilled Admin pages and
// admin API reads, so every decision path is exercised without staging.
type WholeGameFixtureRequest = Readonly<{ method: string; path: string; search: URLSearchParams; body: string }>;
type WholeGameFixtureReply =
  | Readonly<{ html: string; corten?: true }>
  | Readonly<{ json: unknown }>
  | Readonly<{ abort: true }>;

async function serveWholeGameFixture(
  page: Page,
  handle: (request: WholeGameFixtureRequest) => WholeGameFixtureReply | undefined,
): Promise<string[]> {
  const calls: string[] = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const fixtureRequest = {
      method: request.method(),
      path: url.pathname,
      search: url.searchParams,
      body: request.postData() ?? "",
    };
    calls.push(`${fixtureRequest.method} ${url.pathname}${url.search} ${fixtureRequest.body}`.trim());
    const reply = handle(fixtureRequest);
    if (!reply) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    if ("abort" in reply) return route.abort("failed");
    if ("html" in reply) {
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: reply.corten
          ? `<!doctype html><html lang="en"><head><meta name="corten-shell" content="fixture"></head><body><main>${reply.html}</main></body></html>`
          : `<!doctype html><html data-admin-web-hydrated="true"><body><main>${reply.html}</main></body></html>`,
      });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reply.json) });
  });
  return calls;
}

function fixtureField(label: string, name: string, value: string): string {
  return `<label for="f-${name}">${label}</label><input id="f-${name}" name="${name}" value="${value}">`;
}

function fixtureNewBatchForm(): string {
  return `<form method="post" action="/catalog/scopes/sync-batches">
    <input type="hidden" name="selectionMode" value="matching-scope">
    <label for="f-domain">Product domain</label>
    <input type="hidden" name="productDomain" value="pokemon">
    <button type="button" id="f-domain" onclick="document.getElementById('f-domain-options').hidden = false">pokemon</button>
    <div id="f-domain-options" role="listbox" hidden>
      <div role="option" onclick="document.querySelector('[name=productDomain]').value = 'one-piece'; this.parentElement.hidden = true">one-piece</div>
      <div role="option" onclick="document.querySelector('[name=productDomain]').value = 'pokemon'; this.parentElement.hidden = true">pokemon</div>
    </div>
    <input type="hidden" name="scopeKind" value="set">
    <label for="f-kind">Scope kind</label>
    <button type="button" id="f-kind" onclick="document.getElementById('f-kind-options').hidden = false">set</button>
    <div id="f-kind-options" role="listbox" hidden>
      <div role="option" onclick="document.querySelector('[name=scopeKind]').value = 'expansion'; this.parentElement.hidden = true">expansion</div>
    </div>
    ${fixtureField("Language", "languageCode", "en")}
    ${fixtureField("Scopes per worker turn", "maxScopesPerTurn", "1")}
    ${fixtureField("TCGdex request limit", "tcgdexRequestLimit", "1000")}
    ${fixtureField("Scrydex rate request limit", "scrydexRateRequestLimit", "1000")}
    ${fixtureField("Scrydex credit limit", "scrydexRequestLimit", "0")}
    ${fixtureField("Circuit-breaker failures", "providerFailureThreshold", "3")}
    <button type="submit" name="intent" value="preview">Preview batch</button>
  </form>`;
}

function fixturePreview(providers: readonly (readonly [string, number, number])[]): string {
  const rows = providers
    .map(([key, units, requests]) => `<div><dt>${key} units / requests</dt><dd>${units} / ${requests}</dd></div>`)
    .join("");
  return `<dl><div><dt>Plan fingerprint</dt><dd>sha256:fixture-plan</dd></div><div><dt>Scope count</dt><dd>3</dd></div></dl>
    <dl>${rows}</dl>
    <form method="post" action="/catalog/scopes/sync-batches">
      <input type="hidden" name="intent" value="confirm"><button type="submit">Confirm and enqueue</button>
    </form>`;
}

function fixtureBatchSection(batch: WholeGameBatchSnapshot): string {
  const command = (fields: Readonly<Record<string, string>>, label: string) =>
    `<form method="post" action="/catalog/scopes/sync-batches">${Object.entries({ ...fields, batchId: batch.batchId })
      .map(([name, value]) => `<input type="hidden" name="${name}" value="${value}">`)
      .join("")}<button type="submit">${label}</button></form>`;
  const retries = batch.units
    .filter((unit) => unit.state === "failed" || unit.state === "cancelled")
    .map((unit) => command({ intent: "retry-unit", scopeRecordId: unit.scopeRecordId }, "Retry unit"))
    .join("");
  return `<section><span>${batch.status}</span>${batch.status === "cancelled" ? command({ intent: "resume" }, "Resume batch") : ""}${retries}</section>`;
}

function fixtureBatch(overrides: Partial<WholeGameBatchSnapshot>): WholeGameBatchSnapshot {
  return {
    batchId: "batch-requested",
    planFingerprint: "sha256:fixture-plan",
    status: "completed",
    circuitOpenProviders: [],
    units: [{ scopeRecordId: "scope-1", state: "completed", providerKeys: ["scrydex"] }],
    ...overrides,
  };
}

// The Corten admin's New batch form as it draws it: labels wrap native selects and inputs.
function cortenFixtureField(label: string, name: string, value: string, kind = "number"): string {
  return `<label><span>${label}</span><input type="${kind}" name="${name}" value="${value}"></label>`;
}

function cortenFixtureChoice(label: string, name: string, value: string, options: readonly string[]): string {
  const choices = options
    .map((option) => `<option value="${option}"${option === value ? " selected" : ""}>${option}</option>`)
    .join("");
  return `<label><span>${label}</span><select name="${name}">${choices}</select></label>`;
}

function cortenFixtureNewBatchForm(): string {
  return `<section><h2>New batch</h2><form method="post" action="/catalog/scopes/sync-batches">
    ${cortenFixtureChoice("Selection", "selectionMode", "matching-scope", ["matching-scope", "ids"])}
    ${cortenFixtureChoice("Product domain", "productDomain", "pokemon", ["pokemon", "magic", "yugioh", "one-piece", "lorcana"])}
    ${cortenFixtureChoice("Scope kind", "scopeKind", "set", ["product-line", "series", "expansion", "set"])}
    ${cortenFixtureField("Language", "languageCode", "en", "text")}
    <label><span>Scope record IDs</span><input type="text" name="scopeRecordIds" value=""><span>Comma-separated</span></label>
    ${cortenFixtureField("Scopes per worker turn", "maxScopesPerTurn", "1")}
    ${cortenFixtureField("TCGdex request limit", "tcgdexRequestLimit", "1000")}
    ${cortenFixtureField("Scrydex rate request limit", "scrydexRateRequestLimit", "1000")}
    ${cortenFixtureField("Scrydex credit limit", "scrydexRequestLimit", "0")}
    ${cortenFixtureField("Circuit-breaker failures", "providerFailureThreshold", "3")}
    <button type="submit" name="intent" value="preview">Preview batch</button>
    ${cortenFixtureField("Count cap", "countCap", "0")}
    <button type="submit" name="intent" value="count-quote">Quote count acquisition</button>
  </form></section>`;
}

/** The page after Preview batch: the form again, the plan, and the confirm form carrying the batch. */
function cortenFixturePreview(
  fingerprint: string,
  providers: readonly (readonly [string, number, number])[],
  sent: URLSearchParams,
): string {
  const values = (rows: readonly (readonly [string, string])[]) =>
    `<dl>${rows.map(([key, value]) => `<div><dt>${key}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  const carried = ["selectionMode", "productDomain", "scopeKind", "languageCode", "scrydexRequestLimit"]
    .map((name) => `<input type="hidden" name="${name}" value="${sent.get(name) ?? ""}">`)
    .join("");
  return `${cortenFixtureNewBatchForm()}<section><h2>Preview</h2>
    ${values([
      ["Plan fingerprint", fingerprint],
      ["Resolved at", "2026-11-24T00:00:00Z"],
      ["Scope count", "3"],
    ])}
    ${values(providers.map(([key, units, requests]) => [`${key} units / requests`, `${units} / ${requests}`] as const))}
    <form method="post" action="/catalog/scopes/sync-batches">
      <input type="hidden" name="intent" value="confirm"><input type="hidden" name="planFingerprint" value="${fingerprint}">
      ${carried}<button type="submit">Confirm and enqueue</button>
    </form></section>`;
}

const fixtureCatalogItemsPage = "<h1>Catalog Items</h1>";
const fixtureCompletedPublish = (jobId: string) => ({
  jobId,
  kind: "catalog.authoring.items.publish",
  status: "completed",
});

function fixturePublishPreview(
  count: number,
  mutate: (index: number) => Partial<WholeGamePublishPreview["candidates"][number]> = () => ({}),
): WholeGamePublishPreview {
  const candidates = Array.from({ length: count }, (_, index) => ({
    catalog_item_id: `item-${index + 1}`,
    blueprint_id: "blueprint-1",
    status: "draft",
    outcome: "ready" as const,
    reason_code: null,
    source_providers: ["scrydex"],
    ...mutate(index),
  }));
  return { item_ids: candidates.map((candidate) => candidate.catalog_item_id), total: count, candidates };
}

function fixturePublishDrafts(preview: WholeGamePublishPreview): WholeGamePublishDraft[] {
  return preview.item_ids.map((catalogItemId) => ({ catalogItemId, blueprintId: "blueprint-1" }));
}

const fixtureRun: WholeGameRunIdentity = { sha: "a".repeat(40), runId: "9220", runAttempt: "1" };
const fixtureReceiptSink: WholeGameReceiptSink & { lastReceipt: WholeGameReceipt | null } = Object.assign(
  (receipt: WholeGameReceipt) => {
    fixtureReceiptSink.lastReceipt = receipt;
  },
  { lastReceipt: null as WholeGameReceipt | null },
);
const fixtureRuntime = (): WholeGameRuntime => ({ deadlineAt: Date.now() + 60_000, pollMs: 10 });

const fixtureAppliedOutcome = (candidateId = "candidate-create", itemId = "created-item") => ({
  candidateId,
  status: "promoted" as const,
  catalogItemId: null,
  appliedCatalogItemId: itemId,
  appliedMode: "create" as const,
  approvalVersion: 2,
  planFingerprint: "sha256:approved-plan",
});

/** Synthetic UI provider, not a substitute for the producer's hosted DB crash proof. */
async function serveWholeGameApplicationFixture(
  page: Page,
  options: Readonly<{
    abortAt?: "active-after-application" | "completed-before-publication";
    history?: readonly WholeGamePromoteJob[];
    recoveredOutcome?: ReturnType<typeof fixtureAppliedOutcome>;
    promotionFails?: boolean;
  }> = {},
) {
  let applicationComplete = false;
  let terminalComplete = false;
  let abortPending = Boolean(options.abortAt);
  let drafts = 1;
  const jobs: WholeGamePromoteJob[] = [];
  const requested = fixtureBatch({});
  const other = fixtureBatch({ batchId: "batch-other", status: "failed", units: requested.units });
  const scopePage = `<button type="button" data-catalog-import-workflow-stage="review-changes" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); this.nextElementSibling.hidden=false">Review changes</button><div hidden><form method="post" data-catalog-merge-candidate-bulk-promote="true">
    <input type="hidden" name="scopeRecordId" value="scope-1"><button type="submit">Promote all ready</button></form></div>`;
  const calls = await serveWholeGameFixture(page, (request) => {
    if (request.path === "/catalog/scopes/sync-batches")
      return { html: fixtureBatchSection(other) + fixtureBatchSection(requested) };
    if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: requested };
    if (request.path === "/catalog/scopes/scope-1") {
      if (request.method === "POST") {
        const outcome = options.recoveredOutcome ?? fixtureAppliedOutcome();
        jobs.unshift({
          jobId: `submitted-${jobs.length + 1}`,
          kind: "merge-candidate-promote",
          scopeRecordId: "scope-1",
          promotionApplicationVersion: 1,
          status: terminalComplete ? "completed" : "running",
          result: terminalComplete ? { promoted: 0, failed: 0, outcomes: [] } : null,
        });
        // The item effect completes once before the initiating unit's result.
        applicationComplete = true;
        if (options.promotionFails) {
          jobs[0] = {
            ...jobs[0]!,
            status: "completed",
            result: {
              promoted: 0,
              failed: 1,
              outcomes: [{ ...outcome, status: "failed", appliedCatalogItemId: null, appliedMode: null }],
            },
          };
        }
      }
      return { html: scopePage };
    }
    if (request.path === "/api/catalog/source-observations/bulk-jobs/active") {
      if (request.search.get("status") !== "completed")
        return { json: { items: jobs.filter((job) => job.status === "running") } };
      // Legacy jobs live on the final page, so reconciliation must traverse it.
      return request.search.get("cursor") === "retained"
        ? { json: { items: options.history ?? [] } }
        : { json: { items: jobs.filter((job) => job.status === "completed"), cursor: "retained" } };
    }
    if (request.path.startsWith("/api/catalog/source-observations/bulk-jobs/submitted-")) {
      if (abortPending && options.abortAt === "active-after-application") {
        abortPending = false;
        return { abort: true };
      }
      const index = jobs.findIndex((job) => request.path.endsWith(job.jobId));
      const job = jobs[index]!;
      if (!terminalComplete && job.status === "running") {
        terminalComplete = true;
        jobs[index] = {
          ...job,
          status: "completed",
          result: { promoted: 1, failed: 0, outcomes: [options.recoveredOutcome ?? fixtureAppliedOutcome()] },
        };
      }
      return { json: jobs[index] };
    }
    if (request.path === "/api/catalog/source-observations/merge-candidates") return { json: { total: 0, items: [] } };
    if (request.path === "/catalog/catalog-items") return { html: fixtureCatalogItemsPage };
    if (request.path === "/api/catalog/items/bulk-publish/preview") {
      const id = (options.recoveredOutcome ?? fixtureAppliedOutcome()).appliedCatalogItemId;
      return { json: fixturePublishPreview(drafts, () => ({ catalog_item_id: id })) };
    }
    if (request.path === "/api/catalog/items/bulk-publish/confirm") {
      drafts = 0;
      return { json: { jobId: "publish-job" } };
    }
    if (request.path === "/api/catalog/bulk-authoring-jobs/publish-job") {
      return { json: fixtureCompletedPublish("publish-job") };
    }
    if (request.path.startsWith("/api/catalog/items/")) {
      if (abortPending && options.abortAt === "completed-before-publication") {
        abortPending = false;
        return { abort: true };
      }
      return {
        json: {
          catalog_item_id: request.path.split("/").at(-1),
          blueprint_id: "blueprint-1",
          status: drafts ? "draft" : "active",
        },
      };
    }
    return undefined;
  });
  return { calls, applicationComplete: () => applicationComplete, terminalComplete: () => terminalComplete };
}

const credentialProbeTest = test.extend({ trace: "off", video: "off", screenshot: "off" });
credentialProbeTest.describe("catalog whole-game credential transport", () => {
  credentialProbeTest.describe.configure({ retries: 0 });

  credentialProbeTest("whole-game credential HTTP 307 probe", async ({ browser }, testInfo) => {
    const probe = await startWholeGameCredentialProbe(browser, {
      signIn: `<!doctype html><html><body><form method="post" action="/access/password">
        <label id="email-label">Email<input name="email"></label>
        <button type="button" id="continue" onclick="document.getElementById('email-label').hidden=true;
          this.hidden=true; document.getElementById('password-step').hidden=false">Continue</button>
        <div id="password-step" hidden><label>Password<input name="password" type="password"></label>
          <button type="submit">Sign in</button></div></form></body></html>`,
      importer: `<!doctype html><html data-admin-web-hydrated="true"><body>
        <h1>Pull provider data, review Source Observations, promote Catalog facts</h1></body></html>`,
    });
    try {
      const fixture = { origin: probe.origin, credentials: wholeGameProbeCredentials };
      const assertFixtureOrigin = (url: string) => {
        if (new URL(url).origin !== fixture.origin) throw new WholeGameRehearsalRefusal("staging-origin-required");
      };
      const listenerCount = probe.requestListenerCount();
      const control = await probe.attempt((page) => signInWholeGame(page, wholeGameStagingOrigin, fixture), false);
      const withoutFence = await probe.attempt(
        (page) => signInThroughVisibleForm(page, assertFixtureOrigin, fixture.credentials, fixture.origin),
        true,
      );
      const fenced = await probe.attempt(async (page) => {
        await signInWholeGame(page, wholeGameStagingOrigin, fixture);
        for (const intent of ["confirm", "retry", "resume", "promote", "publish"]) {
          await page.evaluate(async (intent) => {
            await fetch("/catalog/forbidden-after-sign-in", { method: "POST", body: new URLSearchParams({ intent }) });
          }, intent);
        }
      }, true);
      const repeated = await probe.attempt((page) => signInWholeGame(page, wholeGameStagingOrigin, fixture), false);
      const receipt = {
        schemaVersion: 1,
        playwright: (
          JSON.parse(readFileSync("node_modules/@playwright/test/package.json", "utf8")) as { version: string }
        ).version,
        chromium: browser.version(),
        retries: testInfo.retry,
        moduleCredentialsPresent: Boolean(catalogAdminEmail && catalogAdminPassword),
        trace: "off",
        video: "off",
        control,
        withoutFence,
        fenced,
        repeated,
      };
      const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
      const hasMarkers = (text: string) =>
        [
          fixture.credentials.email,
          fixture.credentials.password,
          wholeGameProbeSessionMarker,
          catalogAdminEmail,
          catalogAdminPassword,
        ].some((marker) => Boolean(marker) && text.includes(marker));
      // Negative controls prove inspection covers credential AND session bytes.
      for (const marker of [fixture.credentials.email, fixture.credentials.password, wholeGameProbeSessionMarker]) {
        expect(hasMarkers(JSON.stringify({ leaked: marker }))).toBe(true);
      }
      expect(hasMarkers(serialized)).toBe(false);
      expect(serialized).not.toContain(probe.origin);
      const receiptPath = testInfo.outputPath("credential-307-receipt.json");
      writeFileSync(receiptPath, serialized);
      await testInfo.attach("credential-307-receipt", { path: receiptPath, contentType: "application/json" });

      expect(control.outcome).toBe("signed-in");
      expect(control.sourcePosts).toEqual([{ method: "POST", bodyPresent: true, onlySyntheticCredentials: true }]);
      expect(control.sinkPosts).toEqual([]);
      expect(control.responses).toContainEqual({ origin: "source", method: "POST", status: 200 });
      expect(withoutFence.outcome).toBe("signed-in");
      for (const attempt of [withoutFence, fenced]) {
        expect(attempt.sourcePosts).toEqual(control.sourcePosts);
        expect(attempt.sinkPosts).toEqual(control.sourcePosts);
        expect(attempt.requests).toContainEqual({
          origin: "sink",
          method: "POST",
          parent: { origin: "source", method: "POST" },
        });
        expect(attempt.requests).toContainEqual({
          origin: "source",
          method: "GET",
          parent: { origin: "sink", method: "POST" },
        });
        expect(attempt.routes.some((request) => request.origin === "sink")).toBe(false);
        expect(attempt.routes).toContainEqual({ origin: "source", method: "POST", parent: null });
        expect(attempt.responses).toContainEqual({ origin: "source", method: "POST", status: 307 });
        expect(attempt.responses).toContainEqual({ origin: "sink", method: "POST", status: 303 });
        expect(attempt.laterSubmissions).toEqual([]);
        expect(attempt.serverErrors).toEqual([]);
      }
      expect(fenced.outcome).toBe("staging-origin-required");
      expect(repeated.outcome).toBe("signed-in");
      expect(repeated.sinkPosts).toEqual([]);
      expect(probe.requestListenerCount()).toBe(listenerCount);
      for (const origin of [wholeGameStagingOrigin, "http://localhost:1", `${fixture.origin}/unsafe`, "not-a-url"]) {
        await expect(signInWholeGame(probe.page, wholeGameStagingOrigin, { ...fixture, origin })).rejects.toMatchObject(
          {
            code: "staging-origin-required",
          },
        );
      }
      await expect(signInWholeGame(probe.page, fixture.origin)).rejects.toMatchObject({
        code: "staging-origin-required",
      });
      expect(await probe.checkRouteCleanup()).toBe(true);
    } finally {
      await probe.close();
    }
  });
});

// Delayed-cookie sign-in fixture (#9957): a real loopback server, so Chromium
// owns cookies, response headers and cancellation. Every value is synthetic.
const signInSettlementCredentials = {
  email: "sign-in-settlement-synthetic@example.invalid",
  password: "sign-in-settlement-synthetic-password",
} as const;
const signInSettlementSessionMarker = "sign-in-settlement-synthetic-session";
const signInSettlementDriftOrigin = "https://synthetic-drift.invalid";
// Longer than openCatalogImporter's 2 s importer visibility wait, so a helper
// that does not settle navigates while the cookie-bearing response is held.
const signInSettlementCookieDelayMs = 4_000;
const signInSettlementImporter = `<!doctype html><html data-admin-web-hydrated="true"><body>
  <h1>Pull provider data, review Source Observations, promote Catalog facts</h1></body></html>`;

type SignInSettlementAction =
  | "client-redirect"
  | "client-rejected"
  | "origin-drift"
  | "native-cookie"
  | "native-no-cookie";
type SignInSettlementFixture = Readonly<{ origin: string; assertOrigin: (url: string) => void }>;

function signInSettlementPage(action: SignInSettlementAction): string {
  // The client action mirrors #9509: the Auth API JSON answers first, then the
  // route action's `.data` response carries the cookie and the redirect.
  const submit =
    action === "origin-drift"
      ? `location.replace("${signInSettlementDriftOrigin}/access/sign-in");`
      : `await fetch("/api/auth/password-sign-in", { method: "POST" });
        const response = await fetch("/access/sign-in.data?returnTo=%2Fcatalog%2Fintegrations", {
          method: "POST", body: new FormData(form) });
        if (response.status === 202) location.assign("/catalog/integrations");
        else document.getElementById("summary").innerHTML = '<section role="alert"><h2>Sign-in failed</h2></section>';`;
  const client = action.startsWith("native-")
    ? ""
    : `<script>const form = document.getElementById("password-step");
      form.addEventListener("submit", async (event) => { event.preventDefault(); ${submit} });</script>`;
  return `<!doctype html><html><body><div id="email-step"><label>Email <input type="email" name="email"></label>
    <button type="button" onclick="document.getElementById('email-step').hidden=true;
      document.getElementById('password-step').hidden=false">Continue</button></div>
    <form id="password-step" hidden method="post" action="/access/sign-in">
      <label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>
    <div id="summary"></div>${client}</body></html>`;
}

async function signInSettlementAttempt(
  browser: Browser,
  action: SignInSettlementAction,
  signIn: (page: Page, fixture: SignInSettlementFixture) => Promise<void>,
) {
  const events: string[] = [];
  const held = new Set<ReturnType<typeof setTimeout>>();
  const session = {
    "set-cookie": `sign-in-settlement=${signInSettlementSessionMarker}; Path=/; HttpOnly; SameSite=Lax`,
  };
  const server = createServer((request, response) => {
    request.resume();
    const step = `${request.method} ${(request.url ?? "").split("?")[0]}`;
    const html = (body: string, headers: OutgoingHttpHeaders = {}) => {
      response.writeHead(200, { "content-type": "text/html", ...headers });
      response.end(body);
    };
    if (step === "GET /access/sign-in") return html(signInSettlementPage(action));
    if (step === "GET /catalog/integrations") {
      const cookie = request.headers.cookie?.includes(signInSettlementSessionMarker) ? "cookie" : "no-cookie";
      events.push(`importer-navigation:${cookie}`);
      return html(signInSettlementImporter);
    }
    if (step === "POST /api/auth/password-sign-in") {
      events.push("auth-api-json");
      response.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "sign-in-settlement-api=synthetic-json; Path=/",
      });
      return response.end(JSON.stringify({ ok: true }));
    }
    if (step === "POST /access/sign-in.data") {
      events.push("action-submitted");
      const answer = (status: number, headers: OutgoingHttpHeaders = {}) => {
        response.writeHead(status, { "content-type": "text/x-script", "x-remix-response": "yes", ...headers });
        response.end();
      };
      if (action === "client-rejected") return answer(200);
      const timer = setTimeout(() => {
        held.delete(timer);
        events.push("action-response");
        answer(202, session);
      }, signInSettlementCookieDelayMs);
      held.add(timer);
      return;
    }
    if (step === "POST /access/sign-in") {
      events.push(`native-document:${action === "native-cookie" ? "cookie" : "no-cookie"}`);
      return html(signInSettlementImporter, action === "native-cookie" ? session : {});
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("synthetic route not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Sign-in settlement fixture did not bind a TCP port.");
  const origin = `http://127.0.0.1:${address.port}`;
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: "block" });
  const sessionCookie = async () =>
    (await context.cookies(origin)).some((cookie) => cookie.value === signInSettlementSessionMarker);
  try {
    await context.route(`${signInSettlementDriftOrigin}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body></body></html>" }),
    );
    const page = await context.newPage();
    const assertOrigin = (url: string) => {
      if (new URL(url).origin !== origin) throw new WholeGameRehearsalRefusal("staging-origin-required");
    };
    let outcome = "signed-in";
    try {
      await signIn(page, { origin, assertOrigin });
    } catch (error) {
      outcome =
        error instanceof WholeGameRehearsalRefusal
          ? error.code
          : error instanceof Error && error.message.includes("(Sign-in failed)")
            ? "sign-in-failed"
            : "unexpected-error";
    }
    return { outcome, events: [...events], sessionCookie: await sessionCookie() };
  } finally {
    for (const timer of held) clearTimeout(timer);
    try {
      await context.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

const settledSignIn = (page: Page, fixture: SignInSettlementFixture) =>
  signInThroughVisibleForm(page, fixture.assertOrigin, signInSettlementCredentials, fixture.origin);

credentialProbeTest.describe("catalog staging sign-in settlement", () => {
  credentialProbeTest.describe.configure({ retries: 0 });

  credentialProbeTest("sign-in-settlement-before-importer-navigation", async ({ browser }) => {
    const candidate = await signInSettlementAttempt(browser, "client-redirect", settledSignIn);
    // Bypass control: the pre-#9957 helper opened the importer right after the click.
    const bypass = await signInSettlementAttempt(browser, "client-redirect", async (page, fixture) => {
      await page.goto("/access/sign-in?returnTo=%2Fcatalog%2Fintegrations");
      await page.getByRole("textbox", { name: "Email" }).fill(signInSettlementCredentials.email);
      await page.getByRole("button", { name: "Continue" }).click();
      await page.locator('input[type="password"]').fill(signInSettlementCredentials.password);
      await page.getByRole("button", { name: /^sign in$/i }).click();
      await openCatalogImporter(page, fixture.assertOrigin);
    });
    const rejected = await signInSettlementAttempt(browser, "client-rejected", settledSignIn);

    // The candidate leaves the page only after the held cookie response; the
    // bypass navigates first, without the cookie, and cancels that response.
    expect(candidate.outcome).toBe("signed-in");
    expect(candidate.events.slice(0, 4)).toEqual([
      "auth-api-json",
      "action-submitted",
      "action-response",
      "importer-navigation:cookie",
    ]);
    expect(candidate.events).not.toContain("importer-navigation:no-cookie");
    expect(candidate.sessionCookie).toBe(true);
    expect(bypass.outcome).toBe("signed-in");
    expect(bypass.events.slice(0, 3)).toEqual(["auth-api-json", "action-submitted", "importer-navigation:no-cookie"]);
    expect(bypass.sessionCookie).toBe(false);
    expect(rejected).toEqual({
      outcome: "sign-in-failed",
      events: ["auth-api-json", "action-submitted"],
      sessionCookie: false,
    });
  });

  credentialProbeTest("sign-in-settlement-accepts-native-form-documents", async ({ browser }) => {
    expect(await signInSettlementAttempt(browser, "native-cookie", settledSignIn)).toEqual({
      outcome: "signed-in",
      events: ["native-document:cookie"],
      sessionCookie: true,
    });
    expect(await signInSettlementAttempt(browser, "native-no-cookie", settledSignIn)).toEqual({
      outcome: "signed-in",
      events: ["native-document:no-cookie"],
      sessionCookie: false,
    });
  });

  credentialProbeTest("sign-in-settlement-stops-on-origin-refusal", async ({ browser }) => {
    expect(await signInSettlementAttempt(browser, "origin-drift", settledSignIn)).toEqual({
      outcome: "staging-origin-required",
      events: [],
      sessionCookie: false,
    });
  });

  const delayedImporter = (delayMs: number) =>
    `<!doctype html><html><body><script>setTimeout(() => document.body.insertAdjacentHTML("beforeend",
      "<h1>Pull provider data, review Source Observations, promote Catalog facts</h1>"), ${delayMs});</script></body></html>`;

  credentialProbeTest("importer-visibility-waits", async ({ page }) => {
    await page.setContent(delayedImporter(1_000));
    // An immediate probe at this moment, as Locator.isVisible gives, is false.
    expect(await importerHeading(page).isVisible()).toBe(false);
    expect(await isImporterVisible(page, 5_000)).toBe(true);
  });

  credentialProbeTest("importer-visibility-times-out", async ({ page }) => {
    await page.setContent(delayedImporter(1_500));
    const startedAt = Date.now();
    expect(await isImporterVisible(page, 500)).toBe(false);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(450);
    // The same heading does render later, so the refusal above is the timeout.
    await expect(importerHeading(page)).toBeVisible();
  });
});

test.describe("catalog whole-game rehearsal journeys", () => {
  // These offline journeys assert the staging origin, and sign-in opens its page relative to baseURL,
  // so pin baseURL here rather than inherit ADMIN_WEB_URL (the live workflow sets the same origin).
  test.use({ offline: true, serviceWorkers: "block", baseURL: wholeGameStagingOrigin });
  for (const target of [
    "https://production.invalid",
    "http://admin.staging.chasesets.com",
    "https://user@admin.staging.chasesets.com",
  ]) {
    test(`AC7 target ${target} refuses before credentials or mutations`, async ({ page }) => {
      const calls = await serveWholeGameFixture(page, () => ({
        html: "<input name='password'><button>Sign in</button>",
      }));
      await expect(signInWholeGame(page, target)).rejects.toMatchObject({ code: "staging-origin-required" });
      expect(calls).toEqual([]);
    });
  }
  test("AC7 cross-origin sign-in redirect fills zero credentials and submits zero mutations", async ({ page }) => {
    const mutations: string[] = [];
    const navigations: string[] = [];
    await page.addInitScript(() => {
      (window as unknown as { credentialFills: number }).credentialFills = 0;
      document.addEventListener("input", () => {
        (window as unknown as { credentialFills: number }).credentialFills += 1;
      });
    });
    page.on("request", (request) => {
      if (request.isNavigationRequest()) navigations.push(request.url());
      if (!["GET", "HEAD"].includes(request.method())) mutations.push(`${request.method()} ${request.url()}`);
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin === wholeGameStagingOrigin) {
        return route.fulfill({
          contentType: "text/html",
          // HTTP redirect chains are not re-intercepted by Playwright routing.
          body: `<script>location.replace("https://synthetic-redirect.invalid/access/sign-in")</script>`,
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<input name="password" type="password" oninput="window.credentialFills = (window.credentialFills || 0) + 1"><button>Sign in</button>`,
      });
    });
    await expect(signInWholeGame(page, wholeGameStagingOrigin)).rejects.toMatchObject({
      code: "staging-origin-required",
    });
    expect(navigations).toEqual([
      `${wholeGameStagingOrigin}/access/sign-in?returnTo=%2Fcatalog%2Fintegrations`,
      "https://synthetic-redirect.invalid/access/sign-in",
    ]);
    expect(await page.evaluate(() => (window as unknown as { credentialFills?: number }).credentialFills ?? 0)).toBe(0);
    expect(mutations).toEqual([]);
  });
  for (const action of ["confirm", "retry", "resume", "promote", "publish"] as const) {
    test(`AC7 effective-origin drift before ${action} makes zero mutations`, async ({ page }) => {
      const calls = await serveWholeGameFixture(page, () => ({
        html: fixtureBatchSection(fixtureBatch({ status: "cancelled" })),
      }));
      await page.goto("https://synthetic-redirect.invalid/catalog/scopes/sync-batches");
      const invoke =
        action === "confirm"
          ? () =>
              wholeGameStart(
                page,
                parseWholeGameStartInput({ CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "one-piece" }),
                fixtureRun,
              )
          : action === "retry" || action === "resume"
            ? () =>
                submitBatchCommand(
                  page,
                  "batch-requested",
                  { intent: action === "retry" ? "retry-unit" : "resume" },
                  action === "retry" ? "Retry unit" : "Resume batch",
                )
            : action === "promote"
              ? () => submitPromoteAllReady(page, "scope-1", [], fixtureRuntime())
              : () =>
                  publishThroughCatalogItems(
                    page,
                    [{ catalogItemId: "item-1", blueprintId: "blueprint-1" }],
                    fixtureRuntime(),
                  );
      await expect(invoke()).rejects.toMatchObject({ code: "staging-origin-required" });
      expect(calls.filter((call) => call.startsWith("POST "))).toEqual([]);
    });
  }
  test("AC2 collapsed review-stage expansion rejects before promotion", async ({ page }) => {
    test.setTimeout(10_000);
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/api/catalog/source-observations/bulk-jobs/active") return { json: { items: [] } };
      if (request.path === "/catalog/scopes/scope-1") {
        return {
          html: `<button type="button" data-catalog-import-workflow-stage="review-changes" aria-expanded="false">Review changes</button><div hidden><form method="post" data-catalog-merge-candidate-bulk-promote="true"><input type="hidden" name="scopeRecordId" value="scope-1"><button type="submit">Promote all ready</button></form></div>`,
        };
      }
      return undefined;
    });
    await page.goto(`${wholeGameStagingOrigin}/catalog/scopes/scope-1`);
    const runtime: WholeGameRuntime = { deadlineAt: Date.now() + 1_000, pollMs: 10 };
    await expect(submitPromoteAllReady(page, "scope-1", [], runtime)).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(calls.filter((call) => call.startsWith("POST /catalog/scopes/scope-1"))).toEqual([]);
  });
  for (const [status, circuitOpen, retryFailed, resumeCancelled, expectedState, expectedIntent] of [
    ["queued", false, false, false, "running", null],
    ["running", false, false, false, "running", null],
    ["running", true, false, false, "settled", "promote"],
    ["running", true, true, false, "running", "retry-unit"],
    ["partial", false, false, false, "settled", "promote"],
    ["partial", false, true, false, "running", "retry-unit"],
    ["failed", false, false, false, "settled", "promote"],
    ["failed", false, true, false, "running", "retry-unit"],
    ["cancelled", false, false, false, "cancelled", null],
    ["cancelled", false, false, true, "running", "resume"],
    ["completed", false, false, false, "settled", "promote"],
  ] as const) {
    test(`AC2 UI ${status} circuit=${circuitOpen} retry=${retryFailed} resume=${resumeCancelled}`, async ({ page }) => {
      let requested = fixtureBatch({
        status,
        circuitOpenProviders: circuitOpen ? ["scrydex"] : [],
        units: [
          { scopeRecordId: "scope-1", state: "completed", providerKeys: ["scrydex"] },
          { scopeRecordId: "scope-2", state: "failed", providerKeys: ["scrydex"] },
        ],
      });
      const other = fixtureBatch({
        batchId: "batch-other",
        status: "cancelled",
        units: [{ scopeRecordId: "scope-other", state: "failed", providerKeys: ["scrydex"] }],
      });
      let submitted = false;
      const zeroJob: WholeGamePromoteJob = {
        jobId: "zero",
        kind: "merge-candidate-promote",
        scopeRecordId: "scope-1",
        promotionApplicationVersion: 1,
        status: "completed",
        result: { promoted: 0, failed: 0, outcomes: [] },
      };
      const calls = await serveWholeGameFixture(page, (request) => {
        if (request.path === "/catalog/scopes/sync-batches") {
          if (request.method === "POST") {
            const fields = new URLSearchParams(request.body);
            if (fields.get("batchId") === requested.batchId) {
              if (fields.get("intent") === "resume") requested = { ...requested, status: "queued" };
              if (fields.get("intent") === "retry-unit")
                requested = {
                  ...requested,
                  units: requested.units.map((unit) =>
                    unit.scopeRecordId === fields.get("scopeRecordId") ? { ...unit, state: "queued" } : unit,
                  ),
                };
            }
          }
          return { html: fixtureBatchSection(other) + fixtureBatchSection(requested) };
        }
        if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: requested };
        if (request.path === "/catalog/scopes/scope-1") {
          if (request.method === "POST") submitted = true;
          return {
            html: `<button type="button" data-catalog-import-workflow-stage="review-changes" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); this.nextElementSibling.hidden=false">Review changes</button><div hidden><form method="post" data-catalog-merge-candidate-bulk-promote="true"><input type="hidden" name="scopeRecordId" value="scope-1"><button>Promote all ready</button></form></div>`,
          };
        }
        if (request.path === "/api/catalog/source-observations/bulk-jobs/active")
          return { json: { items: submitted && request.search.get("status") === "completed" ? [zeroJob] : [] } };
        if (request.path === "/api/catalog/source-observations/bulk-jobs/zero") return { json: zeroJob };
        if (request.path === "/api/catalog/source-observations/merge-candidates")
          return { json: { total: 0, items: [] } };
        return undefined;
      });
      const result = await wholeGameSettle(
        page,
        { batchId: requested.batchId, retryFailed, resumeCancelled },
        fixtureRun,
        fixtureRuntime(),
        fixtureReceiptSink,
      );
      expect(result.state).toBe(expectedState);
      expect(result.settle).toMatchObject({
        retriedUnits: expectedIntent === "retry-unit" ? 1 : 0,
        resumed: expectedIntent === "resume",
      });
      const posts = calls.filter((call) => call.startsWith("POST "));
      expect(posts).toEqual(
        expectedIntent === null
          ? []
          : expectedIntent === "promote"
            ? [expect.stringMatching(/^POST \/catalog\/scopes\/scope-1 scopeRecordId=scope-1$/)]
            : [
                `POST /catalog/scopes/sync-batches intent=${expectedIntent}${expectedIntent === "retry-unit" ? "&scopeRecordId=scope-2" : ""}&batchId=batch-requested`,
              ],
      );
      for (const post of posts) {
        expect(post).not.toContain("batch-other");
        expect(post).not.toContain("scopeRecordId=scope-other");
      }
    });
  }

  for (const intent of ["retry-unit", "resume"] as const) {
    test(`AC2 HTTP-200 blocked ${intent} refuses without a performed-command receipt`, async ({ page }) => {
      const requested = fixtureBatch({
        status: intent === "resume" ? "cancelled" : "failed",
        units: [{ scopeRecordId: "scope-1", state: "failed", providerKeys: ["scrydex"] }],
      });
      const other = fixtureBatch({ batchId: "batch-other", status: "cancelled" });
      const calls = await serveWholeGameFixture(page, (request) => {
        if (request.path === "/catalog/scopes/sync-batches")
          return {
            html:
              (request.method === "POST" ? '<div role="alert">Batch command blocked</div>' : "") +
              fixtureBatchSection(other) +
              fixtureBatchSection(requested),
          };
        if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: requested };
        return undefined;
      });
      const receipts: WholeGameReceipt[] = [];
      await expect(
        wholeGameSettle(
          page,
          { batchId: requested.batchId, retryFailed: intent === "retry-unit", resumeCancelled: intent === "resume" },
          fixtureRun,
          fixtureRuntime(),
          fixtureReceiptSink,
        ).then((receipt) => receipts.push(receipt)),
      ).rejects.toMatchObject({ code: "batch-command-refused" });
      expect(receipts).toEqual([]);
      expect(calls.filter((call) => call.startsWith("POST "))).toEqual([
        `POST /catalog/scopes/sync-batches intent=${intent}${intent === "retry-unit" ? "&scopeRecordId=scope-1" : ""}&batchId=batch-requested`,
      ]);
    });
  }

  for (const abortAt of ["active-after-application", "completed-before-publication"] as const) {
    test(`AC3 actual submission abort at ${abortAt}, recovered application publishes, next rerun is 0/0`, async ({
      page,
    }) => {
      const recoveredOutcome = fixtureAppliedOutcome("candidate-create", "recovered-item");
      const admin = await serveWholeGameApplicationFixture(page, { abortAt, recoveredOutcome });
      const input = { batchId: "batch-requested", retryFailed: false, resumeCancelled: false };
      await expect(wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).rejects.toThrow();
      expect(admin.applicationComplete()).toBe(true);
      expect(admin.terminalComplete()).toBe(abortAt === "completed-before-publication");
      expect(admin.calls.filter((call) => call.startsWith("POST /catalog/scopes/scope-1"))).toHaveLength(
        abortAt === "active-after-application" ? 1 : 2,
      );
      expect(admin.calls.filter((call) => call.startsWith("POST /api/catalog/items/bulk-publish/confirm"))).toEqual([]);
      const recovered = await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink);
      expect(recovered).toMatchObject({
        state: "settled",
        settle: { published: 1, promotedOutcomes: 1, promotedWithoutCatalogItem: 0 },
      });
      expect(admin.calls.some((call) => call.startsWith("GET /api/catalog/items/recovered-item"))).toBe(true);
      expect(admin.calls.some((call) => call.includes("/api/catalog/items/null"))).toBe(false);
      const rerun = await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink);
      expect(rerun).toMatchObject({ state: "settled", settle: { promotedThisDispatch: 0, published: 0 } });
      expect(
        admin.calls.filter((call) => call.startsWith("POST /api/catalog/items/bulk-publish/confirm")),
      ).toHaveLength(1);
    });
  }

  for (const historyKind of ["legacy-only", "mixed"] as const) {
    test(`AC3 ${historyKind} complete paginated history catches up, publishes and converges 0/0`, async ({ page }) => {
      const legacy: WholeGamePromoteJob = {
        jobId: "legacy",
        kind: "merge-candidate-promote",
        scopeRecordId: "scope-1",
        status: "completed",
        promotionApplicationVersion: null,
        result: {
          promoted: 1,
          outcomes: [{ candidateId: "candidate-create", status: "promoted", catalogItemId: "wrong-match" }],
        },
      };
      const applied: WholeGamePromoteJob = {
        ...legacy,
        jobId: "earlier-application",
        promotionApplicationVersion: 1,
        result: { promoted: 1, outcomes: [fixtureAppliedOutcome()] },
      };
      const admin = await serveWholeGameApplicationFixture(page, {
        history: historyKind === "mixed" ? [legacy, applied] : [legacy],
      });
      const input = { batchId: "batch-requested", retryFailed: false, resumeCancelled: false };
      expect(await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).toMatchObject({
        state: "settled",
        settle: { promotedOutcomes: 1, published: 1 },
      });
      expect(await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).toMatchObject({
        state: "settled",
        settle: { promotedThisDispatch: 0, published: 0 },
      });
      expect(admin.calls.some((call) => call.includes("cursor=retained"))).toBe(true);
      expect(admin.calls.some((call) => call.includes("/api/catalog/items/wrong-match"))).toBe(false);
    });
  }

  for (const defect of ["malformed", "conflicting", "failed-catch-up"] as const) {
    test(`AC3 ${defect} refuses without publication`, async ({ page }) => {
      const bad: WholeGamePromoteJob = {
        jobId: "bad",
        kind: "merge-candidate-promote",
        scopeRecordId: "scope-1",
        status: "completed",
        promotionApplicationVersion: 1,
        result: {
          promoted: 1,
          outcomes: [
            { ...fixtureAppliedOutcome(), appliedCatalogItemId: defect === "malformed" ? null : "conflicting-item" },
          ],
        },
      };
      const admin = await serveWholeGameApplicationFixture(page, {
        history: defect === "failed-catch-up" ? [] : [bad],
        promotionFails: defect === "failed-catch-up",
      });
      await expect(
        wholeGameSettle(
          page,
          { batchId: "batch-requested", retryFailed: false, resumeCancelled: false },
          fixtureRun,
          fixtureRuntime(),
          fixtureReceiptSink,
        ),
      ).rejects.toMatchObject({
        code: defect === "failed-catch-up" ? "scope-promotion-failed" : "promoted-catalog-item-unresolved",
      });
      expect(admin.calls.filter((call) => call.startsWith("POST /api/catalog/items/bulk-publish/confirm"))).toEqual([]);
    });
  }
  for (const noticeRole of ["alert", "status"]) {
    test(`AC1 blocked preview diagnostics read only visible Catalog codes in the Preview ${noticeRole}`, async ({
      page,
    }) => {
      await page.setContent(`
        <section><h2>New batch</h2><div role="${noticeRole}"><p>scope-inactive</p></div></section>
        <section><h2>Preview</h2>
          <div role="${noticeRole}"><p>provider-circuit-open</p><p>scope-planning-blocked</p></div>
          <div role="${noticeRole}"><div><div><p>mapping-missing</p><p>synthetic blocker detail</p></div></div></div>
          <div role="${noticeRole}"><p>mapping-missing</p><p>repeated on another scope</p></div>
          <div role="${noticeRole}"><p hidden>credited-provider-budget-exceeded</p><p>scope-inactive</p></div>
          <div role="${noticeRole}"><p>unrecognized-fixture-code</p></div>
          <p>empty-selection</p>
        </section>`);
      expect(await readWholeGamePreviewBlockerCodes(page)).toEqual(["mapping-missing", "provider-circuit-open"]);

      await page.setContent(`
        <section><h2>Preview</h2><div role="${noticeRole}"><p>mapping-missing</p></div></section>
        <section><h2>Preview</h2></section>`);
      expect(await readWholeGamePreviewBlockerCodes(page)).toEqual([]);
    });
  }

  test("AC1 start refuses Scrydex and records the no-Scrydex preview and batch ID", async ({ page }) => {
    const providers = [
      ["tcgdex", 3, 120],
      ["scrydex", 2, 40],
    ] as const;
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/scopes/sync-batches" && request.method === "GET") {
        return { html: fixtureNewBatchForm() };
      }
      if (request.path === "/catalog/scopes/sync-batches" && request.body.includes("intent=preview")) {
        return { html: fixturePreview(request.body.includes("productDomain=pokemon") ? [providers[0]] : providers) };
      }
      if (request.path === "/catalog/scopes/sync-batches" && request.body.includes("intent=confirm")) {
        return {
          html: `${fixtureBatchSection(fixtureBatch({}))}<script>history.replaceState(null, "", "/catalog/scopes/sync-batches?batchId=batch-requested")</script>`,
        };
      }
      if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: fixtureBatch({}) };
      return undefined;
    });

    const zeroScrydexLimit = parseWholeGameStartInput({ CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "one-piece" });
    await expect(wholeGameStart(page, zeroScrydexLimit, fixtureRun)).rejects.toMatchObject({
      code: "scrydex-credit-limit-zero",
    });
    expect(calls.filter((call) => call.includes("intent=confirm"))).toEqual([]);

    const paid = parseWholeGameStartInput({
      CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "one-piece",
      CATALOG_WHOLE_GAME_BUDGET: "scrydexRequestLimit=50",
    });
    await expect(wholeGameStart(page, paid, fixtureRun)).rejects.toMatchObject({
      code: "scrydex-host-decision-required",
    });
    expect(calls.filter((call) => call.includes("intent=confirm"))).toEqual([]);

    const noScrydex = parseWholeGameStartInput({
      CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "pokemon",
      CATALOG_WHOLE_GAME_LANGUAGE_CODE: "ja",
      CATALOG_WHOLE_GAME_BUDGET: "maxScopesPerTurn=2",
    });
    const receipt = await wholeGameStart(page, noScrydex, fixtureRun);
    expect(receipt).toMatchObject({
      batchId: "batch-requested",
      state: "confirmed",
      preview: {
        planFingerprint: "sha256:fixture-plan",
        scopeCount: 3,
        providers: [{ providerKey: "tcgdex", units: 3, plannedRequests: 120 }],
      },
    });
    expect(validateWholeGameReceipt(receipt)).toEqual([]);
    const previewCall = calls.filter((call) => call.includes("intent=preview")).at(-1) ?? "";
    for (const field of [
      "productDomain=pokemon",
      "scopeKind=expansion",
      "languageCode=ja",
      "scrydexRequestLimit=0",
      "maxScopesPerTurn=2",
    ]) {
      expect(previewCall).toContain(field);
    }
    expect(calls.filter((call) => call.includes("intent=confirm"))).toHaveLength(1);
  });

  test("AC1 Pokemon start selects canonical expansion scopes before preview", async ({ page }) => {
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/scopes/sync-batches") {
        return {
          html: request.method === "GET" ? fixtureNewBatchForm() : fixturePreview([["scrydex", 1, 1]]),
        };
      }
      return undefined;
    });
    await expect(
      wholeGameStart(page, parseWholeGameStartInput({ CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "pokemon" }), fixtureRun),
    ).rejects.toMatchObject({ code: "scrydex-credit-limit-zero" });
    const previews = calls.filter((call) => call.includes("intent=preview"));
    expect(previews).toHaveLength(1);
    expect(previews[0]).toContain("productDomain=pokemon");
    expect(previews[0]).toContain("scopeKind=expansion");
    expect(calls.filter((call) => call.includes("intent=confirm"))).toEqual([]);
  });

  const cortenFingerprint = "c".repeat(64);
  async function serveCortenStartFixture(page: Page): Promise<string[]> {
    return await serveWholeGameFixture(page, (request) => {
      if (request.path !== "/catalog/scopes/sync-batches") {
        return request.path === "/api/catalog/scope-sync-batches/batch-requested"
          ? { json: fixtureBatch({ planFingerprint: cortenFingerprint }) }
          : undefined;
      }
      if (request.method === "GET") return { html: cortenFixtureNewBatchForm(), corten: true };
      const sent = new URLSearchParams(request.body);
      if (sent.get("intent") === "preview") {
        return { html: cortenFixturePreview(cortenFingerprint, [["scrydex", 2, 40]], sent), corten: true };
      }
      // The Corten admin answers a confirm with 303 See Other to the batch's address. A route only
      // handles a redirect's first request, so the fixture draws the batch and moves the address.
      if (sent.get("intent") === "confirm") {
        return {
          html: `${fixtureBatchSection(fixtureBatch({}))}<script>history.replaceState(null, "", "/catalog/scopes/sync-batches?batchId=batch-requested")</script>`,
          corten: true,
        };
      }
      return undefined;
    });
  }

  // Each POST's intent, in order; a count quote or acquire would show up here.
  const postIntents = (calls: readonly string[]) =>
    calls
      .filter((call) => call.startsWith("POST "))
      .map((call) => new URLSearchParams(call.slice(call.indexOf(" ", 5) + 1)).get("intent"));

  test("Corten admin: a paid preview reads the native New batch form and never confirms", async ({ page }) => {
    const calls = await serveCortenStartFixture(page);
    const receipt = await wholeGameStart(
      page,
      parseWholeGameStartInput({ CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "one-piece" }),
      fixtureRun,
      { scope: "full-game-preview" },
    );
    expect(receipt).toMatchObject({
      batchId: null,
      state: "previewed",
      preview: {
        planFingerprint: cortenFingerprint,
        scopeCount: 3,
        providers: [{ providerKey: "scrydex", units: 2, plannedRequests: 40 }],
        confirmAllowed: true,
        scrydexRequestLimit: 0,
      },
    });
    expect(validateWholeGameReceipt(receipt)).toEqual([]);
    const previews = calls.filter((call) => call.includes("intent=preview"));
    expect(previews).toHaveLength(1);
    for (const field of ["productDomain=one-piece", "scopeKind=set", "languageCode=&", "scrydexRequestLimit=0"]) {
      expect(previews[0]).toContain(field);
    }
    expect(calls.filter((call) => call.includes("intent=confirm"))).toEqual([]);
    expect(postIntents(calls)).toEqual(["preview"]);

    await expect(
      wholeGameStart(page, parseWholeGameStartInput({ CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "pokemon" }), fixtureRun),
    ).rejects.toMatchObject({ code: "scrydex-credit-limit-zero" });
    const pokemon = calls.filter((call) => call.includes("intent=preview")).at(-1) ?? "";
    expect(pokemon).toContain("productDomain=pokemon");
    expect(pokemon).toContain("scopeKind=expansion");
    expect(postIntents(calls)).toEqual(["preview", "preview"]);
  });

  test("Corten admin: a product domain the form does not offer is refused before any POST", async ({ page }) => {
    const calls = await serveCortenStartFixture(page);
    // Without the guard selectOption waits for the option until the test times out.
    await expect(
      wholeGameStart(page, parseWholeGameStartInput({ CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "mtg" }), fixtureRun),
    ).rejects.toMatchObject({ code: "product-domain-unavailable" });
    expect(postIntents(calls)).toEqual([]);
  });

  test("Corten admin: a paid confirm checks the confirmation form and follows the batchId address", async ({
    page,
  }) => {
    const calls = await serveCortenStartFixture(page);
    const input = parseWholeGameStartInput({
      CATALOG_WHOLE_GAME_PRODUCT_DOMAIN: "one-piece",
      CATALOG_WHOLE_GAME_BUDGET: "scrydexRequestLimit=50",
    });
    const receipt = await wholeGameStart(page, input, fixtureRun, {
      scope: "full-game-confirm",
      approvedFingerprint: cortenFingerprint,
    });
    expect(receipt).toMatchObject({ batchId: "batch-requested", state: "confirmed" });
    const confirms = calls.filter((call) => call.includes("intent=confirm"));
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toContain(`planFingerprint=${cortenFingerprint}`);
    expect(confirms[0]).toContain("scrydexRequestLimit=50");
    expect(postIntents(calls)).toEqual(["preview", "confirm"]);
    const at = new URL(page.url());
    expect(`${at.pathname}${at.search}`).toBe("/catalog/scopes/sync-batches?batchId=batch-requested");
    expect(calls).toContain("GET /api/catalog/scope-sync-batches/batch-requested");
  });

  // The Corten admin's scope page: Review changes is a closed <details> holding the scope's form.
  const cortenScopeReview =
    '<details data-catalog-import-workflow-stage="review-changes"><summary>Review changes</summary><form method="post" action="/catalog/integrations/candidates?home=scope-1" data-catalog-merge-candidate-bulk-promote="true"><input type="hidden" name="intent" value="promote"><input type="hidden" name="scopeRecordId" value="scope-1"><button type="submit">Promote all ready</button></form></details>';

  test("Corten admin: Promote all ready opens Review changes and posts the scope's form once", async ({ page }) => {
    let posted = false;
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/scopes/scope-1") return { html: cortenScopeReview, corten: true };
      if (request.method === "POST" && request.path === "/catalog/integrations/candidates") {
        posted = true;
        return { html: cortenScopeReview, corten: true };
      }
      if (request.path === "/api/catalog/source-observations/bulk-jobs/active") {
        const active = posted && request.search.get("status") !== "completed";
        return {
          json: {
            items: active
              ? [
                  {
                    jobId: "job-new",
                    kind: "merge-candidate-promote",
                    scopeRecordId: "scope-1",
                    status: "running",
                    result: null,
                  },
                ]
              : [],
            nextCursor: null,
          },
        };
      }
      return undefined;
    });
    // The journey reaches Promote all ready already on admin.staging; it reads the scope's jobs
    // before it loads the scope page, so the page starts there rather than on about:blank.
    await page.goto(`${wholeGameStagingOrigin}/catalog/scopes/scope-1`);
    await expect(submitPromoteAllReady(page, "scope-1", [], fixtureRuntime())).resolves.toBe("job-new");
    expect(calls.filter((call) => call.startsWith("POST "))).toEqual([
      "POST /catalog/integrations/candidates?home=scope-1 intent=promote&scopeRecordId=scope-1",
    ]);
  });

  async function serveCortenPublishFixture(
    page: Page,
    preview: WholeGamePublishPreview,
    carried: readonly string[],
  ): Promise<string[]> {
    return await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/catalog-items") return { html: "<h1>Catalog Items</h1>", corten: true };
      if (request.path === "/api/catalog/items/bulk-publish/preview") return { json: preview };
      if (request.path === "/catalog/catalog-items/bulk") {
        const ids = carried.map((id) => '<input type="hidden" name="ids" value="' + id + '">').join("");
        return {
          html:
            '<h2>Bulk Publish Preview</h2><form method="post" action="/catalog/catalog-items/bulk/confirm?blueprintId=blueprint-1"><input type="hidden" name="action" value="publish"><input type="hidden" name="mode" value="ids">' +
            ids +
            '<button type="submit">Publish or recheck items</button></form>',
          corten: true,
        };
      }
      if (request.path === "/catalog/catalog-items/bulk/confirm") {
        // The pilot answers with 303 to the list following the job; a route only handles a
        // redirect's first request, so the fixture moves the address itself.
        return {
          html: '<script>history.replaceState(null, "", "/catalog/catalog-items?blueprintId=blueprint-1&job=job-publish")</script>',
          corten: true,
        };
      }
      return undefined;
    });
  }

  test("Corten admin: publish guards the API's whole preview, then confirms exactly its items", async ({ page }) => {
    const preview = fixturePublishPreview(25);
    const calls = await serveCortenPublishFixture(page, preview, preview.item_ids);
    expect(await publishThroughCatalogItems(page, fixturePublishDrafts(preview), fixtureRuntime())).toBe("job-publish");

    const previews = calls.filter((call) => call.startsWith("POST /api/catalog/items/bulk-publish/preview "));
    expect(previews).toHaveLength(1);
    expect(JSON.parse(previews[0]!.slice(previews[0]!.indexOf("{")))).toEqual({
      selection: { mode: "ids", ids: preview.item_ids },
    });
    expect(calls).toContain(
      `GET /catalog/catalog-items/bulk?${new URLSearchParams([
        ["status", "draft"],
        ["action", "publish"],
        ["mode", "ids"],
        ...preview.item_ids.map((id) => ["ids", id]),
      ])}`,
    );
    const confirms = calls.filter((call) => call.startsWith("POST /catalog/catalog-items/bulk/confirm"));
    expect(confirms).toHaveLength(1);
    const sent = new URLSearchParams(confirms[0]!.slice(confirms[0]!.lastIndexOf(" ") + 1));
    expect(sent.getAll("ids")).toEqual(preview.item_ids);
    expect(sent.get("action")).toBe("publish");
    const at = new URL(page.url());
    expect(at.pathname).toBe("/catalog/catalog-items");
    expect(at.searchParams.get("job")).toBe("job-publish");
  });

  test("Corten admin: display-identity blocks remain in the submitted selection", async ({ page }) => {
    const preview = fixturePublishPreview(2, (index) =>
      index === 1 ? { outcome: "blocked", reason_code: "display-identity-unavailable" } : {},
    );
    const calls = await serveCortenPublishFixture(page, preview, preview.item_ids);
    await expect(publishThroughCatalogItems(page, fixturePublishDrafts(preview), fixtureRuntime())).resolves.toBe(
      "job-publish",
    );
    const confirms = calls.filter((call) => call.startsWith("POST /catalog/catalog-items/bulk/confirm"));
    expect(confirms).toHaveLength(1);
    expect(new URLSearchParams(confirms[0]!.slice(confirms[0]!.lastIndexOf(" ") + 1)).getAll("ids")).toEqual(
      preview.item_ids,
    );
  });

  test("Corten admin: publish refuses before confirm when the guard or the pilot's selection disagrees", async ({
    page,
  }) => {
    const preview = fixturePublishPreview(25);
    const cases: readonly (readonly [WholeGamePublishPreview, readonly string[], string, boolean])[] = [
      [preview, preview.item_ids.slice(1), "publish-confirm-selection-mismatch", true],
      [preview, [...preview.item_ids.slice(1), "item-other"], "publish-confirm-selection-mismatch", true],
      [
        fixturePublishPreview(25, (index) => (index === 21 ? { blueprint_id: "blueprint-other-game" } : {})),
        preview.item_ids,
        "publish-preview-row-22-foreign-blueprint",
        false,
      ],
    ];
    for (const [answer, carried, code, opened] of cases) {
      await page.unrouteAll();
      const calls = await serveCortenPublishFixture(page, answer, carried);
      await expect(
        publishThroughCatalogItems(page, fixturePublishDrafts(preview), fixtureRuntime()),
      ).rejects.toMatchObject({ code });
      expect(calls.some((call) => call.startsWith("GET /catalog/catalog-items/bulk?"))).toBe(opened);
      expect(calls.filter((call) => call.startsWith("POST /catalog/catalog-items/bulk/confirm"))).toEqual([]);
    }
  });

  test("Corten settle publishes only promoted drafts when their source is not a batch provider", async ({ page }) => {
    const promotedDraftId = "synthetic_promoted_draft";
    const promotedActiveId = "synthetic_promoted_active";
    const unrelatedDraftId = "synthetic_unrelated_draft";
    const items = new Map([
      [promotedDraftId, "draft"],
      [promotedActiveId, "active"],
      [unrelatedDraftId, "draft"],
    ]);
    const batch = fixtureBatch({
      units: [{ scopeRecordId: "scope-1", state: "completed", providerKeys: ["lorcanajson", "scrydex"] }],
    });
    const promotedJob = {
      jobId: "synthetic_promotion",
      kind: "merge-candidate-promote",
      scopeRecordId: "scope-1",
      status: "completed",
      promotionApplicationVersion: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      result: {
        promoted: 2,
        outcomes: [
          fixtureAppliedOutcome("draft-candidate", promotedDraftId),
          fixtureAppliedOutcome("active-candidate", promotedActiveId),
        ],
      },
    };
    const checkpoint = {
      ...promotedJob,
      jobId: "synthetic_checkpoint",
      createdAt: "2026-01-01T00:01:00.000Z",
      result: { promoted: 0, outcomes: [] },
    };
    let publishSucceeds = false;
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/scopes/sync-batches") return { html: fixtureBatchSection(batch), corten: true };
      if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: batch };
      if (request.path === "/api/catalog/source-observations/bulk-jobs/active") {
        return { json: { items: request.search.get("status") === "completed" ? [checkpoint, promotedJob] : [] } };
      }
      if (request.path === "/api/catalog/source-observations/merge-candidates" || request.path === "/api/catalog/items")
        return { json: { items: [], total: 0 } };
      if (request.path === "/api/catalog/items/bulk-publish/preview") {
        const { selection } = JSON.parse(request.body);
        expect(selection).toEqual({ mode: "ids", ids: [promotedDraftId] });
        return {
          json: fixturePublishPreview(1, () => ({ catalog_item_id: promotedDraftId, source_providers: ["tcgplayer"] })),
        };
      }
      if (request.path === "/api/catalog/bulk-authoring-jobs/synthetic_publish") {
        return { json: fixtureCompletedPublish("synthetic_publish") };
      }
      if (request.path.startsWith("/api/catalog/items/")) {
        const id = request.path.split("/").at(-1)!;
        return {
          json: { catalog_item_id: id, blueprint_id: "blueprint-1", language_code: "en", status: items.get(id) },
        };
      }
      if (request.path === "/catalog/catalog-items") return { html: "<h1>Catalog Items</h1>", corten: true };
      if (request.path === "/catalog/catalog-items/bulk") {
        const ids = request.search.getAll("ids");
        expect(ids).toEqual([promotedDraftId]);
        return {
          html: `<form method="post" action="/catalog/catalog-items/bulk/confirm"><input type="hidden" name="action" value="publish"><input type="hidden" name="mode" value="ids"><input type="hidden" name="ids" value="${ids[0]}"><button type="submit">Publish or recheck items</button></form>`,
          corten: true,
        };
      }
      if (request.path === "/catalog/catalog-items/bulk/confirm") {
        const ids = new URLSearchParams(request.body).getAll("ids");
        expect(ids).toEqual([promotedDraftId]);
        if (publishSucceeds) for (const id of ids) items.set(id, "active");
        return {
          html: '<script>history.replaceState(null, "", "/catalog/catalog-items?job=synthetic_publish")</script>',
          corten: true,
        };
      }
      return undefined;
    });
    const input = { batchId: batch.batchId, retryFailed: false, resumeCancelled: false };
    await expect(wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).rejects.toMatchObject({
      code: "promoted-draft-not-published",
    });
    expect(items.get(promotedDraftId)).toBe("draft");
    publishSucceeds = true;
    expect(await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).toMatchObject({
      state: "settled",
      settle: { promotedOutcomes: 2, publishPreviewed: 1, published: 1, draftsRemaining: 0 },
    });
    expect(items.get(promotedDraftId)).toBe("active");
    expect(items.get(unrelatedDraftId)).toBe("draft");
    expect(calls.filter((call) => call.startsWith("POST ")).map((call) => call.split(" ")[1])).toEqual([
      "/api/catalog/items/bulk-publish/preview",
      "/catalog/catalog-items/bulk/confirm",
      "/api/catalog/items/bulk-publish/preview",
      "/catalog/catalog-items/bulk/confirm",
    ]);
  });

  test("Corten settle skips blocked publication candidates, writes a blocked receipt, then refuses", async ({
    page,
  }) => {
    const readyId = "synthetic_ready_draft";
    const blockedId = "synthetic_blocked_draft";
    const items = new Map([
      [readyId, "draft"],
      [blockedId, "draft"],
    ]);
    const batch = fixtureBatch({ units: [{ scopeRecordId: "scope-1", state: "completed", providerKeys: ["tcgdex"] }] });
    const promotedJob = {
      jobId: "synthetic_promotion",
      kind: "merge-candidate-promote" as const,
      scopeRecordId: "scope-1",
      status: "completed" as const,
      promotionApplicationVersion: 1 as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      result: {
        promoted: 2,
        outcomes: [
          fixtureAppliedOutcome("ready-candidate", readyId),
          fixtureAppliedOutcome("blocked-candidate", blockedId),
        ],
      },
    };
    const checkpoint = {
      ...promotedJob,
      jobId: "synthetic_checkpoint",
      createdAt: "2026-01-01T00:01:00.000Z",
      result: { promoted: 0, outcomes: [] },
    };
    fixtureReceiptSink.lastReceipt = null;
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/scopes/sync-batches") return { html: fixtureBatchSection(batch), corten: true };
      if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: batch };
      if (request.path === "/api/catalog/source-observations/bulk-jobs/active") {
        return { json: { items: request.search.get("status") === "completed" ? [checkpoint, promotedJob] : [] } };
      }
      if (request.path === "/api/catalog/source-observations/merge-candidates")
        return { json: { items: [], total: 0 } };
      if (request.path === "/api/catalog/items/bulk-publish/preview") {
        return {
          json: {
            item_ids: [readyId, blockedId],
            total: 2,
            candidates: [
              {
                catalog_item_id: readyId,
                blueprint_id: "blueprint-1",
                status: "draft",
                outcome: "ready",
                reason_code: null,
              },
              {
                catalog_item_id: blockedId,
                blueprint_id: "blueprint-1",
                status: "draft",
                outcome: "blocked",
                reason_code: "publication-precondition",
              },
            ],
          },
        };
      }
      if (request.path.startsWith("/api/catalog/items/")) {
        const id = request.path.split("/").at(-1)!;
        return { json: { catalog_item_id: id, blueprint_id: "blueprint-1", status: items.get(id) } };
      }
      if (request.path === "/catalog/catalog-items") return { html: "<h1>Catalog Items</h1>", corten: true };
      if (request.path === "/catalog/catalog-items/bulk") {
        const ids = request.search.getAll("ids");
        expect(ids).toEqual([readyId]);
        return {
          html: `<form method="post" action="/catalog/catalog-items/bulk/confirm"><input type="hidden" name="action" value="publish"><input type="hidden" name="mode" value="ids"><input type="hidden" name="ids" value="${readyId}"><button type="submit">Publish or recheck items</button></form>`,
          corten: true,
        };
      }
      if (request.path === "/catalog/catalog-items/bulk/confirm") {
        expect(new URLSearchParams(request.body).getAll("ids")).toEqual([readyId]);
        items.set(readyId, "active");
        return {
          html: '<script>history.replaceState(null, "", "/catalog/catalog-items?job=synthetic_publish")</script>',
          corten: true,
        };
      }
      if (request.path === "/api/catalog/bulk-authoring-jobs/synthetic_publish")
        return { json: fixtureCompletedPublish("synthetic_publish") };
      return undefined;
    });
    const input = { batchId: batch.batchId, retryFailed: false, resumeCancelled: false };
    await expect(wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).rejects.toMatchObject({
      code: "promoted-drafts-blocked",
    });
    const blockedReceipt = fixtureReceiptSink.lastReceipt;
    expect(blockedReceipt).not.toBeNull();
    expect(blockedReceipt).toMatchObject({
      state: "blocked",
      settle: {
        publishPreviewed: 1,
        publishFilters: 1,
        published: 1,
        draftsRemaining: 0,
        draftsBlocked: 1,
        draftsBlockedByReasonCode: {
          "display-identity-degraded": 0,
          "display-identity-unavailable": 0,
          "display-identity-outdated": 0,
          "publication-precondition": 1,
        },
      },
    });
    expect(validateWholeGameReceipt(blockedReceipt)).toEqual([]);
    expect(items.get(readyId)).toBe("active");
    expect(items.get(blockedId)).toBe("draft");
    expect(calls.filter((call) => call.startsWith("POST /catalog/catalog-items/bulk/confirm"))).toHaveLength(1);
    expect(calls.some((call) => call.includes(`ids=${blockedId}`) && call.includes("bulk/confirm"))).toBe(false);
  });

  test("AC2 settle retries only the requested batch's failed unit and refuses a different batch_id", async ({
    page,
  }) => {
    const requested = fixtureBatch({
      status: "partial",
      units: [
        { scopeRecordId: "scope-1", state: "completed", providerKeys: ["scrydex"] },
        { scopeRecordId: "scope-2", state: "failed", providerKeys: ["scrydex"] },
      ],
    });
    const other = fixtureBatch({ batchId: "batch-other", status: "failed", units: requested.units });
    let apiBatch = requested;
    const calls = await serveWholeGameFixture(page, (request) => {
      if (request.path === "/catalog/scopes/sync-batches") {
        if (request.method === "POST") {
          const fields = new URLSearchParams(request.body);
          if (fields.get("batchId") === requested.batchId && fields.get("intent") === "retry-unit")
            apiBatch = {
              ...apiBatch,
              units: apiBatch.units.map((unit) =>
                unit.scopeRecordId === fields.get("scopeRecordId") ? { ...unit, state: "queued" } : unit,
              ),
            };
        }
        return { html: `${fixtureBatchSection(other)}${fixtureBatchSection(requested)}` };
      }
      if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: apiBatch };
      return undefined;
    });
    const input = { batchId: "batch-requested", retryFailed: true, resumeCancelled: false };

    const receipt = await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink);
    expect(receipt).toMatchObject({ state: "running", settle: { batchStatus: "partial", retriedUnits: 1 } });
    const posts = calls.filter((call) => call.startsWith("POST "));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("batchId=batch-requested");
    expect(posts[0]).toContain("scopeRecordId=scope-2");

    apiBatch = other;
    await expect(wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink)).rejects.toMatchObject({
      code: "batch-id-mismatch",
    });
    expect(calls.filter((call) => call.startsWith("POST "))).toHaveLength(1);
  });

  test("AC3 a settle killed mid-promotion reruns to settled without double promotion, then reports 0 promoted and 0 published", async ({
    page,
  }) => {
    const promoteJob = (jobId: string, catalogItemId: string, status: "running" | "completed") => ({
      jobId,
      kind: "merge-candidate-promote" as const,
      scopeRecordId: "scope-1",
      promotionApplicationVersion: 1 as const,
      status,
      result:
        status === "completed"
          ? { promoted: 1, outcomes: [fixtureAppliedOutcome(catalogItemId, catalogItemId)] }
          : null,
    });
    let killedJobPolls = 0;
    const zeroJobs: WholeGamePromoteJob[] = [];
    let drafts = 2;
    const calls = await serveWholeGameFixture(page, (request) => {
      const killedJob = promoteJob("job-killed", "item-1", killedJobPolls > 1 ? "completed" : "running");
      if (request.path === "/catalog/scopes/sync-batches") return { html: fixtureBatchSection(fixtureBatch({})) };
      if (request.path === "/catalog/catalog-items") return { html: fixtureCatalogItemsPage };
      if (request.path === "/catalog/scopes/scope-1") {
        if (request.method === "POST")
          zeroJobs.push({
            jobId: `zero-${zeroJobs.length}`,
            kind: "merge-candidate-promote",
            scopeRecordId: "scope-1",
            promotionApplicationVersion: 1,
            status: "completed",
            result: { promoted: 0, outcomes: [] },
          });
        return {
          html: `<button type="button" data-catalog-import-workflow-stage="review-changes" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); this.nextElementSibling.hidden=false">Review changes</button><div hidden><form method="post" data-catalog-merge-candidate-bulk-promote="true"><input type="hidden" name="scopeRecordId" value="scope-1"><button>Promote all ready</button></form></div>`,
        };
      }
      if (request.path.startsWith("/api/catalog/source-observations/bulk-jobs/zero-"))
        return { json: zeroJobs.find((job) => request.path.endsWith(job.jobId)) };
      if (request.path === "/api/catalog/scope-sync-batches/batch-requested") return { json: fixtureBatch({}) };
      if (request.path === "/api/catalog/source-observations/bulk-jobs/active") {
        if (request.search.get("status") !== "completed") {
          return { json: { items: killedJob.status === "running" ? [killedJob] : [] } };
        }
        // Completed jobs page newest first; the earlier dispatch's job sits behind the cursor.
        return request.search.get("cursor") === "older"
          ? { json: { items: [promoteJob("job-earlier", "item-2", "completed")] } }
          : {
              json: { items: [...zeroJobs, ...(killedJob.status === "completed" ? [killedJob] : [])], cursor: "older" },
            };
      }
      if (request.path === "/api/catalog/source-observations/bulk-jobs/job-killed") {
        killedJobPolls += 1;
        return { json: killedJob };
      }
      if (request.path === "/api/catalog/source-observations/merge-candidates")
        return { json: { items: [], total: 0 } };
      if (request.path.startsWith("/api/catalog/items/") && request.method === "GET") {
        const catalogItemId = decodeURIComponent(request.path.slice("/api/catalog/items/".length));
        return {
          json: { catalog_item_id: catalogItemId, blueprint_id: "blueprint-1", status: drafts ? "draft" : "active" },
        };
      }
      if (request.path === "/api/catalog/items/bulk-publish/preview") return { json: fixturePublishPreview(drafts) };
      if (request.path === "/api/catalog/items/bulk-publish/confirm") {
        expect(JSON.parse(request.body)).toEqual({ itemIds: ["item-1", "item-2"] });
        drafts = 0;
        return { json: { jobId: "publish-job" } };
      }
      if (request.path === "/api/catalog/bulk-authoring-jobs/publish-job") {
        return { json: fixtureCompletedPublish("publish-job") };
      }
      return undefined;
    });
    const input = { batchId: "batch-requested", retryFailed: false, resumeCancelled: false };

    const rerun = await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink);
    expect(rerun).toMatchObject({
      state: "settled",
      settle: {
        promoteJobsAdopted: 1,
        promoteJobsSubmitted: 1,
        promotedThisDispatch: 1,
        promotedOutcomes: 2,
        blueprints: 1,
        publishFilters: 1,
        publishPreviewed: 1,
        published: 2,
        readyRemaining: 0,
        draftsRemaining: 0,
      },
    });
    expect(validateWholeGameReceipt(rerun)).toEqual([]);

    const further = await wholeGameSettle(page, input, fixtureRun, fixtureRuntime(), fixtureReceiptSink);
    expect(further).toMatchObject({
      state: "settled",
      settle: { promotedThisDispatch: 0, published: 0, promoteJobsSubmitted: 1, promoteJobsAdopted: 0 },
    });
    expect(calls.filter((call) => call.startsWith("POST /catalog/scopes/"))).toHaveLength(2);
    expect(calls.filter((call) => call.startsWith("POST /api/catalog/items/bulk-publish/confirm"))).toHaveLength(1);
  });

  test("AC4 publication refuses a foreign item, a foreign blueprint or a non-draft beyond the 20th preview row", async ({
    page,
  }) => {
    const drafts = fixturePublishDrafts(fixturePublishPreview(25));
    const cases: readonly (readonly [
      (index: number) => Partial<WholeGamePublishPreview["candidates"][number]>,
      string,
    ])[] = [
      [(index) => (index === 22 ? { catalog_item_id: "item-other" } : {}), "publish-preview-row-23-foreign-item"],
      [
        (index) => (index === 21 ? { blueprint_id: "blueprint-other-game" } : {}),
        "publish-preview-row-22-foreign-blueprint",
      ],
      [(index) => (index === 23 ? { status: "active" } : {}), "publish-preview-row-24-not-draft"],
    ];
    for (const [mutate, code] of cases) {
      await page.unrouteAll();
      const calls = await serveWholeGameFixture(page, (request) => {
        if (request.path === "/catalog/catalog-items") return { html: fixtureCatalogItemsPage };
        if (request.path === "/api/catalog/items/bulk-publish/preview") {
          return { json: fixturePublishPreview(25, mutate) };
        }
        return undefined;
      });
      await expect(publishThroughCatalogItems(page, drafts)).rejects.toMatchObject({ code });
      expect(calls.filter((call) => call.includes("bulk-publish/confirm"))).toEqual([]);
    }
  });
});
