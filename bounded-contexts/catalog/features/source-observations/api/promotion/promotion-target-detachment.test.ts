import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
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

const context = {
  tenantId: "tnt_catalog_test",
  audit: { forAccountId: "acct_catalog_test", performedByUserId: "usr_catalog_test" },
} as EventStoreContext;

const key: PromotionReferenceKey = { level: "item", providerKey: "synthetic", externalKey: "product:sv8-001" };

async function appendItem(eventStore: ReturnType<typeof createInMemoryEventStore>["eventStore"], id: string) {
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
  const linked = decideCatalogItem(state, {
    type: "LinkExternalCatalogItemReference",
    providerKey: key.providerKey,
    externalKey: key.externalKey,
  });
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
});
