import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { unitKeyForCatalogProviderProfileVersion } from "../governance/catalog-integration-impact-analysis";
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
import { createScrydexOnePieceProviderAdapter } from "./scrydex/adapter";
import type { ScrydexCountEvidence, ScrydexCountQuery } from "../../../scope-sync-batches/domain/count-acquisition";
import type { CatalogProviderIntegrationProfileVersionReader } from "../source-observation-runtime-contracts";
import { createTcgdexProviderAdapter } from "./tcgdex/adapter";
import { createTcgplayerProviderAdapter } from "./tcgplayer/adapter";
import { createYgojsonProviderAdapter } from "./ygojson/adapter";
import { createYgoprodeckProviderAdapter } from "./ygoprodeck/adapter";

// Opt in with the path of the built example `catalog_sync_scope_planner_parity`.
const binary = process.env.CATALOG_SYNC_SCOPE_PLANNER_BINARY;

type Version = CatalogProviderIntegrationProfileVersionRecord;
type Asked = Readonly<{
  scope: CatalogSyncScope;
  mappings: readonly CatalogSyncAcceptedScopeMapping[];
  /** As a set's own page asks. */
  offerExtensionCards?: boolean;
}>;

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
  {
    setName: "Romance Dawn",
    languageCode: "ja",
    sealedCoordinates: { productLineId: 68, setNameId: 3188, searchName: "Romance Dawn" },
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
  const some = (rest: number) => units.filter((_, place) => place % 5 === rest);
  return [
    { excludedUnitKeys: scrydex },
    {},
    { selectedUnitKeys: some(0) },
    { requiredUnitKeys: [...some(1), " tcgdex:pokemon:none ", ""] },
    { requiredUnitKeys: some(2), selectedUnitKeys: some(3), excludedUnitKeys: some(3).slice(1) },
    null,
  ];
}

function asked(): readonly Asked[] {
  const all: Asked[] = [];
  for (const productDomain of domains)
    for (const kind of kinds)
      for (const mappings of mappingSets())
        for (const providerParticipation of participations()) {
          const place = all.length / 2;
          const scope = {
            scopeVersion: "catalog-sync-scope-v2" as const,
            productDomain,
            productForm: forms[place % forms.length]!,
            languageCode: languages[place % languages.length]!,
            reference: { kind, scopeRecordId: ` ${record} ` },
            providerParticipation,
          };
          all.push({ scope, mappings }, { scope, mappings, offerExtensionCards: true });
        }
  return [
    ...all,
    { ...all[0]!, scope: { ...all[0]!.scope, productDomain: " " } },
    { ...all[0]!, scope: { ...all[0]!.scope, reference: { kind: "set", scopeRecordId: "" } } },
  ];
}

const NOW = "2026-12-30T12:00:00.000Z";
type Counted = Record<string, ScrydexCountEvidence>;

/** What Catalog counted of a set at Scrydex: of some a page, of some several, and of the others nothing. */
function evidence(query: ScrydexCountQuery): ScrydexCountEvidence | null {
  const pageSize = query.kind === "sealed" ? 100 : 250;
  const totalCount = [0, pageSize, pageSize + 1, null, 1099][query.parentValue.length % 5]!;
  if (totalCount === null) return null;
  return {
    ...{ query, validationKind: "page-1-count", sourceId: "count_" + query.unitKey, totalCount, pageSize },
    ...{ returnedPage: 1, returnedItemCount: Math.min(totalCount, pageSize) },
    ...{ observedAt: "2026-12-30T11:50:00.000Z", expiresAt: "2026-12-30T12:05:00.000Z" },
  };
}

const KINDS: Readonly<Record<string, string>> = {
  "one-piece cards": "OnePieceCards",
  "lorcana cards": "LorcanaCards",
  "one-piece sealed": "OnePieceSealed",
};

/**
 * The incumbent's plan, with the counts it read and those it found. Scrydex has no credentials here, so nobody asks
 * for the credits that are left. Native never does, and says that it does not know.
 */
async function incumbent(versions: readonly Version[], { scope, mappings, offerExtensionCards }: Asked) {
  const counts: Counted = {};
  const needs = new Map<string, readonly string[]>();
  const scrydex = createScrydexOnePieceProviderAdapter({
    now: () => new Date(NOW),
    profileVersions: {
      listProfileVersions: async () => versions.filter((one) => one.providerKey === "scrydex"),
    } as unknown as CatalogProviderIntegrationProfileVersionReader,
    countReader: {
      read: async (query) => {
        const kind = KINDS[`${query.productDomain} ${query.kind}`]!;
        needs.set(query.unitKey, [
          ...[query.unitKey, query.profileKey, query.profileVersion, kind, query.languageCode, query.parentValue],
        ]);
        const found = evidence(query);
        if (found) counts[query.unitKey] = found;
        return found;
      },
    },
  });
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
      offerExtensionCards,
    });
    const units = plan.units.map((unit) =>
      unit.providerKey === "scrydex" && unit.estimate.usageCheckState
        ? {
            ...unit,
            estimate: {
              ...unit.estimate,
              usageCheckState: "unknown",
              creditDiagnostic: null,
              degradedDiagnostic: null,
            },
          }
        : unit,
    );
    const said = { needs: units.flatMap((unit) => [needs.get(unit.unitKey) ?? []]).filter((one) => one.length) };
    return { counts, says: JSON.parse(JSON.stringify({ ...said, plan: { ...plan, units } })) as unknown };
  } catch (error) {
    return { counts, says: { refused: (error as Error).message } };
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
      const theirs: Awaited<ReturnType<typeof incumbent>>[] = [];
      for (const one of wanted) theirs.push(await incumbent(versions, one));
      const run = spawnSync(binary!, [], {
        input: JSON.stringify({ profiles, asked: wanted.map((one, n) => ({ ...one, counts: theirs[n]!.counts })) }),
        encoding: "utf8",
        env: {},
        maxBuffer: 2 ** 30,
      });
      expect([run.status, run.stderr]).toEqual([0, ""]);
      const lines = run.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(wanted.length);
      const seen = new Map<string, number>();
      for (const [place, line] of lines.entries()) {
        const native = JSON.parse(line) as {
          plan?: { status: string; estimate: { creditConsumingProviders: unknown[] } };
        };
        expect(native, `${name} ${place}: ${JSON.stringify(wanted[place]!.scope)}`).toEqual(theirs[place]!.says);
        const paid = native.plan?.estimate.creditConsumingProviders.length ? " and paid" : "";
        const kind = (native.plan?.status ?? Object.keys(native)[0]!) + paid;
        seen.set(kind, (seen.get(kind) ?? 0) + 1);
      }
      // What only a page is offered is there to be compared.
      const isOffered = ({ offerExtensionCards }: Asked, place: number) =>
        offerExtensionCards === true && lines[place] !== lines[place - 1];
      expect(wanted.filter(isOffered).length).toBeGreaterThan(0);
      console.info(`${name}: ${JSON.stringify(Object.fromEntries([...seen].sort()))}`);
    },
    600_000,
  );
});
