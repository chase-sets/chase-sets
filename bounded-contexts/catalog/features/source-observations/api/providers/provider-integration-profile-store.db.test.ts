import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../../index";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../provider-integration-profiles";
import { createCatalogProviderIntegrationProfileVersionStore } from "./provider-integration-profile-store";
import {
  cloneCatalogProviderProfileVersionForReview,
  retireCatalogProviderProfileVersionForReview,
  updateCatalogProviderProfileVersionForReview,
} from "./provider-profile-review";
import { seedCatalogDatabase } from "../../../../support/authoring-support/seed";
import {
  TCGPLAYER_LORCANA_SEALED_PRODUCT_PROFILE_VERSION,
  TCGPLAYER_LORCANA_SEALED_PRODUCT_PRIOR_PROFILE_VERSION,
} from "./tcgplayer/executable-mapping-contract";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["catalog"] as const;

describeDb("catalog provider integration profile version store db", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "catalog_provider_profile_activation",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.catalog.query(catalogModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it.each(["fresh", "prior-active"])("converges Lorcana sealed versions after two boots from %s", async (initial) => {
    const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
    const unitKey = "tcgplayer:lorcana:sealed-product:source-observation-import";
    if (initial === "prior-active") {
      const prior = catalogProviderIntegrationProfileVersions.find(
        (version) =>
          version.profileKey === "lorcana-sealed-product-sku" &&
          version.profileVersion === TCGPLAYER_LORCANA_SEALED_PRODUCT_PRIOR_PROFILE_VERSION,
      )!;
      await store.seedProfileVersions([
        {
          ...prior,
          lifecycle: "active",
          active: true,
          executableMappingContract: { ...prior.executableMappingContract!, lifecycle: "active" },
        },
      ]);
    }
    async function boot() {
      await bootstrapContextDatabase(catalogModule, pools.catalog);
      await seedCatalogDatabase(pools.catalog, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
      return (await store.listProfileVersions("tcgplayer")).filter(
        (version) => catalogProviderProfileVersionIngestionUnitKey(version) === unitKey,
      );
    }
    const first = await boot();
    expect(
      first
        .filter((version) => version.active && version.lifecycle === "active")
        .map((version) => version.profileVersion),
    ).toEqual([TCGPLAYER_LORCANA_SEALED_PRODUCT_PROFILE_VERSION]);
    expect(
      first.find((version) => version.profileVersion === TCGPLAYER_LORCANA_SEALED_PRODUCT_PRIOR_PROFILE_VERSION),
    ).toMatchObject({ lifecycle: "deprecated", active: false });
    expect(await boot()).toEqual(first);
  });

  it("keeps exactly one active provider profile when activation races seed reconciliation", async () => {
    const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
    const seededVersion = tcgdexVersion("2026.06.03", "active", true);
    const candidateVersion = tcgdexVersion("2026.06.04", "test", false);
    const ingestionUnitKey = catalogProviderProfileVersionIngestionUnitKey(seededVersion);

    await store.seedProfileVersions([seededVersion, candidateVersion]);

    await expect(
      Promise.all([
        store.activateProfileVersion("tcgdex", candidateVersion.profileVersion),
        store.seedProfileVersions([seededVersion]),
      ]),
    ).resolves.toHaveLength(2);

    const activeRows = await pools.catalog.query<{ profile_version: string }>(
      `SELECT profile_version
       FROM catalog_provider_integration_profile_versions
       WHERE provider_key = $1
         AND ingestion_unit_key = $2
         AND active = true
         AND lifecycle = 'active'
       ORDER BY profile_version ASC`,
      [seededVersion.providerKey, ingestionUnitKey],
    );

    expect(activeRows.rows).toHaveLength(1);
    expect(activeRows.rows[0]?.profile_version).toMatch(/^2026\.06\.0[34]$/);
  });

  it("finds every registered profile by its own key or unit, also where profiles share a version", async () => {
    const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
    await store.seedProfileVersions();

    for (const version of catalogProviderIntegrationProfileVersions) {
      const { providerKey, profileKey, profileVersion } = version;
      const ingestionUnitKey = catalogProviderProfileVersionIngestionUnitKey(version);
      for (const selector of [{ profileKey }, { ingestionUnitKey }, { profileKey, ingestionUnitKey }]) {
        expect(
          await store.getProfileVersion(providerKey, profileVersion, selector),
          JSON.stringify({ providerKey, profileVersion, selector }),
        ).toMatchObject({ providerKey, profileKey, profileVersion });
      }
    }
    expect(await store.getProfileVersion("scryfall", "2026.06.19", { profileKey: "unknown" })).toBeNull();
    // Two profiles carry this version, so a request that names neither has no single answer.
    await expect(store.getProfileVersion("scryfall", "2026.06.19")).rejects.toThrow(/multiple profile units/);
  });

  it("deprecates the profile it is asked for, not the first one with that version", async () => {
    const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
    await store.seedProfileVersions();
    const lifecycles = async () =>
      Object.fromEntries((await store.listProfileVersions("scryfall")).map((row) => [row.profileKey, row.lifecycle]));

    await expect(store.deprecateProfileVersion("scryfall", "2026.06.19")).rejects.toThrow(/multiple profile units/);
    expect(await lifecycles()).toEqual({
      "mtg-card-image-evidence": "active",
      "mtg-card-print-reference-data": "active",
    });

    await store.deprecateProfileVersion("scryfall", "2026.06.19", { profileKey: "mtg-card-print-reference-data" });
    expect(await lifecycles()).toEqual({
      "mtg-card-image-evidence": "active",
      "mtg-card-print-reference-data": "deprecated",
    });
  });

  it("keeps an operator's edit of any profile when it seeds again, and writes the others as before", async () => {
    const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
    await store.seedProfileVersions();
    const registered = catalogProviderIntegrationProfileVersions.find(
      (version) => version.profileKey === "lorcana-sealed-product-source-observation",
    )!;
    const edited = {
      ...registered,
      profile: { ...registered.profile, displayName: "Edited by an operator" },
      authoringAudit: {
        createdAt: "2026-12-01T00:00:00.000Z",
        createdByUserId: "usr_test",
        createdForAccountId: "acc_test",
      },
    };
    await store.upsertProfileVersion(edited);
    // A row without an audit is the registry's, whatever it says now.
    const drifted = catalogProviderIntegrationProfileVersions.find(
      (version) => version.profileKey === "mtg-card-print-reference-data",
    )!;
    await store.upsertProfileVersion({
      ...drifted,
      profile: { ...drifted.profile, displayName: "Drifted" },
    });

    const names = async () =>
      new Map(
        (await store.listProfileVersions()).map((row) => [
          `${row.providerKey}/${row.profileKey}@${row.profileVersion}`,
          { displayName: row.profile.displayName, lifecycle: row.lifecycle, active: row.active },
        ]),
      );
    const expected = new Map(
      catalogProviderIntegrationProfileVersions.map((version) => [
        `${version.providerKey}/${version.profileKey}@${version.profileVersion}`,
        {
          displayName: version === registered ? "Edited by an operator" : version.profile.displayName,
          lifecycle: version.lifecycle,
          active: version.active,
        },
      ]),
    );
    await store.seedProfileVersions();
    expect(await names()).toEqual(expected);
    await store.seedProfileVersions();
    expect(await names()).toEqual(expected);
    expect(
      await store.getProfileVersion("scrydex", registered.profileVersion, { profileKey: registered.profileKey }),
    ).toMatchObject({ authoringAudit: { createdByUserId: "usr_test" } });
  });

  describe("a change that waits for another change of the same version", () => {
    const current = tcgdexVersion("2026.06.03", "active", true);
    const prior = tcgdexVersion("2026.06.02", "deprecated", false);
    const draft = tcgdexVersion("2026.06.04", "draft", false);

    /** Starts both while the provider's write lock is taken, so `second` starts before `first` has written. */
    async function overlap<TFirst, TSecond>(first: () => Promise<TFirst>, second: () => Promise<TSecond>) {
      const holder = await pools.catalog.connect();
      const started: Promise<unknown>[] = [];
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          "catalog_provider_profile_versions:tcgdex",
        ]);
        for (const start of [first, second]) {
          started.push(start());
          await vi.waitFor(
            async () => {
              const waiting = await holder.query<{ count: number }>(
                `SELECT count(*)::int AS count FROM pg_locks
                 WHERE locktype = 'advisory' AND NOT granted
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
              );
              expect(waiting.rows[0]?.count).toBe(started.length);
            },
            { timeout: 20_000, interval: 20 },
          );
        }
        await holder.query("COMMIT");
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await Promise.allSettled(started);
      }
      return Promise.allSettled(started) as Promise<[PromiseSettledResult<TFirst>, PromiseSettledResult<TSecond>]>;
    }

    async function setUp() {
      const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
      await store.seedProfileVersions([prior, current, draft]);
      const states = async () =>
        Object.fromEntries(
          (await store.listProfileVersions("tcgdex")).map((row) => [row.profileVersion, [row.lifecycle, row.active]]),
        );
      expect(await states()).toEqual({
        "2026.06.02": ["deprecated", false],
        "2026.06.03": ["active", true],
        "2026.06.04": ["draft", false],
      });
      return { store, states };
    }

    it.each(["activateProfileVersion", "rollbackProfileVersion"] as const)(
      "does not retire a version that %s has just made active",
      async (activate) => {
        const { store, states } = await setUp();

        const [activated, retired] = await overlap(
          () => store[activate]("tcgdex", prior.profileVersion),
          () =>
            retireCatalogProviderProfileVersionForReview({
              store,
              providerKey: "tcgdex",
              profileVersion: prior.profileVersion,
            }),
        );

        expect(await states()).toEqual({
          "2026.06.02": ["active", true],
          "2026.06.03": ["deprecated", false],
          "2026.06.04": ["draft", false],
        });
        expect(activated.status).toBe("fulfilled");
        expect(retired).toMatchObject({
          status: "rejected",
          reason: { message: expect.stringContaining("must be deactivated before retirement") },
        });
      },
    );

    const renamed = { ...draft, profile: { ...draft.profile, displayName: "Renamed meanwhile" } };

    it("deprecates a version with the edit that was saved meanwhile", async () => {
      const { store } = await setUp();
      const results = await overlap(
        () => store.upsertProfileVersion(renamed),
        () => store.deprecateProfileVersion("tcgdex", draft.profileVersion),
      );
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await store.getProfileVersion("tcgdex", draft.profileVersion)).toMatchObject({
        lifecycle: "deprecated",
        profile: { displayName: "Renamed meanwhile" },
      });
    });

    it("retires a version with the edit that was saved meanwhile", async () => {
      const { store } = await setUp();
      const results = await overlap(
        () => store.upsertProfileVersion(renamed),
        () =>
          retireCatalogProviderProfileVersionForReview({
            store,
            providerKey: "tcgdex",
            profileVersion: draft.profileVersion,
          }),
      );
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await store.getProfileVersion("tcgdex", draft.profileVersion)).toMatchObject({
        lifecycle: "retired",
        profile: { displayName: "Renamed meanwhile" },
      });
    });

    it("updates a version on top of the edit that was saved meanwhile", async () => {
      const { store } = await setUp();
      const results = await overlap(
        () => store.upsertProfileVersion(renamed),
        () =>
          updateCatalogProviderProfileVersionForReview({
            store,
            providerKey: "tcgdex",
            profileVersion: draft.profileVersion,
            patch: { lifecycle: "test" },
          }),
      );
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await store.getProfileVersion("tcgdex", draft.profileVersion)).toMatchObject({
        lifecycle: "test",
        profile: { displayName: "Renamed meanwhile" },
      });
    });
  });

  describe("a version an operator activated", () => {
    const operatorVersion = "2026.12.28-operator";
    const audit = {
      createdAt: "2026-12-01T00:00:00.000Z",
      createdByUserId: "usr_test",
      createdForAccountId: "acc_test",
    };

    async function activateOperatorCopy(builtIn: CatalogProviderIntegrationProfileVersionRecord) {
      const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
      const { providerKey, profileKey, profileVersion } = builtIn;
      await cloneCatalogProviderProfileVersionForReview({
        store,
        providerKey,
        profileKey,
        profileVersion,
        targetProfileVersion: operatorVersion,
        lifecycle: "test",
        audit,
      });
      await store.activateProfileVersion(providerKey, operatorVersion, { profileKey });
    }

    async function lifecycles(providerKey: string, ingestionUnitKey: string) {
      const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
      return Object.fromEntries(
        (await store.listProfileVersions(providerKey))
          .filter((row) => catalogProviderProfileVersionIngestionUnitKey(row) === ingestionUnitKey)
          .map((row) => [
            row.profileVersion,
            [row.lifecycle, row.active, row.executableMappingContract?.lifecycle].join(" "),
          ]),
      );
    }

    async function reportedBy(seed: () => Promise<unknown>) {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        await seed();
        return log.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.includes("catalog-provider-profile-built-in-not-activated"))
          .map((line) => JSON.parse(line) as unknown);
      } finally {
        log.mockRestore();
      }
    }

    it.each([
      ["tcgdex", "pokemon-tcg"],
      ["scryfall", "mtg-card-image-evidence"],
      ["scryfall", "mtg-card-print-reference-data"],
    ])("stays active when the built-in %s %s is loaded again", async (providerKey, profileKey) => {
      const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
      await store.seedProfileVersions();
      const builtIn = catalogProviderIntegrationProfileVersions.find(
        (version) => version.providerKey === providerKey && version.profileKey === profileKey,
      )!;
      const ingestionUnitKey = catalogProviderProfileVersionIngestionUnitKey(builtIn);
      await activateOperatorCopy(builtIn);
      const expected = {
        [builtIn.profileVersion]: "deprecated false deprecated",
        [operatorVersion]: "active true active",
      };
      expect(await lifecycles(providerKey, ingestionUnitKey)).toEqual(expected);

      for (let load = 1; load <= 2; load += 1) {
        expect(await reportedBy(() => store.seedProfileVersions())).toEqual([
          {
            event: "catalog-provider-profile-built-in-not-activated",
            providerKey,
            ingestionUnitKey,
            builtInProfileKey: profileKey,
            builtInProfileVersion: builtIn.profileVersion,
            firstLoad: false,
            activeProfileKey: profileKey,
            activeProfileVersion: operatorVersion,
          },
        ]);
        expect(await lifecycles(providerKey, ingestionUnitKey)).toEqual(expected);
      }
    });

    it("stays active when a release brings a newer built-in, until an operator activates that one", async () => {
      const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
      const first = tcgdexVersion("2026.06.03", "active", true);
      const newer = tcgdexVersion("2026.12.29", "active", true);
      const ingestionUnitKey = catalogProviderProfileVersionIngestionUnitKey(first);
      await store.seedProfileVersions([first]);
      await activateOperatorCopy(first);

      expect(await reportedBy(() => store.seedProfileVersions([newer]))).toMatchObject([
        { builtInProfileVersion: "2026.12.29", firstLoad: true, activeProfileVersion: operatorVersion },
      ]);
      expect(await lifecycles("tcgdex", ingestionUnitKey)).toEqual({
        "2026.06.03": "deprecated false deprecated",
        "2026.12.29": "deprecated false deprecated",
        [operatorVersion]: "active true active",
      });

      await store.activateProfileVersion("tcgdex", "2026.12.29");
      expect(await reportedBy(() => store.seedProfileVersions([newer]))).toEqual([]);
      expect(await lifecycles("tcgdex", ingestionUnitKey)).toEqual({
        "2026.06.03": "deprecated false deprecated",
        "2026.12.29": "active true active",
        [operatorVersion]: "deprecated false deprecated",
      });
    });

    it("satisfies the check for an active profile under a profile key of its own", async () => {
      const store = createCatalogProviderIntegrationProfileVersionStore(pools.catalog);
      const builtIn = tcgdexVersion("2026.06.03", "active", true);
      const own = tcgdexVersion(operatorVersion, "test", false);
      await store.seedProfileVersions([builtIn]);
      await store.upsertProfileVersion({
        ...own,
        profileKey: "pokemon-operator",
        executableMappingContract: { ...own.executableMappingContract!, profileKey: "pokemon-operator" },
        authoringAudit: audit,
      });
      await store.activateProfileVersion("tcgdex", operatorVersion);

      await store.seedProfileVersions([builtIn]);
      expect(await lifecycles("tcgdex", catalogProviderProfileVersionIngestionUnitKey(builtIn))).toEqual({
        "2026.06.03": "deprecated false deprecated",
        [operatorVersion]: "active true active",
      });
    });
  });
});

function tcgdexVersion(
  profileVersion: string,
  lifecycle: CatalogProviderIntegrationProfileVersionRecord["lifecycle"],
  active: boolean,
): CatalogProviderIntegrationProfileVersionRecord {
  const base = catalogProviderIntegrationProfileVersions.find((candidate) => candidate.providerKey === "tcgdex");
  if (!base) {
    throw new Error("Expected seeded TCGdex profile version.");
  }

  return {
    ...base,
    profileVersion,
    lifecycle,
    active,
    executableMappingContract: base.executableMappingContract
      ? {
          ...base.executableMappingContract,
          profileVersion,
          lifecycle,
        }
      : undefined,
  };
}
