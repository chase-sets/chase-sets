import { hasTranslation as sharedHas, t as sharedT } from "@chase-sets/localization";
import { pricingEnglishTranslations } from "@chase-sets/localization/locales/en/pricing";
import { describe, expect, it } from "vitest";
import { bulkRepriceEnglishTranslations } from "../ui/localization/locales/en";
import { hasTranslation, t } from "../ui/localization/translator";

describe("Bulk Reprice Ingestion localization", () => {
  it("serves the same copy locally, from the legacy Pricing catalog, and from the shared translator", () => {
    expect(Object.entries(bulkRepriceEnglishTranslations)).toEqual(
      Object.entries(pricingEnglishTranslations).filter(
        ([key]) =>
          key.startsWith("pricing.features.bulkRepriceIngestion.") ||
          key.startsWith("pricing.routes.marketplace.bulkReprice."),
      ),
    );
    for (const [key, copy] of Object.entries(bulkRepriceEnglishTranslations)) {
      expect(hasTranslation(key)).toBe(true);
      expect(sharedHas(key)).toBe(true);
      expect(t(key)).toBe(copy);
      expect(sharedT(key)).toBe(copy);
    }
  });

  it("interpolates progress counts and preserves missing placeholders and missing-key markers", () => {
    const rows = "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.rows.of.total";
    expect(t(rows, { total: 0 })).toBe("of 0 rows");
    expect(t(rows, { total: 0 })).toBe(sharedT(rows, { total: 0 }));
    expect(t(rows, { total: null })).toBe("of {total} rows");

    const missing = "pricing.features.bulkRepriceIngestion.missing";
    expect(hasTranslation(missing)).toBe(false);
    expect(t(missing)).toBe(`[missing:en:${missing}]`);
    const recommendationLink = "pricing.features.recommendations.ui.recommendationListPage.bulk.reprice";
    expect(hasTranslation(recommendationLink)).toBe(false);
    expect(sharedT(recommendationLink)).toBe("Bulk reprice");
  });
});
