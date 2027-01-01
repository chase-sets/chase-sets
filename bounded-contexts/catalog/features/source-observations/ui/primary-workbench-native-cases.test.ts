import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  catalogScopeDetailDailyLocation,
  catalogScopeRecordIdFromPath,
  type CatalogScopeDetailWorkbenchScope,
} from "../api/admin/scope-detail-workbench-location";
import type { SourceObservationIntegrationScope } from "./contracts";
import type { CatalogPrimaryWorkbenchInput } from "./primary-workbench-read-model-input";
import {
  findNamedProfile,
  resolveCatalogPrimaryWorkbenchRouteSelection,
  selectedProviderScopeRows,
} from "./primary-workbench-route-selection";
import { buildCatalogPrimaryWorkbenchCore } from "./primary-workbench-core-read-model";
import {
  controlPlaneOverview as overviewOf,
  integrationJobSummary,
  profileReview,
  sourceObservationScope,
  tcgplayerSourceOptionKinds,
} from "./primary-workbench-test-fixtures";
import { catalogEntityEvidenceHref } from "./primary-workbench-evidence-reference";
import {
  catalogPrimaryWorkbenchHref,
  catalogPrimaryWorkbenchReturnPath,
  catalogPrimaryWorkbenchSupportingHref,
  parseCatalogPrimaryWorkbenchRouteContext,
  requestHasExplicitLanguageScopeSelection,
  requestHasSourceOptionIntent,
  requestHasStructuredImportScopeSelection,
} from "./primary-workbench-route-context";
import {
  comparableImportScopeKey,
  compactExpansionRouteScopeMatchesProviderScope,
  importScopeMatchesProviderScope,
  importScopeMatchesStructuredSelection,
  integrationJobScopeForUnit,
  promotionCommandPreviewFor,
  providerImportScopeSetId,
  providerScopeMatchesStructuredSet,
  reapplyScopeForUnit,
  scopeContextFromRouteContext,
  scopeContextMatchesProviderScope,
  scopeDisplayLabel,
  scopeKey,
} from "./primary-workbench-scope-context";

// The native host's workbench is held to what this writes (`read-model/workbench-native/src/tests.rs`).
const cases = (name: string) =>
  fileURLToPath(new URL(`../read-model/workbench-native/src/cases/${name}`, import.meta.url));

const row = (
  provider_key: string,
  language_code: string,
  line: readonly [string, string],
  series: readonly [string, string],
  expansion: readonly [string, string],
): SourceObservationIntegrationScope => ({
  provider_key,
  language_code,
  expansion_id: expansion[0],
  expansion_name: expansion[1],
  series_id: series[0],
  series_name: series[1],
  product_line_id: line[0],
  product_line_name: line[1],
  total_observations: 7,
  observed_observations: 3,
  changed_observations: 1,
  promoted_observations: 2,
  rejected_observations: 1,
  first_observed_at: "2027-01-02T03:04:05.000Z",
  latest_observed_at: "2027-01-03T03:04:05.000Z",
  latest_source_updated_at: null,
});

const rows = [
  row("tcgdex", "en", ["", ""], ["swsh", "Sword & Shield"], ["swsh1", "Sword & Shield"]),
  row("tcgdex", "ja", ["", ""], ["SV", "Scarlet & Violet"], ["SV1a", "Triplet Beat"]),
  row("tcgplayer", "en", ["3", "Pokemon"], ["", ""], ["604", "Base Set"]),
  row("tcgplayer", "en", ["1", "Magic"], ["7", "Core"], ["", "Limited Edition Alpha"]),
  row("scryfall", "en", ["", ""], ["", ""], ["lea", "Limited Edition Alpha"]),
  row("scrydex", "ja", ["", ""], ["", ""], ["OP01", ""]),
];

