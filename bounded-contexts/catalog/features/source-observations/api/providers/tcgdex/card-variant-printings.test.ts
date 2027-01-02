import { describe, expect, it } from "vitest";
import {
  catalogCardVariantPrintings,
  catalogCardVariantPrintingKeys,
  catalogSpecialPrintCardVariantPrefix,
  catalogUnclassifiedCardVariantPrefix,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { magicCardFinishes, magicNonfoilLabel } from "../magic-finishes";
import { tcgdexUnlimitedPrintLabels } from "./card-variants";
import { tcgdexPokemonTcgProviderProfile } from "./profiles";

// Inventory proves a TCGplayer SKU's printing from the Card Variant label Catalog writes, so every
// label it can write must be listed in the shared vocabulary, known or deliberately unproven.
describe("Catalog card variant labels", () => {
  it("are each listed in the shared TCGplayer printing vocabulary", () => {
    const mapping = tcgdexPokemonTcgProviderProfile.normalizedObservationMapping;
    const magicLabels = magicCardFinishes(["nonfoil", "foil", "etched"]).map(
      (finish) => finish?.variant ?? magicNonfoilLabel,
    );
    const pokemonLabels = [...mapping.variantRules.map((rule) => rule.displayName), ...tcgdexUnlimitedPrintLabels];
    const labels = [...pokemonLabels, ...magicLabels];
    const isSpecial = (label: string) => label.startsWith(catalogSpecialPrintCardVariantPrefix);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.filter((label) => !isSpecial(label)).sort()).toEqual(
      catalogCardVariantPrintings.map((entry) => entry.label).sort(),
    );
    // A special print is known by its product, so its SKU can have any finish and is never a first edition.
    for (const label of labels.filter(isSpecial)) {
      expect(catalogCardVariantPrintingKeys(label)).toContain("reverse-holofoil");
      expect(catalogCardVariantPrintingKeys(label)).not.toContain("first-edition");
    }
    expect(mapping.unknownVariantLabelPrefix).toBe(catalogUnclassifiedCardVariantPrefix);
  });
});
