import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  createTestDatabaseSnapshot,
  type TestDatabaseSnapshot,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { findMcpTool } from "@chase-sets/platform-runtime/mcp-contracts";
import type { McpToolHandlerInput } from "@chase-sets/platform-runtime/mcp";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as catalogModule } from "../index";
import { createCatalogServices, type CatalogServices } from "../support/authoring-support/services";
import { buildCatalogAuthoringTestApp } from "../support/authoring-support/test-support";
import {
  lorcanajsonLorcanaCardReferenceProviderProfile,
  lorcastLorcanaCardReferenceProviderProfile,
  mtgjsonMtgSetReferenceProviderProfile,
  type CatalogProviderIntegrationProfile,
} from "../features/source-observations/api/provider-integration-profiles";
import {
  context,
  lorcanaCardPrintObservation,
  magicSetReferenceObservation,
} from "../features/source-observations/api/seeding/runtime-test-harness";
import {
  resolvePromotionReferenceHierarchy,
  resolvePromotionReferenceHierarchyReadOnly,
  type ReferenceHierarchySourceObservationNormalized,
} from "../features/source-observations/api/source-observation-promotion-reference-hierarchy";
import { createReferenceDataMcpHandlers } from "../features/reference-data/api/mcp";
import { findSetKeyHolders } from "../features/reference-data/api/set-keys";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;

const POKEMON = "ref_test_pokemon_product_line";
const MAGIC = "ref_test_magic_product_line";
const LORCANA = "ref_test_lorcana_product_line";
const LORCAST_SET = "ref_lorcast_lorcana_set_ltr";
const lorcanaSet = (setCode = "LTR", setName = "Lorcana Treasures") =>
  lorcanaCardPrintObservation({ setId: setCode, setCode, setName, expansionName: setName });
const magicSet = (setCode = "LTR", setName = "Tales of Middle-earth") =>
  magicSetReferenceObservation({ setCode, setName });

