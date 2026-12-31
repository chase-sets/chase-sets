import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../provider-integration-profiles";
import { getCatalogIntegrationDiagnosticDefinition } from "../governance/catalog-integration-diagnostic-taxonomy";
import { catalogProviderRequiredFixtureFlows } from "./provider-integration-mapping-contract";
import type { CatalogProviderIntegrationProfileVersionStore } from "./provider-integration-profile-store";
import { catalogProviderProfileFixtureCases } from "./provider-profile-fixture-cases";
import {
  getCatalogProviderProfileAuthoringModel,
  type CatalogProviderProfileAuthoringModel,
} from "./provider-profile-review";

// The native host tells an authoring model with these words and tables, and its tests hold it to these cases
// (`support/authoring-support/catalog-api/src/authoring.rs`).
const written = (name: string) =>
  fileURLToPath(new URL(`../../../../support/authoring-support/catalog-api/src/authoring/${name}`, import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../../../../../../", import.meta.url));
const fixtures = "bounded-contexts/catalog/features/source-observations/api/__fixtures__";

type Version = CatalogProviderIntegrationProfileVersionRecord;
/** A value for each place of a version, by its path; a place without a value is taken out. */
type Patch = Readonly<Record<string, unknown>>;

const columns: Readonly<Record<string, string>> = {
  providerKey: "provider_key",
  profileKey: "profile_key",
  profileVersion: "profile_version",
  lifecycle: "lifecycle",
  active: "active",
  profile: "profile_json",
  sourceContract: "source_contract_json",
  fixtures: "fixture_contract_json",
  retirementPlan: "retirement_plan_json",
  executableMappingContract: "executable_mapping_contract_json",
  migrationEvidence: "migration_evidence_json",
  authoringAudit: "authoring_audit_json",
};
const bases: Readonly<Record<string, Version>> = {
  tcgdex: catalogProviderIntegrationProfileVersions.find((version) => version.providerKey === "tcgdex")!,
  scryfall: catalogProviderIntegrationProfileVersions.find((version) => version.providerKey === "scryfall")!,
};

function patched(base: Version, patch: Patch): Version {
  const version = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  for (const [place, value] of Object.entries(patch)) {
    const names = place.split(".");
    const last = names.pop()!;
    let at = version;
    for (const name of names) at = at[name] as Record<string, unknown>;
    if (value === undefined) delete at[last];
    else at[last] = value;
  }
  return version as unknown as Version;
}

/** The version as the store's row holds it. */
function row(version: Version): Readonly<Record<string, unknown>> {
  const record = version as unknown as Readonly<Record<string, unknown>>;
  return {
    ...Object.fromEntries(Object.entries(columns).map(([name, column]) => [column, record[name] ?? null])),
    ingestion_unit_key: catalogProviderProfileVersionIngestionUnitKey(version),
  };
}

const rowPatch = (patch: Patch) =>
  Object.entries(patch).map(([place, value]) => {
    const [first, ...rest] = place.split(".");
    return [[columns[first!]!, ...rest].join("."), ...(value === undefined ? [] : [value])];
  });

async function modelOf(version: Version, inForce: Version | null, referenceCount: number) {
  const store = {
    listProfileVersions: () => Promise.resolve(inForce ? [version, inForce] : [version]),
    getProfileVersion: () => Promise.resolve(version),
    getActiveProfileVersion: () => Promise.resolve(null),
    countProfileVersionReferences: () => Promise.resolve(referenceCount),
  } as unknown as CatalogProviderIntegrationProfileVersionStore;
  return getCatalogProviderProfileAuthoringModel({
    store,
    providerKey: version.providerKey,
    profileVersion: version.profileVersion,
    repositoryRoot,
  });
}

/** What is compared of a value that is a whole part of a version. */
const short = (value: unknown) =>
  typeof value === "object" && value !== null
    ? createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16)
    : value;

/** The members of the model the workbench reads. */
function read(model: CatalogProviderProfileAuthoringModel) {
  const change = (of: CatalogProviderProfileAuthoringModel["semanticDiff"]["changes"][number]) => ({
    ...of,
    candidate: short(of.candidate),
    active: short(of.active),
  });
  return {
    review: { providerKey: model.review.providerKey, profileVersion: model.review.profileVersion },
    fixtureCases: model.fixtureCases.map(({ expectedObservation: _, samplePayload: __, ...told }) => ({
      ...told,
      payloadPath: told.payloadPath.replaceAll(path.sep, "/"),
    })),
    dryRunInputTemplate: {
      observedAt: model.dryRunInputTemplate.observedAt,
      defaultFlow: model.dryRunInputTemplate.defaultFlow,
    },
    semanticDiff: {
      mappingFingerprint: model.semanticDiff.mappingFingerprint,
      changes: model.semanticDiff.changes.map(change),
      sections: model.semanticDiff.sections.map((section) => ({ ...section, changes: section.changes.map(change) })),
    },
    activationReadiness: model.activationReadiness,
  };
}

/** What differs from the first model: "=" where a part says the same. */
function shorter(value: unknown, first: unknown): unknown {
  if (JSON.stringify(value) === JSON.stringify(first)) return "=";
  if (typeof value !== "object" || typeof first !== "object" || value === null || first === null) return value;
  if (Array.isArray(value) !== Array.isArray(first)) return value;
  const known = first as Readonly<Record<string, unknown>>;
  if (Array.isArray(value)) return value.map((item, index) => shorter(item, known[index]));
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shorter(item, known[name])]));
}

