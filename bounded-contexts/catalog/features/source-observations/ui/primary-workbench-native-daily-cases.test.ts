import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  CatalogIntegrationControlPlaneOverview,
  CatalogMergeCandidateListItem,
  CatalogSyncProviderParticipationPreview,
  SourceObservationListItem,
  SourceObservationPromotionPreview,
} from "./contracts";
import {
  nativeWorkbenchFile,
  once,
  readNativeWorkbenchCase,
  type NativeDailySources,
  type NativeWorkbenchSources,
} from "./primary-workbench-native-cases-test-support";
import {
  catalogMergeCandidateListItem as candidate,
  controlPlaneOverview,
  integrationJobSummary,
  profileReview,
  sourceObservationListItem as observation,
  sourceObservationScope,
  syntheticPromotionReceipt,
  tcgplayerSourceOptionKinds,
} from "./primary-workbench-test-fixtures";

// The native host tells the daily page with what this writes, and its tests hold it to these cases.
const now = "2027-01-06T07:08:09.010Z";

beforeEach(() => void vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

type Overview = CatalogIntegrationControlPlaneOverview;
type Review = ReturnType<typeof profileReview>;

const loosely = <T>(value: unknown) => value as T;
const plain = controlPlaneOverview();
const unit = plain.readiness.units[0]!;
const provider = plain.providerReadiness.providers[0]!;
const quiet = loosely<Overview>({ ...plain, unitActivity: { ...plain.unitActivity, units: [] } });
const active = profileReview({ active: true, lifecycle: "active" });
const source = (daily: Partial<NativeDailySources>, own: Partial<NativeWorkbenchSources> = {}) => ({
  scopes: [sourceObservationScope()],
  profiles: [active],
  overview: quiet,
  canManage: true,
  model: null,
  impacts: {},
  ...own,
  daily,
});

// Observations.
const { normalized } = observation();
const normal = (own: object) => loosely<SourceObservationListItem["normalized"]>({ ...normalized, ...own });
const listed = (items: readonly SourceObservationListItem[], total = items.length) => ({ items, total });
const reference = (externalKey: string) => ({ providerKey: "tcgplayer", externalKey, selectedOptions: [] });
const observations = [
  observation({ observation_id: "plain", status: "observed" }),
  observation({ observation_id: "changed", status_reason: "Price moved" }),
  observation({ observation_id: "promoted", status: "promoted", promoted_catalog_item_id: "item_1" }),
  observation({
    observation_id: "traceless",
    status: "promoted",
    source_profile_key: " ",
    promotion_plan_fingerprint: "sha256:plan",
  }),
  observation({ observation_id: "rejected", status: "rejected" }),
  observation({ observation_id: "linked", promoted_catalog_item_id: "item_2" }),
  observation({
    observation_id: "bare",
    status: "observed",
    source_updated_at: null,
    normalized: loosely({ kind: "ygojson-set", name: "Set", setName: "Legend" }),
  }),
  observation({
    observation_id: "product a/b",
    status: "observed",
    provider_key: "tcgplayer",
    normalized: normal({
      kind: "provider-product",
      name: "Box",
      expansionName: null,
      setName: " ",
      cardNumber: 4,
      providerProductId: "77",
      productLineName: "Pokemon",
      productCategoryName: "Box",
      imageUrls: [],
      skuReferences: [{}, {}],
      mergeIdentity: { ...normalized.mergeIdentity, productForm: "sealed", barcode: "123", setName: "" },
      externalCatalogItemReferences: [reference("1"), reference("1"), reference("2")],
      externalProductReferences: [reference("3"), reference("4")],
    }),
  }),
  observation({
    observation_id: "many",
    status: "observed",
    normalized: normal({
      productLineName: "Line",
      productCategoryName: "Category",
      providerProductId: "9",
      mergeIdentity: null,
      externalCatalogItemReferences: undefined,
    }),
  }),
];

// Merge candidates.
const known = candidate();
const member = known.membership_json[0]!;
const mapping = known.proposed_external_product_references_json[0]!;
const proof = known.field_provenance_json[0]!;
const conflict = (own: object = {}) => ({
  code: "price",
  message: "Two prices",
  severity: "blocking",
  fieldPath: "price",
  existingValue: { b: 1, a: [null, 2.5] },
  proposedValue: "4",
  observationIds: ["obs_001"],
  ...own,
});
const named = (candidate_id: string, own: object = {}) =>
  candidate(loosely<Partial<CatalogMergeCandidateListItem>>({ candidate_id, ...own }));
const candidates = [
  named("ready"),
  named("conflicts", {
    status: "has-conflicts",
    status_reason: "Prices differ",
    conflicts_json: [
      conflict(),
      conflict({ severity: "warning", message: "Odd" }),
      conflict({ existingValue: undefined, proposedValue: true, fieldPath: null }),
    ],
    warnings_json: [{ code: "w", message: "Look", observationIds: ["obs_002"] }],
  }),
  ...["stale", "deferred", "promoted", "rejected"].map((status) => named(status, { status })),
  named("memberless", { membership_json: [], observation_count: 0 }),
  named("three", { membership_json: [...known.membership_json, { ...member, observationId: "obs_003" }] }),
  named("alone", { membership_json: [member] }),
  named("sameTwice", { membership_json: [member, { ...member, externalKey: "Base1-5" }] }),
  named("sameKey", {
    membership_json: [member, { ...member, observationId: "obs_002", externalKey: " BASE1-4 " }],
    proposed_external_product_references_json: [],
  }),
  named("unmapped", { proposed_external_product_references_json: [] }),
  named("referenceless", {
    proposed_external_catalog_item_references_json: [],
    proposed_external_product_references_json: [mapping],
  }),
  named("full", {
    matched_catalog_item_id: "item_1",
    matched_product_ids_json: ["p1", "p2"],
    promotion_intent: "link-existing-catalog-item",
    observation_count: 12,
    field_provenance_json: Array.from({ length: 14 }, (_, index) => ({
      ...proof,
      fieldPath: `f${index}`,
      observationId: `obs_${index % 8}`,
      providerKey: index % 5 === 0 ? "tcgplayer" : "tcgdex",
      sourceProfileVersion: `v${index}`,
      value: [index, null, false, { a: "\u00e9\u2028" }, [1.5, "x"], "text", 1e21][index % 7],
      evidence: index % 2 === 0 ? { path: "a" } : "seen",
    })),
    proposed_external_catalog_item_references_json: Array.from({ length: 3 }, (_, index) => ({
      providerKey: "scryfall",
      externalKey: `s${index}`,
    })),
    proposed_external_product_references_json: [
      mapping,
      {
        ...mapping,
        externalKey: "sku:9",
        selectedOptions: [
          { dimensionId: "condition", optionId: "mint" },
          { dimensionId: "finish", optionId: "foil" },
        ],
      },
      { ...mapping, externalKey: "sku:none", selectedOptions: [] },
    ],
    proposed_catalog_item_facts_json: {
      zeta: "z",
      Alpha: "a",
      "\u00e9": "e",
      number: 4,
      none: null,
      flag: true,
      list: ["a", 1],
      empty: "",
      ...Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`more${index}`, index / 4])),
    },
  }),
  named("factless", { proposed_catalog_item_facts_json: ["a"] }),
  ...[
    { languageCode: " EN " },
    { languageCode: "ja" },
    { setName: "Jungle" },
    { setName: "" },
    { setName: "B\u00e4se-set" },
    { productLineName: "Magic: The Gathering", collectorNumber: "", variantKey: "" },
    { productLineName: "Pok\u00e9mon TCG" },
    { productLineName: "MTG" },
  ].map((own, index) => named(`identity${index}`, { identity_json: { ...known.identity_json, ...own } })),
];

