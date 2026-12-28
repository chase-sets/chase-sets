import { describe, expect, it } from "vitest";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { CatalogServices } from "../../../support/authoring-support/services";
import type { CatalogItemId } from "../../../ids";
import { seedContext as context } from "../../../support/seed-support/context";
import { promotionTargetBindingStream } from "../api/promotion/promotion-target-identity";
import { sourceObservationLinkExternalKey } from "../domain/domain";
import fixture from "../api/__fixtures__/tcgdex/normal.json";
import { usePromotionTargetExclusionFixture } from "./promotion-target-exclusion-fixture";

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for promotion target detachment DB proof.");
const describeDb = baseUrl ? describe : describe.skip;

describeDb("promotion target detachment", () => {
  let services: CatalogServices;
  let pool: PgTransactionalPool;
  const { boundary, record } = usePromotionTargetExclusionFixture(
    (prepare) => createTestDatabaseSnapshot(baseUrl!, "catalog", "promotion_target_detachment", prepare),
    (fresh) => {
      pool = fresh.pool;
      services = fresh.services;
    },
  );

  async function createItem(itemId: string, title: string) {
    await services.items.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "CreateCatalogItem",
        itemId: itemId as CatalogItemId,
        languageCode: "en",
        title: { defaultLocale: "en", values: { en: title } },
      },
      context,
    });
  }

  async function linkItem(itemId: string, key: { level: "item"; providerKey: string; externalKey: string }) {
    await services.items.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: { type: "LinkExternalCatalogItemReference", ...key },
      context,
    });
  }

  it("does not promote a second card's record onto the Item its provider's shared id points at", async () => {
    const key = { level: "item" as const, providerKey: "tcgplayer", externalKey: "product:two-cards" };
    const promote = async (observationId: string) => {
      const { catalogItemId } = await services.sourceObservations.promoteObservation({ observationId, context });
      await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
      return catalogItemId!;
    };
    const itemHistory = (itemId: string) =>
      readCompleteStream(createPostgresEventStore({ pool }), { streamId: `catalog.item-${itemId}` });
    await record("first-card", key.externalKey);
    const first = await promote("first-card");
    const before = await itemHistory(first);
    await record("second-card", key.externalKey, {
      card: { ...fixture.card, localId: "002", name: "Synthetic second card" },
      mergeIdentity: { ...fixture.mergeIdentity, cardNumber: "002" },
    });

    await expect(promote("second-card")).rejects.toThrow("promotion-target-shared-reference");
    expect(await itemHistory(first)).toEqual(before);
    const reapplied = await services.sourceObservations.reapplyObservations({
      observationIds: ["first-card"],
      context,
      reapplyProfileMode: "original-source-profile",
    });
    expect(reapplied.outcomes).toMatchObject([{ status: "reapplied", catalogItemId: first }]);

    // The provider corrects the first card: the id still needs an operator to take it off that Item.
    await record("first-card", "product:first-card", {
      catalogHashMaterial: { ...fixture.catalogHashMaterial, variant: "corrected" },
    });
    await expect(promote("second-card")).rejects.toThrow("promotion-target-shared-reference");
    await boundary().detach({ itemId: first, references: [key], context });
    await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
    expect(await promote("second-card")).not.toBe(first);
  });

  it("detaches A and allows a later candidate B to acquire the same key", async () => {
    const key = { level: "item" as const, providerKey: "synthetic", externalKey: "product:detach" };
    await createItem("cat_detach_a", "Detach A");
    await linkItem("cat_detach_a", key);
    await boundary().acquire({
      keys: [key],
      additionalTargetIds: ["cat_detach_a"],
      context,
      validateAuthority: async () => undefined,
      selectTarget: async () => "cat_detach_a",
    });
    await boundary().detach({ itemId: "cat_detach_a", references: [key], context });
    const released = await readCompleteStream(createPostgresEventStore({ pool }), {
      streamId: promotionTargetBindingStream(key),
    });
    expect(released.at(-1)?.eventType).toBe("catalog.promotion-target.released");
    await expect(
      boundary().acquire({
        keys: [key],
        additionalTargetIds: ["cat_detach_b"],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async () => "cat_detach_b",
      }),
    ).resolves.toMatchObject({ targetId: "cat_detach_b" });
  });

  it("refuses when the binding belongs to another Item", async () => {
    const key = { level: "item" as const, providerKey: "synthetic", externalKey: "product:other-owner" };
    await createItem("cat_detach_owner", "Owner");
    await createItem("cat_detach_wrong", "Wrong Item");
    await linkItem("cat_detach_owner", key);
    await boundary().acquire({
      keys: [key],
      additionalTargetIds: ["cat_detach_owner"],
      context,
      validateAuthority: async () => undefined,
      selectTarget: async () => "cat_detach_owner",
    });

    await expect(boundary().detach({ itemId: "cat_detach_wrong", references: [key], context })).rejects.toThrow(
      "promotion-target-detach-bound-elsewhere",
    );
  });

  it("refuses a binding whose execution batches are not complete on the Item", async () => {
    const key = { level: "item" as const, providerKey: "synthetic", externalKey: "product:mid-execution" };
    await createItem("cat_detach_execution", "Mid execution");
    await linkItem("cat_detach_execution", key);
    const eventStore = createPostgresEventStore({ pool });
    await eventStore.appendToStream({
      streamId: promotionTargetBindingStream(key),
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "catalog.promotion-target.bound",
          payload: {
            version: 2,
            key,
            targetId: "cat_detach_execution",
            operationId: "mid-execution",
            generation: 1,
            execution: {
              planFingerprint: "a".repeat(64),
              baselineVersion: 2,
              batches: [[{ eventType: "catalog.catalog-item.external-catalog-item-reference-linked", payload: {} }]],
            },
          },
        },
      ],
    });

    await expect(boundary().detach({ itemId: "cat_detach_execution", references: [key], context })).rejects.toThrow(
      "promotion-target-detach-execution-incomplete",
    );
  });

  it("excludes a detached Source Observation only when every locating key is released", async () => {
    const key = { level: "item" as const, providerKey: "tcgplayer", externalKey: "product:detach-source" };
    const member = { level: "member" as const, observationId: "detach-candidate" };
    await record("detach-source", key.externalKey, { languageCode: "zh-TW" });
    const promoted = await services.sourceObservations.promoteObservation({
      observationId: "detach-source",
      context,
    });
    await record("detach-candidate", "product:detach-candidate", { languageCode: "en" });

    await expect(
      boundary().acquire({
        keys: [key, member],
        additionalTargetIds: ["cat_detach_after_no_release"],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async () => "cat_detach_after_no_release",
      }),
    ).rejects.toThrow("promotion-target-bound-elsewhere");

    if (!promoted.catalogItemId) throw new Error("Promotion did not create a Catalog Item");
    await boundary().detach({ itemId: promoted.catalogItemId, references: [key], context });
    await expect(
      boundary().acquire({
        keys: [key, member],
        additionalTargetIds: ["cat_detach_after_release"],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async () => "cat_detach_after_release",
      }),
    ).resolves.toMatchObject({ targetId: "cat_detach_after_release" });

    const partialKey = {
      level: "item" as const,
      providerKey: "tcgplayer",
      externalKey: "product:detach-partial",
    };
    const partialProductKey = {
      level: "product" as const,
      providerKey: "tcgdex",
      externalKey: sourceObservationLinkExternalKey("zh-TW", "detach-partial"),
    };
    await record("detach-partial", partialKey.externalKey, { languageCode: "zh-TW" });
    const partial = await services.sourceObservations.promoteObservation({
      observationId: "detach-partial",
      context,
    });
    if (!partial.catalogItemId) throw new Error("Partial promotion did not create a Catalog Item");
    await boundary().detach({ itemId: partial.catalogItemId, references: [partialKey], context });
    await record("detach-partial-candidate", "product:detach-partial-candidate", { languageCode: "en" });

    await expect(
      boundary().acquire({
        keys: [partialKey, partialProductKey, { level: "member", observationId: "detach-partial-candidate" }],
        additionalTargetIds: ["cat_detach_partial_candidate"],
        context,
        validateAuthority: async () => undefined,
        selectTarget: async () => "cat_detach_partial_candidate",
      }),
    ).rejects.toThrow("promotion-target-bound-elsewhere");
  });
});
