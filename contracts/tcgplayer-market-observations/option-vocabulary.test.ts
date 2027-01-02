import { describe, expect, it } from "vitest";
import {
  catalogCardVariantPrintingKeys,
  catalogCardVariantProvesPrinting,
  tcgplayerAnyPrintingSynonyms,
  tcgplayerConditionSynonyms,
  tcgplayerLanguageSynonyms,
  tcgplayerOptionKeysFor,
  tcgplayerProductKeyPattern,
  tcgplayerSharedPrinting,
  tcgplayerSharedProductKey,
} from "./option-vocabulary";

describe("TCGplayer option vocabulary", () => {
  it("reads a name the way Catalog does, ignoring case, spacing and punctuation", () => {
    expect(tcgplayerOptionKeysFor("NM", tcgplayerConditionSynonyms)).toEqual(["near-mint"]);
    expect(tcgplayerOptionKeysFor(" near-mint ", tcgplayerConditionSynonyms)).toEqual(["near-mint"]);
    expect(tcgplayerOptionKeysFor("lightly played", tcgplayerConditionSynonyms)).toEqual(["excellent"]);
    expect(tcgplayerOptionKeysFor("EN", tcgplayerLanguageSynonyms)).toEqual(["english"]);
  });

  it("returns every key a printing name has across product lines, once each", () => {
    expect(tcgplayerOptionKeysFor("Holofoil", tcgplayerAnyPrintingSynonyms)).toEqual(["holofoil", "foil"]);
    expect(tcgplayerOptionKeysFor("Standard", tcgplayerAnyPrintingSynonyms)).toEqual(["normal"]);
    expect(tcgplayerOptionKeysFor("1st", tcgplayerAnyPrintingSynonyms)).toEqual(["first-edition"]);
  });

  it("knows which printing names can share another printing's product, and the key each then has", () => {
    const shared = {
      foil: ["Foil", "Cold Foil", "Holofoil", "Unlimited Holofoil"],
      "1st-edition": ["1st Edition", "First Edition", "1st", "1st Edition Holofoil"],
      "reverse-holofoil": ["Reverse Holofoil", "Reverse Holo", "Reverse"],
    } as const;
    for (const [printing, names] of Object.entries(shared)) {
      for (const name of names) expect(tcgplayerSharedPrinting(name), name).toBe(printing);
    }
    for (const name of ["Normal", "Unlimited", "Limited", "Parallel Foil", ""]) {
      expect(tcgplayerSharedPrinting(name), name).toBeNull();
    }
    const keys = [
      "product:14240",
      tcgplayerSharedProductKey("14240", "foil"),
      tcgplayerSharedProductKey("14240", "1st-edition"),
      tcgplayerSharedProductKey("14240", "reverse-holofoil"),
    ];
    expect(keys).toEqual([
      "product:14240",
      "product:14240:foil",
      "product:14240:1st-edition",
      "product:14240:reverse-holofoil",
    ]);
    for (const key of keys) expect(key).toMatch(new RegExp(tcgplayerProductKeyPattern));
    for (const key of [
      "product:0",
      "product:14240:",
      "product:14240:shadowless",
      "sku:14240",
      "product:14240:foil:1",
    ]) {
      expect(key).not.toMatch(new RegExp(tcgplayerProductKeyPattern));
    }
  });

  it("knows nothing it was not told", () => {
    for (const value of ["", "Sealed", "Galaxy Foil", "Shadowless", "Played"]) {
      expect(tcgplayerOptionKeysFor(value, [...tcgplayerConditionSynonyms, ...tcgplayerAnyPrintingSynonyms])).toEqual(
        [],
      );
    }
  });

  it("reads a Catalog card variant as printing evidence only when the label is known", () => {
    expect(catalogCardVariantPrintingKeys("Standard Set Foil")).toEqual(["holofoil", "unlimited-holofoil"]);
    expect(catalogCardVariantPrintingKeys(" standard set ")).toEqual(["normal", "unlimited"]);
    expect(catalogCardVariantPrintingKeys("Parallel Set - Reverse Foil")).toEqual(["reverse-holofoil"]);
    // Magic's nonfoil and foil finishes. TCGplayer sells an etched card as a Foil SKU of its own product.
    expect(catalogCardVariantPrintingKeys("Nonfoil")).toEqual(["normal"]);
    expect(catalogCardVariantPrintingKeys("Foil")).toEqual(["foil"]);
    expect(catalogCardVariantPrintingKeys("Etched Foil")).toEqual(["foil"]);
    // Labels that are not printing evidence either way, including variants Catalog could not classify.
    for (const label of [
      null,
      "",
      "Character",
      "Unclassified Variant - Cosmos Holo",
      "Unclassified Scrydex Variant - Foil",
    ]) {
      expect(catalogCardVariantPrintingKeys(label)).toBeNull();
      expect(catalogCardVariantProvesPrinting(label, "Normal")).toBe(false);
    }
  });

  it("keeps a card's editions apart", () => {
    const printings = ["Normal", "Holofoil", "Unlimited", "Unlimited Holofoil", "1st Edition", "1st Edition Holofoil"];
    const proven = (label: string) => printings.filter((printing) => catalogCardVariantProvesPrinting(label, printing));
    expect(proven("Standard Set")).toEqual(["Normal", "Unlimited"]);
    expect(proven("Standard Set Foil")).toEqual(["Holofoil", "Unlimited Holofoil"]);
    // Some products name the ordinary print Unlimited and some, such as Base Set's, by its finish alone.
    expect(proven("Unlimited")).toEqual(["Normal", "Holofoil", "Unlimited", "Unlimited Holofoil"]);
    expect(proven("Unlimited Foil")).toEqual(["Holofoil", "Unlimited Holofoil"]);
    expect(proven("1st Edition")).toEqual(["1st Edition", "1st Edition Holofoil"]);
    for (const label of ["Shadowless", "Shadowless - Red Cheeks", "1999-2000 Print"]) {
      expect(proven(label)).toEqual(["Unlimited", "Unlimited Holofoil"]);
    }
  });
});
