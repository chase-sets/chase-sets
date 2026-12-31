import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  catalogPrimaryWorkbenchSurfaceParts,
  type CatalogPrimaryWorkbenchSurfaceReadModel,
} from "../api/admin/primary-workbench-surface-read";
import type { CatalogProviderIntegrationProfileVersionStore } from "../api/providers/provider-integration-profile-store";
import {
  getCatalogProviderProfileAuthoringModel,
  listCatalogProviderProfileVersionReviews,
} from "../api/providers/provider-profile-review";
import {
  catalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../api/provider-integration-profiles";
import type { CatalogIntegrationControlPlaneOverview, CatalogProviderProfileAuthoringModel } from "./contracts";
import {
  nativeWorkbenchFile,
  readNativeWorkbenchCase,
  type NativeWorkbenchSources,
} from "./primary-workbench-native-cases-test-support";
import { lifecycleImpact } from "./primary-workbench-read-model-test-support";
import {
  controlPlaneOverview,
  integrationJobSummary,
  profileAuthoringModel,
  profileReview,
  sourceObservationScope,
} from "./primary-workbench-test-fixtures";

// The native host tells a provider's page with these words, and its tests hold it to these cases.
const now = "2027-01-06T07:08:09.010Z";

beforeEach(() => void vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

type Overview = CatalogIntegrationControlPlaneOverview;
type Review = ReturnType<typeof profileReview>;
type Record_ = CatalogProviderIntegrationProfileVersionRecord;

const loosely = <T>(value: unknown) => value as T;
const plain = controlPlaneOverview();
const unit = plain.readiness.units[0]!;
const provider = plain.providerReadiness.providers[0]!;
const quiet = loosely<Overview>({ ...plain, unitActivity: { ...plain.unitActivity, units: [] } });
const active = profileReview({ active: true, lifecycle: "active" });
const everyFlow = ["normal", "partial", "stale", "changed", "ambiguous", "replay", "sealed-product", "unknown-option"];
const covered = (own: Partial<Review>) =>
  profileReview({ fixtures: loosely({ ...active.fixtures, coveredFlows: everyFlow }), ...own });
const source = (own: Partial<NativeWorkbenchSources>): NativeWorkbenchSources => ({
  scopes: [sourceObservationScope()],
  profiles: [active],
  overview: quiet,
  canManage: true,
  model: null,
  impacts: {},
  ...own,
});

const read = (kind: string, own: object = {}, uses: readonly unknown[] = ["display"]) => ({
  owner: "catalog",
  uses,
  selector: { kind, ...own },
});
const oddContract = {
  connector: { transportOwns: ["fetch", 1, "retry"], mappingOwns: [] },
  sourceObservation: {
    observationId: read("path", { path: " card.id " }),
    externalKey: read("template", { template: "{language}:{id}" }),
    sourceUrl: read("constant", { value: 12.5 }),
    sourceUpdatedAt: { owner: " catalog " },
  },
  normalizedObservation: {
    outputKind: " odd ",
    languageCode: read("constant", { value: null }),
    fields: { b: 1, a: 2 },
    hashMaterial: [1, 2, 3],
  },
  externalReferences: [
    "text",
    {
      providerKey: "tcgplayer",
      target: "catalog-item",
      externalKeyPrefix: " p: ",
      selectedOptions: {
        dimensions: [
          {
            dimensionKey: "finish",
            providerValue: read("named-runtime-selector", { functionKey: "fn" }, ["a", 1, "b"]),
          },
          { providerValue: { selector: { kind: "other" } } },
          { dimensionKey: "no value" },
          "text",
        ],
      },
    },
  ],
  selectedOptions: { missingOrUnknownOptionPolicy: "refuse" },
  referenceHierarchy: [{ targetTypeKey: "set" }, 1],
  duplicatePrevention: {
    exactExternalCatalogItemReferencesFirst: true,
    ambiguousCandidatePolicy: "review",
    replayPolicy: "same",
    mergeCandidateEvidence: [
      read("path", { path: `start.${"long.".repeat(30)}end` }),
      "text",
      read("constant", { value: [1, null, "a"] }),
      read("constant", { value: { a: 1 } }),
      read("constant", { value: true }),
      read("constant", { value: " " }),
      read("constant"),
      {},
    ],
    identityRules: [
      { ruleKey: "same", evidence: [read("path", { path: "a" })] },
      { evidence: [read("template", { template: "b" }), null] },
    ],
  },
  promotionCommandPlan: {
    planKind: "item",
    requiresReview: false,
    commands: [
      { commandName: "Create", inputs: { zeta: read("path", { path: "z" }), Alpha: {}, "\u00e9": null, beta: "x" } },
      { inputs: null },
      "text",
    ],
  },
};
const oddProfile = {
  connector: { baseUrl: "https://api.example" },
  catalogFieldMapping: { blueprintKey: "card", categoryKey: " cards ", fieldKeys: { name: 1, number: 2 } },
  optionQueries: [{ displayName: " Sets ", scope: "expansion", operation: "list" }, { scope: "x" }, 3],
  selectedOptionMapping: {
    source: "table",
    dimensions: [
      { dimensionKey: "finish", sourcePath: "a.b" },
      { providerValuePath: 3 },
      { optionLookupTableKey: { a: 1 } },
      { sourcePath: "" },
      { dimensionKey: "none" },
      { sourcePath: false },
    ],
  },
  referenceHierarchyMapping: { providerAttributeKey: "set.id" },
  duplicatePreventionMapping: {
    source: "rules",
    rules: [{ ruleKey: "r", sourcePath: null, matchKind: "exact" }, { sourcePath: "b" }],
  },
};
const faults = [
  "optionQueries.0",
  "connector.kind",
  "catalogFieldMapping",
  "sourceContract.owner",
  "fixtures.coveredFlows",
  "fixtures.cases.Normal",
  "executableMappingContract.sourceObservation.externalKey",
  "executableMappingContract.normalizedObservation",
  "executableMappingContract.externalReferences.1.selectedOptions.dimensions.0.providerValue",
  "profile.selectedOptionMapping.dimensions.0",
  "referenceHierarchy",
  "executableMappingContract.duplicatePrevention.mergeCandidateEvidence.0",
  "executableMappingContract.duplicatePrevention.mergeCandidateEvidence.0.selector",
  "executableMappingContract.duplicatePrevention.mergeCandidateEvidence.01",
  "ambiguity",
  "promotionCommandPlan",
  "retirementPlan",
  "migrationEvidence",
  "somewhere",
];
const faulty = (severity: (index: number) => string): Partial<Review> => ({
  validation: loosely({
    status: "invalid",
    diagnostics: faults.map((place, index) => ({
      code: `c${index}`,
      path: place,
      diagnosticText: `Fault ${index}`,
      severity: severity(index),
    })),
  }),
});
const evidence = {
  evidenceText: "Seen",
  fixtureRunId: "run-1",
  mappingFingerprintBefore: "sha256:a",
  mappingFingerprintAfter: "sha256:b",
  recordedAt: "2027-01-05T10:03:00.000Z",
  recordedByUserId: "usr_1",
};
const change = (path_: string, candidate: unknown, active_: unknown, own: object = {}) => ({
  sectionKey: "basics",
  domainConcept: "Basics",
  path: path_,
  label: path_,
  candidate,
  active: active_,
  changed: true,
  severity: "warning",
  activationImpact: `Changes ${path_}.`,
  ...own,
});
const values = [
  change("words", "a", ""),
  change("numbers", 1.5, 1e21),
  change("flags", true, false),
  change("lists", [], [1]),
  change("longer", [1, 2], null),
  change("records", {}, { a: 1, b: 2, c: 3, d: 4, e: 5 }, { activationImpact: "Changes words." }),
  change("same", "x", "x", { changed: false }),
  change("silent", "x", "y", { activationImpact: "" }),
];
const compared = loosely<CatalogProviderProfileAuthoringModel>({
  ...profileAuthoringModel(),
  semanticDiff: {
    ...profileAuthoringModel().semanticDiff,
    changes: [values[1], values[0], ...values.slice(2)],
    sections: [
      { sectionKey: "basics", domainConcept: "Basics", status: "warning", changes: values },
      { sectionKey: "fixtures", domainConcept: "Fixtures", status: "valid", changes: [values[6]] },
    ],
  },
});
const withUnits = (units: readonly object[], providers: readonly object[] = [provider]) =>
  loosely<Overview>({
    ...quiet,
    readiness: { ...quiet.readiness, units },
    providerReadiness: { ...quiet.providerReadiness, providers },
  });
const ofProvider = (providerKey: string, unitKey: string, own: Partial<Review> = {}) =>
  profileReview({ providerKey, ingestionUnitKey: unitKey, displayName: `${providerKey} ${unitKey}`, ...own });

/** The versions this repository ships, as their store tells them. */
const shipped = (key: string) => catalogProviderIntegrationProfileVersions.find((of) => of.providerKey === key)!;
const draftOf = (version: Record_): Record_ => ({
  ...version,
  profileVersion: "2030.01.01",
  lifecycle: "draft",
  active: false,
});
const storeOf = (versions: readonly Record_[]) =>
  loosely<CatalogProviderIntegrationProfileVersionStore>({
    listProfileVersions: () => Promise.resolve(versions),
    getProfileVersion: () => Promise.resolve(versions[0]),
    getActiveProfileVersion: () => Promise.resolve(null),
    countProfileVersionReferences: () => Promise.resolve(4),
  });

/** The members of an authoring model a page reads. */
async function modelOf(versions: readonly Record_[]) {
  const { providerKey, profileVersion } = versions[0]!;
  const model = await getCatalogProviderProfileAuthoringModel({
    store: storeOf(versions),
    providerKey,
    profileVersion,
  });
  return loosely<CatalogProviderProfileAuthoringModel>({
    review: { providerKey, profileVersion },
    fixtureCases: model.fixtureCases.map(({ expectedObservation: _, samplePayload: __, ...told }) => ({
      ...told,
      payloadPath: told.payloadPath.replaceAll(path.sep, "/"),
    })),
    dryRunInputTemplate: { observedAt: now, defaultFlow: model.dryRunInputTemplate.defaultFlow },
    semanticDiff: model.semanticDiff,
    activationReadiness: model.activationReadiness,
  });
}

async function own(): Promise<Readonly<Record<string, NativeWorkbenchSources>>> {
  const inForce: Record_ = { ...shipped("tcgdex"), lifecycle: "active", active: true };
  const versions = [draftOf(inForce), inForce];
  return {
    shipped: source({
      profiles: loosely(await listCatalogProviderProfileVersionReviews(storeOf([...versions, shipped("scryfall")]))),
      model: await modelOf(versions),
    }),
    oddContract: source({
      profiles: [
        covered({
          lifecycle: "draft",
          executableMappingContract: loosely(oddContract),
          profile: loosely(oddProfile),
          retirementPlan: loosely({ trackingIssue: 12, reason: "Replaced" }),
          migrationEvidence: loosely(evidence),
          authoringAudit: loosely({ createdAt: now, createdForAccountId: "acc_1", updatedAt: now }),
          sourceContract: { ...active.sourceContract, repository: null, commit: "abc" },
          supportedScopes: [],
          referenceCount: 3,
          ...faulty(() => "warning"),
        }),
      ],
    }),
    contractless: source({
      profiles: [covered({ lifecycle: "draft", executableMappingContract: null, profile: loosely({}) })],
    }),
    everyFault: source({
      profiles: [covered({ lifecycle: "test", ...faulty((index) => (index % 2 === 0 ? "error" : "warning")) })],
    }),
    oneRunning: source({ overview: plain, profiles: [covered({ lifecycle: "draft" })] }),
    twoRunning: source({
      overview: loosely<Overview>({
        ...plain,
        unitActivity: {
          ...plain.unitActivity,
          units: [
            {
              unitKey: unit.unitKey,
              recentJobs: [integrationJobSummary(), integrationJobSummary({ jobId: "job_002" })],
            },
          ],
        },
      }),
      profiles: [covered({ lifecycle: "test" })],
    }),
    drafts: source({
      profiles: [
        active,
        ...["2026.06.04-draft", "2026.06.04-draft-2", "2026.06.04-draft-4"].map((profileVersion) =>
          covered({ profileVersion, lifecycle: "draft" }),
        ),
        ofProvider("tcgplayer", "tcgplayer:pokemon:card:import", { profileVersion: "2026.06.04-draft-3" }),
      ],
    }),
    compared: source({ profiles: [covered({ lifecycle: "draft" })], model: compared }),
    otherModel: source({ model: loosely({ ...compared, review: { ...compared.review, profileVersion: "x" } }) }),
    // Of two cases of one flow the later one is told.
    twoOfOneFlow: source({
      profiles: [covered({ lifecycle: "draft" })],
      model: loosely({
        ...compared,
        fixtureCases: [
          compared.fixtureCases[0],
          { ...compared.fixtureCases[0], payloadFile: "later.json", expectedStatus: "blocked" },
        ],
      }),
    }),
    // The version counts no references, and what a retirement would reach does.
    onlyReached: source({
      profiles: [active, covered({ profileVersion: "2026.06.01", lifecycle: "deprecated", referenceCount: 0 })],
      impacts: {
        retire: lifecycleImpact("retire", {
          blockers: [],
          referencedObservationCount: 0,
          sourceProfileReferenceCount: 0,
          promotionProfileReferenceCount: 1,
        }),
      },
    }),
    moreFlows: source({
      profiles: [covered({ fixtures: { ...active.fixtures, coveredFlows: ["zeta", "normal", "\u00e9tude-x", "B"] } })],
    }),
    providers: source({
      scopes: [
        ...Array.from({ length: 30 }, (_, index) =>
          sourceObservationScope({ provider_key: "tcgplayer", expansion_id: `set${index}` }),
        ),
        sourceObservationScope(),
        sourceObservationScope({ provider_key: "new-one", expansion_id: "", series_id: "", product_line_id: "" }),
      ],
      profiles: [
        ...["pokemon", "magic"].map((game) =>
          ofProvider("tcgplayer", `tcgplayer:${game}:card:import`, { active: true, lifecycle: "active" }),
        ),
        ofProvider("other", "other:pokemon:card", { active: true, displayName: "First" }),
        ofProvider("other", "odd", { active: true, displayName: "Second", supportedScopes: ["magic"] }),
        ofProvider("other", "odd", { profileVersion: "later" }),
        ofProvider("bare", "", { supportedScopes: [] }),
        active,
      ],
      overview: withUnits(
        [
          unit,
          { ...unit, unitKey: "tcgdex:magic:card:import", productDomain: "magic" },
          { ...unit, unitKey: "tcgdex:lorcana:card:import", productDomain: "lorcana" },
          { ...unit, unitKey: "tcgdex:proof:card:proof", ingestionPurpose: "source-observation-proof" },
          {
            ...unit,
            providerKey: "mtgjson",
            unitKey: "mtgjson:magic:card:proof",
            ingestionPurpose: "source-observation-proof",
          },
          {
            ...unit,
            providerKey: "scryfall",
            unitKey: "scryfall:magic:card:import",
            ingestionPurpose: "source-observation-import",
          },
          { ...unit, providerKey: "scrydex", unitKey: "scrydex:one-piece:card:import" },
          { ...unit, providerKey: "other", unitKey: "odd", productDomain: "own", productForm: "form" },
        ],
        [
          { ...provider, unitKeys: [unit.unitKey, "tcgdex:lorcana:card:import", "tcgdex:proof:card:proof"] },
          { ...provider, providerKey: "mtgjson", unitKeys: [] },
          { ...provider, providerKey: "scryfall", unitKeys: [] },
          { ...provider, providerKey: "scrydex", unitKeys: ["another"] },
        ],
      ),
    }),
    // A provider's name that no unit can have.
    oddProvider: source({ scopes: [sourceObservationScope(), sourceObservationScope({ provider_key: "Odd One" })] }),
    fingerprintless: source({ profiles: [profileReview({ active: true, sectionFingerprints: loosely({}) })] }),
    flowless: source({ profiles: [covered({ fixtures: { ...active.fixtures, coveredFlows: [""] } })] }),
    // Words that speak of whole documents are not told.
    documents: source({
      profiles: [
        covered({
          validation: loosely({
            status: "invalid",
            diagnostics: [{ code: "c", path: "a", diagnosticText: "The raw JSON of it", severity: "error" }],
          }),
        }),
      ],
    }),
  };
}

const page = "/catalog/providers/tcgdex";
const named = "profileVersion=2026.06.04";
const command = (section: string, result: string) =>
  `${page}?${named}&commandIntent=provider-profile.edit-section&commandSection=${section}&commandResult=${result}`;
const asked = (names: readonly string[]): readonly (readonly [string, readonly string[]])[] => [
  ["plain", [`${page}?${named}`]],
  ...names.map((name) => [name, [`${page}?${named}`]] as const),
  ["onlyReached", [`${page}?profileVersion=2026.06.01`]],
  ["shipped", [`${page}?profileVersion=2030.01.01`, "/catalog/providers/scryfall"]],
  ["drafts", [page, `${page}?profileVersion=2026.06.04-draft-2`]],
  [
    "quiet",
    [
      "/catalog/providers",
      page,
      `${page}?profileVersion=gone`,
      `${page}?profileVersion=%20`,
      "/catalog/providers/nobody",
      "/catalog/providers/nobody?profileVersion=1%262",
      `${page}?${named}&unitKey=tcgdex:magic:card:import`,
      `${page}?${named}&source=tcgdex&setId=base1&selectedObservationIds=a,b&promotionPreviewId=p1`,
      "/catalog/integrations/health?providerKey=tcgdex",
    ],
  ],
  [
    "draft",
    [
      command("basics", "section-saved"),
      command("fixtures", "section-conflict"),
      command("connector", "section-invalid"),
      command("connector", "command-failed"),
      command("nothing", "section-saved"),
      command("basics", "odd"),
    ],
  ],
  [
    "providers",
    ["/catalog/providers/tcgplayer?importScope=en:3:base:set7", "/catalog/providers/other?profileVersion=later"],
  ],
];

/** What differs from the first document: "=" where a part says the same. */
function shorter(value: unknown, first: unknown): unknown {
  if (JSON.stringify(value) === JSON.stringify(first)) return "=";
  if (typeof value !== "object" || typeof first !== "object" || value === null || first === null) return value;
  if (Array.isArray(value) !== Array.isArray(first)) return value;
  const known = first as Readonly<Record<string, unknown>>;
  if (Array.isArray(value)) return value.map((item, index) => shorter(item, known[index]));
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shorter(item, known[name])]));
}

