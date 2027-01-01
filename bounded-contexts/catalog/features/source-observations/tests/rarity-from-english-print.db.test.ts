import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectionAwarePool, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { catalogMergeCandidateTargetId } from "../api/promotion/catalog-merge-candidate-application";
import { gatherMergeCandidates } from "./gathered-merge-candidates.test-support";
import { usePromotionPictures } from "./promotion-picture-fixture";
import { useSeededCatalogDatabase } from "./seeded-catalog-database";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}

const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_catalog_operator", forAccountId: "acc_identity_system" },
} as EventStoreContext;

/** Palafin ex as TCGdex has it in both languages, but for its texts. */
const palafin = {
  category: "Pokemon",
  illustrator: "Shinya Komatsu",
  hp: 340,
  retreat: 2,
  attacks: [{ cost: ["Water"], name: "Giga Impact", damage: 250 }],
  variants: { firstEdition: false, holo: true, normal: false, reverse: false, wPromo: false },
};
const sets = {
  ja: {
    id: "SV8a",
    name: "Synthetic Japanese set",
    releaseDate: "2024-12-06",
    cardCount: { official: 187, total: 2 },
    cards: [
      // No such numbers exist, so the list of Japanese rarities has none for them.
      { ...palafin, id: "SV8a-307", localId: "307", name: "Palafin ex (ja)" },
      // Nobody else drew this one, so it has no English print.
      { ...palafin, id: "SV8a-308", localId: "308", name: "Another card (ja)", illustrator: "Synthetic Artist" },
    ],
  },
  en: {
    id: "sv08.5",
    name: "Prismatic Evolutions",
    releaseDate: "2025-01-17",
    cardCount: { official: 131, total: 1 },
    cards: [{ ...palafin, id: "sv08.5-151", localId: "151", name: "Palafin ex", rarity: "Special illustration rare" }],
  },
};

const plainCards: ((typeof sets.ja.cards)[number] & { rarity?: string })[] = sets.ja.cards;
/** The same card with its printed name and the number that settles its English one. */
const namedCard = { ...plainCards[0]!, name: "イルカマンex", dexId: [964] };