// What a promotion would do.
const { preview } = syntheticPromotionReceipt();
const covering = (own: object = {}, validation: object = {}) =>
  loosely<SourceObservationPromotionPreview>({
    ...preview,
    ...own,
    validation: { ...preview.validation, ...validation },
  });
const diagnostic = (observationId: string, own: object = {}) => ({
  observationId,
  code: "field-missing",
  path: "name",
  diagnosticText: `No name of ${observationId}`,
  blocking: true,
  ...own,
});
const unresolved = {
  code: "display-identity-unresolvable",
  displayIdentity: {
    missingTokens: ["name"],
    templateKey: "card",
    templateTargetKind: "category",
    templateTargetId: "c1",
    templateReason: "missing-token",
  },
};
const outcome = loosely<NonNullable<NativeDailySources["outcome"]>>({
  outcomeId: "out_1",
  jobId: "job_9",
  terminalState: "partial",
  requested: 5,
  promoted: 2,
  skipped: 1,
  failed: 2,
  recordedAt: "2027-01-05T10:00:00.000Z",
  outcomes: [
    { observationId: "a", status: "promoted", catalogItemId: "item_1", referenceRecordId: null, reason: null },
    { observationId: "b", status: "promoted", catalogItemId: "item_1", referenceRecordId: "ref_1", reason: null },
    { observationId: "c", status: "skipped", catalogItemId: null, referenceRecordId: null, reason: "Not told" },
    { observationId: "d", status: "failed", catalogItemId: null, referenceRecordId: null, reason: "Timed out" },
    { observationId: "e", status: "failed", catalogItemId: null, referenceRecordId: null, reason: "token=abc123" },
  ],
});

