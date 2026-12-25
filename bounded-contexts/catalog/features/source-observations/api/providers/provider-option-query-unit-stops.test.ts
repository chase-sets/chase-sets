import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogRuntimeDeps } from "../../../../support/authoring-support/runtime-support";
import type { CatalogItemServices } from "../../../catalog-items/api/runtime";
import type { ReferenceDataServices } from "../../../reference-data/api/runtime";
import {
  CatalogIntegrationRolloutControlError,
  createCatalogIntegrationRolloutControlPolicy,
  type CatalogIntegrationRolloutControlConfig,
} from "../governance/catalog-integration-rollout-controls";
import type { ProviderAdapter, ProviderOptionQueryInput } from "../provider-adapters/provider-adapter";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import { createSourceObservationRuntime } from "../runtime";
import { queryProviderIntegrationOptions } from "./provider-option-queries";

const UNITS = [
  { providerKey: "lorcast", ingestionUnitKey: "lorcast:lorcana:set:reference-data", queryKind: "sets" },
  {
    providerKey: "lorcast",
    ingestionUnitKey: "lorcast:lorcana:single-card:reference-data",
    queryKind: "cards",
    parentValue: "1",
  },
  {
    providerKey: "scryfall",
    ingestionUnitKey: "scryfall:mtg:single-card:reference-data",
    queryKind: "cards",
    parentValue: "TSP",
  },
  { providerKey: "ygojson", ingestionUnitKey: "ygojson:yugioh:set:reference-data", queryKind: "sets" },
  {
    providerKey: "ygojson",
    ingestionUnitKey: "ygojson:yugioh:sealed-product:reference-data",
    queryKind: "sealed-products",
    parentValue: "LOB",
  },
] as const;

const LORCAST_SETS = UNITS[0];
const LORCAST_CARDS = UNITS[1];

type UnitStop =
  | "providerApiEmergencyStopUnits"
  | "disabledProviderAdapterUnits"
  | "disabledProviderOptionQueryUnits"
  | "cacheOnlyProviderOptionQueryUnits";
const REFUSING_STOPS: readonly UnitStop[] = [
  "providerApiEmergencyStopUnits",
  "disabledProviderAdapterUnits",
  "disabledProviderOptionQueryUnits",
];

describe("provider option queries for a stopped ingestion unit", () => {
  describe.each(UNITS)("$ingestionUnitKey", (unit) => {
    it("asks the provider while no control names the unit", async () => {
      const provider = recordingProviders();

      const page = await query(unit, {}, provider.registry);

      expect(provider.listOptions).toHaveBeenCalledTimes(1);
      expect(page.cache.source).toBe("live");
    });

    it.each(REFUSING_STOPS)("refuses without a cache read or a request under %s", async (stop) => {
      const provider = recordingProviders();
      const db = cacheDb({ cached: true });

      await expect(query(unit, { [stop]: [unit.ingestionUnitKey] }, provider.registry, db)).rejects.toBeInstanceOf(
        CatalogIntegrationRolloutControlError,
      );

      expect(provider.listOptions).not.toHaveBeenCalled();
      expect(db.query).not.toHaveBeenCalled();
    });

    it("serves only stored options while the unit is cache-only", async () => {
      const provider = recordingProviders();
      const controls = { cacheOnlyProviderOptionQueryUnits: [unit.ingestionUnitKey] };

      const page = await query(unit, controls, provider.registry, cacheDb({ cached: true }));
      expect(page.items.map((item) => item.value)).toEqual(["stored"]);
      expect(page.cache).toMatchObject({ source: "cache", cacheOnly: true });

      await expect(query(unit, controls, provider.registry, cacheDb({ cached: false }))).rejects.toThrow(
        "Provider option query cache is empty for cache-only mode.",
      );
      expect(provider.listOptions).not.toHaveBeenCalled();
    });
  });

  it("holds a unit the query resolves to without naming it", async () => {
    const provider = recordingProviders();

    await expect(
      query(
        { providerKey: "scryfall", queryKind: "cards", parentValue: "TSP" },
        { providerApiEmergencyStopUnits: [UNITS[2].ingestionUnitKey] },
        provider.registry,
      ),
    ).rejects.toBeInstanceOf(CatalogIntegrationRolloutControlError);
    expect(provider.listOptions).not.toHaveBeenCalled();
  });

  it("keeps asking for the provider's other units", async () => {
    const provider = recordingProviders();

    await query(LORCAST_CARDS, { providerApiEmergencyStopUnits: [LORCAST_SETS.ingestionUnitKey] }, provider.registry);

    expect(provider.listOptions).toHaveBeenCalledTimes(1);
  });

  it("keeps the provider-wide stop ahead of any profile read", async () => {
    const listProfileVersions = vi.fn(async () => []);

    await expect(
      queryProviderIntegrationOptions(
        LORCAST_SETS,
        cacheDb({ cached: true }),
        createCatalogIntegrationRolloutControlPolicy({ providerApiEmergencyStop: ["lorcast"] }),
        { listProfileVersions } as never,
        recordingProviders().registry,
      ),
    ).rejects.toBeInstanceOf(CatalogIntegrationRolloutControlError);
    expect(listProfileVersions).not.toHaveBeenCalled();
  });

  describe("when the query names no profile", () => {
    const providers = { providerKey: "lorcast", queryKind: "providers", limit: 200 };

    it.each(REFUSING_STOPS)("leaves the stopped unit out of the provider list under %s", async (stop) => {
      const open = await query(providers, {});
      const stopped = await query(providers, { [stop]: [LORCAST_SETS.ingestionUnitKey] });

      expect(open.items.map((item) => item.label)).toContain("Lorcast Set Reference");
      expect(stopped.items.map((item) => item.label)).toEqual(
        open.items.map((item) => item.label).filter((label) => label !== "Lorcast Set Reference"),
      );
      expect(stopped.cache.cacheKey).not.toBe(open.cache.cacheKey);
    });

    it("keeps a cache-only unit and other stopped providers in the provider list", async () => {
      const open = await query(providers, {});
      const held = await query(providers, {
        cacheOnlyProviderOptionQueryUnits: [LORCAST_SETS.ingestionUnitKey],
        providerApiEmergencyStop: ["scryfall"],
      });

      expect(held.items).toEqual(open.items);
    });

    it("is refused only once every unit of the provider is stopped", async () => {
      const provider = recordingProviders();
      const lorcast = { providerKey: "lorcast", profileKey: "no-such-profile", queryKind: "sets" };
      const sets = LORCAST_SETS.ingestionUnitKey;
      const cards = LORCAST_CARDS.ingestionUnitKey;

      for (const stop of REFUSING_STOPS) {
        await expect(query(lorcast, { [stop]: [sets, cards] }, provider.registry)).rejects.toBeInstanceOf(
          CatalogIntegrationRolloutControlError,
        );
      }
      expect(provider.listOptions).not.toHaveBeenCalled();

      await query(lorcast, { providerApiEmergencyStopUnits: [cards] }, provider.registry);
      expect(provider.listOptions).toHaveBeenCalledTimes(1);
    });

    it("does not fall back to a stopped unit", async () => {
      const provider = recordingProviders();
      const scryfall = { providerKey: "scryfall", profileKey: "no-such-profile", queryKind: "sets" };
      const unitKey = UNITS[2].ingestionUnitKey;

      await query(scryfall, {}, provider.registry);
      expect(provider.listOptions).toHaveBeenCalledTimes(1);

      for (const stop of [...REFUSING_STOPS, "cacheOnlyProviderOptionQueryUnits"] as const) {
        await expect(query(scryfall, { [stop]: [unitKey] }, provider.registry)).rejects.toThrow();
      }
      expect(provider.listOptions).toHaveBeenCalledTimes(1);
    });
  });
});

