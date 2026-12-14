import { describe, expect, it } from "vitest";
import { readTcgplayerSkuFacts, tcgplayerLanguageCode, tcgplayerSkuFactsFromProductDetail } from "./sku-facts";

// The product-detail SKU shape the founder app and Catalog's response fixtures record.
const detail = {
  productId: 610001,
  productName: "Eevee ex",
  setName: "Prismatic Evolutions",
  skus: [
    { sku: 7001001, condition: "Near Mint", variant: "Holofoil", language: "English" },
    { sku: 7001002, condition: "Lightly Played", variant: "Holofoil", language: "Japanese" },
  ],
};

describe("TCGplayer SKU facts from product detail", () => {
  it("reads the SKU's own condition, printing and language, not the product's", () => {
    expect(tcgplayerSkuFactsFromProductDetail(detail, "7001002")).toEqual({
      kind: "observed",
      facts: {
        skuId: "7001002",
        productId: "610001",
        condition: "Lightly Played",
        printing: "Holofoil",
        language: "Japanese",
      },
    });
  });

  it("reports a SKU the product does not list as absent", () => {
    expect(tcgplayerSkuFactsFromProductDetail(detail, "7001003")).toEqual({ kind: "sku-absent" });
    expect(tcgplayerSkuFactsFromProductDetail({ ...detail, skus: [] }, "7001003")).toEqual({ kind: "sku-absent" });
  });

  it("keeps a null or unreadable SKU entry distinct from an absent SKU", () => {
    for (const unreadableEntry of [
      { sku: null, condition: "Near Mint", variant: "Holofoil", language: "English" },
      { condition: "Near Mint", variant: "Holofoil", language: "English" },
      { sku: "7001-003", condition: "Near Mint", variant: "Holofoil", language: "English" },
      null,
    ]) {
      const withUnreadable = { ...detail, skus: [...detail.skus, unreadableEntry] };
      expect(tcgplayerSkuFactsFromProductDetail(withUnreadable, "7001003")).toEqual({ kind: "unreadable" });
    }
  });

  it("refuses duplicated, partial or malformed answers instead of guessing", () => {
    const duplicated = { ...detail, skus: [...detail.skus, detail.skus[0]] };
    expect(tcgplayerSkuFactsFromProductDetail(duplicated, "7001001")).toEqual({ kind: "unreadable" });
    const noLanguage = { ...detail, skus: [{ sku: 7001001, condition: "Near Mint", variant: "Normal" }] };
    expect(tcgplayerSkuFactsFromProductDetail(noLanguage, "7001001")).toEqual({ kind: "unreadable" });
    expect(tcgplayerSkuFactsFromProductDetail({ ...detail, productId: "x" }, "7001001")).toEqual({
      kind: "unreadable",
    });
    expect(tcgplayerSkuFactsFromProductDetail(null, "7001001")).toEqual({ kind: "unreadable" });
    expect(tcgplayerSkuFactsFromProductDetail(detail, "0")).toEqual({ kind: "unreadable" });
  });

  it("accepts only the closed facts record across a boundary", () => {
    const facts = { skuId: "1", productId: "2", condition: "Near Mint", printing: "Normal", language: "English" };
    expect(readTcgplayerSkuFacts(facts)).toEqual(facts);
    expect(readTcgplayerSkuFacts({ ...facts, title: "Eevee ex" })).toBeNull();
    expect(readTcgplayerSkuFacts({ ...facts, skuId: 1 })).toBeNull();
    expect(readTcgplayerSkuFacts({ ...facts, language: " English" })).toBeNull();
    expect(readTcgplayerSkuFacts({ ...facts, language: "" })).toBeNull();
  });

  it("knows TCGplayer's language names and never defaults to English", () => {
    expect(tcgplayerLanguageCode("English")).toBe("en");
    expect(tcgplayerLanguageCode("Japanese")).toBe("ja");
    expect(tcgplayerLanguageCode("Chinese (S)")).toBe("zh-hans");
    expect(tcgplayerLanguageCode("Phyrexian")).toBeNull();
    expect(tcgplayerLanguageCode("")).toBeNull();
  });
});
