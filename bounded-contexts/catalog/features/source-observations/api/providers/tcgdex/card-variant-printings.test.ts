import { describe, expect, it } from "vitest";
import {
  catalogCardVariantPrintings,
  catalogUnclassifiedCardVariantPrefix,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { magicCardFinishes, magicNonfoilLabel } from "../magic-finishes";
import { tcgdexPokemonTcgProviderProfile } from "./profiles";

// Inventory proves a TCGplayer SKU's printing from the Card Variant label Catalog writes, so every
// label it can write must be listed in the shared vocabulary, known or deliberately unproven.
describe("Catalog card variant labels", () => {
  it("are each listed in the shared TCGplayer printing vocabulary", () => {
    const mapping = tcgdexPokemonTcgProviderProfile.normalizedObservationMapping;
    const magicLabels = magicCardFinishes(["nonfoil", "foil", "etched"]).map(
      (finish) => finish?.variant ?? magicNonfoilLabel,
    );
    expect([...mapping.variantRules.map((rule) => rule.displayName), ...magicLabels].sort()).toEqual(
      catalogCardVariantPrintings.map((entry) => entry.label).sort(),
    );
    expect(mapping.unknownVariantLabelPrefix).toBe(catalogUnclassifiedCardVariantPrefix);
  });
});
