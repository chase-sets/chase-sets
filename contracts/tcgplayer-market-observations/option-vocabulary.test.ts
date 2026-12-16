import { describe, expect, it } from "vitest";
import {
  catalogCardVariantPrintingKeys,
  tcgplayerAnyPrintingSynonyms,
  tcgplayerConditionSynonyms,
  tcgplayerLanguageSynonyms,
  tcgplayerOptionKeysFor,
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

  it("knows nothing it was not told", () => {
    for (const value of ["", "Sealed", "Galaxy Foil", "1st Edition Holofoil", "Played"]) {
      expect(tcgplayerOptionKeysFor(value, [...tcgplayerConditionSynonyms, ...tcgplayerAnyPrintingSynonyms])).toEqual(
        [],
      );
    }
  });

  it("reads a Catalog card variant as printing evidence only when the label is known", () => {
    expect(catalogCardVariantPrintingKeys("Standard Set Foil")).toEqual(["holofoil"]);
    expect(catalogCardVariantPrintingKeys(" standard set ")).toEqual(["normal"]);
    expect(catalogCardVariantPrintingKeys("Parallel Set - Reverse Foil")).toEqual(["reverse-holofoil"]);
    // A known variant that is no plain TCGplayer printing.
    expect(catalogCardVariantPrintingKeys("1st Edition")).toEqual([]);
    // Labels that are not printing evidence either way, including variants Catalog could not classify.
    for (const label of [
      null,
      "",
      "Standard",
      "Character",
      "Unclassified Variant - Cosmos Holo",
      "Unclassified Scrydex Variant - Foil",
    ]) {
      expect(catalogCardVariantPrintingKeys(label)).toBeNull();
    }
  });
});
