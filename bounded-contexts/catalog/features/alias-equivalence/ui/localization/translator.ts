import { createTranslator } from "@chase-sets/localization/core";
import { catalogAliasEquivalenceEnglishTranslations } from "./locales/en";
import { catalogAliasEquivalenceEvidenceEnglishTranslations } from "./locales/en/evidence-labels";

export const { t } = createTranslator({
  catalogs: {
    en: { ...catalogAliasEquivalenceEnglishTranslations, ...catalogAliasEquivalenceEvidenceEnglishTranslations },
  },
});
