import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  drainLocalProjectionHandlerSets,
} from "@chase-sets/bounded-context-runtime";
import {
  createTestDatabaseSnapshot,
  type TestDatabaseSnapshot,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as catalogModule } from "../../../../index";
import { seedCatalogDatabase } from "../../../../support/authoring-support/seed";
import { createCatalogServices, type CatalogServices } from "../../../../support/authoring-support/services";
import { seedContext as context } from "../../../../support/seed-support/context";
import { buildCatalogAliasCandidate } from "../../../alias-equivalence/domain/alias";
import { catalogAliasStreamId } from "../../../alias-equivalence/domain/domain";
import type { CatalogItemCommand } from "../../../catalog-items/domain/domain";
import type { ProviderScopeMappingRow } from "../../../provider-scope-mapping/read-model/queries";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateEvent,
} from "../../domain/catalog-merge-candidate";
import { getSourceObservationDetail } from "../../read-model/queries";
import tcgdexCard from "../__fixtures__/tcgdex/normal.json";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../governance/catalog-integration-rollout-controls";
import { unitKeyForCatalogProviderProfileVersion } from "../governance/catalog-integration-impact-analysis";
import { catalogMergeCandidateStreamId, sourceObservationStreamId } from "../source-observation-stream-identity";
import { tcgdexPokemonCardSourceObservationMappingContract } from "../tcgdex-executable-mapping-contract";
import { applyCatalogMergeCandidatePromotion } from "./catalog-merge-candidate-application";
import { buildCatalogMergeCandidatesFromObservations } from "./catalog-merge-candidate-matcher";
import { createPostgresPromotionTargetExclusion } from "./promotion-target-exclusion";
import { requireCatalogProviderSourceObservation } from "./provider-source-observation-normalizer";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const AT = "2026-12-31T00:00:00.000Z";
const SET = "トリプレットビート";
type Card = Readonly<{ name: string; dexId?: readonly number[]; category?: string }>;
/** One artwork numbered above its set's count, which TCGdex gives a rarity in English only. */
const artwork = {
  illustrator: "Synthetic Artist",
  hp: 90,
  retreat: 1,
  attacks: [{ cost: ["Grass"], name: "Synthetic Attack", damage: 40 }],
};
const floragato: Card = { name: "ニャローテ", dexId: [907] };

