import { createHash } from "node:crypto";
import sharp from "sharp";
import { beforeEach, describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { isPgCommitOutcomeUnknown } from "@chase-sets/event-core-postgres";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { ObjectStorage } from "@chase-sets/object-storage";
import { createId } from "@chase-sets/primitives/typed-ids";
import { initialMarketplaceListingState, type MarketplaceListingPhoto } from "../domain/domain";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { createMarketplaceDraftPhotoPort } from "./draft-photos";
import { createMarketplaceListingRuntime } from "./runtime";

const accountId = createId("acc");
const context = { tenantId: createId("tnt"), audit: { performedByUserId: createId("usr"), forAccountId: accountId } };

// A listing's creation event has none of these unless it is for a sales channel only.
const {
  publicationScope: _publicationScope,
  nativeVisibility: _nativeVisibility,
  nativeFeeState: _nativeFeeState,
  ...blank
} = initialMarketplaceListingState;

/** A small picture of one shade, so every shade is another photo. */
const picture = async (shade: number) =>
  new Uint8Array(
    await sharp({ create: { width: 60, height: 80, channels: 3, background: { r: shade, g: 90, b: 40 } } })
      .composite([
        { input: { create: { width: 10, height: 10, channels: 3, background: "white" } }, top: 20, left: 20 },
      ])
      .jpeg()
      .toBuffer(),
  );

function fixture() {
  const { eventStore } = createInMemoryEventStore();
  const files = new Map<string, Uint8Array>();
  let whileStoring: (() => Promise<unknown>) | null = null;
  const listingPhotoStorage: ObjectStorage = {
    putObject: async ({ key, body }) => {
      const during = whileStoring;
      whileStoring = null;
      await during?.();
      files.set(key, body);
      return { key, publicUrl: "https://photos.invalid/" + key };
    },
    getObject: async () => {
      throw new Error("unexpected read");
    },
    deleteObjects: async (keys) => keys.forEach((key) => files.delete(key)),
  };
  const { eventStore: store, loseNextAnswer } = storeThatLosesAnswers(eventStore);
  const listings = createMarketplaceListingRuntime({
    eventStore: store,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: { query: async () => ({ rows: [], rowCount: 0 }) } as never,
    commercialTermsResolver: {} as never,
    listingPhotoStorage,
  });
  const append = async (listingId: string, eventType: string, payload: object) => {
    const version = (await eventStore.readStream({ streamId: `marketplace.listing-${listingId}` })).length;
    await eventStore.appendToStream({
      streamId: `marketplace.listing-${listingId}`,
      expectedVersion: version || "no_stream",
      context,
      events: [{ eventType, payload: payload as never }],
    });
  };
  const draft = async (change: object = {}) => {
    const listingId = createId("lst");
    await append(listingId, "marketplace.listing.created", {
      ...blank,
      listingId,
      accountId,
      ...change,
    });
    return listingId;
  };
  const add = async (listingId: string, body: Uint8Array, contentType = "image/jpeg") =>
    listings.draftPhotos.addDraftPhoto({ accountId, listingId, body, contentType }, context);
  const read = async (listingId: string) =>
    (await listings.draftPhotos.readDraftPhotos({ accountId, listingIds: [listingId] })).get(listingId)!;
  const events = async (listingId: string) =>
    (await eventStore.readStream({ streamId: `marketplace.listing-${listingId}` })).map(({ eventType }) => eventType);
  return {
    listings,
    loseNextAnswer,
    files,
    append,
    draft,
    add,
    read,
    events,
    /** Runs once, after the photo was judged and before it is recorded. */
    whileStoring: (during: () => Promise<unknown>) => (whileStoring = during),
  };
}

let t: ReturnType<typeof fixture>;
beforeEach(() => {
  t = fixture();
});

/** A listing that is no longer a draft. */
async function after(...events: readonly string[]) {
  const listingId = await t.draft();
  for (const event of events) await t.append(listingId, "marketplace.listing." + event, { listingId });
  return listingId;
}

describe("photos brought into a draft", () => {
  it("stores a photo like an upload and names no side yet", async () => {
    const listingId = await t.draft();
    const added = await t.add(listingId, await picture(10));
    expect(added).toEqual({ outcome: "added", photoId: expect.stringMatching(/^lpho_/u) });
    expect(t.files.size).toBe(7);
    const draft = await t.read(listingId);
    expect(draft).toMatchObject({ open: true, room: 23, confirmed: false });
    expect(draft.photos).toEqual([expect.objectContaining({ slotId: null, viewKind: null, sortOrder: 0 })]);
  });

  it("adds a photo the draft already has only once, also when two requests come together", async () => {
    const listingId = await t.draft();
    const body = await picture(10);
    const first = await t.add(listingId, body);
    expect(await t.add(listingId, body)).toEqual({ ...first, outcome: "known" });
    const second = await picture(20);
    const both = await Promise.all([t.add(listingId, second), t.add(listingId, second)]);
    expect(both.map(({ outcome }) => outcome).sort()).toEqual(["added", "known"]);
    expect((await t.read(listingId)).photos).toHaveLength(2);
    expect(t.files.size).toBe(14);
  });

  it("keeps what someone else changed on the draft meanwhile", async () => {
    const listingId = await t.draft();
    t.whileStoring(() =>
      t.append(listingId, "marketplace.listing.price-updated", {
        priceAmount: "9.00",
        priceCurrencyCode: "USD",
        feeLock: null,
      }),
    );
    expect(await t.add(listingId, await picture(10))).toMatchObject({ outcome: "added" });
    expect(await t.events(listingId)).toEqual([
      "marketplace.listing.created",
      "marketplace.listing.price-updated",
      "marketplace.listing.photos-added",
    ]);
  });

  it("leaves no file behind when the draft goes away while a photo is stored", async () => {
    const listingId = await t.draft();
    t.whileStoring(() => t.append(listingId, "marketplace.listing.withdrawn", {}));
    expect(await t.add(listingId, await picture(10))).toEqual({ outcome: "closed" });
    expect(t.files.size).toBe(0);
  });

  it("keeps the files of a photo that was recorded although the answer was lost", async () => {
    const listingId = await t.draft();
    const body = await picture(10);
    t.loseNextAnswer("stored");
    await expect(t.add(listingId, body)).rejects.toSatisfy(isPgCommitOutcomeUnknown);
    expect(t.files.size).toBe(7);
    expect(await t.add(listingId, body)).toMatchObject({ outcome: "known" });
    expect(t.files.size).toBe(7);
  });

  it("stores no photo of another card, also when the seller changes the number while it is stored", async () => {
    const gradedCard = {
      gradingCompany: "CGC",
      grade: "10",
      certificationNumber: "1001",
      population: null,
      conditionDescriptors: [],
    };
    const listingId = await t.draft({ gradedCard });
    const body = await picture(10);
    const add = (number: string) =>
      t.listings.draftPhotos.addDraftPhoto(
        {
          accountId,
          listingId,
          body,
          contentType: "image/jpeg",
          isCard: (card) => card?.certificationNumber === number,
        },
        context,
      );
    expect(await add("1002")).toEqual({ outcome: "other-card" });
    t.whileStoring(() =>
      t.append(listingId, "marketplace.listing.certification-number-set", { certificationNumber: "1002" }),
    );
    expect(await add("1001")).toEqual({ outcome: "other-card" });
    expect(t.files.size).toBe(0);
    expect(await add("1002")).toMatchObject({ outcome: "added" });
  });

  it("touches only the seller's own listing that was never on sale", async () => {
    const body = await picture(10);
    for (const listingId of [
      createId("lst"),
      await t.draft({ accountId: createId("acc") }),
      await after("published"),
      await after("published", "paused"),
      await after("withdrawn"),
    ])
      expect(await t.add(listingId, body)).toEqual({ outcome: "closed" });
    expect(t.files.size).toBe(0);
    const other = await t.draft({ accountId: createId("acc") });
    expect(await t.listings.draftPhotos.readDraftPhotos({ accountId, listingIds: [other] })).toEqual(new Map());
  });

  it("says when no more photos fit", async () => {
    const listingId = await t.draft();
    const { photoId } = (await t.add(listingId, await picture(1))) as { photoId: string };
    const [photo] = (await t.read(listingId)).photos as [MarketplaceListingPhoto];
    const full = Array.from({ length: 24 }, (_, index) => ({
      ...photo,
      photoId: index ? createId("lpho") : photoId,
      sortOrder: index,
      assetSet: { ...photo.assetSet, sourceHash: createHash("sha256").update(String(index)).digest("hex") },
    }));
    await t.append(listingId, "marketplace.listing.photos-added", { evidence: full });
    expect((await t.read(listingId)).room).toBe(0);
    expect(await t.add(listingId, await picture(30))).toEqual({ outcome: "full" });
    expect(t.files.size).toBe(7);
  });

  it("refuses a file that is no picture, too large or of another type, and stores nothing", async () => {
    const listingId = await t.draft();
    expect(await t.add(listingId, new TextEncoder().encode("no picture"))).toEqual({ outcome: "unreadable" });
    expect(await t.add(listingId, new Uint8Array())).toEqual({ outcome: "unreadable" });
    expect(await t.add(listingId, await picture(10), "image/gif")).toEqual({ outcome: "unreadable" });
    expect(await t.add(listingId, new Uint8Array(10 * 1024 * 1024 + 1))).toEqual({ outcome: "too-large" });
    expect(t.files.size).toBe(0);
    expect(await t.events(listingId)).toEqual(["marketplace.listing.created"]);
  });
});

describe("saying which photo is the front and which the back", () => {
  const draftWith = async (count: number) => {
    const listingId = await t.draft();
    const photoIds: string[] = [];
    for (let index = 0; index < count; index++)
      photoIds.push(((await t.add(listingId, await picture(index * 20))) as { photoId: string }).photoId);
    return { listingId, photoIds };
  };
  const confirm = (listingId: string, front: string, back: string) =>
    t.listings.draftPhotos.confirmDraftPhotos({ accountId, listingId, front, back }, context);

  it("names both sides, shows them first and records a repeat once", async () => {
    const { listingId, photoIds } = await draftWith(3);
    const [first, second, third] = photoIds as [string, string, string];
    expect(await confirm(listingId, third, first)).toEqual({ outcome: "confirmed" });
    const draft = await t.read(listingId);
    expect(draft.confirmed).toBe(true);
    expect(draft.photos.map(({ photoId, slotId, viewKind }) => [photoId, slotId, viewKind])).toEqual([
      [third, "front", "front"],
      [first, "back", "back"],
      [second, null, null],
    ]);
    const before = await t.events(listingId);
    expect(await confirm(listingId, third, first)).toEqual({ outcome: "confirmed" });
    expect(await t.events(listingId)).toEqual(before);
  });

  it("lets the seller change it", async () => {
    const { listingId, photoIds } = await draftWith(3);
    const [first, second, third] = photoIds as [string, string, string];
    await confirm(listingId, first, second);
    await confirm(listingId, second, third);
    expect((await t.read(listingId)).photos.map(({ photoId, slotId }) => [photoId, slotId])).toEqual([
      [second, "front"],
      [third, "back"],
      [first, null],
    ]);
  });

  it("refuses one photo for both sides, a photo that is gone and a listing on sale", async () => {
    const { listingId, photoIds } = await draftWith(2);
    const [first, second] = photoIds as [string, string];
    expect(await confirm(listingId, first, first)).toEqual({ outcome: "changed" });
    expect(await confirm(listingId, first, createId("lpho"))).toEqual({ outcome: "changed" });
    await t.append(listingId, "marketplace.listing.photo-removed", { photoId: second });
    expect(await confirm(listingId, first, second)).toEqual({ outcome: "changed" });
    const onSale = await after("published");
    expect(await confirm(onSale, first, second)).toEqual({ outcome: "closed" });
    expect((await t.read(listingId)).confirmed).toBe(false);
  });
});

describe("the port other contexts use", () => {
  const delivery = { baseUrl: "https://photos.example.com", allowLocal: false };

  it("shows a small and a large address only where the host delivers photos", async () => {
    const listingId = await t.draft();
    const port = createMarketplaceDraftPhotoPort(() => ({ listings: t.listings }), delivery);
    const added = await port.addPhoto(
      { accountId, listingId, body: await picture(10), contentType: "image/jpeg" },
      context,
    );
    const photoId = "photoId" in added ? added.photoId : "";
    const [photo] = (await port.readDrafts({ accountId, listingIds: [listingId] })).get(listingId)!.photos;
    const address = `https://photos.example.com/marketplace/listings/${listingId}/${photoId}/catalog-detail-`;
    expect(photo).toEqual({
      photoId,
      side: null,
      url: expect.stringContaining(address),
      largeUrl: expect.stringContaining(address),
    });
    expect(photo!.url).not.toBe(photo!.largeUrl);
    const hidden = createMarketplaceDraftPhotoPort(() => ({ listings: t.listings }));
    expect((await hidden.readDrafts({ accountId, listingIds: [listingId] })).get(listingId)!.photos).toEqual([
      { photoId, side: null, url: null, largeUrl: null },
    ]);
    expect(await port.readLimit()).toBe(10 * 1024 * 1024);
  });

  it("fails by name while Marketplace is not mounted", async () => {
    await expect(createMarketplaceDraftPhotoPort(() => undefined).readLimit()).rejects.toThrow(
      "Marketplace draft photos are unavailable.",
    );
  });
});