const daily = "/catalog/integrations";
const health = `${daily}/health`;
const locations = [
  daily,
  `${daily}/`,
  `${daily}//`,
  `${daily}/governance`,
  `${daily}/governance/`,
  `${daily}/settings`,
  `${daily}/settings/?section=evidence`,
  `${daily}/settings?section=evidence`,
  health,
  `${health}?section=triage`,
  `${health}?section=health-triage`,
  `${health}?section=evidence`,
  `${daily}?section=workbench`,
  `${daily}?section=readiness`,
  `${daily}?section=%20promotion-preview%20`,
  `${daily}?section=legacy-review`,
  `${daily}/governance?section=nowhere`,
  `${daily}/governance?section=%20`,
  "/catalog/providers/tcgdex",
  "/catalog/providers/tcgdex/?providerKey=scryfall",
  "/catalog/providers/tcg%20dex%C3%A9",
  "/catalog/providers/%C3/?providerKey=scryfall",
  "/catalog/providers/%zz?providerKey=%20tcgdex%20",
  "/catalog/providers/%20",
  "/catalog/providers/a/b?providerKey=%20",
  "/catalog/../catalog/integrations/./health?jobId=j1&jobId=j2",
  // What a scope is made of.
  `${daily}?providerKey=tcgdex&importScope=en:swsh:swsh1`,
  `${daily}?providerKey=tcgdex&importScope=en:SWSH`,
  `${daily}?providerKey=tcgplayer&importScope=en:3`,
  `${daily}?providerKey=tcgplayer&importScope=en:3:604`,
  `${daily}?providerKey=scryfall&importScope=en:lea`,
  `${daily}?providerKey=tcgplayer&importScope=en:1:7:5:extra`,
  `${daily}?providerKey=tcgdex&importScope=%20:%20en%20::%20swsh%20`,
  `${daily}?providerKey=tcgdex&importScope=:%20:`,
  `${daily}?importScope=en:swsh:swsh1`,
  `${daily}?providerKey=scryfall&languageCode=en&setId=LEA&setName=Limited%20Edition%20Alpha`,
  `${daily}?providerKey=scryfall&importScope=en:lea&expansionId=lea`,
  `${daily}?providerKey=scryfall&importScope=en:lea&expansionId=leb`,
  `${daily}?providerKey=scryfall&importScope=ja:lea&expansionId=lea&language=en`,
  `${daily}?providerKey=tcgdex&importScope=en:swsh:SWSH1&expansionId=swsh1&expansionName=Sword%20%26%20Shield`,
  `${daily}?providerKey=tcgplayer&importScope=en:3:604&productLineId=3&expansionId=604`,
  `${daily}?providerKey=tcgplayer&importScope=en:3:604&productLineId=3&languageCode=de&expansionId=604`,
  `${daily}?providerKey=tcgplayer&importScope=en:3:Base%20Set&expansionName=Base%20Set`,
  `${daily}?providerKey=tcgplayer&importScope=Base%20Set&expansionName=Base%20Set&language=en`,
  `${daily}?providerKey=tcgplayer&importScope=en:3:x&seriesId=x&productLineName=Pokemon&seriesName=%20`,
  `${daily}?providerKey=scrydex&productId=%20OP01-001%20&languageCode=ja&importScope=ja:OP01`,
  `${daily}?providerKey=scrydex&productId=OP01-001&importScope=ja:OP01`,
  `${daily}?providerKey=tcgdex&languageCode=&language=en&status=observed`,
  `${daily}?languageCode=en`,
  `${daily}?providerKey=tcgdex&unitKey=tcgdex%3Apokemon%3Asingle-card%3Aimport&languageCode=en&seriesId=swsh&expansionId=swsh1&profileVersion=2026.1`,
  // Filters.
  `${daily}?providerKey=tcgdex&filter.status=changed&filter.setId=SWSH1&filter.language=EN&filter.search=%20pika%20chu%20`,
  `${daily}?providerKey=scryfall&filter.expansionId=lea&filter.setId=leb&filter.b=1&filter.B=2&filter.a=3&filter.10=x&filter.9=y&filter.01=z&filter.a=4`,
  `${daily}?filter.=x&filter.compatMode=1&filter.a%3Db=1&filter.a%26b=1&filter.empty=%20&filter.lines=a%0Ab&filter.__proto__=x&filter.%C3%A9t%C3%A9=1&filter.4294967295=big&filter.4294967294=index`,
  `${daily}?providerKey=tcgdex&importScope=en:swsh&filter.status=%20&status=promoted&filter.productLineId=X&filter.seriesId=Y`,
  // Numbers, lists and single values.
  `${daily}?reviewOffset=0&reviewLimit=0`,
  `${daily}?reviewOffset=%20050%20&reviewLimit=25`,
  `${daily}?reviewOffset=-1&reviewLimit=2.5`,
  `${daily}?reviewOffset=9007199254740991&reviewLimit=9007199254740992`,
  `${daily}?reviewOffset=99999999999999999999999&reviewLimit=%D9%A3`,
  `${daily}?selectedObservationIds=a,%20b%20,,c&reviewStatuses=pending,,accepted%20&promoteAsDraft=true`,
  `${daily}?selectedObservationIds=${Array.from({ length: 50 }, (_, index) => `o${index}`).join(",")}`,
  `${daily}?selectedObservationIds=${Array.from({ length: 51 }, (_, index) => `o${index}`).join(",")}&promoteAsDraft=TRUE`,
  `${daily}?aliasType=set&targetKind=scope&targetId=%20t1%20&scopeRecordId=s1&promotionPreviewId=p1&jobId=j%2B1%20%2A~%27`,
  `${daily}?sourceOptionAction=refresh&setName=%20&language=%20`,
  `${daily}?providerKey=a%00b&jobId=%ff%fe&unitKey=%F0%9F%83%8F`,
  // References to evidence.
  `${health}?evidenceRef=provider%2Ftcgdex`,
  `${health}?evidenceRef=provider-profile%2F2026.1%2Ftcgdex#entry`,
  `${health}?evidenceRef=provider-profile%2F2026.1`,
  `${health}?evidenceRef=provider%2Ftcgdex%2Fmore`,
  `${health}?evidenceRef=import-job%2Fa%252Fb%2520c%25C3%25A9`,
  `${health}?evidenceRef=import-job%2F%25zz`,
  `${health}?evidenceRef=import-job%2F%2500`,
  `${health}?evidenceRef=import-job%2F%20%2F`,
  `${health}?evidenceRef=nothing%2Fa&evidenceRef=provider%2Fa`,
  `${health}?evidenceRef=`,
  `${health}?evidenceRef=scope%2F${"x".repeat(300)}`,
  `${health}?evidenceRef=scope%2F${"x".repeat(301)}`,
  // The way back.
  `${health}?returnPath=%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgdex%26returnPath%3D%2Fx%26filter.b%3D1%26filter.a%3D2%26junk%3D1`,
  `${health}?returnPath=%2Fcatalog%2Fintegrations%2Fhealth%2F%3Fsection%3Dtriage`,
  `${health}?returnPath=%2Fcatalog%2Fitems`,
  `${health}?returnPath=%2F`,
  `${health}?returnPath=%2F%2Fadmin.example%2Fcatalog%2Fintegrations`,
  `${health}?returnPath=https%3A%2F%2Fadmin.example%3A443%2Fcatalog%2Fintegrations%2Fgovernance`,
  `${health}?returnPath=https%3A%2F%2Felsewhere.example%2Fcatalog%2Fintegrations`,
  `${health}?returnPath=https%3A%2F%2F`,
  `${health}?returnPath=%2Fcatalog%2Fintegrations%3Flegacy%3D1`,
  // A set may be called as a retired page is.
  `${daily}?expansionId=compat&expansionName=Legacy+of+Destruction&filter.search=raw-json`,
  ...[
    "/catalog/integrations?expansionName=Legacy+of+Destruction&importScope=en:compat:raw-json",
    "/catalog/integrations?section=raw-json",
    "/catalog/integrations?source=legacy",
    "/catalog/integrations?section=triage&source=set",
    "/catalog/integrations?compatMode=1",
    "/catalog/integrations?filter.god-page=1",
    "/catalog/integrations?expansionName=god-page",
    "/catalog/legacy-review",
    "/catalog/integrations?returnPath=/catalog/god-page",
    "/catalog/integrations?returnPath=/catalog/integrations?expansionName%3DLegacy",
  ].map((path) => `${health}?returnPath=${encodeURIComponent(path)}`),
  `${health}?returnPath=%5Ccatalog%5Cintegrations`,
  `${health}?providerKey=tcgdex&returnPath=%20catalog%2Fintegrations%20`,
];