describe("option lists without a cache for a stopped ingestion unit", () => {
  const TCGDEX_UNIT = "tcgdex:pokemon:single-card:source-observation-import";
  const fetch = vi.fn(async () => Response.json([]));

  beforeEach(() => {
    fetch.mockClear();
    vi.stubGlobal("fetch", fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([...REFUSING_STOPS, "cacheOnlyProviderOptionQueryUnits"] as const)("sends nothing under %s", async (stop) => {
    const services = runtimeServices({ [stop]: [TCGDEX_UNIT, LORCAST_SETS.ingestionUnitKey] });
    const attempts = [
      () => services.listTcgdexLanguages(),
      () => services.listTcgdexSeries({ languageCode: "en" }),
      () => services.listTcgdexExpansions({ languageCode: "en", seriesId: "base" }),
      () => services.listIntegrationOptions(LORCAST_SETS),
    ];

    for (const attempt of attempts) {
      await expect((async () => attempt())()).rejects.toBeInstanceOf(CatalogIntegrationRolloutControlError);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves a stopped unit out of the provider list", async () => {
    const labels = async (config: CatalogIntegrationRolloutControlConfig) =>
      (await runtimeServices(config).listIntegrationOptions({ providerKey: "lorcast", queryKind: "providers" })).map(
        (option) => option.label,
      );

    expect(await labels({})).toContain("Lorcast Set Reference");
    expect(await labels({ providerApiEmergencyStopUnits: [LORCAST_SETS.ingestionUnitKey] })).not.toContain(
      "Lorcast Set Reference",
    );
  });
});

function query(
  input: Parameters<typeof queryProviderIntegrationOptions>[0],
  config: CatalogIntegrationRolloutControlConfig,
  registry = recordingProviders().registry,
  db: ReturnType<typeof cacheDb> | null = null,
) {
  return queryProviderIntegrationOptions(
    { languageCode: "en", ...input },
    db,
    createCatalogIntegrationRolloutControlPolicy(config),
    undefined,
    registry,
  );
}

function recordingProviders() {
  const listOptions = vi.fn(async (_query: ProviderOptionQueryInput) => ({
    items: [{ value: "live", label: "Live" }],
  }));
  const registry = new ProviderAdapterRegistry(
    ["lorcast", "scryfall", "ygojson"].map(
      (providerKey) => ({ providerKey, listOptions }) as unknown as ProviderAdapter,
    ),
  );
  return { listOptions, registry };
}

function cacheDb(input: { cached: boolean }) {
  const now = Date.now();
  const stored = {
    providerKey: "synthetic",
    queryKind: "sets",
    value: "stored",
    label: "Stored",
    description: null,
    parentValue: null,
    imageUrl: null,
    aliases: [],
    metadata: {},
  };
  const row = {
    items_json: [stored],
    fetched_at: new Date(now - 1000),
    expires_at: new Date(now + 60_000),
    stale_until: new Date(now + 60_000),
  };
  return {
    query: vi.fn(async (sql: string) => ({
      rows: (input.cached && sql.includes("FROM catalog_provider_option_query_cache") ? [row] : []) as never[],
    })),
  };
}

function runtimeServices(config: CatalogIntegrationRolloutControlConfig) {
  return createSourceObservationRuntime(
    { db: {} } as CatalogRuntimeDeps,
    {} as CatalogItemServices,
    {} as ReferenceDataServices,
    undefined,
    createCatalogIntegrationRolloutControlPolicy(config),
  );
}