describeDb("English names of promoted Japanese Pokemon cards (db)", () => {
  let snapshot: TestDatabaseSnapshot | undefined;
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let store: PostgresEventStore;

  beforeAll(async () => {
    snapshot = await createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "pokemon_english_name", async (fresh) => {
      await bootstrapContextDatabase(catalogModule, fresh);
      await seedCatalogDatabase(fresh, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
    });
  });
  beforeEach(async () => {
    pool = await snapshot!.restore();
    services = createCatalogServices(createProjectionAwarePool(pool));
    store = createPostgresEventStore({ pool });
  });
  afterAll(async () => snapshot?.close());

  async function record(
    card: Card,
    revision = 1,
    languageCode = "ja",
    print?: Readonly<{ id: string; rarity?: string }>,
  ) {
    const id = print?.id ?? "SV1a-076";
    const [setId, localId] = id.split("-") as [string, string];
    const observationId = `tcgdex_${languageCode}_${setId}_${localId}_standard`.toLowerCase();
    const observation = requireCatalogProviderSourceObservation({
      contract: tcgdexPokemonCardSourceObservationMappingContract,
      observedAt: AT,
      payload: {
        ...tcgdexCard,
        observationId,
        externalKey: print ? id : `${languageCode}:${id}`,
        sourceUrl: `https://api.tcgdex.net/v2/${languageCode}/cards/${id}`,
        languageCode,
        card: { ...tcgdexCard.card, name: card.name, localId, ...(print ? { rarity: print.rarity ?? null } : {}) },
        set: { id: setId, name: SET },
        mergeIdentity: { ...tcgdexCard.mergeIdentity, setId, cardNumber: localId },
        externalCatalogItemReferences: [],
        catalogHashMaterial: { id, name: card.name, revision },
        sourceImageUrls: [],
        sourcePayload: {
          id,
          localId,
          category: "Pokemon",
          ...(print ? { ...artwork, set: { id: setId, cardCount: { official: 73, total: 1 } } } : {}),
          ...card,
        } as unknown as JsonObject,
      },
    });
    await services.sourceObservations.commandHandler({
      streamId: sourceObservationStreamId(observationId),
      command: { type: "RecordSourceObservation", ...observation },
      context,
    });
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    return observationId;
  }

  const candidateCommands = () =>
    createAggregateCommandHandler({
      eventStore: store,
      codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
      initialState: () => initialCatalogMergeCandidateState,
      evolve: evolveCatalogMergeCandidate,
      decide: decideCatalogMergeCandidate,
    }).commandHandler;

  async function candidateOf(observationId: string): Promise<string> {
    const row = (await getSourceObservationDetail(pool, observationId))!;
    const versions = await services.providerIntegrationProfiles.listProfileVersions("tcgdex");
    const unitKey = unitKeyForCatalogProviderProfileVersion(
      versions.find(
        ({ profileKey, profileVersion }) =>
          profileKey === row.source_profile_key && profileVersion === row.source_profile_version,
      )!,
    );
    const mapping = {
      mapping_id: "map_sv1a",
      scope_record_id: "scope_sv1a",
      provider_key: "tcgdex",
      unit_key: unitKey,
      product_line_id: null,
      series_id: null,
      set_id: null,
      set_name: SET,
      language_coordinates: null,
      confidence: "exact",
      review_status: "accepted",
      provenance: {},
      evidence: {},
      last_actor: null,
      last_reason: null,
      policy_version: "synthetic",
      proposed_at: AT,
      reviewed_at: AT,
      updated_at: AT,
    } as unknown as ProviderScopeMappingRow;
    const batch = buildCatalogMergeCandidatesFromObservations([row], {
      addedAt: AT,
      acceptedScopeMappings: [mapping],
      providerUnitKeyByObservationId: { [observationId]: unitKey },
    });
    expect(batch.exclusions).toEqual([]);
    const { candidateId, snapshot: reviewed } = batch.candidates[0]!;
    await candidateCommands()({
      streamId: catalogMergeCandidateStreamId(candidateId),
      command: { type: "CreateCatalogMergeCandidate", candidateId, snapshot: reviewed, createdAt: AT },
      context,
    });
    return candidateId;
  }

  const apply = (candidateId: string, jobId = "job_first", eventStore = store) =>
    applyCatalogMergeCandidatePromotion(
      {
        deps: {
          db: pool,
          eventStore,
          checkpointStore: createPostgresProjectionStore({ db: pool }),
          promotionTargetExclusion: createPostgresPromotionTargetExclusion({ pool, eventStore }),
        },
        referenceData: services.referenceData,
        profileVersions: services.providerIntegrationProfiles,
        rolloutControlPolicy: createCatalogIntegrationRolloutControlPolicyFromEnv({}),
        applyCandidateCommandAtVersion: async ({ candidateId: id, command, expectedVersion, context: asked }) =>
          (
            await candidateCommands()({
              streamId: catalogMergeCandidateStreamId(id),
              command,
              expectedVersion,
              context: asked,
            })
          ).state,
      },
      {
        candidateId,
        jobId,
        unitId: candidateId,
        approvalReason: "Reviewed synthetic card.",
        context,
      },
    );

  async function promoted(card: Card, languageCode?: string) {
    const observationId = await record(card, 1, languageCode);
    const candidateId = await candidateOf(observationId);
    const result = await apply(candidateId);
    expect(result).toMatchObject({ status: "promoted", appliedMode: "create" });
    return { candidateId, observationId, itemId: result.appliedCatalogItemId! };
  }

  const history = (itemId: string) => readCompleteStream(store, { streamId: `catalog.item-${itemId}` });
  const shownTitles = async (itemId: string) =>
    (await history(itemId))
      .filter(({ eventType }) => eventType === "catalog.catalog-item.display-identity-resolved")
      .map(({ payload }) => (payload as JsonObject).title);
  const project = () =>
    drainLocalProjectionHandlerSets("catalog", pool, [
      ...services.catalogAliases.projectors,
      ...services.items.projectors,
    ]);
  const onItem = (itemId: string, command: CatalogItemCommand) =>
    services.items.commandHandler({ streamId: `catalog.item-${itemId}`, command, context });
  const publish = async (itemId: string) => {
    await project();
    await onItem(itemId, { type: "PublishCatalogItem" });
  };
  const eventCount = async () =>
    Number((await pool.query<{ count: string }>("SELECT count(*) FROM event_store_events")).rows[0]!.count);
  const aliases = async (itemId: string) => {
    await project();
    return services.catalogAliases.listCatalogItemAliases(itemId);
  };

  it.each([
    ["a species", floragato, "Floragato (ニャローテ)"],
    ["a species with a suffix", { name: "ミライドンex", dexId: [1008] }, "Miraidon ex (ミライドンex)"],
  ])("shows %s by its English name, with the Japanese name beside it", async (_, card, title) => {
    const { itemId, observationId } = await promoted(card);

    expect(await shownTitles(itemId)).toEqual([title]);
    const english = title.split(" (")[0]!;
    expect(await aliases(itemId)).toEqual([
      expect.objectContaining({
        alias_text: english,
        alias_language_code: "en",
        source_language_code: "ja",
        alias_type: "official-equivalent",
        review_status: "auto-accepted",
        source_category: "species-card-name",
        observation_id: observationId,
        last_actor: "system",
        evidence: expect.objectContaining({ rule: "species-card-name-v1", dexId: card.dexId }),
      }),
    ]);
    // The Item keeps its own name and language.
    expect((await pool.query("SELECT title, language_code FROM catalog_items")).rows).toEqual([
      { title: card.name, language_code: "ja" },
    ]);
  });

  it.each([
    ["two species", { name: "ピカチュウ&ゼクロムGX", dexId: [25, 644] }],
    ["a regional form", { name: "パルデア ウパー", dexId: [194] }],
    ["a Trainer without a number", { name: "ミカンのまなざし", category: "Trainer" }],
  ])("leaves %s Japanese", async (_, card) => {
    const { itemId } = await promoted(card);
    expect(await shownTitles(itemId)).toEqual([]);
    expect(await aliases(itemId)).toEqual([]);
  });

  it("leaves an English card alone", async () => {
    const { itemId } = await promoted({ name: "Floragato", dexId: [907] }, "en");
    expect(await shownTitles(itemId)).toEqual([]);
    expect(await aliases(itemId)).toEqual([]);
  });

  it("adds the name to an Item that is already public, once, and keeps everything else", async () => {
    const { candidateId, itemId } = await promoted({ name: "ニャローテ" });
    await publish(itemId);
    expect(await shownTitles(itemId)).toEqual([]);
    await record(floragato, 2);
    const before = await history(itemId);

    await expect(apply(candidateId, "job_named")).resolves.toMatchObject({
      status: "promoted",
      appliedCatalogItemId: itemId,
    });

    const written = (await history(itemId)).slice(before.length);
    expect(written.map(({ eventType }) => eventType)).toEqual(["catalog.catalog-item.display-identity-resolved"]);
    expect(written[0]!.payload).toMatchObject({
      catalogItemId: itemId,
      languageCode: "ja",
      title: "Floragato (ニャローテ)",
      displayTemplateKey: null,
    });

    const events = await eventCount();
    await expect(apply(candidateId, "job_again")).resolves.toMatchObject({ status: "skipped-not-eligible" });
    await project();
    await expect(apply(candidateId, "job_once_more")).resolves.toMatchObject({ status: "skipped-not-eligible" });
    expect(await eventCount()).toBe(events);
  });

  it("publishes the name when the unit stopped right after the application was complete", async () => {
    const candidateId = await candidateOf(await record(floragato));
    const stopping: PostgresEventStore = {
      ...store,
      appendToStream: async (input) => {
        if (input.streamId.startsWith("catalog.alias-")) throw new Error("worker stopped");
        return store.appendToStream(input);
      },
    };
    await expect(apply(candidateId, "job_first", stopping)).rejects.toThrow("worker stopped");

    const result = await apply(candidateId);
    expect(result).toMatchObject({ status: "promoted" });
    expect(await shownTitles(result.appliedCatalogItemId!)).toEqual(["Floragato (ニャローテ)"]);
  });

  it.each([
    ["within the step", 1],
    ["and the unit is repeated", 3],
  ])(
    "fills the rarity once when somebody else writes to the Item before its name is published, %s",
    async (_, times) => {
      await record({ name: "Floragato", dexId: [907] }, 1, "en", { id: "sv02-213", rarity: "Illustration rare" });
      const candidateId = await candidateOf(await record(floragato, 1, "ja", { id: "SV1a-076" }));
      let interruptions = 0;
      const interrupted: PostgresEventStore = {
        ...store,
        appendToStream: async (input) => {
          if (
            interruptions < times &&
            input.events.some(({ eventType }) => eventType === "catalog.catalog-item.display-identity-resolved")
          ) {
            interruptions += 1;
            await onItem(input.streamId.replace("catalog.item-", ""), {
              type: "SetCatalogItemTags",
              tags: [`synthetic-${interruptions}`],
            });
          }
          return store.appendToStream(input);
        },
      };

      const first = apply(candidateId, "job_first", interrupted);
      if (times === 3) await expect(first).rejects.toMatchObject({ code: "concurrency_conflict" });
      const itemId = (await first.catch(() => apply(candidateId))).appliedCatalogItemId!;
      expect(interruptions).toBe(times);
      expect(
        (await history(itemId))
          .filter(({ metadata }) => "rarityFromEnglishObservationId" in (metadata ?? {}))
          .map(({ payload }) => (payload as JsonObject).value),
      ).toEqual(["Illustration rare"]);
      expect(await shownTitles(itemId)).toEqual(["Floragato (ニャローテ)"]);
      expect(await aliases(itemId)).toHaveLength(1);
    },
  );

  it("keeps the words of an Item somebody retitled", async () => {
    const { candidateId, itemId } = await promoted({ name: "ニャローテ" });
    await onItem(itemId, {
      type: "ReviseCatalogItemMetadata",
      title: { defaultLocale: "en", values: { en: "Floragato, staff promo" } },
    });
    await record(floragato, 2);
    const events = await eventCount();
    await expect(apply(candidateId, "job_named")).resolves.toMatchObject({ status: "skipped-not-eligible" });
    expect(await eventCount()).toBe(events);
  });

  it("does not bring back a name an operator revoked", async () => {
    const { candidateId, itemId } = await promoted(floragato);
    const [alias] = await aliases(itemId);
    expect((await services.catalogAliases.getSourceObservationAliasCandidate(alias!.alias_hash))?.target_id).toBe(
      itemId,
    );
    await services.catalogAliases.catalogAliasCommandHandler({
      streamId: catalogAliasStreamId(alias!.alias_hash),
      command: { type: "RevokeCatalogAlias", actor: "operator", reason: "Wrong name." },
      context,
    });
    await project();

    await apply(candidateId, "job_after_revoke");
    await apply(candidateId, "job_after_revoke_again");
    expect(await shownTitles(itemId)).toEqual(["Floragato (ニャローテ)", "ニャローテ"]);
    expect((await aliases(itemId)).map(({ review_status }) => review_status)).toEqual(["revoked"]);
  });

  it("revokes its own name when the provider's record no longer settles it", async () => {
    const { candidateId, itemId } = await promoted(floragato);
    await project();
    await record({ name: "ニャローテ", dexId: [906] }, 2);
    await expect(apply(candidateId, "job_corrected")).resolves.toMatchObject({ status: "promoted" });
    expect(await shownTitles(itemId)).toEqual(["Floragato (ニャローテ)", "ニャローテ"]);
    expect((await aliases(itemId)).map(({ review_status }) => review_status)).toEqual(["revoked"]);
  });

  it("shows the English name a person accepted for a card without a number", async () => {
    const { candidateId, itemId } = await promoted({ name: "ミカンのまなざし", category: "Trainer" });
    await publish(itemId);
    const alias = buildCatalogAliasCandidate({
      target: { kind: "catalog-item", targetKey: "card-name", targetId: itemId },
      aliasText: "Synthetic Trainer",
      aliasLanguageCode: "en",
      aliasType: "official-equivalent",
      confidence: "manual",
      reviewStatus: "accepted",
      provenance: {
        providerKey: "operator",
        sourceCategory: "curated-operator-mapping",
        sourceProfileKey: "manual",
        sourceProfileVersion: "1",
        mappingFingerprint: "manual",
      },
    });
    await services.catalogAliases.catalogAliasCommandHandler({
      streamId: catalogAliasStreamId(alias.aliasHash),
      command: { type: "ProposeCatalogAlias", candidate: alias, actor: "operator" },
      context,
    });
    await project();
    await expect(apply(candidateId, "job_named")).resolves.toMatchObject({ status: "promoted" });
    expect(await shownTitles(itemId)).toEqual(["Synthetic Trainer (ミカンのまなざし)"]);
  });

  it("agrees with the display identity job, and keeps the job's words afterwards", async () => {
    const { candidateId, itemId } = await promoted(floragato);
    await publish(itemId);
    await project();
    await pool.query("UPDATE catalog_item_display_identity_recompute_work SET available_at = now()");
    await expect(services.items.processDisplayIdentityRecomputeBatch(context, { limit: 50 })).resolves.toMatchObject({
      failed: 0,
    });
    const shown = await shownTitles(itemId);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toMatch(/^Floragato \(ニャローテ .*\)$/);

    await apply(candidateId, "job_after_words");
    expect(await shownTitles(itemId)).toEqual(shown);
  });
});
