import { describe, expect, it } from "vitest";
import type { MarketplaceListingPhoto, MarketplaceListingPhotoAssetRole } from "./domain";
import {
  copyPublicListingGallery,
  toPublicListingEvidenceSnapshotGallery,
  toPublicListingGallery,
} from "./evidence-gallery";
import type { ListingEvidenceSnapshot } from "./evidence-snapshot";

function photo(overrides: Partial<MarketplaceListingPhoto> & { photoId: string }): MarketplaceListingPhoto {
  const sourceHash = `hash_${overrides.photoId}`;
  const asset = (role: MarketplaceListingPhotoAssetRole) => ({
    role,
    width: 480,
    height: 640,
    density: 1 as 1 | 2 | null,
    mediaType: "image/webp" as const,
    storageKey: `private/key/${overrides.photoId}/${role}`,
    publicUrl: `https://assets.test/${overrides.photoId}/${role}.webp`,
    byteSize: 1234,
    generatedAt: "2026-07-10T00:00:00.000Z",
  });
  return {
    photoId: overrides.photoId,
    originalFilename: "secret-filename.png",
    altText: "Charizard front",
    slotId: overrides.slotId ?? "front",
    viewKind: overrides.viewKind ?? "front",
    status: overrides.status ?? "active",
    sortOrder: overrides.sortOrder ?? 0,
    capturedAt: "2026-07-01T00:00:00.000Z",
    uploadedAt: "2026-07-10T00:00:00.000Z",
    assetRevision: `rev-${sourceHash}`,
    replacesPhotoId: null,
    assetSet: {
      kind: "listing-photo",
      sourceHash,
      source: asset("source"),
      variants: [asset("catalog-detail"), asset("thumbnail")],
    },
  };
}

describe("toPublicListingGallery", () => {
  it("exposes only buyer-safe metadata", () => {
    const [image] = toPublicListingGallery([photo({ photoId: "a" })]);
    const serialized = JSON.stringify(image);
    expect(serialized).not.toContain("private/key");
    expect(serialized).not.toContain("hash_a");
    expect(serialized).not.toContain("secret-filename");
    expect(serialized).not.toContain("byteSize");
    expect(image?.altText).toBe("Charizard front");
    expect(image?.viewKind).toBe("front");
    expect(image?.assets.every((asset) => asset.publicUrl.startsWith("https://assets.test/"))).toBe(true);
  });

  it("excludes the full-resolution source variant", () => {
    const [image] = toPublicListingGallery([photo({ photoId: "a" })]);
    expect(image?.assets.some((asset) => asset.role === "source")).toBe(false);
  });

  it("omits non-active evidence", () => {
    const gallery = toPublicListingGallery([
      photo({ photoId: "a" }),
      photo({ photoId: "b", status: "removed" }),
      photo({ photoId: "c", status: "replaced" }),
    ]);
    expect(gallery.map((image) => image.photoId)).toEqual(["a"]);
  });

  it("orders by sort order", () => {
    const gallery = toPublicListingGallery([
      photo({ photoId: "b", sortOrder: 1 }),
      photo({ photoId: "a", sortOrder: 0 }),
    ]);
    expect(gallery.map((image) => image.photoId)).toEqual(["a", "b"]);
  });
});

describe("copyPublicListingGallery", () => {
  it("drops an image or asset whose required value has the wrong type and nulls a mistyped optional value", () => {
    const asset = { role: "catalog-detail", publicUrl: "https://assets.test/a.webp", width: 480, height: 640 };
    const gallery = copyPublicListingGallery([
      null,
      { photoId: { storageKey: "private/key" }, sortOrder: 0, assets: [asset] },
      {
        photoId: "a",
        sortOrder: 1,
        altText: { originalFilename: "secret-filename.png" },
        slotId: "front",
        viewKind: "front",
        assets: [{ ...asset, publicUrl: { storageKey: "private/key" } }, { ...asset, density: 3 }, "not an asset"],
      },
    ]);

    expect(gallery).toEqual([
      {
        photoId: "a",
        slotId: "front",
        viewKind: "front",
        altText: null,
        sortOrder: 1,
        assets: [{ ...asset, density: null }],
      },
    ]);
    expect(JSON.stringify(gallery)).not.toMatch(/private\/key|secret-filename/);
  });
});