function written(location: string) {
  const url = new URL(location, "https://admin.example");
  const context = parseCatalogPrimaryWorkbenchRouteContext(url);
  const selected = scopeContextFromRouteContext(context);
  const own = context.scope!;
  const filters = context.sourceObservationFilters;
  return {
    location,
    context,
    href: catalogPrimaryWorkbenchHref(context),
    back: catalogPrimaryWorkbenchReturnPath(context),
    supporting: ["health-triage", "audit-evidence", "governance-controls", "readiness", "nowhere"].map((section) =>
      catalogPrimaryWorkbenchSupportingHref(context, section),
    ),
    selected,
    label: scopeDisplayLabel(selected),
    job: integrationJobScopeForUnit(own, context.unitKey, filters),
    reapply: reapplyScopeForUnit(own, context.unitKey, filters),
    promotion: promotionCommandPreviewFor(context),
    key: comparableImportScopeKey(context.importScope, context.providerKey),
    set: providerImportScopeSetId(context.providerKey, context.importScope),
    holds: rows.map((scope) => scopeContextMatchesProviderScope(selected, scope)),
    holdsBySet: rows.map((scope) => compactExpansionRouteScopeMatchesProviderScope(selected, scope)),
    holdsSetOf: rows.map((scope) => providerScopeMatchesStructuredSet(scope, own)),
    importHolds: rows.map((scope) => importScopeMatchesProviderScope(context.importScope, scope)),
    namesSelection: rows.map((scope) => importScopeMatchesStructuredSelection(scopeKey(scope), own)),
    asks: [
      requestHasStructuredImportScopeSelection(url),
      requestHasExplicitLanguageScopeSelection(url),
      requestHasSourceOptionIntent(url),
    ],
    evidence: catalogEntityEvidenceHref(location, {
      kind: "provider-profile",
      id: "a b/\u00e9",
      providerKey: "tcgdex",
    }),
  };
}