const inForce = { lifecycle: "active", active: true, "executableMappingContract.lifecycle": "active" };
const draft = {
  profileVersion: "2030.01.01",
  lifecycle: "draft",
  active: false,
  "executableMappingContract.lifecycle": "draft",
  "executableMappingContract.profileVersion": "2030.01.01",
};
const retiring = { trackingIssue: 12, reason: "Replaced" };
const evidence = {
  evidenceText: "Seen",
  fixtureRunId: "run-1",
  mappingFingerprintBefore: "sha256:a",
  mappingFingerprintAfter: "sha256:b",
  recordedAt: "2027-01-05T10:00:00.000Z",
  recordedByUserId: "usr_1",
};
type Case = Readonly<{ of: string; version: Patch; active?: Patch; references?: number }>;
const cases: Readonly<Record<string, Case>> = {
  "a draft beside the version in force": { of: "tcgdex", version: draft, active: inForce, references: 7 },
  "a draft of another provider": { of: "scryfall", version: draft, active: inForce },
  "a version by itself": { of: "scryfall", version: { ...draft, lifecycle: "test" } },
  "the version in force": { of: "tcgdex", version: inForce, active: inForce, references: 3 },
  "a retired one": { of: "tcgdex", version: { lifecycle: "retired", active: false, retirementPlan: retiring } },
  "one that reads differently": {
    of: "tcgdex",
    version: {
      ...draft,
      "profile.status": "planned",
      "profile.capabilities": ["reference-extraction"],
      "profile.supportedScopes": [],
      "profile.languageOptions": ["en", "ja"],
      "profile.optionQueries": [],
      "profile.connector.kind": "other",
      "sourceContract.commit": "abc",
      "fixtures.coveredFlows": ["normal", "odd"],
      "fixtures.liveProviderCallsAllowed": true,
      "executableMappingContract.normalizedObservation.outputKind": "other",
      "executableMappingContract.normalizedObservation.hashMaterial": [],
      "executableMappingContract.promotionCommandPlan.commands": [],
      migrationEvidence: { ...evidence, evidenceText: " " },
      retirementPlan: retiring,
      authoringAudit: { createdAt: "2027-01-05T10:00:00.000Z" },
    },
    active: { ...inForce, migrationEvidence: evidence },
    references: 2,
  },
  "one with evidence of its change": {
    of: "tcgdex",
    version: { ...draft, migrationEvidence: evidence },
    active: inForce,
  },
  "one without members": {
    of: "tcgdex",
    version: {
      ...draft,
      "profile.status": undefined,
      "profile.connector.kind": undefined,
      "profile.normalizedObservationMapping": undefined,
      "profile.selectedOptionMapping": undefined,
      "executableMappingContract.aliasCandidates": undefined,
    },
    active: { ...inForce, "profile.status": undefined, "profile.catalogFieldMapping": undefined },
  },
  "one that reads nothing": {
    of: "tcgdex",
    version: { ...draft, executableMappingContract: undefined },
    active: inForce,
  },
  "one beside one that reads nothing": {
    of: "tcgdex",
    version: draft,
    active: { lifecycle: "active", active: true, executableMappingContract: undefined },
  },
  "one that reads no records": {
    of: "tcgdex",
    version: { ...draft, "executableMappingContract.sourceObservation": undefined },
    active: inForce,
  },
  "one whose contract is faulty": {
    of: "tcgdex",
    version: {
      ...draft,
      "fixtures.coveredFlows": ["normal"],
      "executableMappingContract.fixtures.coveredFlows": ["normal", "partial"],
      "executableMappingContract.duplicatePrevention.mergeCandidateEvidence": [
        {
          uses: ["merge-identity"],
          owner: "pricing-signal",
          redaction: "secret",
          selector: { kind: "path", path: "x" },
        },
      ],
    },
  },
  "one with fixtures elsewhere": {
    of: "tcgdex",
    version: { ...draft, "fixtures.fixtureRoot": `${fixtures}/./nowhere//../scryfall-card-print/` },
  },
  "one without fixtures": { of: "scryfall", version: { ...draft, "fixtures.fixtureRoot": "" } },
  "one with fixtures outside": { of: "scryfall", version: { ...draft, "fixtures.fixtureRoot": "../a/../../b" } },
  "one with fixtures at the root": { of: "scryfall", version: { ...draft, "fixtures.fixtureRoot": "/../a//b/." } },
};

