import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { seedContext as context } from "../../../support/seed-support/context";
import type { ReferenceRecordId } from "../../../ids";
import type { ProductAssetSet } from "../../../support/runtime-support/product-assets";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemCommand,
  type CatalogItemEvent,
} from "../../catalog-items/domain/domain";
import {
  loadCatalogItemPromotionProfile,
  requireSourceObservationMappingContract,
} from "../api/source-observation-promotion-execution";
import { guardPromotionMaterial } from "../api/promotion/promotion-material-guards";
import { normalizeCatalogProviderSourceObservation } from "../api/promotion/provider-source-observation-normalizer";
import {
  promotionTargetBindingStream,
  sourceObservationTargetId,
  type PromotionTargetKey,
} from "../api/promotion/promotion-target-identity";
import { sourceObservationStreamId } from "../api/source-observation-stream-identity";
import { usePromotionPictures } from "./promotion-picture-fixture";
import { usePromotionTargetExclusionFixture } from "./promotion-target-exclusion-fixture";
import { earlierSourceObservations } from "./stepwise-promotion-session";
import scryfallCard from "../api/__fixtures__/scryfall-card-print/normal.json";
import tcgdexCard from "../api/__fixtures__/tcgdex/normal.json";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for promotion target exclusion DB proof.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("promotion target exclusion through real Catalog services", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  const { record, retainedPlan, itemCreations, acquire, reserve } = usePromotionTargetExclusionFixture(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "promotion_target_exclusion", prepare),
    (fresh) => {
      ({ pool, services } = fresh);
    },
  );

  /** What each command decides when the commands run in order from an empty Item. */
  function decidedBatches(commands: readonly CatalogItemCommand[]) {
    const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
    let state = initialCatalogItemState;
    return commands.map((command) => {
      const events = decideCatalogItem(state, command);
      state = events.reduce(evolveCatalogItem, state);
      return events.map(codec.encode);
    });
  }

  const contentOf = (events: readonly Readonly<{ eventType: string; payload: unknown }>[]) =>
    events.map(({ eventType, payload }) => ({ eventType, payload }));

  const itemHistory = (targetId: string) =>
    readCompleteStream(createPostgresEventStore({ pool }), { streamId: `catalog.item-${targetId}` });

  const promote = (observationId: string) =>
    createCatalogServices(pool).sourceObservations.promoteObservation({ observationId, context });

  /** Ends the promotion's connection right before or after its nth commit, until it is restored. */
  function stopPromotion(crash: string, commit: number) {
    const connect = pool.connect.bind(pool);
    let commits = 0;
    const spy = vi.spyOn(pool, "connect").mockImplementation((...args: unknown[]) => {
      if (typeof args[0] === "function") return Reflect.apply(connect, pool, args);
      return connect().then((client) => {
        let promotion = false;
        const originalQuery = client.query.bind(client);
        let query: typeof client.query = async <Row = Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ) => {
          if (sql === "LOCK TABLE catalog_provider_integration_profile_versions IN SHARE MODE") promotion = true;
          const stops = sql === "COMMIT" && promotion && ++commits === commit;
          if (stops && crash === "before") throw new Error("synthetic-promotion-crash");
          const result = await originalQuery<Row>(sql, values);
          if (stops) throw new Error("synthetic-promotion-crash");
          return result;
        };
        return new Proxy(client, {
          get(target, key) {
            if (key === "query") return query;
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
          // Projection transactions temporarily wrap query. Keep that wrapper
          // visible without mutating the pooled client's underlying method.
          set(target, key, value) {
            if (key === "query") {
              query = value;
              return true;
            }
            return Reflect.set(target, key, value, target);
          },
        });
      });
    });
    return { commits: () => commits, restore: () => spy.mockRestore() };
  }

  async function boundSession(id: string, retained: Awaited<ReturnType<typeof retainedPlan>>) {
    const session = await acquire(retained.targetId, [{ level: "member", observationId: id }]);
    await guardPromotionMaterial({
      deps: retained.deps,
      session,
      profile: retained.profile.profile,
      mapping: await loadCatalogItemPromotionProfile(retained.deps, retained.profile.profile),
      normalized: retained.normalized,
    });
    return session;
  }

  /** Earlier releases appended each command's events, also an empty list, in a transaction of its own. */
  async function appendCommandByCommand(
    session: Awaited<ReturnType<typeof acquire>>,
    batches: ReturnType<typeof decidedBatches>,
    expectedVersion = 0,
  ) {
    for (const events of batches) {
      await session.append({ streamId: `catalog.item-${session.targetId}`, expectedVersion, context, events });
      expectedVersion += events.length;
    }
  }

  // The keys and every Item event commit at once. Earlier releases bound the keys first, and the plan next.
  it.each([
    { release: "this", commit: 1, crash: "before", applied: false },
    { release: "this", commit: 1, crash: "after", applied: true },
    { release: "an earlier", commit: 1, crash: "after", applied: false },
    { release: "an earlier", commit: 2, crash: "after", applied: false },
    { release: "an earlier", commit: 3, crash: "before", applied: false },
    { release: "an earlier", commit: 3, crash: "after", applied: true },
  ])("resumes a promotion of $release release that stops $crash commit $commit", async (stopsAt) => {
    const { release, commit, crash, applied } = stopsAt;
    const promotions = release === "this" ? services.sourceObservations : earlierSourceObservations(pool, services);
    const retained = await retainedPlan("crash-A");
    const planned = contentOf(decidedBatches(retained.plan.commands).flat());
    expect(retained.plan.commands).toHaveLength(15);
    const stop = stopPromotion(crash, commit);
    try {
      await expect(promotions.promoteObservation({ observationId: "crash-A", context })).rejects.toThrow(
        "synthetic-promotion-crash",
      );
    } finally {
      stop.restore();
    }
    expect(stop.commits()).toBe(commit);
    const stopped = await itemHistory(retained.targetId);
    expect(contentOf(stopped)).toEqual(applied ? planned : []);

    await expect(promote("crash-A")).resolves.toMatchObject({ catalogItemId: retained.targetId });
    const resumed = await itemHistory(retained.targetId);
    expect(resumed.slice(0, stopped.length)).toEqual(stopped);
    expect(contentOf(resumed)).toEqual(planned);
    expect(await itemCreations()).toHaveLength(1);
  });

  it.each(Array.from({ length: 15 }, (_, index) => index + 1))(
    "resumes a plan an earlier release stopped after command %s",
    async (applied) => {
      const retained = await retainedPlan("half-A");
      const batches = decidedBatches(retained.plan.commands);
      expect(batches).toHaveLength(15);
      const session = await boundSession("half-A", retained);
      await expect(session.preparePlan(retained.plan)).resolves.toBe(0);
      await appendCommandByCommand(session, batches.slice(0, applied));
      const prefix = await itemHistory(retained.targetId);
      expect(contentOf(prefix)).toEqual(contentOf(batches.slice(0, applied).flat()));

      await expect(promote("half-A")).resolves.toMatchObject({ catalogItemId: retained.targetId });
      const resumed = await itemHistory(retained.targetId);
      expect(resumed.slice(0, prefix.length)).toEqual(prefix);
      expect(contentOf(resumed)).toEqual(contentOf(batches.flat()));
      expect(await itemCreations()).toHaveLength(1);
    },
  );

  it("appends none of a plan when a stream it rests on changes first, and all of it on a retry", async () => {
    const retained = await retainedPlan("guarded-A");
    const session = await boundSession("guarded-A", retained);
    await session.preparePlan(retained.plan);
    const referenceRecordId = retained.plan.commands
      .flatMap((command) => (command.type === "SetCatalogItemFieldValue" ? [command.value] : []))
      .map((value) => (value as { referenceId?: ReferenceRecordId } | null)?.referenceId)
      .find((id) => id !== undefined)!;
    await services.referenceData.referenceRecordCommandHandler({
      streamId: `catalog.reference-record-${referenceRecordId}`,
      context,
      command: {
        type: "RecordReferenceRecordAliases",
        referenceRecordId,
        aliasLanguageCode: "en",
        aliases: [],
        resolvedAliasHash: "synthetic-alias-hash",
        resolverVersion: 1,
        resolvedAt: "2026-10-10T00:00:00.000Z",
      },
    });

    await expect(session.applyCommands(retained.plan.commands, context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    expect(await itemHistory(retained.targetId)).toEqual([]);

    await expect(promote("guarded-A")).resolves.toMatchObject({ catalogItemId: retained.targetId });
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(
      contentOf(decidedBatches(retained.plan.commands).flat()),
    );
  });

  it("lets only the worker that bound the target last write, beside an earlier release's worker", async () => {
    const retained = await retainedPlan("beside-A");
    const batches = decidedBatches(retained.plan.commands);
    const earlier = await boundSession("beside-A", retained);
    await earlier.preparePlan(retained.plan);
    await appendCommandByCommand(earlier, batches.slice(0, 3));

    const current = await boundSession("beside-A", retained);
    const completed = await current.preparePlan(retained.plan);
    expect(completed).toBe(3);
    await expect(
      appendCommandByCommand(earlier, batches.slice(3, 4), batches.slice(0, 3).flat().length),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });

    // The earlier worker's job is retried first, so the grouped append is the one that has to give way.
    const retried = await boundSession("beside-A", retained);
    await expect(retried.preparePlan(retained.plan)).resolves.toBe(3);
    await expect(current.applyCommands(retained.plan.commands.slice(completed), context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(contentOf(batches.slice(0, 3).flat()));
    await appendCommandByCommand(retried, batches.slice(3), batches.slice(0, 3).flat().length);
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(contentOf(batches.flat()));
  });

  it("writes one plan once when two workers promote the same card at the same time", async () => {
    const retained = await retainedPlan("race-A");
    const results = await Promise.allSettled([promote("race-A"), promote("race-A")]);
    expect(results.map(({ status }) => status)).toContain("fulfilled");
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(
      contentOf(decidedBatches(retained.plan.commands).flat()),
    );
    expect(await itemCreations()).toHaveLength(1);
  });

  it("stores nothing of a card that loses a key to another one, and refreshes the winner's Item on a retry", async () => {
    const retained = await retainedPlan("race-loser");
    await record("race-winner");
    const product = { level: "item", providerKey: "tcgplayer", externalKey: "product:synthetic-493958" } as const;
    const bindings = async (key: PromotionTargetKey) =>
      (
        await readCompleteStream(createPostgresEventStore({ pool }), { streamId: promotionTargetBindingStream(key) })
      ).map(({ payload }) => payload.targetId);
    const loser = await boundSession("race-loser", retained);
    expect(await bindings(product)).toEqual([]);

    const { catalogItemId } = await promote("race-winner");
    await expect(loser.applyPlan(retained.plan, context)).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(await itemHistory(retained.targetId)).toEqual([]);

    await expect(promote("race-loser")).resolves.toMatchObject({ catalogItemId });
    expect(await itemCreations()).toHaveLength(1);
    for (const key of [
      product,
      { level: "member", observationId: "race-winner" },
      { level: "member", observationId: "race-loser" },
    ] as const)
      expect(await bindings(key)).toEqual([catalogItemId]);
  });

  it("binds a key a repair is the first to bring in the append that changes the Item", async () => {
    const retained = await retainedPlan("repair-A");
    await promote("repair-A");
    const baseline = await itemHistory(retained.targetId);
    const key = { level: "product", providerKey: "synthetic", externalKey: "first-seen-by-a-repair" } as const;
    const binding = () =>
      readCompleteStream(createPostgresEventStore({ pool }), { streamId: promotionTargetBindingStream(key) });
    const session = await acquire(retained.targetId, [{ level: "member", observationId: "repair-A" }, key]);
    expect(await binding()).toEqual([]);

    await session.append({
      streamId: `catalog.item-${retained.targetId}`,
      expectedVersion: baseline.length,
      context,
      events: [{ eventType: "catalog.catalog-item.tags-set", payload: { tags: ["repaired"] } }],
    });
    expect(await binding()).toMatchObject([{ payload: { targetId: retained.targetId, generation: 1 } }]);
    expect(await itemHistory(retained.targetId)).toHaveLength(baseline.length + 1);
  });

  describe("a retry after a release that names a picture's sizes otherwise", () => {
    const { files, storage, serve, otherNames } = usePromotionPictures();
    const id = "names-A";
    const targetId = sourceObservationTargetId(id);
    const imageBaseUrl = "https://assets.tcgdex.net/en/sv/sv01/001";
    const recordCard = (revision: string) =>
      record(id, undefined, {
        imageBaseUrl,
        card: { ...tcgdexCard.card, illustrator: revision },
        catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, revision },
      } as never);
    const promoteCard = () =>
      createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations.promoteObservation({
        observationId: id,
        context,
      });
    const projectPromotion = () =>
      drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);

    /** The file names of every picture the Item was given, oldest first. */
    async function pictures() {
      return (await itemHistory(targetId)).flatMap(({ eventType, payload }) =>
        eventType === "catalog.catalog-item.product-asset-sets-set"
          ? (payload as { productAssetSets: ProductAssetSet[] }).productAssetSets.map(({ source, variants }) =>
              [source, ...variants].map(({ storageKey }) => storageKey),
            )
          : [],
      );
    }

    /** An earlier release promotes with the other names and stops after a commit: 2 binds the plan, 3 writes the Item. */
    async function stoppedWithOtherNames(commit: number) {
      const namesOfNow = otherNames();
      const stop = stopPromotion("after", commit);
      files.clear();
      await expect(
        earlierSourceObservations(pool, services, storage).promoteObservation({ observationId: id, context }),
      ).rejects.toThrow("synthetic-promotion-crash");
      stop.restore();
      namesOfNow();
      expect(stop.commits()).toBe(commit);
      return [...files];
    }

    async function expectPromoted() {
      await projectPromotion();
      const promoted = await pool.query(
        "SELECT status, promoted_catalog_item_id FROM catalog_source_observations WHERE observation_id = $1",
        [id],
      );
      expect(promoted.rows).toEqual([{ status: "promoted", promoted_catalog_item_id: targetId }]);
    }

    it.each([
      ["before the Item was written", 2],
      ["after the Item was written", 3],
    ])("completes a first promotion that stopped %s with the picture of its plan", async (_name, commit) => {
      await serve("#884422");
      await recordCard("first");
      const stored = await stoppedWithOtherNames(commit);
      const stopped = await itemHistory(targetId);
      expect(stopped.length > 0).toBe(commit === 3);

      await expect(promoteCard()).resolves.toMatchObject({ catalogItemId: targetId });

      expect((await itemHistory(targetId)).slice(0, stopped.length)).toEqual(stopped);
      // Every file the plan names was stored before the plan was bound.
      expect(await pictures()).toEqual([stored]);
      await expectPromoted();
    });

    it("completes a refresh that stopped before the Item was written with the picture of its plan", async () => {
      await serve("#884422");
      await recordCard("first");
      await promoteCard();
      await serve("#224488");
      await recordCard("second");
      const stored = await stoppedWithOtherNames(2);
      expect(await pictures()).toHaveLength(1);

      await promoteCard();

      expect(await pictures()).toEqual([expect.not.arrayContaining(stored), stored]);
      await expectPromoted();
    });

    it("completes a refresh that stopped after the Item was written", async () => {
      await serve("#884422");
      await recordCard("first");
      await promoteCard();
      await serve("#224488");
      await recordCard("second");
      const stored = await stoppedWithOtherNames(3);

      files.clear();
      await promoteCard();

      // The Item already holds that plan, so this is a further refresh, as for any finished one.
      expect((await pictures()).slice(1)).toEqual([stored, [...files]]);
      await expectPromoted();
    });

    it("gives a finished Item the sizes made now when it is promoted again", async () => {
      await serve("#884422");
      await recordCard("first");
      const namesOfNow = otherNames();
      await promoteCard();
      namesOfNow();
      await projectPromotion();

      files.clear();
      await promoteCard();

      expect((await pictures()).at(-1)).toEqual([...files]);
      expect(await pictures()).toHaveLength(2);
    });

    it("takes the new picture when the source is another one, which the unfinished plan refuses as before", async () => {
      await serve("#884422");
      await recordCard("first");
      await stoppedWithOtherNames(2);
      await serve("#224488");

      await expect(promoteCard()).rejects.toThrow("promotion-target-resume-conflict");
      expect(await itemHistory(targetId)).toEqual([]);
    });

    describe("whose picture is refused by then", () => {
      const unknownPicture = "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg";

      /** The provider's own host sends the request on to a host that is on no list. */
      function redirectElsewhere() {
        const fetcher = vi.fn(async () => new Response(null, { status: 302, headers: { location: unknownPicture } }));
        vi.stubGlobal("fetch", fetcher);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        return () => fetcher.mock.calls.map(([url]: unknown[]) => String(url));
      }

      it.each([
        ["before the Item was written", 2],
        ["after the Item was written", 3],
      ])("completes a first promotion that stopped %s with the picture of its plan", async (_name, commit) => {
        await serve("#884422");
        await recordCard("first");
        const stored = await stoppedWithOtherNames(commit);
        const asked = redirectElsewhere();

        await expect(promoteCard()).resolves.toMatchObject({ catalogItemId: targetId });

        expect(await pictures()).toEqual([stored]);
        expect(asked().filter((url) => url === unknownPicture)).toEqual([]);
        await expectPromoted();
      });

      it("completes a refresh that stopped before the Item was written with the picture of its plan", async () => {
        await serve("#884422");
        await recordCard("first");
        await promoteCard();
        await serve("#224488");
        await recordCard("second");
        const stored = await stoppedWithOtherNames(2);
        redirectElsewhere();

        await promoteCard();

        expect(await pictures()).toEqual([expect.not.arrayContaining(stored), stored]);
        await expectPromoted();
      });
    });
  });

  describe("a card reapplied before its Item's row has caught up", () => {
    const { files, storage, serve } = usePromotionPictures();
    const withPictures = () => createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations;
    const projectObservations = () =>
      drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);

    async function promotedCard() {
      const version = (await services.providerIntegrationProfiles.listProfileVersions("scryfall")).find(
        ({ profileKey, profileVersion }) =>
          profileKey === "mtg-card-print-reference-data" && profileVersion === "2026.06.19",
      );
      const { observation } = normalizeCatalogProviderSourceObservation({
        contract: requireSourceObservationMappingContract(version!),
        payload: { ...scryfallCard, card: { ...scryfallCard.card, rarity: "uncommon" } },
        observedAt: "2026-10-27T00:00:00.000Z",
      });
      const { observationId } = observation!;
      await services.sourceObservations.commandHandler({
        streamId: sourceObservationStreamId(observationId),
        command: { type: "RecordSourceObservation", ...observation! },
        context,
      });
      await projectObservations();
      const { catalogItemId } = await withPictures().promoteObservation({ observationId, context });
      await projectObservations();
      return { observationId, catalogItemId: catalogItemId! };
    }

    /** Unlike another promotion, this says when it failed. */
    async function reapply(observationId: string) {
      const { outcomes } = await withPictures().reapplyObservations({
        observationIds: [observationId],
        reapplyProfileMode: "original-source-profile",
        context,
      });
      expect(outcomes).toEqual([expect.objectContaining({ status: "reapplied", reason: null })]);
      await projectObservations();
    }

    async function shownPicture(catalogItemId: string) {
      const given = (await itemHistory(catalogItemId)).filter(
        ({ eventType }) => eventType === "catalog.catalog-item.product-asset-sets-set",
      );
      return (given.at(-1)!.payload as { productAssetSets: ProductAssetSet[] }).productAssetSets[0]!;
    }

    async function rowNamesSource(catalogItemId: string, sourceHash: string) {
      const { rows } = await pool.query<{ sets: string | null }>(
        "SELECT product_asset_sets::text AS sets FROM catalog_items WHERE catalog_item_id = $1",
        [catalogItemId],
      );
      return rows.some(({ sets }) => sets?.includes(sourceHash));
    }

    it("keeps a picture whose source a later release stored as it was received", async () => {
      await serve("#884422");
      const { observationId, catalogItemId } = await promotedCard();
      const received = new Uint8Array(await (await fetch("https://synthetic.invalid")).arrayBuffer());
      const asReceived = {
        ...(await shownPicture(catalogItemId)),
        sourceHash: createHash("sha256").update(received).digest("hex"),
      };
      await services.items.commandHandler({
        streamId: `catalog.item-${catalogItemId}`,
        command: { type: "SetCatalogItemProductAssetSets", productAssetSets: [asReceived] },
        context,
      });
      expect(await rowNamesSource(catalogItemId, asReceived.sourceHash)).toBe(false);

      files.clear();
      await reapply(observationId);

      expect([...files]).toEqual([]);
      expect(await shownPicture(catalogItemId)).toEqual(asReceived);
    });

    it("keeps a picture whose source was encoded", async () => {
      await serve("#884422");
      const { observationId, catalogItemId } = await promotedCard();
      const first = await shownPicture(catalogItemId);
      await serve("#224488");
      await reapply(observationId);
      const second = await shownPicture(catalogItemId);
      expect(second.sourceHash).not.toBe(first.sourceHash);
      expect(await rowNamesSource(catalogItemId, second.sourceHash)).toBe(false);

      files.clear();
      await reapply(observationId);

      expect([...files]).toEqual([]);
      expect(await shownPicture(catalogItemId)).toEqual(second);
    });
  });

  describe("a refresh whose picture is refused", () => {
    const { storage, serve } = usePromotionPictures();
    const id = "refused-A";
    const targetId = sourceObservationTargetId(id);
    const unknownPicture = "https://tcgplayer-cdn.tcgplayer.com/product/1_200w.jpg";
    const promoteCard = () =>
      createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations.promoteObservation({
        observationId: id,
        context,
      });
    const revised = (illustrator: string) => ({
      card: { ...tcgdexCard.card, illustrator },
      catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, illustrator } as never,
    });
    const isPicture = ({ eventType }: Readonly<{ eventType: string }>) =>
      eventType === "catalog.catalog-item.image-urls-set" ||
      eventType === "catalog.catalog-item.product-asset-sets-set";
    const item = async () =>
      (await itemHistory(targetId))
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState);

    /** What the release before the host check bound for a card whose address is refused now. */
    const planOfBefore = () => retainedPlan(id, undefined, { sourceImageUrls: [unknownPicture] }, "unchecked");

    async function status() {
      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      const rows = await pool.query("SELECT status FROM catalog_source_observations WHERE observation_id = $1", [id]);
      return rows.rows;
    }

    it("keeps the Item's picture, takes the record's other facts, and can be promoted again", async () => {
      await serve("#884422");
      await record(id, undefined, {
        ...revised("first"),
        imageBaseUrl: "https://assets.tcgdex.net/en/sv/sv01/001",
      } as never);
      await promoteCard();
      const before = await item();
      expect(before.productAssetSets).toHaveLength(1);
      const pictureEvents = (await itemHistory(targetId)).filter(isPicture);
      vi.mocked(fetch).mockClear();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      for (const illustrator of ["second", "third"]) {
        await record(id, undefined, {
          ...revised(illustrator),
          imageBaseUrl: "https://synthetic.invalid/en/sv/sv01/001",
          sourceImageUrls: [unknownPicture],
        } as never);
        await promoteCard();

        const after = await item();
        expect(after.fieldValues).not.toEqual(before.fieldValues);
        expect(JSON.stringify(after.fieldValues)).toContain(illustrator);
        expect(after.productAssetSets).toEqual(before.productAssetSets);
        expect(after.imageUrls).toEqual(before.imageUrls);
        expect((await itemHistory(targetId)).filter(isPicture)).toEqual(pictureEvents);
        expect(await status()).toEqual([{ status: "promoted" }]);
      }
      expect(fetch).not.toHaveBeenCalled();
    });

    it("still removes the picture when the record names none", async () => {
      await serve("#884422");
      await record(id, undefined, {
        ...revised("first"),
        imageBaseUrl: "https://assets.tcgdex.net/en/sv/sv01/001",
      } as never);
      await promoteCard();
      await record(id, undefined, { ...revised("second"), sourceImageUrls: [] });

      await promoteCard();

      expect(await item()).toMatchObject({ imageUrls: [], productAssetSets: [] });
    });

    it("finishes a promotion an earlier release wrote but did not record, then takes the refused address away", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const retained = await planOfBefore();
      const session = await boundSession(id, retained);
      await session.preparePlan(retained.plan);
      await session.applyCommands(retained.plan.commands, context);
      expect((await item()).imageUrls).toEqual([unknownPicture]);
      const written = await itemHistory(targetId);

      await promoteCard();
      expect(await itemHistory(targetId)).toEqual(written);
      expect(await status()).toEqual([{ status: "promoted" }]);

      await promoteCard();
      expect((await item()).imageUrls).toEqual([]);
    });

    it.each([
      ["another refused address", ["https://synthetic.invalid/other.jpg"]],
      ["the same refused address and another", [unknownPicture, "https://synthetic.invalid/other.jpg"]],
      ["the same refused address, with another fact", [unknownPicture]],
    ])("writes no refused address when the record of such a promotion now names %s", async (_what, sourceImageUrls) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await serve("#884422");
      const retained = await planOfBefore();
      const session = await boundSession(id, retained);
      await session.preparePlan(retained.plan);
      await session.applyCommands(retained.plan.commands, context);
      const written = await itemHistory(targetId);
      await record(id, undefined, { ...revised("second"), sourceImageUrls });
      vi.mocked(fetch).mockClear();

      // The Item is there, so what its record says now refreshes it. That takes the refused address away.
      await promoteCard();
      const since = (await itemHistory(targetId)).slice(written.length);
      expect(since.filter(isPicture).map(({ payload }) => payload)).toEqual([
        { imageUrls: [] },
        { productAssetSets: [] },
      ]);
      expect(await item()).toMatchObject({ imageUrls: [], productAssetSets: [] });
      expect(JSON.stringify((await item()).fieldValues)).toContain("second");
      expect(await status()).toEqual([{ status: "promoted" }]);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("never writes the refused address of a plan an earlier release bound but did not write", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const retained = await planOfBefore();
      await (await boundSession(id, retained)).preparePlan(retained.plan);

      // No try can finish this one: the plan stays bound and the record stays in review.
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(promoteCard()).rejects.toThrow("promotion-target-resume-conflict");
      expect(await itemHistory(targetId)).toEqual([]);
      expect(await status()).toEqual([{ status: "observed" }]);
    });
  });

  describe("a card whose record names no picture, at the address Catalog worked out", () => {
    const { storage, serve } = usePromotionPictures();
    const id = "unnamed-A";
    const targetId = sourceObservationTargetId(id);
    const imageBaseUrl = "https://assets.tcgdex.net/en/me/mep/027";
    const recordCard = (illustrator: string, image?: string) =>
      record(id, undefined, {
        card: { ...tcgdexCard.card, illustrator },
        catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, illustrator },
        imageBaseUrl,
        sourceImageUrls: [`${imageBaseUrl}/high.webp`],
        sourcePayload: { id: "mep-027", localId: "027", ...(image ? { image } : {}) },
      } as never);
    const answer = (status: number, body: string | null = null) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(body, { status, headers: { "content-type": "text/html" } })),
      );
    };
    const promoteCard = () =>
      createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations.promoteObservation({
        observationId: id,
        context,
      });
    const item = async () =>
      (await itemHistory(targetId))
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState);

    it.each([
      ["nothing", 404, null],
      ["a page", 200, "<p>"],
    ])("is promoted without one when there is %s, and gets it once there is one", async (_what, status, body) => {
      await recordCard("first");
      answer(status, body);
      for (let attempt = 0; attempt < 2; attempt++) {
        await promoteCard();
        await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
        expect(await item()).toMatchObject({ status: "draft", imageUrls: [], productAssetSets: [] });
      }

      await serve("#884422");
      await recordCard("second");
      await promoteCard();
      expect((await item()).productAssetSets).toHaveLength(1);
    });

    it.each([
      // The plan and the Item are one commit, the second. Before it nothing is stored, so the retry plans again.
      ["a first promotion", "this", "before", 2, 1],
      ["a first promotion", "this", "after", 2, 0],
      ["a refresh", "this", "before", 2, 1],
      // The Item already holds that plan, so this is a further refresh.
      ["a refresh", "this", "after", 2, 1],
      // A plan stored before its Item resumes as it is.
      ["a first promotion", "an earlier", "after", 2, 0],
      ["a refresh", "an earlier", "after", 2, 0],
    ])(
      "finishes %s of %s release that stopped %s commit %i once there is a picture, which the Item has after the next one",
      async (promotion, release, crash, commit, pictures) => {
        answer(404);
        await recordCard("first");
        if (promotion === "a refresh") {
          await promoteCard();
          await recordCard("second");
        }
        const promotions =
          release === "this"
            ? createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations
            : earlierSourceObservations(pool, services, storage);
        const stop = stopPromotion(crash, commit);
        await expect(promotions.promoteObservation({ observationId: id, context })).rejects.toThrow(
          "synthetic-promotion-crash",
        );
        stop.restore();

        await serve("#884422");
        await expect(promoteCard()).resolves.toMatchObject({ catalogItemId: targetId });
        expect((await item()).productAssetSets).toHaveLength(pictures);

        await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
        await promoteCard();
        expect((await item()).productAssetSets).toHaveLength(1);
      },
    );

    it("keeps the picture it has when there is none any more, and takes the record's other facts", async () => {
      await serve("#884422");
      await recordCard("first");
      await promoteCard();
      const { imageUrls, productAssetSets } = await item();
      expect(productAssetSets).toHaveLength(1);

      answer(404);
      await recordCard("second");
      await promoteCard();
      const after = await item();
      expect(after).toMatchObject({ imageUrls, productAssetSets });
      expect(JSON.stringify(after.fieldValues)).toContain("second");
    });

    it.each([
      ["the host cannot answer", 503, undefined],
      ["the record names that address itself", 404, imageBaseUrl],
    ])("is not promoted when %s", async (_what, status, image) => {
      await recordCard("first", image);
      answer(status);
      await expect(promoteCard()).rejects.toThrow("TCGdex asset request failed");
      expect(await itemHistory(targetId)).toEqual([]);
    });
  });

  describe("a refresh of a card whose picture an operator changed", () => {
    const { storage, serve } = usePromotionPictures();
    const id = "operator-A";
    const targetId = sourceObservationTargetId(id);
    const providerPicture = (name: string) => `https://assets.tcgdex.net/en/sv/sv01/${name}/high.webp`;
    const promoteCard = () =>
      createCatalogServices(pool, { catalogAssetStorage: storage }).sourceObservations.promoteObservation({
        observationId: id,
        context,
      });
    const recordCard = (illustrator: string, pictures: Readonly<Record<string, unknown>>) =>
      record(id, undefined, {
        card: { ...tcgdexCard.card, illustrator },
        catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, illustrator },
        ...pictures,
      } as never);
    const setAddress = (...imageUrls: string[]) =>
      services.items.commandHandler({
        streamId: `catalog.item-${targetId}`,
        command: { type: "SetCatalogItemImageUrls", imageUrls },
        context,
      });
    const item = async () =>
      (await itemHistory(targetId))
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState);
    const stored = { imageBaseUrl: "https://assets.tcgdex.net/en/sv/sv01/001" };

    it.each([
      ["set another address", ["https://assets.example/operator.webp"]],
      ["removed the address", []],
    ])("keeps it when the operator %s, and takes the record's other facts", async (_what, imageUrls) => {
      await serve("#884422");
      await recordCard("first", stored);
      await promoteCard();
      await setAddress(...imageUrls);
      const { productAssetSets } = await item();
      await serve("#224488");

      for (const illustrator of ["second", "third"]) {
        await recordCard(illustrator, stored);
        await promoteCard();
        const after = await item();
        expect(JSON.stringify(after.fieldValues)).toContain(illustrator);
        expect(after).toMatchObject({ imageUrls, productAssetSets });
      }
      expect(fetch).not.toHaveBeenCalled();
      await expectReplayable();
    });

    /** A seed run compares the recorded plan of a promoted record with the plans it could have. */
    async function expectReplayable() {
      await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      const recorded = await pool.query<{ promotion_plan_fingerprint: string }>(
        "SELECT promotion_plan_fingerprint FROM catalog_source_observations WHERE observation_id = $1",
        [id],
      );
      const { promotionPlanFingerprints } = await createCatalogServices(pool, {
        catalogAssetStorage: storage,
      }).sourceObservations.reconcilePromotedObservationForReplay({
        observationId: id,
        context,
        productAssetSource: {
          body: new Uint8Array(await (await fetch(stored.imageBaseUrl)).arrayBuffer()),
          contentType: "image/webp",
          sourceUrl: null,
          sourceHash: "sha256:synthetic-seed-picture",
        },
      });
      expect(promotionPlanFingerprints).toContain(recorded.rows[0]!.promotion_plan_fingerprint);
    }

    it("takes the provider's picture again once the operator gives the Item an address of it", async () => {
      await serve("#884422");
      await recordCard("first", stored);
      await promoteCard();
      const first = await item();
      await setAddress("https://assets.example/operator.webp");
      await setAddress(...first.imageUrls);
      await serve("#224488");
      await recordCard("second", stored);
      await promoteCard();
      const second = await item();
      expect(second.productAssetSets[0]!.sourceHash).not.toBe(first.productAssetSets[0]!.sourceHash);
      expect(second.imageUrls).not.toEqual(first.imageUrls);
    });

    it("follows an address its provider named, also from none and back to none", async () => {
      for (const sourceImageUrls of [
        [],
        [providerPicture("001")],
        [providerPicture("002")],
        [],
        [providerPicture("001")],
      ]) {
        await recordCard(`shows ${sourceImageUrls.join()}`, { sourceImageUrls });
        await promoteCard();
        expect((await item()).imageUrls).toEqual(sourceImageUrls);
      }
      await setAddress("https://assets.example/operator.webp");
      await recordCard("last", { sourceImageUrls: [providerPicture("002")] });
      await promoteCard();
      expect((await item()).imageUrls).toEqual(["https://assets.example/operator.webp"]);
    });

    it.each([1, 2])("finishes a refresh an earlier release stopped after %i picture events", async (pictureEvents) => {
      await recordCard("first", { sourceImageUrls: [providerPicture("001")] });
      await promoteCard();
      const baseline = (await itemHistory(targetId)).length;
      await recordCard("second", { sourceImageUrls: [] });
      const stop = stopPromotion("after", 2);
      await expect(
        earlierSourceObservations(pool, services, storage).promoteObservation({ observationId: id, context }),
      ).rejects.toThrow("synthetic-promotion-crash");
      stop.restore();
      const session = await acquire(targetId, [{ level: "member", observationId: id }]);
      const { batches } = [...session.evidence.bindings.values()].find((binding) => binding?.execution)!.execution!;
      const planned = batches.flat();
      const address = planned.findIndex(({ eventType }) => eventType === "catalog.catalog-item.image-urls-set");
      await session.append({
        streamId: `catalog.item-${targetId}`,
        expectedVersion: baseline,
        context,
        events: planned.slice(0, address + pictureEvents) as never,
      });

      await promoteCard();

      expect(contentOf((await itemHistory(targetId)).slice(baseline))).toEqual(planned);
      expect(await item()).toMatchObject({ imageUrls: [], productAssetSets: [] });
    });
  });

  it("allocates once for a legacy-only shared-port member set", async () => {
    await record("legacy-A");
    await record("legacy-B");
    const keys = [
      { level: "member", observationId: "legacy-A" },
      { level: "member", observationId: "legacy-B" },
    ] as const;
    const session = await reserve("cat_candidate_legacy", keys);
    expect(session.evidence.keys.has(JSON.stringify(["item", "tcgplayer", "product:synthetic-493958"]))).toBe(true);
    await expect(acquire("cat_candidate_other", [...keys].reverse())).rejects.toThrow(
      "promotion-target-bound-elsewhere",
    );
    await session.append({
      streamId: "catalog.item-cat_candidate_legacy",
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.catalog-item.created",
          payload: {
            itemId: "cat_candidate_legacy",
            languageCode: "en",
            title: { defaultLocale: "en", values: { en: "Synthetic candidate" } },
            subtitle: null,
            description: null,
          },
        },
      ],
    });
    expect(await itemCreations()).toHaveLength(1);
  });

  it.each([13, 14])("shared-port consumers cannot bypass retained application boundary %s", async (boundary) => {
    const retained = await retainedPlan("shared-port-retained-A");
    for (const command of retained.plan.commands.slice(0, boundary))
      await services.items.commandHandler({ streamId: `catalog.item-${retained.targetId}`, command, context });
    await record("shared-port-incoming-B");
    await expect(
      acquire("cat_candidate_attempted_fork", [{ level: "member", observationId: "shared-port-incoming-B" }]),
    ).rejects.toThrow("promotion-target-bound-elsewhere");
    expect(await itemCreations()).toHaveLength(1);
  });
});
