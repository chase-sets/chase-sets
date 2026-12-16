import { describe, expect, it } from "vitest";
import {
  catalogCardVariantPrintings,
  catalogUnclassifiedCardVariantPrefix,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { tcgdexPokemonTcgProviderProfile } from "./profiles";

// Inventory proves a TCGplayer SKU's printing from the Card Variant label this profile writes, so
// every label it can write must be listed in the shared vocabulary, known or deliberately unproven.
describe("TCGdex card variant labels", () => {
  it("are each listed in the shared TCGplayer printing vocabulary", () => {
    const mapping = tcgdexPokemonTcgProviderProfile.normalizedObservationMapping;
    expect(mapping.variantRules.map((rule) => rule.displayName).sort()).toEqual(
      catalogCardVariantPrintings.map((entry) => entry.label).sort(),
    );
    expect(mapping.unknownVariantLabelPrefix).toBe(catalogUnclassifiedCardVariantPrefix);
  });
});
