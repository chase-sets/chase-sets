import { describe, expect, it } from "vitest";
import { anonymizeListingsExcludingSeller, marketEvidenceSellerDigest } from "../domain/market-evidence";

const listing = (sellerKey: string, price: string) => ({
  sellerKey,
  condition: "Near Mint",
  printing: "Normal",
  language: "English",
  price,
  sellerShippingPrice: "0.99",
});

describe("seller market evidence listing reduction", () => {
  it("removes the signed-in seller before numbering the other sellers", () => {
    const rows = anonymizeListingsExcludingSeller(
      [
        listing("own-key", "3.00"),
        listing("rival-1", "4.00"),
        listing("OWN-KEY ", "3.10"),
        listing("rival-2", "4.10"),
        listing("rival-1", "4.20"),
      ],
      "Own-Key",
    );
    expect(rows.map((row) => [row.sellerOrdinal, row.price])).toEqual([
      [1, "4.00"],
      [2, "4.10"],
      [1, "4.20"],
    ]);
    expect(JSON.stringify(rows)).not.toContain("rival");
    expect(JSON.stringify(rows)).not.toContain("own");
  });

  it("sends nothing when the seller's own listings cannot be told apart", () => {
    expect(() => anonymizeListingsExcludingSeller([listing("rival", "1.00")], " ")).toThrow(
      "market-evidence-seller-unknown",
    );
    expect(() => anonymizeListingsExcludingSeller([listing(" ", "1.00")], "own")).toThrow(
      "market-evidence-listing-unattributed",
    );
  });

  it("reports the signed-in seller with the connection-salted digest the order history reader uses", async () => {
    const digest = await marketEvidenceSellerDigest("connection_a", "own-key");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toBe(await marketEvidenceSellerDigest("connection_b", "own-key"));
  });
});