// What a sync of a scope would ask each provider.
const planned = (unitKey: string, own: object = {}) => ({
  providerKey: unitKey.split(":")[0],
  unitKey,
  profileKey: "p",
  profileVersion: "1",
  displayName: unitKey,
  role: "primary-source-observation",
  requirement: "optional",
  selected: true,
  eligibility: "eligible",
  childExecutionScope: { provider: "tcgdex", language: "en", setId: "", setName: null },
  estimate: { estimateState: "estimated", estimatedRequestCount: 3, estimateReason: null, credits: 1 },
  blockers: [],
  ...own,
});
const sync = (units: readonly object[], own: object = {}) =>
  loosely<CatalogSyncProviderParticipationPreview>({
    previewVersion: "catalog-sync-provider-participation-preview-v1",
    status: "ready",
    startAllowed: true,
    explanation: "Eligible provider units are ready.",
    blockers: [],
    estimate: {
      totalEstimatedRequestCount: 9,
      estimateState: "estimated",
      estimateReason: null,
      creditConsumingProviders: [
        { providerKey: "scrydex", displayName: "Scrydex", unitKeys: ["scrydex:pokemon:card:import", "x"] },
        { providerKey: "none", displayName: "None", unitKeys: ["y"] },
      ],
    },
    units,
    ...own,
  });
const scrydex = planned("scrydex:pokemon:card:import", { role: "supplementary-source-observation" });
const units = [
  planned("tcgdex:pokemon:card:import"),
  scrydex,
  planned("ygojson", { role: "reference-data", childExecutionScope: null, selected: false }),
];
const wrong = {
  code: "scope-unmapped",
  severity: "error",
  message: "No mapping",
  providerKey: "tcgplayer",
  unitKey: null,
};
const stop = (own: object) => ({
  controlId: "c",
  controlKey: "c",
  status: "blocked",
  severity: "error",
  defaultState: "disabled",
  metricKey: "catalog.stop",
  message: "Stopped",
  providerKeys: ["tcgdex"],
  unitKeys: [unit.unitKey],
  capabilities: [],
  ...own,
});
const stopped = (...controls: readonly object[]) =>
  loosely<Overview>({
    ...quiet,
    readiness: { ...quiet.readiness, rolloutControls: { ...quiet.readiness.rolloutControls, controls } },
  });

// Several providers of several games.
const ofProvider = (providerKey: string, unitKey: string, own: object = {}): Review =>
  profileReview(
    loosely({
      providerKey,
      profileKey: `${providerKey}-${unitKey}`,
      ingestionUnitKey: unitKey,
      displayName: `${providerKey} cards`,
      active: true,
      lifecycle: "active",
      ...own,
    }),
  );