it("keeps what each address of the workbench selects for the native host", async () => {
  await expect(`${JSON.stringify(rows, null, 2)}\n`).toMatchFileSnapshot(cases("rows.json"));
  const lines = locations.map((location) => `${JSON.stringify(written(location))}\n`).join("");
  await expect(lines).toMatchFileSnapshot(cases("context.ndjson"));
});

const option = (scope: string, parentRequired = false) => ({
  queryKind: scope,
  queryKeySynonyms: [],
  displayName: scope,
  scope,
  parentScope: parentRequired ? "language" : null,
  parentRequired,
  parentValueKind: null,
  parentDiagnosticText: null,
});
const tcgplayerKinds = tcgplayerSourceOptionKinds().map((kind) => ({
  ...kind,
  queryKeySynonyms: [...kind.queryKeySynonyms],
}));
const inForce = { active: true, lifecycle: "active" } as const;
const tcgdex = profileReview(inForce);
const magic = profileReview({
  ...inForce,
  providerKey: "tcgplayer",
  profileVersion: "magic.2",
  ingestionUnitKey: "tcgplayer:mtg:single-card:import",
  sourceOptionKinds: tcgplayerKinds,
});
const pokemon = profileReview({
  ...inForce,
  providerKey: "tcgplayer",
  profileVersion: "pokemon.1",
  sourceOptionKinds: tcgplayerKinds,
  languageOptions: ["en", "ja"],
});
const products = profileReview({
  ...inForce,
  providerKey: "scrydex",
  profileVersion: "sealed.1",
  ingestionUnitKey: "scrydex:one-piece:sealed:import",
  supportedScopes: ["product", "one-piece/sealed"],
  mappingOutputKind: "one-piece-sealed-product",
  sourceOptionKinds: [option("expansion"), option("product")],
  languageOptions: [" ja "],
});
const older = profileReview({ profileVersion: "2026.05.01", sourceOptionKinds: [] });
const overview = (...unitKeys: readonly (readonly [string, string])[]) =>
  ({
    readiness: { units: unitKeys.map(([providerKey, unitKey]) => ({ providerKey, unitKey })) },
  }) as unknown as CatalogPrimaryWorkbenchInput["controlPlaneOverview"];