it("keeps what the native host tells an authoring model with", async () => {
  const model = await modelOf(patched(bases.tcgdex!, draft), patched(bases.tcgdex!, inForce), 0);
  const codes = [
    "activation-mutable-lifecycle",
    "activation-executable-mapping-contract",
    "activation-import-eligibility",
    "activation-fixture-live-calls",
    "activation-fixture-covered-flow",
    "activation-profile-validation",
    "activation-migration-evidence",
  ] as const;
  const words = {
    changes: model.semanticDiff.changes.map(({ path, label, severity, activationImpact }) => ({
      path,
      label,
      severity,
      activationImpact,
    })),
    concepts: Object.fromEntries(model.sectionSummaries.map((section) => [section.sectionKey, section.domainConcept])),
    checks: Object.fromEntries(
      codes.map((code) => {
        const { remediation, blockingBehavior } = getCatalogIntegrationDiagnosticDefinition(code);
        return [code, { remediation, blockingBehavior }];
      }),
    ),
  };
  await expect(`${JSON.stringify(words, null, 2)}\n`).toMatchFileSnapshot(written("words.json"));

  const known = catalogProviderProfileFixtureCases();
  const providers = [...new Set(known.map((of) => of.providerKey))].sort();
  const told = providers.map((providerKey) => [
    providerKey,
    Object.fromEntries(
      catalogProviderRequiredFixtureFlows.flatMap((flow) => {
        const of = known.find((one) => one.providerKey === providerKey && one.flow === flow);
        if (!of) return [];
        const own = {
          payloadFile: of.payloadFile,
          expectedStatus: of.expectedStatus,
          expectedDiagnosticPaths: of.expectedDiagnosticPaths ?? [],
          expectedHashEvidencePaths: of.expectedHashEvidencePaths ?? [],
          expectedMergeEvidencePaths: of.expectedMergeEvidencePaths ?? [],
          expectedPromotionCommands: of.expectedPromotionCommands ?? [],
        };
        return [[flow, own]];
      }),
    ),
  ]);
  await expect(`${JSON.stringify(Object.fromEntries(told), null, 1)}\n`).toMatchFileSnapshot(written("fixtures.json"));

  const names = await readdir(path.join(repositoryRoot, fixtures), { recursive: true });
  const payloads: string[] = [];
  for (const name of names.map((one) => one.replaceAll("\\", "/")).sort()) {
    if (!name.endsWith(".json")) continue;
    if (JSON.parse(await readFile(path.join(repositoryRoot, fixtures, name), "utf8"))) payloads.push(name);
  }
  await expect(`${payloads.join("\n")}\n`).toMatchFileSnapshot(written("payloads.txt"));
});

it("keeps the authoring models the native host is held to", async () => {
  const rows = Object.entries(bases).map(([name, base]) => `${JSON.stringify(name)}: ${JSON.stringify(row(base))}`);
  await expect(`{\n${rows.join(",\n")}\n}\n`).toMatchFileSnapshot(written("cases/versions.json"));
  const lines: string[] = [];
  let first: unknown = null;
  for (const [name, { of, version, active, references = 0 }] of Object.entries(cases)) {
    const base = bases[of]!;
    const model = read(await modelOf(patched(base, version), active ? patched(base, active) : null, references));
    const known = { of, version: rowPatch(version), active: active ? rowPatch(active) : null, references };
    lines.push(`${JSON.stringify({ name, ...known, model: first ? shorter(model, first) : model })}\n`);
    first ??= model;
  }
  await expect(lines.join("")).toMatchFileSnapshot(written("cases/models.ndjson"));
});