describeDb("set and expansion keys across games db", () => {
  let snapshot: TestDatabaseSnapshot | undefined;
  let pool: PgTransactionalPool;
  let services: CatalogServices;

  beforeAll(async () => {
    snapshot = await createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "catalog_set_keys", (fresh) =>
      bootstrapContextDatabase(catalogModule, fresh),
    );
  });

  beforeEach(async () => {
    pool = await snapshot!.restore();
    services = createCatalogServices(pool);
  });

  afterAll(async () => snapshot?.close());

  const drain = () => drainLocalProjectionHandlerSets("catalog", pool, services.projectors);

  async function send(method: "POST" | "PUT", path: string, body: JsonObject) {
    const app = buildCatalogAuthoringTestApp(services, context);
    app.onError(errorHandler);
    const response = await app.request(`/api/catalog/reference-records${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { error?: { message: string } } };
  }

  const record = (id: string, typeKey: string, key: string, name: string, parent?: string): JsonObject => ({
    referenceRecordId: id,
    typeKey,
    key,
    name,
    relationships: parent ? [{ relationshipType: "part-of", referenceId: parent }] : [],
  });

  async function author(...input: Parameters<typeof record>) {
    expect(await send("POST", "", record(...input))).toMatchObject({ status: 201 });
  }

  async function authorProductLines() {
    await author(POKEMON, "product-line", "pokemon-trading-card-game", "Pokemon Trading Card Game");
    await author(MAGIC, "product-line", "magic-the-gathering", "Magic: The Gathering");
    await drain();
  }

  async function promote(
    normalized: ReferenceHierarchySourceObservationNormalized,
    profile: CatalogProviderIntegrationProfile = lorcastLorcanaCardReferenceProviderProfile,
  ) {
    const deps = {
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: createPostgresProjectionStore({ db: pool }),
    };
    const input = { deps, profile, normalized, context };
    const promoted = await resolvePromotionReferenceHierarchy({ ...input, referenceData: services.referenceData });
    // Promotion checks its plan against the read-only resolution, so both must name one record.
    const previewed = await resolvePromotionReferenceHierarchyReadOnly(input);
    expect(previewed.targetReferenceRecordId).toBe(promoted.targetReferenceRecordId);
    return promoted.targetReferenceRecordId;
  }

  /** Every set and expansion from its own events, so nothing depends on a read model. */
  async function setKeys(): Promise<Record<string, string>> {
    const events = await pool.query<{ stream_id: string; payload: { typeKey: string; key: string } }>(
      `SELECT stream_id, payload FROM event_store_events
       WHERE event_type IN ('catalog.reference-record.created', 'catalog.reference-record.revised')
       ORDER BY global_position`,
    );
    return Object.fromEntries(
      events.rows
        .filter(({ payload }) => payload.typeKey === "set" || payload.typeKey === "expansion")
        .map(({ stream_id, payload }) => [stream_id.slice("catalog.reference-record-".length), payload.key]),
    );
  }

  describe.each([
    ["shown by the read side", true],
    ["created moments ago", false],
  ])("a key whose holder was %s", (_, projected) => {
    const settle = () => (projected ? drain() : Promise.resolve());

    it.each([
      ["expansion", POKEMON],
      ["set", MAGIC],
    ])("promotes a Lorcana set beside another game's %s under a key of its own", async (typeKey, parent) => {
      await authorProductLines();
      await author("ref_test_holder", typeKey, "ltr", "Holder", parent);
      await settle();

      expect(await promote(lorcanaSet())).toBe(LORCAST_SET);
      const keys = { ref_test_holder: "ltr", [LORCAST_SET]: "lorcana-ltr" };
      expect(await setKeys()).toEqual(keys);

      // A repeat, before and after the read side shows the set, finds the same record.
      expect(await promote(lorcanaSet())).toBe(LORCAST_SET);
      await drain();
      expect(await promote(lorcanaSet())).toBe(LORCAST_SET);
      expect(await setKeys()).toEqual(keys);
    });

    it("gives the set another provider of the same game asks for, not a second one", async () => {
      await authorProductLines();
      await author("ref_test_holder", "expansion", "ltr", "Holder", POKEMON);
      await promote(lorcanaSet());
      await settle();

      expect(await promote(lorcanaSet(), lorcanajsonLorcanaCardReferenceProviderProfile)).toBe(LORCAST_SET);
      expect(await setKeys()).toEqual({ ref_test_holder: "ltr", [LORCAST_SET]: "lorcana-ltr" });
    });

    it("refuses an operator's key that another set or expansion holds and names it", async () => {
      await authorProductLines();
      await author("ref_test_magic_ltr", "set", "ltr-en", "Tales of Middle-earth", MAGIC);
      await settle();
      const message =
        'The key "ltr-en" is taken. "Tales of Middle-earth" (Magic: The Gathering set ref_test_magic_ltr) has the key "ltr-en", and each set or expansion needs its own page address. Choose another key.';

      expect(
        await send("POST", "", record("ref_test_pokemon_ltr", "expansion", "ltr-en", "Legendary Treasures", POKEMON)),
      ).toMatchObject({ status: 400, body: { error: { message } } });
      // Written differently, it is still the same page address.
      expect(
        (await send("POST", "", record("ref_test_pokemon_ltr", "Expansion", " LTR en ", "Legendary Treasures"))).body
          .error?.message,
      ).toContain("Tales of Middle-earth");
      expect(await setKeys()).toEqual({ ref_test_magic_ltr: "ltr-en" });
    });

    it("compares keys by the page address search makes from them", async () => {
      await author("ref_test_first", "set", "Pokémon & Friends", "First");
      await settle();

      expect(await send("POST", "", record("ref_test_second", "set", "pokemon-and-friends", "Second"))).toMatchObject({
        status: 400,
      });
      // Search gives a key without Latin letters or digits no address, so two of them do not clash.
      await author("ref_test_third", "set", "拡張", "Third");
      await author("ref_test_fourth", "set", "強化", "Fourth");
    });

    it("refuses a revision that takes a held key, and keeps every other revision", async () => {
      await authorProductLines();
      await author("ref_test_magic_ltr", "set", "ltr", "Tales of Middle-earth", MAGIC);
      await author("ref_test_pokemon_ltr", "expansion", "legendary-treasures", "Legendary Treasures", POKEMON);
      await author("ref_test_artist", "artist", "ltr", "An artist");
      await settle();

      const revise = (id: string, typeKey: string, key: string, name: string) =>
        send("PUT", `/${id}`, { typeKey, key, name });
      expect(await revise("ref_test_pokemon_ltr", "expansion", "ltr", "Legendary Treasures")).toMatchObject({
        status: 400,
        body: { error: { message: expect.stringContaining('"Tales of Middle-earth"') } },
      });
      expect(await revise("ref_test_artist", "set", "ltr", "An artist")).toMatchObject({ status: 400 });
      expect(await revise("ref_test_pokemon_ltr", "expansion", "bw11", "Legendary Treasures")).toMatchObject({
        status: 200,
      });
      expect(await revise("ref_test_magic_ltr", "set", "ltr", "The Lord of the Rings")).toMatchObject({ status: 200 });
      expect(await setKeys()).toEqual({ ref_test_magic_ltr: "ltr", ref_test_pokemon_ltr: "bw11" });

      // The key the Pokemon set gave up is free again.
      await author("ref_test_free", "set", "legendary-treasures", "Free");
    });
  });

  describe("how far the read side can be trusted for a key's holders", () => {
    const checkpoint = "catalog-reference-data-projection:catalog:v1";

    const head = async () =>
      (await pool.query<{ head: string }>("SELECT max(global_position)::text AS head FROM event_store_events")).rows[0]!
        .head;

    /** The worker's projection applied everything up to a position and is not being rebuilt. */
    async function applied(through: string) {
      await pool.query(
        `INSERT INTO event_subscription_checkpoints (
           checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at
         ) VALUES ($1, 'catalog-reference-data-projection', 'catalog', 1, $2, now())
         ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
        [checkpoint, through],
      );
      await pool.query(
        `INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at)
         VALUES ('subscription', $1, $2, now())
         ON CONFLICT (projection_kind, projection_key)
         DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
        [checkpoint, through],
      );
      await pool.query(
        `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
         VALUES ('catalog', 'catalog-reference-data-projection', 'active', now())
         ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = 'active'`,
      );
    }

    async function holdersOf(key: string, beforeEvents: () => Promise<unknown> = async () => undefined) {
      const eventStore = createPostgresEventStore({ pool });
      const readFrom: string[] = [];
      const holders = await findSetKeyHolders(
        {
          db: pool,
          eventStore: {
            ...eventStore,
            readAll: async (input) => {
              readFrom.push(String(input?.afterGlobalPosition));
              const page = await eventStore.readAll(input);
              if (readFrom.length === 1) {
                await beforeEvents();
              }
              return page;
            },
          },
        },
        { key, referenceRecordId: "ref_test_asking" },
      );
      return { ids: holders.map((holder) => holder.referenceRecordId), readFrom };
    }

    const hide = (id: string) =>
      pool.query("DELETE FROM catalog_reference_records WHERE reference_record_id = $1", [id]);

    it("reads only the events its projection has not applied", async () => {
      await author("ref_test_old", "set", "ltr", "Old");
      await drain();
      const through = await head();
      await applied(through);
      await author("ref_test_new", "set", "mom", "New");

      const old = await holdersOf("ltr");
      expect(old.ids).toEqual(["ref_test_old"]);
      expect(old.readFrom[0]).toBe(through);
      expect((await holdersOf("mom")).ids).toEqual(["ref_test_new"]);
    });

    it.each([
      ["its first replay has not ended", "DELETE FROM event_projection_group_generations"],
      [
        "it is being rebuilt",
        "UPDATE event_projection_group_generations SET state = 'rebuilding', rebuilding_generation = active_generation + 1",
      ],
      ["a crash emptied it", "DELETE FROM event_projection_recovery_markers"],
      ["it never started", "DELETE FROM event_subscription_checkpoints"],
      [
        "the holder's stream waits for a repair",
        `INSERT INTO event_projection_blocked_streams (
           projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
           last_seen_global_position, state, updated_at
         )
         SELECT '${checkpoint}', stream_id, min(global_position), 1, max(global_position), 'blocked', now()
         FROM event_store_events WHERE stream_id = 'catalog.reference-record-ref_test_holder' GROUP BY stream_id`,
      ],
    ])("finds a holder the read side does not show while %s", async (_, state) => {
      await author("ref_test_holder", "set", "ltr", "Holder");
      await author("ref_test_later", "set", "mom", "Later");
      await drain();
      await applied(await head());
      await pool.query(state);
      await hide("ref_test_holder");

      expect((await holdersOf("ltr")).ids).toEqual(["ref_test_holder"]);
    });

    it("finds a holder that a rebuild hides while the check runs", async () => {
      await author("ref_test_holder", "set", "ltr", "Holder");
      await drain();
      await applied(await head());

      const { ids } = await holdersOf("ltr", async () => {
        await pool.query("DELETE FROM event_subscription_checkpoints");
        await hide("ref_test_holder");
      });
      expect(ids).toEqual(["ref_test_holder"]);
    });
  });

  it("lets a record that already shares its key be revised without changing the key", async () => {
    await authorProductLines();
    for (const [id, typeKey, parent] of [
      ["ref_test_magic_ltr", "set", MAGIC],
      ["ref_test_pokemon_ltr", "expansion", POKEMON],
    ] as const) {
      // The handler promotion and seeds use, which does not check.
      await services.referenceData.referenceRecordCommandHandler({
        streamId: `catalog.reference-record-${id}`,
        command: {
          type: "CreateReferenceRecord",
          referenceRecordId: id,
          typeKey,
          key: "ltr",
          name: { defaultLocale: "en", values: { en: id } },
          relationships: [{ relationshipType: "part-of", referenceId: parent }],
        },
        context,
      });
    }

    expect(
      await send("PUT", "/ref_test_pokemon_ltr", { typeKey: "expansion", key: "ltr", name: "Renamed" }),
    ).toMatchObject({ status: 200 });
  });

  it("leaves the key of a set that already exists alone when another game takes it later", async () => {
    await authorProductLines();
    expect(await promote(lorcanaSet())).toBe(LORCAST_SET);
    expect(await promote(magicSet(), mtgjsonMtgSetReferenceProviderProfile)).toBe("ref_mtgjson_set_ltr");
    await drain();

    expect(await promote(lorcanaSet())).toBe(LORCAST_SET);
    expect(await promote(magicSet(), mtgjsonMtgSetReferenceProviderProfile)).toBe("ref_mtgjson_set_ltr");
    expect(await setKeys()).toEqual({ [LORCAST_SET]: "ltr", ref_mtgjson_set_ltr: "magic-ltr" });
  });

  it.each([
    ["another game's set", "set", MAGIC, LORCAST_SET, { ref_test_holder: "ltr", [LORCAST_SET]: "lorcana-ltr" }],
    ["the same set of another provider", "set", LORCANA, "ref_test_holder", { ref_test_holder: "ltr" }],
  ])("decides again at promotion when a preview could not see %s", async (_, typeKey, parent, expected, keys) => {
    await authorProductLines();
    await author(LORCANA, "product-line", "disney-lorcana", "Disney Lorcana");
    await drain();
    await author("ref_test_holder", typeKey, "ltr", "Holder", parent);
    await services.referenceData.referenceRecordCommandHandler({
      streamId: "catalog.reference-record-ref_test_holder",
      command: { type: "PublishReferenceRecord" },
      context,
    });
    const input = {
      deps: {
        db: pool,
        eventStore: createPostgresEventStore({ pool }),
        checkpointStore: createPostgresProjectionStore({ db: pool }),
      },
      profile: lorcastLorcanaCardReferenceProviderProfile,
      normalized: lorcanaSet(),
    };

    const previewed = await resolvePromotionReferenceHierarchyReadOnly({ ...input, projectedSetsOnly: true });
    expect(previewed.targetReferenceRecordId).toBe(LORCAST_SET);
    expect(await promote(lorcanaSet())).toBe(expected);
    expect(await setKeys()).toEqual(keys);
  });

  it("gives two games promoted at the same time a key each, and one set promoted twice one record", async () => {
    await authorProductLines();
    // The product lines exist before the race, so only the sets are contended.
    await promote(lorcanaSet("OLD", "Old"));
    await promote(magicSet("OLD2", "Old 2"), mtgjsonMtgSetReferenceProviderProfile);

    const promoted = await Promise.all([
      promote(lorcanaSet()),
      promote(magicSet(), mtgjsonMtgSetReferenceProviderProfile),
      promote(lorcanaSet()),
    ]);

    expect(promoted).toEqual([LORCAST_SET, "ref_mtgjson_set_ltr", LORCAST_SET]);
    const keys = await setKeys();
    expect([
      ["ltr", "magic-ltr"],
      ["lorcana-ltr", "ltr"],
    ]).toContainEqual([keys[LORCAST_SET], keys.ref_mtgjson_set_ltr]);
  });

  it("names a holder whose first events say less than today's", async () => {
    const events = createPostgresEventStore({ pool });
    for (const [id, stored] of [
      [POKEMON, { typeKey: "product-line", key: "pokemon-trading-card-game", name: "Pokemon Trading Card Game" }],
      [
        "ref_test_old",
        {
          typeKey: "set",
          key: "ltr",
          name: "Old",
          relationships: [{ relationshipType: "part-of", referenceId: POKEMON }],
        },
      ],
    ] as const)
      await events.appendToStream({
        streamId: `catalog.reference-record-${id}`,
        expectedVersion: "no_stream",
        context,
        events: [{ eventType: "catalog.reference-record.created", payload: { referenceRecordId: id, ...stored } }],
      });

    expect(await send("POST", "", record("ref_test_new", "set", "ltr", "New"))).toMatchObject({
      status: 400,
      body: { error: { message: expect.stringContaining('"Old" (Pokemon set ref_test_old)') } },
    });
    await author("ref_test_new", "set", "new", "New");
  });

  it("creates one of two sets operators send with one key at the same time", async () => {
    const answers = await Promise.all(
      ["ref_test_one", "ref_test_two"].map((id) => send("POST", "", record(id, "set", "ltr", id))),
    );

    expect(answers.map(({ status }) => status).sort()).toEqual([201, 400]);
    expect(Object.values(await setKeys())).toEqual(["ltr"]);
  });

  it("refuses the same key from an agent", async () => {
    await author("ref_test_holder", "set", "ltr", "Holder");
    const name = "catalog.create-reference-record";
    const create = createReferenceDataMcpHandlers(services.referenceData).toolHandlers[name]!;

    await expect(
      create({
        actor: {
          roleKey: "platform-admin",
          permissions: ["catalog.view", "catalog.manage"],
          accountId: "acc_test",
          userId: "usr_test",
          sessionId: "session",
          tenantId: "tnt_test",
          membershipId: "membership",
        },
        arguments: record("ref_test_agent", "expansion", "ltr", "Agent"),
        tool: findMcpTool(name)!,
        request: new Request("https://example.test/mcp"),
        protocol: { protocolVersion: "2025-11-25", stateless: true, clientInfo: null, clientCapabilities: null },
      } as McpToolHandlerInput),
    ).rejects.toThrow('"Holder" (set ref_test_holder)');
    expect(await setKeys()).toEqual({ ref_test_holder: "ltr" });
  });
});
