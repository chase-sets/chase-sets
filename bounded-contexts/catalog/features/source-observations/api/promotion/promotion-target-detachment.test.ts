import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
} from "../../../catalog-items/domain/domain";
import { createPromotionTargetExclusion } from "./promotion-target-exclusion";
import {
  promotionTargetBindingStream,
  retainedPromotionTargetBindingStream,
  type PromotionReferenceKey,
} from "./promotion-target-identity";
import { discoverPromotionTargets, foldPromotionTargetBinding } from "./promotion-target-discovery";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  decideSourceObservation,
  initialSourceObservationState,
  type SourceObservationEvent,
} from "../../domain/domain";
import { normalizeCatalogProviderSourceObservation } from "../provider-source-observation-normalizer";
import { tcgdexPokemonCardSourceObservationMappingContract } from "../tcgdex-executable-mapping-contract";
import fixture from "../__fixtures__/tcgdex/normal.json";
import { sourceObservationTargetId } from "./promotion-target-identity";

const context = {
  tenantId: "tnt_catalog_test",
  audit: { forAccountId: "acc_catalog_test", performedByUserId: "usr_catalog_test" },
} as EventStoreContext;

const key: PromotionReferenceKey = { level: "item", providerKey: "synthetic", externalKey: "product:sv8-001" };

async function appendItem(
  eventStore: ReturnType<typeof createInMemoryEventStore>["eventStore"],
  id: string,
  references: readonly PromotionReferenceKey[] = [key],
) {
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  let state = initialCatalogItemState;
  const events = [
    ...decideCatalogItem(state, {
      type: "CreateCatalogItem",
      itemId: id as `cat_${string}`,
      languageCode: "en",
      title: { defaultLocale: "en", values: { en: "Synthetic item" } },
    }),
  ];
  state = events.reduce(evolveCatalogItem, state);
  const linked = references.flatMap((reference) =>
    decideCatalogItem(state, {
      type: "LinkExternalCatalogItemReference",
      providerKey: reference.providerKey,
      externalKey: reference.externalKey,
    }),
  );
  await eventStore.appendToStream({
    streamId: `catalog.item-${id}`,
    expectedVersion: 0,
    context,
    events: [...events, ...linked].map(codec.encode),
  });
}

function createBoundary(eventStore: ReturnType<typeof createInMemoryEventStore>["eventStore"]) {
  return createPromotionTargetExclusion({
    eventStore,
    ready: async () => undefined,
    locate: async (reference) =>
      (await eventStore.readAll())
        .filter(
          (event) =>
            event.streamId.startsWith("catalog.item-") &&
            event.eventType.includes("external-catalog-item-reference-") &&
            event.payload.providerKey === reference.providerKey &&
            event.payload.externalKey === reference.externalKey,
        )
        .map((event) => event.streamId),
    append: (inputs) => eventStore.appendToStreams!(inputs),
  });
}

async function appendSource(
  eventStore: ReturnType<typeof createInMemoryEventStore>["eventStore"],
  observationId: string,
  externalKey: string,
  additionalReferences: readonly string[] = [],
) {
  const mapped = normalizeCatalogProviderSourceObservation({
    contract: tcgdexPokemonCardSourceObservationMappingContract,
    payload: {
      ...fixture,
      observationId,
      externalKey,
      externalCatalogItemReferences: [
        { providerKey: "tcgplayer", externalKey },
        ...additionalReferences.map((reference) => ({ providerKey: "tcgplayer", externalKey: reference })),
      ],
    },
    observedAt: "2026-10-10T00:00:00.000Z",
  });
  if (!mapped.observation) throw new Error("Source fixture did not map");
  const codec = createPassthroughDomainEventCodec<SourceObservationEvent>();
  await eventStore.appendToStream({
    streamId: `catalog.source-observation-${observationId}`,
    expectedVersion: 0,
    context,
    events: decideSourceObservation(initialSourceObservationState, {
      type: "RecordSourceObservation",
      ...mapped.observation,
    }).map(codec.encode),
  });
}