const others: readonly string[] = catalogPrimaryWorkbenchSurfaceParts.governance;
/** The parts the settings page does not tell, with the two addresses many of them repeat told once. */
function ownParts(readModel: CatalogPrimaryWorkbenchSurfaceReadModel): object {
  const { auditEvidenceUrl } = readModel.readiness!;
  const { returnToPrimaryHref } = readModel.profileAuthoring!;
  const parts = Object.entries(readModel).filter(([name]) => !others.includes(name));
  const text = JSON.stringify(Object.fromEntries(parts))
    .replaceAll(JSON.stringify(auditEvidenceUrl), '"@"')
    .replaceAll(JSON.stringify(returnToPrimaryHref), '"<"');
  return { ...(JSON.parse(text) as object), evidence: auditEvidenceUrl, back: returnToPrimaryHref };
}

it("keeps the words a provider's page is told with", async () => {
  const { shipped: known } = await own();
  const told = async (
    lifecycle: string,
    version: string,
    profiles: readonly object[] = [{ ...known!.profiles![0], lifecycle }],
  ) => {
    const sources = { ...known!, model: null, profiles: loosely<readonly Review[]>(profiles) };
    return (await readNativeWorkbenchCase("health", `${page}?profileVersion=${version}`, sources)).readModel!;
  };
  const { profileAuthoring, validationReadiness, lifecycleRecovery } = await told("draft", "2030.01.01", [
    { ...known!.profiles![0], supportedScopes: [] },
  ]);
  const restrictions: Record<string, unknown> = {};
  for (const lifecycle of ["draft", "test", "deprecated", "retired", "active"]) {
    const { cloneDraft } = (await told(lifecycle, "2030.01.01")).profileAuthoring!;
    restrictions[lifecycle] = cloneDraft.lifecycleRestrictions;
  }
  restrictions.stale = (await told("draft", "gone")).profileAuthoring!.cloneDraft.lifecycleRestrictions;
  restrictions.missing = (await told("draft", "", [])).profileAuthoring!.cloneDraft.lifecycleRestrictions;
  const facts = profileAuthoring!.selectedProfile!.immutableIdentityFacts;
  const words = {
    groups: profileAuthoring!.sectionGroups,
    sections: profileAuthoring!.sectionWorkspaces.map((section) => ({
      sectionKey: section.sectionKey,
      displayName: section.displayName,
      group: section.group,
      groupLabel: section.groupLabel,
      description: section.description,
      domainConcept: section.domainConcept,
      // Told of a version that takes edits, so a field that is not open here never is.
      fields: section.fields.map(({ value: _, options, ...field }) => ({
        ...field,
        options: field.key === "optionQueryIndex" ? [] : options,
      })),
    })),
    restrictions,
    facts: facts.map(({ key, label }) => ({ key, label })),
    notSelected: facts.find((fact) => fact.key === "supported-scopes")!.value,
    redaction: validationReadiness!.dryRunEvidence[0]!.redactionSummary.map(({ label }) => label),
    operations: Object.fromEntries(
      lifecycleRecovery!.operations.map((of) => [
        of.operation,
        {
          label: of.label,
          description: of.description,
          commandKey: of.commandKey,
          confirmationRequired: of.confirmationRequired,
          eventName: of.auditConsequences.eventName,
          summary: of.auditConsequences.summary,
        },
      ]),
    ),
    strictRetirement: lifecycleRecovery!.strictRetirement,
  };
  await expect(`${JSON.stringify(words, null, 2)}\n`).toMatchFileSnapshot(nativeWorkbenchFile("words.json"));
});