const kinds = tcgplayerSourceOptionKinds();
const kindOf = (scope: string) => ({ ...kinds[0]!, scope });
const providers: readonly Review[] = [
  active,
  ofProvider("tcgplayer", "tcgplayer:pokemon:card:import", { sourceOptionKinds: kinds }),
  ofProvider("tcgplayer", "tcgplayer:mtg:card:import", { sourceOptionKinds: kinds, displayName: "" }),
  ofProvider("scryfall", "scryfall:mtg:card:import", { sourceOptionKinds: [kindOf("expansion")] }),
  ofProvider("scrydex", "scrydex:pokemon:card:import", { sourceOptionKinds: [kindOf("set-name")] }),
  ofProvider("ygojson", "ygojson:yugioh:set:import", { sourceOptionKinds: [] }),
  ofProvider("other", "odd", { supportedScopes: ["one-piece/card"], sourceOptionKinds: [kindOf("series")] }),
  ofProvider("empty", "", { supportedScopes: [], sourceOptionKinds: [] }),
  ofProvider("mtgjson", "mtgjson:mtg:set:import", { active: false }),
];
const readied = (providerKey: string, unitKey: string, own: object = {}) => ({
  ...unit,
  providerKey,
  unitKey,
  displayName: `${providerKey} unit`,
  productDomain: unitKey.split(":")[1] ?? "",
  productForm: unitKey.split(":")[2] ?? "",
  ...own,
});
const busy = loosely<Overview>({
  ...plain,
  readiness: {
    ...plain.readiness,
    units: [
      unit,
      readied("tcgplayer", "tcgplayer:pokemon:card:import", { transportReadiness: "blocked" }),
      readied("tcgplayer", "tcgplayer:lorcana:card:import", { displayName: "" }),
      readied("scryfall", "scryfall:mtg:card:import", {
        credentialReadiness: "blocked",
        credentialReadinessState: "expired",
        fixtureValidationStatus: "blocked",
      }),
      readied("mtgjson", "mtgjson:mtg:set:import", { ingestionPurpose: "source-observation-proof" }),
      readied("newcomer", "newcomer:pokemon:card:import"),
    ],
  },
  unitActivity: {
    ...plain.unitActivity,
    units: [
      {
        unitKey: unit.unitKey,
        recentJobs: [
          integrationJobSummary(),
          integrationJobSummary({ jobId: "job_002", operatorStatus: "failed", phase: "failed" }),
          integrationJobSummary({ jobId: "job_003", importScope: "ja:3:base:base1" }),
        ],
      },
    ],
  },
  providerReadiness: {
    ...plain.providerReadiness,
    providers: [
      provider,
      {
        ...provider,
        providerKey: "scrydex",
        unitKeys: ["scrydex:pokemon:card:import"],
        rateLimitStatus: { status: "degraded", diagnosticCodes: ["quota"], message: null },
      },
    ],
  },
});
const scopes = [
  sourceObservationScope(),
  sourceObservationScope({ changed_observations: 0, expansion_id: "base2", expansion_name: "Jungle" }),
  sourceObservationScope({
    provider_key: "tcgplayer",
    expansion_id: "604",
    expansion_name: "Base Set",
    series_id: "",
    series_name: "",
    observed_observations: 0,
    changed_observations: 0,
  }),
  sourceObservationScope({
    provider_key: "tcgplayer",
    product_line_id: "1",
    product_line_name: "Magic",
    series_id: "",
    series_name: "",
    expansion_id: "lea",
    expansion_name: "Alpha",
  }),
  sourceObservationScope({
    provider_key: "scryfall",
    product_line_id: "mtg",
    product_line_name: "",
    series_id: "core",
    series_name: "Core",
    expansion_id: "lea",
    expansion_name: "Limited Edition Alpha",
    observed_observations: 0,
    changed_observations: 0,
    promoted_observations: 0,
  }),
  sourceObservationScope({
    provider_key: "scrydex",
    language_code: "ja",
    expansion_id: "sv1",
    expansion_name: "\u30b9\u30ab\u30fc\u30ec\u30c3\u30c8ex",
    observed_observations: 4,
    changed_observations: 0,
    promoted_observations: 0,
  }),
  sourceObservationScope({ provider_key: "stranger", product_line_id: "", product_line_name: "", expansion_id: "s" }),
];