type Stored = Readonly<{
  scopes: readonly SourceObservationIntegrationScope[];
  profiles: readonly ReturnType<typeof profileReview>[];
  overview: CatalogPrimaryWorkbenchInput["controlPlaneOverview"];
}>;
const stored: Readonly<Record<string, Stored>> = {
  empty: { scopes: [], profiles: [], overview: null },
  all: { scopes: rows, profiles: [older, tcgdex, magic, pokemon, products], overview: null },
  drafts: {
    scopes: [],
    profiles: [older, profileReview({ providerKey: "scryfall", ingestionUnitKey: " ", profileVersion: "d.1" })],
    overview: overview(["scryfall", "scryfall:magic:card:import"], ["tcgdex", "a"], ["tcgdex", "b"]),
  },
  odd: {
    scopes: [row("", "", ["", ""], ["", ""], ["", ""]), ...rows],
    profiles: [
      profileReview({ ...inForce, ingestionUnitKey: "", supportedScopes: ["Trading Cards!/--", "x"] }),
      profileReview({ ...inForce, providerKey: "Odd Provider", ingestionUnitKey: "", supportedScopes: [] }),
    ],
    overview: overview(),
  },
};
const units = [
  "tcgdex:pokemon:card:import",
  "tcgdex:pokemon:card",
  "tcgdex:pokemon:card:",
  "tcgdex:Pokemon:card:import",
  "tcgplayer:mtg:single-card:import",
  "tcgplayer:pokemon:single-card:source-observation-import",
  "scrydex:one-piece:sealed:import",
];
const selections = [
  ...locations.filter((location) => !location.includes("returnPath") && !location.includes("evidenceRef")),
  ...units.flatMap((unit) => [
    `${daily}?unitKey=${encodeURIComponent(unit)}`,
    `${daily}?providerKey=${unit.split(":")[0]}&unitKey=${encodeURIComponent(unit)}&profileVersion=2026.05.01`,
    `${daily}?providerKey=${unit.split(":")[0]}&unitKey=${encodeURIComponent(unit)}&importScope=en:1:7:604&sourceOptionAction=refresh`,
    `${daily}?providerKey=${unit.split(":")[0]}&unitKey=${encodeURIComponent(unit)}&productId=p1&sourceOptionAction=refresh`,
    `${daily}?providerKey=${unit.split(":")[0]}&unitKey=${encodeURIComponent(unit)}&seriesId=7&setName=Base%20Set&language=en&sourceOptionAction=refresh&filter.importScope=x&filter.providerKey=y`,
    `${daily}?providerKey=${unit.split(":")[0]}&unitKey=${encodeURIComponent(unit)}&expansionId=OP01&productLineName=Pokemon&sourceOptionAction=refresh&profileVersion=gone`,
  ]),
  `${daily}?providerKey=tcgplayer`,
  `${daily}?providerKey=tcgplayer&profileVersion=magic.2`,
  `${daily}?providerKey=tcgplayer&importScope=en:3:604&sourceOptionAction=refresh`,
  `${daily}?providerKey=scryfall`,
  `${daily}?providerKey=Odd%20Provider`,
  `${daily}?providerKey=nobody&importScope=en:x&sourceOptionAction=refresh`,
  `${daily}?providerKey=scrydex&setId=op-01`,
  `${daily}?providerKey=scrydex&setId=OP01&importScope=ja:nothing`,
  `${daily}?providerKey=tcgdex&setName=SWORD%20and%20shield`,
  `${daily}?providerKey=tcgdex&setName=${encodeURIComponent("\uff33word&Shi\u0301eld")}`,
  `${daily}?providerKey=tcgdex&setName=${encodeURIComponent("\uff33word  Shield!")}`,
  `${daily}?scopeRecordId=s1&productLineName=mtg`,
  `${daily}?scopeRecordId=s1&productLineName=Pokemon`,
  `${daily}?scopeRecordId=s1&productLineName=One-Piece`,
  `${daily}?scopeRecordId=s1&productLineName=lorcana`,
  `${daily}?scopeRecordId=s1&productLineName=Digimon`,
];

function selectedOf(location: string, { scopes, profiles, overview: controlPlaneOverview }: Stored) {
  const input = {
    requestUrl: new URL(location, "https://admin.example"),
    scopes: { items: [...scopes], total: scopes.length, count: scopes.length },
    profileReviews: { items: [...profiles], total: profiles.length, count: profiles.length },
    controlPlaneOverview,
    canManageCatalog: true,
  };
  let selection;
  try {
    selection = resolveCatalogPrimaryWorkbenchRouteSelection(input);
  } catch (error) {
    // An unusable provider key; anything else is a mistake here.
    if (!(error instanceof Error) || !error.message.startsWith("Invalid Catalog integration unit segment")) throw error;
    return null;
  }
  const { routeContext, importScope, explicitStructuredScope } = selection;
  return {
    context: routeContext,
    isStructured: explicitStructuredScope,
    active: selection.activeProfile?.profileVersion ?? null,
    profile: selection.selectedProfile?.profileVersion ?? null,
    askedVersion: selection.requestedProfileVersion,
    named: findNamedProfile(profiles, routeContext)?.profileVersion ?? null,
    rows: selectedProviderScopeRows({
      explicitStructuredScope,
      importScope,
      providerScopeRows: scopes,
      routeScope: selection.routeScope,
      selectedScope: routeContext.scope!,
    }).map(scopeKey),
  };
}

