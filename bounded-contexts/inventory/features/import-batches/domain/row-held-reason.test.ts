import { describe, expect, it } from "vitest";
import type { ChannelSkuHeldReason } from "../../channel-sku-links/domain/seller-copy";
import { importRowHeldReason, readImportRowHeldReason } from "./row-held-reason";

describe("an import row's held reason", () => {
  it("sends every listing hold to the TCGplayer listing review, except a listing linked to another product", () => {
    const review: readonly ChannelSkuHeldReason[] = [
      "confirm-raw-listings",
      "choose-form",
      "choose-condition",
      "choose-printing",
      "choose-language",
      "choose-details",
      "not-in-catalog",
      "language-not-in-catalog",
      "printing-not-in-catalog",
      "condition-not-in-catalog",
      "catalog-reference-conflict",
      "not-found-on-channel",
      "ignored",
      "matching",
      "not-read",
    ];
    for (const hold of review) expect(importRowHeldReason(hold)).toBe("tcgplayer_listing_review");
    // Corrected on the row, so it stays an ordinary row error.
    expect(importRowHeldReason("linked-elsewhere")).toBeNull();
    expect(importRowHeldReason(null)).toBeNull();
  });

  it("reads back only a known code", () => {
    expect(readImportRowHeldReason("tcgplayer_listing_review")).toBe("tcgplayer_listing_review");
    for (const value of [null, undefined, "", "choose-printing", "TCGPLAYER_LISTING_REVIEW", 1])
      expect(readImportRowHeldReason(value)).toBeNull();
  });
});