const own: Readonly<Record<string, NativeWorkbenchSources>> = {
  reviewed: source({
    observations: listed(observations.slice(0, 2), 60),
    candidates: [candidates[0]!],
  }),
  observations: source({ observations: listed(observations) }),
  viewed: source(
    { observations: listed(observations), candidates, promotion: covering() },
    { canManage: false, overview: plain },
  ),
  // Nothing was counted of the scope, and a page lists its observations.
  uncounted: source({ observations: listed(observations.slice(0, 3), 40) }, { scopes: [] }),
  uncountedDone: source({ observations: listed([observations[2]!]) }, { scopes: [] }),
  candidates: source({ candidates }),
  unread: source({ observations: null, candidates: null }),
  nothing: source({ observations: null, candidates: null }, { scopes: null, profiles: null, overview: null }),
  previewed: source({ observations: listed([observation()]), promotion: covering() }),
  part: source({ observations: listed([observation()]), promotion: covering({}, { coverage: "partial" }) }),
  continued: source({ promotion: covering({}, { continuation: "obs_1" }) }),
  asDraft: source({ promotion: covering({}, { promoteAsDraft: true }) }),
  twice: source({
    promotion: covering({ eligible: 1 }, { coveredObservationIds: ["obs_001", "obs_001"] }),
  }),
  tooMany: source({ promotion: covering({}, { pageLimit: 0 }) }),
  noneEligible: source({ promotion: covering({ eligible: 0 }, { coveredObservationIds: [] }) }),
  unmatched: source({ promotion: covering({ matched: 2 }) }),
  unsigned: source({ promotion: covering({ fingerprint: "" }) }),
  diagnosed: source({
    observations: listed([observation()]),
    promotion: covering(
      {},
      {
        diagnostics: [
          diagnostic("obs_b"),
          diagnostic("obs_a"),
          diagnostic("obs_b", { code: "other" }),
          diagnostic("obs_c", { blocking: false }),
          diagnostic("obs_001", unresolved),
          diagnostic("obs_002", { ...unresolved, blocking: false }),
          diagnostic("obs_003", { code: unresolved.code }),
        ],
      },
    ),
  }),
  harmless: source({
    promotion: covering({}, { diagnostics: [diagnostic("obs_002", { ...unresolved, blocking: false })] }),
  }),
  finished: source({ outcome }),
  // Counts that do not add up keep the page from being told.
  miscounted: source({ outcome: { ...outcome, requested: 9 } }),
  synced: source({ sync: sync(units) }),
  limited: source({ sync: sync(units), limitedUnits: ["scrydex:pokemon:card:import"] }),
  unlimited: source({ sync: sync(units), limitedUnits: null }),
  refused: source({
    sync: sync([planned("tcgdex:pokemon:card:import", { eligibility: "excluded", blockers: [wrong] })], {
      status: "blocked",
      startAllowed: false,
      explanation: "Nothing can start.",
      blockers: [wrong],
    }),
  }),
  degraded: source({ sync: sync(units, { status: "degraded" }) }),
  unestimated: source({
    sync: sync([
      units[0]!,
      planned("tcgplayer:pokemon:card:import", {
        estimate: {
          estimateState: "estimate-unavailable",
          estimatedRequestCount: null,
          estimateReason: "Not known",
        },
      }),
    ]),
  }),
  stopped: source({ sync: sync(units) }, { overview: stopped(stop({}), stop({ controlId: "d" })) }),
  stoppedAll: source(
    { sync: sync(units) },
    { overview: stopped(stop({ providerKeys: ["*"], unitKeys: ["*"], defaultState: "quarantined" })) },
  ),
  stoppedUnplanned: source({}, { overview: stopped(stop({})) }),
  crowd: source({}, { scopes, profiles: providers, overview: busy }),
  crowdViewed: source({}, { scopes, profiles: providers, overview: busy, canManage: false }),
  crowdQuiet: source({}, { scopes, profiles: providers }),
  profileless: source({}, { profiles: [], scopes }),
  scopeless: source({}, { profiles: providers, scopes: [] }),
};