it("keeps what each request selects of the stored profiles and scopes for the native host", async () => {
  await expect(`${JSON.stringify(stored, null, 2)}\n`).toMatchFileSnapshot(cases("stored.json"));
  const lines = Object.entries(stored).flatMap(([name, known]) =>
    selections.map(
      (location) => `${JSON.stringify({ stored: name, location, selected: selectedOf(location, known) })}\n`,
    ),
  );
  await expect(lines.join("")).toMatchFileSnapshot(cases("selection.ndjson"));
});

const plain = overviewOf();
const plainUnit = plain.readiness.units[0]!;
const plainProvider = plain.providerReadiness.providers[0]!;
const job = integrationJobSummary;
const at = (minute: number) => `2027-01-05T10:${String(minute).padStart(2, "0")}:00.000Z`;
const outcome = (overrides: object) =>
  ({
    requested: 24,
    imported: 2,
    observed: 20,
    reapplied: 1,
    skipped: 1,
    failed: 2,
    ...overrides,
  }) as unknown as NonNullable<ReturnType<typeof job>["result"]>;
const diagnostic = (code: string, severity: string, overrides: object = {}) =>
  ({
    code,
    severity,
    source: "provider-adapter",
    message: null,
    retryAfterSeconds: null,
    ...overrides,
  }) as unknown as (typeof plainUnit)["diagnostics"][number];
const jobsOf = (...jobs: readonly ReturnType<typeof job>[]) =>
  ({
    ...plain,
    unitActivity: { ...plain.unitActivity, units: [{ unitKey: plainUnit.unitKey, recentJobs: jobs }] },
  }) as typeof plain;
const stop = (overrides: object) =>
  ({
    controlKey: "c",
    status: "blocked",
    defaultState: "disabled",
    providerKeys: [],
    unitKeys: [],
    ...overrides,
  }) as unknown as (typeof plain)["readiness"]["rolloutControls"]["controls"][number];
const stopped = (...controls: readonly ReturnType<typeof stop>[]) =>
  ({
    ...plain,
    readiness: { ...plain.readiness, rolloutControls: { ...plain.readiness.rolloutControls, controls } },
  }) as typeof plain;