describe("promotion target detachment", () => {
  it("unlinks and releases in one append, then permits a later owner", async () => {
    const { eventStore } = createInMemoryEventStore();
    await appendItem(eventStore, "cat_owner_a");
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(key),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key, targetId: "cat_owner_a", operationId: "bind-a", generation: 1 },
        },
      ],
    });
    const boundary = createBoundary(eventStore);
    await expect(boundary.detach({ itemId: "cat_owner_a", references: [key], context })).resolves.toMatchObject({
      detached: [key],
      unlinked: [key],
    });
    const bindingHistory = await readCompleteStream(eventStore, { streamId: promotionTargetBindingStream(key) });
    expect(foldPromotionTargetBinding(promotionTargetBindingStream(key), bindingHistory)).toBeNull();
    await expect(
      boundary.acquire({
        keys: [key],
        additionalTargetIds: ["cat_owner_b"],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async () => "cat_owner_b",
      }),
    ).resolves.toMatchObject({ targetId: "cat_owner_b" });
  });

  it("reports what it wrote, so the caller can wait for the Item's page to show it", async () => {
    const { eventStore } = createInMemoryEventStore();
    await appendItem(eventStore, "cat_owner_a");
    const boundary = createBoundary(eventStore);
    const release = () =>
      runWithEventCommitMetadata(async () => {
        await boundary.detach({ itemId: "cat_owner_a", references: [key], context });
        return getEventCommitMetadata();
      });

    const written = await release();
    expect(written.committedEvents.map((event) => event.eventType)).toEqual([
      "catalog.catalog-item.external-catalog-item-reference-unlinked",
    ]);
    expect(written.sources.map((source) => source.sourceContextName)).toEqual(["catalog"]);

    expect((await release()).eventIds).toEqual([]);
  });

  it("refuses a binding owned by another item without writing", async () => {
    const { eventStore } = createInMemoryEventStore();
    await appendItem(eventStore, "cat_owner_a");
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(key),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key, targetId: "cat_owner_other", operationId: "bind-other", generation: 1 },
        },
      ],
    });
    const before = await eventStore.readAll();
    await expect(
      createBoundary(eventStore).detach({ itemId: "cat_owner_a", references: [key], context }),
    ).rejects.toThrow("promotion-target-detach-bound-elsewhere");
    expect(await eventStore.readAll()).toEqual(before);
  });

  it("refuses an incomplete execution fence without writing", async () => {
    const { eventStore } = createInMemoryEventStore();
    await appendItem(eventStore, "cat_owner_a");
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(key),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: {
            version: 2,
            key,
            targetId: "cat_owner_a",
            operationId: "bind-a",
            generation: 1,
            execution: {
              planFingerprint: "a".repeat(64),
              baselineVersion: 2,
              batches: [[{ eventType: "catalog.catalog-item.external-product-reference-linked", payload: {} }]],
            },
          },
        },
      ],
    });
    const before = await eventStore.readAll();
    await expect(
      createBoundary(eventStore).detach({ itemId: "cat_owner_a", references: [key], context }),
    ).rejects.toThrow("promotion-target-detach-execution-incomplete");
    expect(await eventStore.readAll()).toEqual(before);
  });

  it("does not resurrect a retained legacy binding after a canonical release", async () => {
    const { eventStore } = createInMemoryEventStore();
    const raw = { level: "item" as const, providerKey: " Synthetic ", externalKey: " Product:Legacy " };
    const canonical = { level: "item" as const, providerKey: "synthetic", externalKey: "product:legacy" };
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(canonical),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key: canonical, targetId: "cat_legacy", operationId: "bind", generation: 1 },
        },
        {
          eventType: "catalog.promotion-target.released",
          payload: {
            version: 2,
            key: canonical,
            previousTargetId: "cat_legacy",
            operationId: "release",
            generation: 2,
            reason: "operator-detach-promotion-target-reference",
          },
        },
      ],
    });
    await eventStore.appendToStream({
      streamId: retainedPromotionTargetBindingStream(raw),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 1, key: raw, targetId: "cat_legacy", operationId: "legacy", generation: 1 },
        },
      ],
    });
    const evidence = await discoverPromotionTargets({
      eventStore,
      keys: [raw],
      additionalTargetIds: ["cat_candidate"],
      locate: async () => [],
    });
    expect(evidence.bindings.get(JSON.stringify(["item", "synthetic", "product:legacy"]))).toBeNull();
  });

  async function releasedSourceKey(eventStore: ReturnType<typeof createInMemoryEventStore>["eventStore"]) {
    const releasedKey = { level: "item" as const, providerKey: "tcgplayer", externalKey: "product:released" };
    const sourceId = "source-released-then-rebound";
    await appendSource(eventStore, sourceId, releasedKey.externalKey);
    const sourceTarget = sourceObservationTargetId(sourceId);
    await appendItem(eventStore, sourceTarget, []);
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(releasedKey),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key: releasedKey, targetId: sourceTarget, operationId: "bind", generation: 1 },
        },
        {
          eventType: "catalog.promotion-target.released",
          payload: {
            version: 2,
            key: releasedKey,
            previousTargetId: sourceTarget,
            operationId: "release",
            generation: 2,
            reason: "operator-detach-promotion-target-reference",
          },
        },
      ],
    });
    return { releasedKey, sourceTarget };
  }

  it("keeps a released source out when a failed attempt left the key bound to the candidate's own target", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { releasedKey } = await releasedSourceKey(eventStore);
    // An earlier attempt acquired (binding the key to its allocated target) and then failed before
    // writing that target, for example while fetching assets.
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(releasedKey),
      expectedVersion: 2,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key: releasedKey, targetId: "cat_new_target", operationId: "attempt", generation: 3 },
        },
      ],
    });
    let nominated: readonly string[] = [];
    const boundary = createPromotionTargetExclusion({
      eventStore,
      ready: async () => undefined,
      locate: async () => ["catalog.source-observation-source-released-then-rebound"],
      append: (inputs) => eventStore.appendToStreams!(inputs),
    });
    await expect(
      boundary.acquire({
        keys: [releasedKey],
        additionalTargetIds: ["cat_new_target"],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async (evidence) => {
          nominated = [...evidence.sources.keys()];
          return "cat_new_target";
        },
      }),
    ).resolves.toMatchObject({ targetId: "cat_new_target" });
    expect(nominated).toEqual([]);
  });

  it("re-admits a released source once the key is bound back to its target", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { releasedKey, sourceTarget } = await releasedSourceKey(eventStore);
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(releasedKey),
      expectedVersion: 2,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key: releasedKey, targetId: sourceTarget, operationId: "rebind", generation: 3 },
        },
      ],
    });
    const evidence = await discoverPromotionTargets({
      eventStore,
      keys: [releasedKey],
      additionalTargetIds: ["cat_new_target"],
      locate: async () => ["catalog.source-observation-source-released-then-rebound"],
    });
    expect([...evidence.sources.keys()]).toEqual(["source-released-then-rebound"]);
  });

  it("re-admits a source when a later closure key locates it without a release", async () => {
    const { eventStore } = createInMemoryEventStore();
    const firstKey = { level: "item" as const, providerKey: "tcgplayer", externalKey: "product:first" };
    const secondKey = { level: "item" as const, providerKey: "tcgplayer", externalKey: "product:second" };
    const sourceId = "source-reopened-by-closure";
    await appendSource(eventStore, sourceId, firstKey.externalKey, [secondKey.externalKey]);
    const sourceTarget = sourceObservationTargetId(sourceId);
    await appendItem(eventStore, sourceTarget, [firstKey, secondKey]);
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(firstKey),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: { version: 2, key: firstKey, targetId: sourceTarget, operationId: "first", generation: 1 },
        },
        {
          eventType: "catalog.promotion-target.released",
          payload: {
            version: 2,
            key: firstKey,
            previousTargetId: sourceTarget,
            operationId: "release",
            generation: 2,
            reason: "operator-detach-promotion-target-reference",
          },
        },
      ],
    });
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(secondKey),
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: {
            version: 2,
            key: secondKey,
            targetId: sourceTarget,
            operationId: "second",
            generation: 1,
          },
        },
      ],
    });
    await expect(
      createBoundary(eventStore).acquire({
        keys: [firstKey],
        additionalTargetIds: ["cat_new_target", sourceTarget],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async () => "cat_new_target",
      }),
    ).rejects.toThrow("promotion-target-bound-elsewhere");
  });
});
