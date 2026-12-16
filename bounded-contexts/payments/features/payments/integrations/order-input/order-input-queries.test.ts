import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId, OrderId } from "@chase-sets/primitives/typed-ids";
import { listPaymentOrderInputs } from "./order-input-queries";

const listingKey = (listingId: string, photoId: string) =>
  `marketplace/listings/${listingId}/${photoId}/catalog-detail-480w-1x-abc-trim-alpha-v1-def.webp`;
const legacyKey = "marketplace/listings/acc_seller/lst_halo/lpho_old/catalog-detail-480w-1x.webp";
const snapshotAsset = (storageKey: string, role = "catalog-detail") => ({
  role,
  storageKey,
  // Recorded at upload by a local origin; never republished.
  publicUrl: `http://localhost:8080/marketplace-listing-photos/${storageKey}`,
  width: 480,
  height: 640,
  density: 1,
  mediaType: "image/webp",
  byteSize: 1234,
});
const snapshotItem = (photoId: string, sortOrder: number, storageKey: string) => ({
  photoId,
  slotId: "front",
  viewKind: "front",
  sortOrder,
  sourceHash: `hash_${photoId}`,
  assetRevision: `rev_${photoId}`,
  capturedAt: null,
  uploadedAt: "2026-07-10T00:00:00.000Z",
  // Snapshots record the source first, as buildListingEvidenceSnapshot does; it is never public.
  assets: [snapshotAsset(storageKey.replace("catalog-detail-", "source-"), "source"), snapshotAsset(storageKey)],
});
const listingEvidenceSnapshot = {
  schemaVersion: 1,
  policyHash: null,
  snapshotHash: "hash",
  createdAt: "2026-07-10T00:00:00.000Z",
  evidence: [
    snapshotItem("lpho_old", 0, legacyKey),
    snapshotItem("lpho_new", 1, listingKey("lst_halo", "lpho_new")),
    snapshotItem("lpho_moved", 2, listingKey("lst_other", "lpho_moved")),
  ],
};
const photoDelivery = { baseUrl: "https://photos.test", allowLocal: false };

describe("listPaymentOrderInputs", () => {
  const db = {
    query: async <T>() => ({
      rows: [
        {
          order_id: "ord_1",
          listing_evidence_snapshots: [{ lineId: "oln_1", itemTitle: "Halo", listingEvidenceSnapshot }],
        },
      ] as T[],
    }),
  } satisfies PgQueryable;
  const read = (delivery?: typeof photoDelivery) =>
    listPaymentOrderInputs(db, ["ord_1" as OrderId], "acc_buyer" as AccountId, delivery);

  it("serves checkout photos from the current base and leaves out legacy keys and recorded URLs", async () => {
    const [order] = await read(photoDelivery);
    const gallery = order?.listing_evidence[0]?.gallery ?? [];
    // The stored line has no Listing, so each key's own Listing is used; a legacy key never matches.
    expect(gallery.map((image) => image.photoId)).toEqual(["lpho_new", "lpho_moved"]);
    expect(gallery.flatMap((image) => image.assets.map((asset) => asset.publicUrl))).toEqual([
      `https://photos.test/${listingKey("lst_halo", "lpho_new")}`,
      `https://photos.test/${listingKey("lst_other", "lpho_moved")}`,
    ]);
    expect(JSON.stringify(order)).not.toMatch(/acc_seller|localhost|storageKey|listing_evidence_snapshots/);
  });

  it("shows no evidence lines without a hosted base", async () => {
    for (const delivery of [undefined, { baseUrl: "http://localhost:8080/photos", allowLocal: false }]) {
      const [order] = await read(delivery);
      expect(order?.listing_evidence).toEqual([]);
    }
  });

  it("leaves out a line whose photos all fail the public URL rule, so checkout shows no empty evidence", async () => {
    const legacyOnly = { ...listingEvidenceSnapshot, evidence: [snapshotItem("lpho_old", 0, legacyKey)] };
    const mixedDb = {
      query: async <T>() => ({
        rows: [
          {
            order_id: "ord_1",
            listing_evidence_snapshots: [
              { lineId: "oln_legacy", itemTitle: "Legacy", listingEvidenceSnapshot: legacyOnly },
              { lineId: "oln_1", itemTitle: "Halo", listingEvidenceSnapshot },
            ],
          },
        ] as T[],
      }),
    } satisfies PgQueryable;
    const [order] = await listPaymentOrderInputs(
      mixedDb,
      ["ord_1" as OrderId],
      "acc_buyer" as AccountId,
      photoDelivery,
    );
    expect(order?.listing_evidence.map((line) => line.line_id)).toEqual(["oln_1"]);
    expect(order?.listing_evidence[0]?.gallery.map((image) => image.photoId)).toEqual(["lpho_new", "lpho_moved"]);
  });
});