(databaseBaseUrl ? describe : describe.skip)("a Japanese art rare without a rarity (db)", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let store: ReturnType<typeof createPostgresEventStore>;
  let scopeRecordId: string;
  const pictures = usePromotionPictures();

  useSeededCatalogDatabase(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "catalog_english_rarity", prepare),
    (fresh) => {
      pool = fresh.pool;
      services = createCatalogServices(createProjectionAwarePool(pool), { catalogAssetStorage: pictures.storage });
      store = createPostgresEventStore({ pool });
    },
  );

  beforeEach(async () => {
    sets.ja.cards = plainCards;
    const scope = await pool.query<{ scope_record_id: string; name: string }>(
      `SELECT scope_record_id, name FROM catalog_scope_records
        WHERE product_domain = 'pokemon' AND scope_kind = 'expansion' AND name <> 'Prismatic Evolutions'
        ORDER BY name LIMIT 1`,
    );
    scopeRecordId = scope.rows[0]!.scope_record_id;
    sets.ja.name = scope.rows[0]!.name;
    await pool.query(
      `INSERT INTO catalog_provider_scope_mappings
         (mapping_id, scope_record_id, provider_key, unit_key, set_id, set_name, confidence, review_status, policy_version)
       VALUES ('mapping_ja', $1, 'tcgdex', 'tcgdex:pokemon:single-card:source-observation-import', 'SV8a', $2, 'exact', 'accepted', 'v1')`,
      [scopeRecordId, sets.ja.name],
    );
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const [, , language, kind, id] = new URL(String(input)).pathname.split("/");
      const { cards, ...set } = sets[language as "ja" | "en"];
      if (kind === "sets")
        return Response.json({
          ...set,
          serie: { id: "sv", name: "Scarlet & Violet" },
          cards: cards.map((card) => ({ id: card.id, localId: card.localId, name: card.name })),
        });
      const card = cards.find((entry) => entry.id === id);
      if (kind !== "cards" || !card) throw new Error(`Unexpected synthetic TCGdex request: ${String(input)}`);
      return Response.json({ ...card, set: { id: set.id, name: set.name, cardCount: set.cardCount } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const project = () => drainLocalProjectionHandlerSets("catalog", pool, services.projectors);

  async function work<T extends { status: string }>(read: () => Promise<T | null>, turn: () => Promise<unknown>) {
    let latest: T | null = null;
    await expect
      .poll(
        async () => {
          latest = await read();
          if (latest && !["queued", "running"].includes(latest.status)) return latest.status;
          await turn();
          await project();
          return latest?.status;
        },
        { interval: 100, timeout: 30_000 },
      )
      .toBe("completed");
    return latest! as T;
  }

  async function importSet(language: "ja" | "en", generatesCandidates = language === "ja") {
    const { jobId } = await services.sourceObservations.enqueueIntegrationJob({
      action: "import",
      scope: { provider: "tcgdex", language, setId: sets[language].id },
      context,
    });
    await work(
      () => services.sourceObservations.getIntegrationJob(jobId, context),
      () =>
        services.sourceObservations.processNextIntegrationJob({ claimOwnerId: "rarity-importer", claimTtlMs: 30_000 }),
    );
    await project();
    if (!generatesCandidates) return;
    // A sync of the scope does this itself, and keeps the candidates already promoted.
    await gatherMergeCandidates(pool, context, { language: "ja" });
    await project();
  }

  async function promoteAll() {
    const { jobId } = await services.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    const job = await work(
      () => services.sourceObservations.getCatalogMergeCandidateBulkJob(jobId, context),
      () =>
        services.sourceObservations.processNextBulkReviewJob({ claimOwnerId: "rarity-promoter", claimTtlMs: 30_000 }),
    );
    return job.result;
  }

  async function itemOf(collectorNumber: string) {
    const { rows } = await pool.query<{ candidate_id: string }>(
      "SELECT candidate_id FROM catalog_merge_candidates WHERE identity_json->>'collectorNumber' = $1",
      [collectorNumber],
    );
    return `catalog.item-${catalogMergeCandidateTargetId(rows[0]!.candidate_id)}`;
  }
  const publish = (streamId: string) =>
    services.items.commandHandler({ streamId, command: { type: "PublishCatalogItem" }, context });

  it("fills the drafts that have an English print once that set is imported, and lets them be published", async () => {
    await importSet("ja");
    expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
    const known = await itemOf("307");
    const unknown = await itemOf("308");
    await expect(publish(known)).rejects.toMatchObject({ missingFieldIds: ["fld_seed_rarity"] });

    await importSet("en");
    const before = await readCompleteStream(store, { streamId: known });
    const others = await readCompleteStream(store, { streamId: unknown });
    expect(await promoteAll()).toMatchObject({ promoted: 1, skippedNotEligible: 1, failed: 0 });

    const added = (await readCompleteStream(store, { streamId: known })).slice(before.length);
    expect(added).toMatchObject([
      {
        eventType: "catalog.catalog-item.field-value-set",
        payload: { fieldId: "fld_seed_rarity", value: "Special illustration rare" },
        metadata: { rarityFromEnglishExternalKey: "sv08.5-151" },
      },
    ]);
    expect(await promoteAll()).toMatchObject({ promoted: 0, skippedNotEligible: 2, failed: 0 });
    expect(await readCompleteStream(store, { streamId: known })).toHaveLength(before.length + 1);
    expect(await readCompleteStream(store, { streamId: unknown })).toHaveLength(others.length);

    await expect(publish(known)).resolves.toMatchObject({ state: { status: "active" } });
    await expect(publish(unknown)).rejects.toMatchObject({ missingFieldIds: ["fld_seed_rarity"] });
  }, 60_000);

  it("fills a draft with the rarity its own record states since, without the English set", async () => {
    await importSet("ja");
    expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
    const known = await itemOf("307");
    await expect(publish(known)).rejects.toMatchObject({ missingFieldIds: ["fld_seed_rarity"] });

    // As an import reads the card once its rarity is listed.
    sets.ja.cards = [{ ...plainCards[0]!, rarity: "Ultra Rare" }, plainCards[1]!];
    await importSet("ja", false);
    const before = await readCompleteStream(store, { streamId: known });
    expect(await promoteAll()).toMatchObject({ promoted: 1, skippedNotEligible: 1, failed: 0 });
    expect((await readCompleteStream(store, { streamId: known })).slice(before.length)).toMatchObject([
      { payload: { fieldId: "fld_seed_rarity", value: "Ultra Rare" } },
    ]);
    await expect(publish(known)).resolves.toMatchObject({ state: { status: "active" } });
  }, 60_000);

  it("fills a draft of a set no English print is known for with the rarity its own record states since", async () => {
    const { id, cards } = sets.ja;
    sets.ja.id = "S9a";
    sets.ja.cards = plainCards.map((card) => ({ ...card, id: card.id.replace("SV8a", "S9a") }));
    await pool.query("UPDATE catalog_provider_scope_mappings SET set_id = 'S9a' WHERE mapping_id = 'mapping_ja'");
    try {
      await importSet("ja");
      expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
      const known = await itemOf("307");
      await expect(publish(known)).rejects.toMatchObject({ missingFieldIds: ["fld_seed_rarity"] });

      sets.ja.cards = sets.ja.cards.map((card, index) => (index === 0 ? { ...card, rarity: "Character Rare" } : card));
      await importSet("ja", false);
      expect(await promoteAll()).toMatchObject({ promoted: 1, skippedNotEligible: 1, failed: 0 });
      await expect(publish(known)).resolves.toMatchObject({ state: { status: "active" } });
      expect(await promoteAll()).toMatchObject({ promoted: 0, skippedNotEligible: 2, failed: 0 });
    } finally {
      Object.assign(sets.ja, { id, cards });
    }
  }, 60_000);

  /** What Catalog keeps of the card and its English name, in the order it was stored. */
  async function storedOf(streamId: string) {
    const { rows } = await pool.query<{ event_type: string; payload: Record<string, unknown> }>(
      `SELECT event_type, payload FROM event_store_events
        WHERE stream_id = $1 OR stream_id LIKE 'catalog.alias-%' ORDER BY global_position`,
      [streamId],
    );
    return rows.map(({ event_type: type, payload }) => ({
      type: type.replace("catalog.catalog-item.", ""),
      shown: type.endsWith("display-identity-resolved")
        ? payload.title
        : payload.fieldId === "fld_seed_rarity"
          ? payload.value
          : undefined,
    }));
  }
  const rarity = { type: "field-value-set", shown: "Special illustration rare" };
  const name = { type: "display-identity-resolved", shown: "Palafin ex (イルカマンex)" };
  const alias = { type: "catalog.alias.proposed" };

  it("gives a card its rarity and its English name in one promotion, and nothing the second time", async () => {
    sets.ja.cards = [namedCard, plainCards[1]!];
    await importSet("en");
    await importSet("ja");
    const seeded = (await storedOf("")).length;
    expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
    const streamId = await itemOf("307");
    const stored = await storedOf(streamId);
    expect(stored.slice(-3)).toEqual([rarity, alias, name].map((entry) => expect.objectContaining(entry)));
    expect(stored.filter(({ shown }) => shown !== undefined)).toEqual([rarity, name]);
    expect((await storedOf("")).length).toBe(seeded + 1);

    expect(await promoteAll()).toMatchObject({ promoted: 0, skippedNotEligible: 2, failed: 0 });
    expect(await storedOf(streamId)).toEqual(stored);
    await expect(publish(streamId)).resolves.toMatchObject({ state: { status: "active" } });
  }, 60_000);

  it("fills the rarity of a card that has its English name already, and keeps the name", async () => {
    sets.ja.cards = [namedCard, plainCards[1]!];
    await importSet("ja");
    expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
    const streamId = await itemOf("307");
    const before = await storedOf(streamId);
    expect(before.at(-1)).toEqual(name);

    await importSet("en");
    expect(await promoteAll()).toMatchObject({ promoted: 1, skippedNotEligible: 1, failed: 0 });
    const after = await storedOf(streamId);
    expect(after).toEqual([...before, rarity]);
    expect(await promoteAll()).toMatchObject({ promoted: 0, skippedNotEligible: 2, failed: 0 });
    expect(await storedOf(streamId)).toEqual(after);
  }, 60_000);

  it.each([
    { said: "nobody else", alone: false },
    { said: "a record promoted on its own", alone: true },
  ])(
    "replaces a rarity it filled in with the card's own unless it was said last by: $said",
    async ({ alone }) => {
      await importSet("en");
      await importSet("ja");
      expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
      const streamId = await itemOf("307");
      const rarities = async () => (await storedOf(streamId)).flatMap(({ shown }) => shown ?? []);
      expect(await rarities()).toEqual([rarity.shown]);
      const importCard = async (own: string) => {
        sets.ja.cards = [{ ...plainCards[0]!, rarity: own } as (typeof plainCards)[number], plainCards[1]!];
        await importSet("ja", false);
      };

      await importCard(rarity.shown);
      if (alone) {
        const { rows } = await pool.query<{ observation_id: string }>(
          "SELECT observation_id FROM catalog_source_observations WHERE external_key LIKE '%SV8a-307%'",
        );
        expect(rows).toHaveLength(1);
        await services.sourceObservations.promoteObservation({ observationId: rows[0]!.observation_id, context });
        await project();
        expect(await rarities()).toEqual([rarity.shown, rarity.shown]);
      }
      const before = await rarities();
      await importCard("Synthetic own rarity");
      await promoteAll();
      expect(await rarities()).toEqual(alone ? before : [...before, "Synthetic own rarity"]);
    },
    60_000,
  );

  it("fills them on their first promotion when the English set is there already", async () => {
    await importSet("en");
    await importSet("ja");
    expect(await promoteAll()).toMatchObject({ promoted: 2, failed: 0 });
    await expect(publish(await itemOf("307"))).resolves.toMatchObject({ state: { status: "active" } });
  }, 60_000);
});
