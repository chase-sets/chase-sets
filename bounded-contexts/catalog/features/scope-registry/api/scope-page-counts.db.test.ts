import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { createProviderScopeMappingRuntime } from "../../provider-scope-mapping/api/runtime";
import { rebuildSourceObservationIntegrationScopeSummaries } from "../../source-observations/read-model/integration-scope-summary";
import type { CatalogScopeJourneyResponse } from "../ui/contracts";
import { catalogScopeRegistryRoutes } from "./route";
import { createCatalogScopeRegistryRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;

const setId = "ref_set_ltr";
const setName = "The Lord of the Rings: Tales of Middle-earth";

// SYNTHETIC rows in the shapes MTGJSON and Scryfall leave: an MTGJSON card
// carries its set's name and no set id, while the set's mapping holds its code.
describeDb("a set's page counts its cards", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "scope_page_counts_14515");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).catalog;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(catalogModule.schemaSql);
    await insertScope(setId, setName);
    await insertMapping("mtgjson", { setName: "LTR" });
    await insertMapping("scryfall", { setId: "scryfall-ltr-id" });
  });

  afterAll(async () => {
    await closeMultiContextTestPools({ catalog: pool });
  });

  async function insertScope(id: string, name: string) {
    await pool.query(
      `INSERT INTO catalog_scope_records
        (scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id, reference_record_key, name, lifecycle_status, language_editions)
       VALUES ($1, 'magic', 'set', 'set', $1, $1, $2, 'active', '["en"]'::jsonb)`,
      [id, name],
    );
  }

  async function insertMapping(providerKey: string, coordinates: { setId?: string; setName?: string }) {
    await pool.query(
      `INSERT INTO catalog_provider_scope_mappings
        (mapping_id, scope_record_id, provider_key, unit_key, set_id, set_name, confidence, review_status, policy_version)
       VALUES ($1, $2, $1, 'magic-cards', $3, $4, 'exact', 'accepted', 'v1')`,
      [providerKey, setId, coordinates.setId ?? null, coordinates.setName ?? null],
    );
  }

  async function insertObservation(id: string, providerKey: string, kind = "magic-card-printing") {
    const normalized = {
      kind,
      setId: providerKey === "scryfall" ? "scryfall-ltr-id" : null,
      setName,
    };
    await pool.query(
      `INSERT INTO catalog_source_observations (
         observation_id, provider_key, external_key, source_url, language_code, source_record_hash,
         observed_at, source_profile_key, source_profile_version, source_mapping_fingerprint, normalized, source_payload
       ) VALUES ($1, $2, $1, 'https://synthetic.invalid/observation', 'en', $1, now(), 'magic', 'v1', 'synthetic', $3::jsonb, '{}'::jsonb)`,
      [id, providerKey, JSON.stringify(normalized)],
    );
    await rebuildSourceObservationIntegrationScopeSummaries(
      pool,
      [
        {
          providerKey,
          languageCode: "en",
          productLineId: "",
          seriesId: "",
          expansionId: normalized.setId ?? setName,
        },
      ],
      new Date().toISOString(),
    );
  }

  async function insertCandidate(
    id: string,
    status: string,
    members: readonly (readonly [id: string, providerKey: string, kind?: string])[],
    options: { appliedItemId?: string; productForm?: string; scopeRecordId?: string } = {},
  ) {
    await pool.query(
      `INSERT INTO catalog_merge_candidates (
         candidate_id, scope_record_id, identity_fingerprint, status, identity_json, promotion_intent, applied_catalog_item_id
       ) VALUES ($1, $2, $1, $3, $4::jsonb, 'create-catalog-item', $5)`,
      [
        id,
        options.scopeRecordId ?? setId,
        status,
        JSON.stringify({ productForm: options.productForm ?? "card-printing" }),
        options.appliedItemId ?? null,
      ],
    );
    for (const [observationId, providerKey, kind] of members) {
      await insertObservation(observationId, providerKey, kind);
      await pool.query(
        `INSERT INTO catalog_merge_candidate_observations (
           candidate_id, observation_id, provider_key, external_key, source_record_hash,
           source_profile_key, source_profile_version, source_mapping_fingerprint, observed_at, added_at
         ) VALUES ($1, $2, $3, $2, $2, 'magic', 'v1', 'synthetic', now(), now())`,
        [id, observationId, providerKey],
      );
    }
  }

  /** One card both providers know. */
  function card(id: string, status: string, options: { appliedItemId?: string; scopeRecordId?: string } = {}) {
    return insertCandidate(
      id,
      status,
      [
        [`${id}-mtgjson`, "mtgjson"],
        [`${id}-scryfall`, "scryfall"],
      ],
      options,
    );
  }

  async function overview() {
    const app = new Hono<CatalogAuthoringEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { permissions: ["catalog.view"] });
      await next();
    });
    app.route("/", catalogScopeRegistryRoutes(createCatalogScopeRegistryRuntime({ db: pool })));
    const response = await app.request(`/${setId}/journey`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as CatalogScopeJourneyResponse;
    const status = (key: string) => body.overview.stages.find((stage) => stage.key === key)?.status;
    return { ...body.overview, candidates: status("candidates"), promotion: status("promotion") };
  }

  async function coverage() {
    const runtime = createProviderScopeMappingRuntime({ db: pool } as unknown as Parameters<
      typeof createProviderScopeMappingRuntime
    >[0]);
    const matrix = await runtime.getScopeCoverageMatrix(setId);
    return Object.fromEntries(
      matrix!.providers.map((provider) => [
        provider.providerKey,
        [provider.syncedObservations, provider.promotedObservations],
      ]),
    );
  }

  it("names the blocked cards of a set and asks for review", async () => {
    await card("applied", "promoted", { appliedItemId: "itm_applied" });
    await card("blocked-1", "has-conflicts");
    await card("blocked-2", "has-conflicts");

    expect(await overview()).toMatchObject({
      condition: "conflict",
      candidates: "current",
      promotion: "upcoming",
      complete: false,
      cards: { total: 3, ready: 0, blocked: 2, stale: 0, promoted: 1 },
    });
  });

  it("reads a set whose cards are all promoted as complete, whatever its own candidate says", async () => {
    await card("applied-1", "promoted", { appliedItemId: "itm_1" });
    await card("applied-2", "promoted", { appliedItemId: "itm_2" });
    await insertCandidate("the-set", "ready", [["set-mtgjson", "mtgjson", "magic-set-reference"]], {
      productForm: "magic-set-reference",
    });

    expect(await overview()).toMatchObject({
      condition: "ready",
      candidates: "complete",
      promotion: "complete",
      complete: true,
      cards: { total: 2, ready: 0, blocked: 0, stale: 0, promoted: 2 },
    });
  });

  it("counts a provider's stored and promoted observations when its mapping holds the set's code", async () => {
    await card("applied-1", "promoted", { appliedItemId: "itm_1" });
    await card("applied-2", "promoted", { appliedItemId: "itm_2" });
    await card("blocked", "has-conflicts");
    // The observation of the set itself is stored too, and is never promoted.
    await insertCandidate("the-set", "ready", [["set-mtgjson", "mtgjson", "magic-set-reference"]], {
      productForm: "magic-set-reference",
    });

    expect(await coverage()).toEqual({ mtgjson: [4, 2], scryfall: [3, 2] });
  });

  it("counts ready cards, approved ones without an application, and stale ones that still hold evidence", async () => {
    await card("ready", "ready");
    await card("approved", "promoted");
    await card("stale", "stale");
    // Another candidate took over its observations.
    await insertCandidate("superseded", "stale", []);
    await card("rejected", "rejected");
    await insertScope("ref_set_other", "Another set");
    await card("elsewhere", "has-conflicts", { scopeRecordId: "ref_set_other" });

    expect(await overview()).toMatchObject({
      condition: "conflict",
      candidates: "current",
      promotion: "current",
      complete: false,
      cards: { total: 4, ready: 2, blocked: 0, stale: 1, promoted: 0 },
    });
  });

  it("keeps a candidate that mixes a card with the set's own observation", async () => {
    await insertCandidate(
      "mixed",
      "has-conflicts",
      [
        ["mixed-set", "mtgjson", "magic-set-reference"],
        ["mixed-card", "scryfall"],
      ],
      { productForm: "magic-set-reference" },
    );

    expect((await overview()).cards).toMatchObject({ total: 1, blocked: 1 });
  });

  it("has no finished step before the first card arrives", async () => {
    expect(await overview()).toMatchObject({
      candidates: "upcoming",
      promotion: "upcoming",
      complete: false,
      cards: { total: 0, ready: 0, blocked: 0, stale: 0, promoted: 0 },
    });
    expect(await coverage()).toEqual({ mtgjson: [0, 0], scryfall: [0, 0] });
  });

  it("counts stored observations that no candidate holds yet when the mapping names them", async () => {
    await insertObservation("early-1", "scryfall");
    await insertObservation("early-2", "scryfall");

    expect(await coverage()).toEqual({ mtgjson: [0, 0], scryfall: [2, 0] });
  });
});