describe("toPublicListingEvidenceSnapshotGallery", () => {
  const listingId = "lst_halo";
  const currentKey = (photoId: string, role: string) =>
    `marketplace/listings/${listingId}/${photoId}/${role}-480w-1x-abc-trim-alpha-v1-def.webp`;
  const asset = (role: string, storageKey: string, publicUrl: string) => ({
    role,
    storageKey,
    publicUrl,
    width: 480,
    height: 640,
    density: 1 as const,
    mediaType: "image/webp" as const,
    byteSize: 1234,
  });
  const item = (photoId: string, sortOrder: number, assets: ListingEvidenceSnapshot["evidence"][number]["assets"]) => ({
    photoId,
    slotId: "front",
    viewKind: "front",
    sortOrder,
    sourceHash: `hash_${photoId}`,
    assetRevision: `rev_${photoId}`,
    capturedAt: null,
    uploadedAt: "2026-07-10T00:00:00.000Z",
    assets,
  });
  // Recorded before the key layout dropped the seller account, and by a local upload origin.
  const legacyKey = `marketplace/listings/acc_seller/${listingId}/lpho_old/catalog-detail-480w-1x.webp`;
  const snapshot: ListingEvidenceSnapshot = {
    schemaVersion: 1,
    policyHash: null,
    snapshotHash: "hash",
    createdAt: "2026-07-10T00:00:00.000Z",
    evidence: [
      item("lpho_old", 0, [
        asset("source", legacyKey.replace("catalog-detail", "source"), `https://assets.test/${legacyKey}`),
        asset("catalog-detail", legacyKey, `https://assets.test/${legacyKey}`),
      ]),
      item("lpho_new", 1, [
        asset("source", currentKey("lpho_new", "source"), "http://localhost:8080/x/source.webp"),
        asset(
          "catalog-detail",
          currentKey("lpho_new", "catalog-detail"),
          `http://localhost:8080/marketplace-listing-photos/${currentKey("lpho_new", "catalog-detail")}`,
        ),
        asset("thumbnail", "private/acc_seller/lpho_new/thumbnail.webp", "https://assets.test/private.webp"),
      ]),
    ],
  };
  const hosted = { baseUrl: "https://photos.test/", allowLocal: false };

  it("resolves current-layout assets from the current base and omits legacy, unmatched and local ones", () => {
    for (const photos of [{ delivery: hosted, listingId }, { delivery: hosted }]) {
      const gallery = toPublicListingEvidenceSnapshotGallery(snapshot, photos);
      expect(gallery.map((image) => image.photoId)).toEqual(["lpho_new"]);
      expect(gallery[0]?.assets.map((entry) => entry.publicUrl)).toEqual([
        `https://photos.test/${currentKey("lpho_new", "catalog-detail")}`,
      ]);
      expect(JSON.stringify(gallery)).not.toMatch(/acc_seller|localhost|storageKey|private/);
    }
  });

  it("omits a photo stored under another listing and every photo without a hosted base", () => {
    expect(toPublicListingEvidenceSnapshotGallery(snapshot, { delivery: hosted, listingId: "lst_other" })).toEqual([]);
    for (const delivery of [undefined, { baseUrl: "http://localhost:8080/photos", allowLocal: false }]) {
      expect(toPublicListingEvidenceSnapshotGallery(snapshot, { delivery, listingId })).toEqual([]);
    }
  });

  it("keeps the snapshot as it was recorded", () => {
    const recorded = JSON.stringify(snapshot);
    toPublicListingEvidenceSnapshotGallery(snapshot, { delivery: hosted, listingId });
    expect(JSON.stringify(snapshot)).toBe(recorded);
    expect(toPublicListingEvidenceSnapshotGallery(null, { delivery: hosted })).toEqual([]);
  });
});