it("keeps what a provider's page is told for the native host", async () => {
  const sources = await own();
  const lines = Object.entries(sources).map(([name, known]) => `${JSON.stringify(name)}: ${JSON.stringify(known)}`);
  await expect(`{\n${lines.join(",\n")}\n}\n`).toMatchFileSnapshot(nativeWorkbenchFile("cases/health-sources.json"));
  const settings = loosely<Readonly<Record<string, NativeWorkbenchSources>>>(
    JSON.parse(readFileSync(nativeWorkbenchFile("cases/governance-sources.json"), "utf8")),
  );
  const stored = { ...settings, ...sources };
  const told: string[] = [];
  let first: unknown = null;
  for (const [name, locations] of asked(Object.keys(stored).filter((of) => of !== "plain"))) {
    for (const location of locations) {
      const { readModel, readModelFailures } = await readNativeWorkbenchCase("health", location, stored[name]!);
      // The other parts are the settings page's, which its own cases hold.
      const beside = await readNativeWorkbenchCase("governance", location, stored[name]!);
      expect(readModelFailures).toEqual(beside.readModelFailures);
      if (readModel) expect(readModel).toMatchObject(beside.readModel!);
      const document = readModel ? ownParts(readModel) : null;
      const readShort = first === null ? document : shorter(document, first);
      first ??= document;
      told.push(`${JSON.stringify({ stored: name, location, readModelFailures, readModel: readShort })}\n`);
    }
  }
  await expect(told.join("")).toMatchFileSnapshot(nativeWorkbenchFile("cases/health.ndjson"));
}, 60_000);
