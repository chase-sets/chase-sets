import { describe, expect, it } from "vitest";
import {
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
});
