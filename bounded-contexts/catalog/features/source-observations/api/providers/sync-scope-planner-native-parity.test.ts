import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { unitKeyForCatalogProviderProfileVersion } from "../governance/catalog-integration-impact-analysis";
import type { ProviderAdapter } from "../provider-adapters/provider-adapter";
import { createReferenceCardsProviderAdapter } from "../provider-adapters/reference-cards";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import {
  catalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../provider-integration-profiles";
import {
  previewCatalogSyncProviderParticipation,
  type CatalogSyncAcceptedScopeMapping,
  type CatalogSyncScope,
  type CatalogSyncScopeReferenceKind,
} from "./catalog-sync-scope-planner";
import { createLorcanajsonProviderAdapter } from "./lorcanajson/adapter";
import { createLorcastProviderAdapter } from "./lorcast/adapter";
import { createMtgjsonProviderAdapter } from "./mtgjson/adapter";
import { createScryfallProviderAdapter } from "./scryfall/adapter";
import { createTcgdexProviderAdapter } from "./tcgdex/adapter";
import { createTcgplayerProviderAdapter } from "./tcgplayer/adapter";
import { createYgojsonProviderAdapter } from "./ygojson/adapter";
import { createYgoprodeckProviderAdapter } from "./ygoprodeck/adapter";

// Opt in with the path of the built example `catalog_sync_scope_planner_parity`.
const binary = process.env.CATALOG_SYNC_SCOPE_PLANNER_BINARY;

type Version = CatalogProviderIntegrationProfileVersionRecord;
type Asked = Readonly<{ scope: CatalogSyncScope; mappings: readonly CatalogSyncAcceptedScopeMapping[] }>;

const record = "scope_one";
const seeded = catalogProviderIntegrationProfileVersions;
const units = [...new Set(seeded.map(unitKeyForCatalogProviderProfileVersion))];

const withState = (version: Version, isActive: boolean): Version => ({
  ...version,
  active: isActive,
  lifecycle: isActive ? "active" : "draft",
  profile: { ...version.profile, status: isActive ? "active" : "planned" },
});

/** The profiles as they are seeded, all of them in use, none, and one of a provider nobody serves. */
const rosters: Readonly<Record<string, readonly Version[]>> = {
  seeded,
  active: seeded.map((version) => withState(version, true)),
  inactive: seeded.map((version) => withState(version, false)),
  corrected: seeded.map((version, place) => ({
    ...withState(version, true),
    ...(place % 3 === 0 ? { providerKey: "nobody" } : {}),
    ...(place % 3 === 1 ? { executableMappingContract: null } : {}),
  })) as readonly Version[],
};

/** What a mapping may say of a scope, for whichever unit it is. */
const coordinates: readonly Partial<CatalogSyncAcceptedScopeMapping>[] = [
  { productLineId: "3", seriesId: "base", setId: "base1", setName: "Base Set" },
  { productLineId: "1", setId: "tsp", setName: "TSP" },
  { productLineId: "71", setId: "7", setName: "Archazia's Island" },
  { productLineId: "71", setName: "Archazia's Island" },
  { productLineId: "71", setName: "D23" },
  { setId: "q1", setName: "q1" },
  { setId: " ", setName: " LOB " },
  { productLineId: "2", setId: "0a1B2c3d-0000-4000-8000-00000000000f", setName: "Legend of Blue Eyes" },
  { setName: "0a1b2c3d-0000-4000-8000-00000000000f" },
  { setId: "Legend of Blue Eyes", setName: "Legend of Blue Eyes", languageCode: "en" },
  { productLineId: "68", setId: "OP01", setName: "Romance Dawn", languageCode: "ja" },
  { disposition: "no-equivalent", dispositionReason: "Not sold there." },
  { disposition: "no-equivalent", dispositionReason: null, languageCode: "ja" },
  {
    productLineId: "2",
    setId: "12",
    setName: "Metal Raiders",
    sealedCoordinates: { productLineId: 2, setNameId: 12, searchName: "Metal Raiders" },
  },
  {
    productLineId: "1",
    sealedCoordinates: { productLineId: 1, setNameId: 2_147_483_647, searchName: 'Time Spiral: "Remastered"' },
  },
];

const mapped = (unitKey: string, place: number): CatalogSyncAcceptedScopeMapping => ({
  scopeRecordId: record,
  providerKey: unitKey.split(":")[0]!,
  unitKey,
  mappingId: `mapping_${place}`,
  mappingVersion: "2026-12-30T00:00:00.000Z",
  reviewStatus: "accepted",
  ...coordinates[place],
});

/** One mapping for each unit, one for the whole provider, one of another scope, and none. */
function mappingSets(): readonly (readonly CatalogSyncAcceptedScopeMapping[])[] {
  const all = coordinates.map((_, place) => units.map((unitKey) => mapped(unitKey, place)));
  const mixed = units.map((unitKey, place) => mapped(unitKey, place % coordinates.length));
  const ofProvider = mixed.map((mapping) => ({ ...mapping, unitKey: "" }));
  const elsewhere = mixed.map((mapping) => ({ ...mapping, scopeRecordId: "scope_two" }));
  return [[], ...all, mixed, ofProvider, [...ofProvider, ...mixed.slice(0, 9)], elsewhere];
}

const kinds: readonly CatalogSyncScopeReferenceKind[] = ["product-line", "series", "expansion", "set", "catalog-item"];
const domains = ["pokemon", " MTG ", "magic", "yugioh", "one-piece", "lorcana", "chess"];
const forms = [null, "single-card", null, "sealed-product", " set "];
const languages = [null, "en", " ja ", null];

function participations(): readonly CatalogSyncScope["providerParticipation"][] {
  const scrydex = units.filter((unitKey) => unitKey.startsWith("scrydex:"));
  const some = (rest: number) => units.filter((_, place) => place % 5 === rest && !scrydex.includes(units[place]!));
  return [
    { excludedUnitKeys: scrydex },
    { excludedUnitKeys: scrydex },
    { selectedUnitKeys: some(0), excludedUnitKeys: scrydex },
    { requiredUnitKeys: [...some(1), " tcgdex:pokemon:none ", ""], excludedUnitKeys: scrydex },
    { requiredUnitKeys: some(2), selectedUnitKeys: some(3), excludedUnitKeys: [...some(3).slice(1), ...scrydex] },
    null,
  ];
}

function asked(): readonly Asked[] {
  const all: Asked[] = [];
  for (const productDomain of domains)
    for (const kind of kinds)
      for (const mappings of mappingSets())
        for (const providerParticipation of participations()) {
          const place = all.length;
          all.push({
            scope: {
              scopeVersion: "catalog-sync-scope-v2",
              productDomain,
              productForm: forms[place % forms.length]!,
              languageCode: languages[place % languages.length]!,
              reference: { kind, scopeRecordId: ` ${record} ` },
              providerParticipation,
            },
            mappings,
          });
        }
  return [
    ...all,
    { ...all[0]!, scope: { ...all[0]!.scope, productDomain: " " } },
    { ...all[0]!, scope: { ...all[0]!.scope, reference: { kind: "set", scopeRecordId: "" } } },
  ];
}

/** The incumbent's plan, or the first unit whose provider it would have asked. */
async function incumbent(versions: readonly Version[], { scope, mappings }: Asked): Promise<unknown> {
  let asks: string | null = null;
  const scrydex = {
    providerKey: "scrydex",
    capabilities: { supportsOptionQueries: true, supportsImportPlanning: true, supportsPayloadFetch: true },
    async planImport({ unitKey }: { unitKey: string }) {
      asks ??= unitKey;
      throw new Error("not asked here");
    },
  } as unknown as ProviderAdapter;
  const unused = async () => {
    throw new Error("not read for a plan");
  };
  const registry = new ProviderAdapterRegistry([
    createReferenceCardsProviderAdapter(),
    createTcgdexProviderAdapter({ loadActiveProfileVersion: unused }),
    createTcgplayerProviderAdapter({ loadProfileVersions: unused }),
    createMtgjsonProviderAdapter(),
    createLorcanajsonProviderAdapter(),
    createLorcastProviderAdapter(),
    createScryfallProviderAdapter(),
    createYgoprodeckProviderAdapter(),
    createYgojsonProviderAdapter(),
    scrydex,
  ]);
  try {
    const plan = await previewCatalogSyncProviderParticipation({
      scope,
      acceptedScopeMappings: mappings,
      providerProfileVersions: versions,
      providerAdapterRegistry: registry,
    });
    return asks ? { asks } : JSON.parse(JSON.stringify({ plan }));
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

describe.skipIf(!binary)("the native plan of a Catalog sync scope", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", () => {
      throw new Error("a plan asks nobody");
    });
  });
  afterAll(() => vi.unstubAllGlobals());

  it.each(Object.keys(rosters))(
    "is the incumbent's, over the profiles: %s",
    async (name) => {
      const versions = rosters[name]!;
      const profiles = versions.map((version) => ({
        unit: unitKeyForCatalogProviderProfileVersion(version),
        record: version,
      }));
      const wanted = asked();
      const run = spawnSync(binary!, [], {
        input: JSON.stringify({ profiles, asked: wanted }),
        encoding: "utf8",
        env: {},
        maxBuffer: 2 ** 30,
      });
      expect([run.status, run.stderr]).toEqual([0, ""]);
      const lines = run.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(wanted.length);
      const seen = new Map<string, number>();
      for (const [place, line] of lines.entries()) {
        const native = JSON.parse(line) as { plan?: { status: string } };
        expect(native, `${name} ${place}: ${JSON.stringify(wanted[place]!.scope)}`).toEqual(
          await incumbent(versions, wanted[place]!),
        );
        const kind = native.plan?.status ?? Object.keys(native)[0]!;
        seen.set(kind, (seen.get(kind) ?? 0) + 1);
      }
      console.info(`${name}: ${JSON.stringify(Object.fromEntries([...seen].sort()))}`);
    },
    600_000,
  );
});
