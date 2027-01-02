import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { readSellerListingPhotos } from "./channel-photos";

const delivery = { baseUrl: "https://cdn.example.com/", allowLocal: false };

function variant(photoId: string, role: string, width: number, height: number, folder = "marketplace/listings/lst_1") {
  return {
    role,
    storageKey: `${folder}/${photoId}/${role}-1x.webp`,
    publicUrl: "https://upload.example.com/never-used.webp",
    contentType: "image/webp",
    width,
    height,
    density: 1,
  };
}

function photo(photoId: string, sortOrder: number, variants: readonly unknown[], status = "active") {
  return {
    photoId,
    sortOrder,
    status,
    uploadedAt: "2026-12-20T00:00:00.000Z",
    assetRevision: "rev",
    assetSet: { kind: "listing-photo", sourceHash: "hash", source: variant(photoId, "source", 4000, 3000), variants },
  };
}

type Delivery = Parameters<typeof readSellerListingPhotos>[1];

async function read(evidence: readonly unknown[], from: Readonly<{ delivery: Delivery }> = { delivery }) {
  const query = vi.fn(async () => ({ rows: [{ listing_id: "lst_1", evidence }] }));
  const photos = await readSellerListingPhotos({ query } as unknown as PgQueryable, from.delivery, "acc_1");
  return { photos: photos.get("lst_1")?.map((photo) => photo.url), told: photos.get("lst_1"), query };
}

const url = (photoId: string, role: string) =>
  `https://cdn.example.com/marketplace/listings/lst_1/${photoId}/${role}-1x.webp`;

describe("photos other marketplaces can show", () => {
  it("gives each photo once, at its largest public size, in the seller's order", async () => {
    const { photos, query } = await read([
      photo("back", 1, [variant("back", "catalog-detail", 700, 980)]),
      photo("front", 0, [
        variant("front", "thumbnail", 120, 168),
        variant("front", "catalog-detail", 700, 980),
        variant("front", "search-card", 500, 700),
      ]),
    ]);
    expect(photos).toEqual([url("front", "catalog-detail"), url("back", "catalog-detail")]);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("account_id=$1"), ["acc_1", 5000]);
  });

  it("leaves out photos that are removed, too small or stored where buyers cannot see them", async () => {
    const { photos } = await read([
      photo("gone", 0, [variant("gone", "catalog-detail", 700, 980)], "removed"),
      photo("small", 1, [variant("small", "catalog-detail", 340, 499)]),
      photo("private", 2, [variant("private", "catalog-detail", 700, 980, "marketplace/accounts/acc_1/lst_1")]),
    ]);
    expect(photos).toBeUndefined();
  });

  it("says which side a photo shows when the seller said so", async () => {
    const sized = (id: string, at: number) => photo(id, at, [variant(id, "catalog-detail", 700, 980)]);
    const { told } = await read([
      { ...sized("a", 0), viewKind: "front", slotId: "front-photo" },
      { ...sized("b", 1), viewKind: null, slotId: "back" },
      { ...sized("c", 2), viewKind: "condition", slotId: "condition-overview" },
      sized("d", 3),
    ]);
    expect(told?.map(({ side }) => side)).toEqual(["front", "back", null, null]);
  });

  it("stops at the most photos a listing may have", async () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      photo(`p${index}`, index, [variant(`p${index}`, "catalog-detail", 700, 980)]),
    );
    expect((await read(many)).photos).toHaveLength(24);
  });

  it("offers nothing where photos have no public https address", async () => {
    const evidence = [photo("front", 0, [variant("front", "catalog-detail", 700, 980)])];
    for (const local of [undefined, { baseUrl: "http://localhost:9000", allowLocal: true }]) {
      const { photos, query } = await read(evidence, { delivery: local });
      expect(photos).toBeUndefined();
      expect(query).not.toHaveBeenCalled();
    }
  });
});