const base = "/catalog/integrations";
const importScope = "importScope=en:3:base:base1";
const whole = `${base}?providerKey=tcgdex&unitKey=${unit.unitKey}&${importScope}&profileVersion=2026.06.04`;
const previewId = `${whole}&promotionPreviewId=p1`;
const everywhere = [base, `${base}?providerKey=tcgdex`, whole];
const asked: readonly (readonly [string, readonly string[]])[] = [
  [
    "reviewed",
    [
      ...everywhere,
      `${whole}&reviewOffset=30&reviewLimit=25`,
      `${whole}&reviewOffset=50`,
      `${whole}&reviewLimit=500`,
      `${whole}&filter.status=changed&filter.search=%20char%20&filter.language=ja`,
      `${whole}&filter.search=%20`,
      `${whole}&selectedObservationIds=plain`,
      `${whole}&selectedObservationIds=plain,gone&jobId=job_7`,
      `${base}?providerKey=nobody&unitKey=nobody:a:b:c`,
      `${base}?importScope=tcgdex:en:3:base:base1`,
      `${base}?languageCode=en&expansionName=Base%20Set`,
      `${base}?productLineName=Pok%C3%A9mon&jobId=job_7`,
      `${base}?jobId=job_7`,
      `${base}?section=import-jobs`,
      `${base}?section=source-observation-review&providerKey=tcgdex`,
      `${base}?section=promotion-result`,
      "/catalog/scopes/scope_1?providerKey=tcgdex&languageCode=en&expansionId=base1",
    ],
  ],
  ["observations", [whole, `${whole}&selectedObservationIds=plain,promoted,linked`, `${whole}&filter.status=ready`]],
  ["viewed", [whole, previewId]],
  ["uncounted", [whole, `${whole}&filter.search=a`, `${whole}&selectedObservationIds=plain`]],
  ["uncountedDone", [whole]],
  [
    "candidates",
    [
      ...everywhere,
      `${base}?languageCode=en`,
      `${base}?languageCode=en&expansionName=Base%20Set`,
      `${base}?productLineName=Pokemon`,
      `${base}?productLineName=magic`,
      `${base}?productLineName=Other`,
    ],
  ],
  ["unread", [...everywhere, previewId]],
  ["nothing", [...everywhere, `${whole}&selectedObservationIds=a`]],
  [
    "previewed",
    [
      previewId,
      `${previewId}&selectedObservationIds=obs_001`,
      `${previewId}&selectedObservationIds=obs_001,obs_001`,
      `${previewId}&selectedObservationIds=obs_002`,
      `${previewId}&promoteAsDraft=true`,
      `${previewId}&filter.status=observed`,
      previewId.replace("2026.06.04", "2026.01.01"),
      `${base}?promotionPreviewId=p1`,
    ],
  ],
  ...["part", "continued", "twice", "tooMany", "noneEligible", "unmatched", "unsigned", "harmless"].map(
    (name) => [name, [previewId, `${previewId}&selectedObservationIds=obs_001`]] as const,
  ),
  ["asDraft", [previewId, `${previewId}&promoteAsDraft=true`]],
  ["diagnosed", [previewId, whole]],
  ["finished", [whole, `${whole}&jobId=job_9`]],
  ["miscounted", [`${whole}&jobId=job_9`]],
  ["synced", [...everywhere, `${whole}&section=readiness`]],
  ...["limited", "unlimited", "refused", "degraded", "unestimated", "stopped", "stoppedAll"].map(
    (name) => [name, [whole, base]] as const,
  ),
  ["stoppedUnplanned", everywhere],
  [
    "crowd",
    [
      ...everywhere,
      `${base}?providerKey=tcgplayer&unitKey=tcgplayer:pokemon:card:import&languageCode=en&productLineId=3&expansionId=604`,
      `${base}?providerKey=tcgplayer&languageCode=en&expansionId=lea`,
      `${base}?providerKey=tcgplayer&productId=77&unitKey=tcgplayer:pokemon:card:import`,
      `${base}?providerKey=scryfall&languageCode=en&expansionId=lea`,
      `${base}?providerKey=scrydex&languageCode=ja&expansionName=%E3%82%B9%E3%82%AB%E3%83%BC%E3%83%AC%E3%83%83%E3%83%88ex`,
      `${base}?languageCode=en&productLineName=Magic%20The%20Gathering`,
      `${base}?expansionName=Base%20Set`,
      `${base}?productLineName=one%20piece`,
      `${base}?productLineId=yugioh`,
      `${base}?seriesName=Core&expansionName=The%20Set`,
      `${base}?providerKey=stranger&expansionId=s`,
      `${base}?providerKey=nobody&expansionId=s`,
      `${base}?providerKey=empty&languageCode=en`,
      `${base}?providerKey=other&seriesId=op01`,
    ],
  ],
  ["crowdViewed", [base, whole]],
  ["crowdQuiet", [base, `${base}?languageCode=ja`]],
  ["profileless", everywhere],
  ["scopeless", [...everywhere, `${base}?languageCode=en&productLineName=Pokemon&expansionName=Base%20Set`]],
];

it("keeps what the daily page is told for the native host", async () => {
  const lines = Object.entries(own).map(([name, of]) => `${JSON.stringify(name)}: ${JSON.stringify(of)}`);
  await expect(`{\n${lines.join(",\n")}\n}\n`).toMatchFileSnapshot(nativeWorkbenchFile("cases/daily-sources.json"));
  const stored = {
    ...(["governance", "health"] as const)
      .map((page) => JSON.parse(readFileSync(nativeWorkbenchFile(`cases/${page}-sources.json`), "utf8")) as object)
      .reduce((all, of) => Object.assign(all, of), {}),
    ...own,
  } as Readonly<Record<string, NativeWorkbenchSources>>;
  const others = Object.keys(stored).filter((name) => !(name in own));
  const told: string[] = [];
  const known = new Map<string, number>();
  for (const [name, locations] of [...asked, ...others.map((name) => [name, [whole]] as const)]) {
    for (const location of locations) {
      const { readModel, ...beside } = await readNativeWorkbenchCase("daily", location, stored[name]!);
      told.push(`${JSON.stringify({ stored: name, location, ...beside, readModel: once(readModel, known) })}\n`);
    }
  }
  await expect(told.join("")).toMatchFileSnapshot(nativeWorkbenchFile("cases/daily.ndjson"));
}, 60_000);
