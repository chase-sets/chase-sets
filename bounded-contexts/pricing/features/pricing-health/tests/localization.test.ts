import { hasTranslation, t } from "@chase-sets/localization";
import { pricingEnglishTranslations } from "@chase-sets/localization/locales/en/pricing";
import { describe, expect, it } from "vitest";
import { pricingHealthEnglishTranslations } from "../ui/localization/locales/en";

describe("Pricing Health localization", () => {
  it("keeps every owner-local key and value available through the shared catalog", () => {
    expect(Object.entries(pricingHealthEnglishTranslations)).toEqual(
      Object.entries(pricingEnglishTranslations).filter(([key]) => key.startsWith("pricing.features.pricingHealth.")),
    );
    for (const [key, template] of Object.entries(pricingHealthEnglishTranslations)) {
      expect(hasTranslation(key)).toBe(true);
      expect(t(key)).toBe(template);
    }
  });
});