type Page = Stored & Readonly<{ canManage?: boolean; overviewFailed?: boolean }>;
const page = (own: Partial<Page>): Page => ({
  scopes: [sourceObservationScope(), ...rows],
  profiles: [older, tcgdex, magic, pokemon],
  overview: plain,
  canManage: true,
  overviewFailed: false,
  ...own,
});
const pages: Readonly<Record<string, Page>> = {
  plain: page({}),
  viewer: page({ canManage: false }),
  failed: page({ overview: null, overviewFailed: true }),
  none: page({ overview: null, profiles: [] }),
  jobs: page({
    overview: jobsOf(
      job({
        jobId: "older",
        startedAt: null,
        createdAt: at(1),
        operatorStatus: "queued",
        phase: "enqueued",
        completed: 0,
      }),
      job({ jobId: "failed", startedAt: at(9), operatorStatus: "failed", phase: "failed", completed: 24 }),
      job({
        jobId: "refused",
        startedAt: at(8),
        operatorStatus: "failed",
        phase: "failed",
        importScope: "en:3",
        result: outcome({
          redactedFailureReasons: ["extension-unavailable", "other", "extension-unavailable"],
          extensionDiagnostics: ["a line", "another"],
          usage: { credits: 3 },
        }),
      }),
      job({ jobId: "partial", startedAt: at(7), operatorStatus: "partial", phase: "completed", result: outcome({}) }),
      job({ jobId: "stale", operatorStatus: "stale", importScope: "EN:BASE:BASE1", profileVersion: null }),
      job({ jobId: "retried", operatorStatus: "retried", phase: "fetching", importScope: null, completed: 25 }),
      job({
        jobId: "cancelled",
        action: "reapply",
        operatorStatus: "cancelled",
        phase: "completed",
        total: 0,
        reapplyProfileMode: "current-active-profile",
        result: outcome({ redactedFailureReasons: [] }),
      }),
      job({
        jobId: "original",
        action: "reapply",
        operatorStatus: "completed",
        phase: "completed",
        completed: 1,
        total: 8,
        unitKey: null,
        reapplyProfileMode: "original-source-profile",
        result: outcome({}),
      }),
      job({
        jobId: "unsaid",
        action: "reapply",
        phase: "completed",
        importScope: "en:Sword & Shield",
        result: outcome({}),
      }),
      job({ jobId: "failed" }),
      job({ jobId: "magic", unitKey: "tcgdex:mtg:card:import", importScope: "ja:sv" }),
      job({ jobId: "elsewhere", providerKey: "tcgplayer", importScope: "en:3:Base Set" }),
    ),
  }),
  snapshot: page({
    overview: {
      ...jobsOf(job({ jobId: "gone" }), job({ jobId: "done", operatorStatus: "completed", phase: "completed" })),
      activeJobs: {
        completeness: "incomplete",
        items: [
          job({ jobId: "a", startedAt: at(1) }),
          job({ jobId: "b", unitKey: null, startedAt: at(2) }),
          job({ jobId: "done", startedAt: at(3) }),
        ],
      },
    } as unknown as typeof plain,
  }),
  many: page({
    overview: jobsOf(
      ...Array.from({ length: 13 }, (_, index) => job({ jobId: `j${index}`, startedAt: at(index % 5) })),
    ),
  }),
  unreachable: page({
    overview: {
      ...plain,
      readiness: {
        ...plain.readiness,
        units: [
          {
            ...plainUnit,
            credentialReadiness: "blocked",
            credentialReadinessState: "expired",
            transportReadiness: "blocked",
            fixtureValidationStatus: "blocked",
            diagnostics: [
              diagnostic("quota-spent", "error"),
              diagnostic("x", "info"),
              diagnostic("x", "warning", { source: "profile" }),
              diagnostic("x", "warning", { retryAfterSeconds: 0 }),
              diagnostic("page", "warning", { message: "Cursor lost" }),
            ],
          },
          {
            ...plainUnit,
            providerKey: "tcgplayer",
            credentialReadiness: "blocked",
            credentialReadinessState: "revoked",
          },
          { ...plainUnit, providerKey: "scrydex", credentialReadiness: "blocked", credentialReadinessState: "missing" },
        ],
      },
      providerReadiness: {
        ...plain.providerReadiness,
        providers: [
          {
            ...plainProvider,
            readiness: "degraded",
            rateLimitStatus: { status: "degraded", diagnosticCodes: ["rate", "quota"], message: "Slow" },
            payloadAcquisition: { status: "blocked", diagnosticCodes: ["partial", "timeout", "stale"], message: null },
            diagnostics: [diagnostic("odd", "error"), diagnostic("throttle", "info")],
          },
        ],
      },
    } as unknown as typeof plain,
  }),
  stopped: page({
    overview: stopped(
      stop({ controlKey: "open", status: "ready" }),
      stop({ controlKey: "unit", unitKeys: ["tcgdex:pokemon:card:import"], defaultState: "quarantined" }),
      stop({ controlKey: "magic", providerKeys: ["tcgplayer"], unitKeys: ["tcgplayer:mtg:single-card:import"] }),
    ),
  }),
  provider: page({
    overview: stopped(stop({ providerKeys: ["tcgplayer"] }), stop({ unitKeys: ["*"], providerKeys: ["x"] })),
  }),
};
const pageLocations = [
  daily,
  `${daily}?providerKey=tcgdex`,
  `${daily}?providerKey=tcgdex&unitKey=tcgdex%3Apokemon%3Acard%3Aimport&importScope=en:3:base:base1&filter.status=changed`,
  `${daily}?providerKey=tcgdex&unitKey=tcgdex%3Apokemon%3Acard%3Aimport&selectedObservationIds=a,b&reviewOffset=5`,
  `${daily}?providerKey=tcgplayer`,
  `${daily}?providerKey=tcgplayer&unitKey=tcgplayer%3Amtg%3Asingle-card%3Aimport&importScope=en:1`,
  `${daily}?scopeRecordId=s1&productLineName=Pokemon&providerKey=tcgdex`,
  `${daily}?scopeRecordId=s1&productLineName=mtg&providerKey=tcgdex&importScope=ja:SV`,
  `${daily}/governance?providerKey=scrydex`,
  `${health}?providerKey=tcgdex&setId=swsh1&languageCode=en`,
];

