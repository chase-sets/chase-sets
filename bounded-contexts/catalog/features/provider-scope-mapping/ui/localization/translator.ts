import { createTranslator } from "@chase-sets/localization/core";
import { catalogProviderScopeMappingEnglishTranslations } from "./locales/en/messages";
import { catalogProviderScopeMappingRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogProviderScopeMappingCoverageEnglishTranslations } from "./locales/en/scope-coverage";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogProviderScopeMappingEnglishTranslations,
      ...catalogProviderScopeMappingRoutesEnglishTranslations,
      ...catalogProviderScopeMappingCoverageEnglishTranslations,
    },
  },
});