it("keeps what each page is made from for the native host", async () => {
  await expect(`${JSON.stringify(pages, null, 2)}\n`).toMatchFileSnapshot(cases("pages.json"));
  const lines = Object.entries(pages).flatMap(([name, known]) =>
    pageLocations.map((location) => {
      const { core, derived } = buildCatalogPrimaryWorkbenchCore({
        requestUrl: new URL(location, "https://admin.example"),
        scopes: { items: [...known.scopes], total: known.scopes.length, count: known.scopes.length },
        profileReviews: { items: [...known.profiles], total: known.profiles.length, count: known.profiles.length },
        controlPlaneOverview: known.overview,
        readModelFailures: known.overviewFailed ? ["control-plane-overview"] : [],
        canManageCatalog: known.canManage === true,
      });
      const { importJobs } = core;
      return `${JSON.stringify({ page: name, location, importJobs, blockers: derived.readinessBlockers })}\n`;
    }),
  );
  await expect(lines.join("")).toMatchFileSnapshot(cases("core.ndjson"));
});

const record: CatalogScopeDetailWorkbenchScope = {
  scopeRecordId: "scope_set",
  scopeKind: "expansion",
  name: "Paldean Fates",
  productDomain: "pokemon",
  productLineScopeRecordId: "scope_line",
  seriesScopeRecordId: "scope_series",
  languageEditions: ["en", "ja"],
};
const records: readonly CatalogScopeDetailWorkbenchScope[] = [
  record,
  { ...record, scopeKind: "set", name: " Paldean Fates ", languageEditions: [] },
  { ...record, productLineScopeRecordId: null, seriesScopeRecordId: " ", languageEditions: [" ", "ja"] },
  { ...record, scopeRecordId: "scope_series", scopeKind: "series", name: "Scarlet & Violet" },
  { ...record, scopeRecordId: "scope_series", scopeKind: "series", name: "", productLineScopeRecordId: null },
  { ...record, scopeRecordId: "scope_line", scopeKind: "product-line", name: "Pokémon", languageEditions: ["ja"] },
  { ...record, scopeRecordId: "scope_line", scopeKind: "product-line", name: " " },
  { ...record, scopeKind: "language-edition" },
  { ...record, name: "\nLegacy \r\n\n of  Destruction\u00a0\r ", languageEditions: ["e\nn"] },
];
const recordPage = "/catalog/scopes/scope_set";
const recordLocations = [
  recordPage,
  `${recordPage}/`,
  `${recordPage}/cards`,
  "/catalog/scopes",
  "/catalog/scopes/",
  "/catalog/scopes/%20",
  "/catalog/scopes/%E0%A4%A",
  "/catalog/scopes/scope%201?languageCode=&languageCode=fr",
  `${recordPage}?languageCode=ja&jobId=sync_1&expansionId=other&providerKey=tcgdex`,
  `${recordPage}?setId=base1&setName=Base%20Set&filter.expansionId=base1&filter.setId=b&filter.seriesId=s&filter.status=eligible&filter.filter.setId=x&a=%27~*%20b`,
  `${recordPage}?productLineName=x&scopeRecordId=y&productLineName=z&scopeRecordId=w&languageCode=%20#part`,
  ...["", "&providerKey=tcgdex", "&providerKey=tcgplayer", "&providerKey=scryfall", "&providerKey=scrydex"].flatMap(
    (provider) =>
      [
        "",
        "en",
        "en:scope_set",
        "en:scope_series",
        "en:scope_line",
        "en:other",
        "en:scope_series:scope_set",
        "en:scope_series:other",
        "en:other:scope_set",
        "en:scope_line:scope_series:other",
        "en:scope_line:other:scope_set",
        "en:scope_line:scope_series:",
      ].map((importScope) => `${recordPage}?importScope=${importScope}${provider}&filter.importScope=x`),
  ),
];

it("keeps the address of each Scope Record's page for the native host", async () => {
  const lines = records.map((record) => {
    const addresses = recordLocations.map((location) => {
      const url = new URL(location, "https://admin.example");
      const address = catalogScopeDetailDailyLocation(url, record);
      address.pathname = url.pathname;
      return [
        location,
        { names: catalogScopeRecordIdFromPath(url.pathname), address: address.href.slice(address.origin.length) },
      ];
    });
    return `${JSON.stringify({ record, addresses: Object.fromEntries(addresses) })}\n`;
  });
  await expect(lines.join("")).toMatchFileSnapshot(cases("records.ndjson"));
});
