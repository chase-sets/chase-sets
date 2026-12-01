import { createTranslator } from "@chase-sets/localization/core";
import { catalogDisplayTemplatesEnglishTranslations } from "./locales/en/messages";
import { catalogDisplayTemplatesRoutesEnglishTranslations } from "./locales/en/routes";

export const { t } = createTranslator({
  catalogs: {
    en: { ...catalogDisplayTemplatesEnglishTranslations, ...catalogDisplayTemplatesRoutesEnglishTranslations },
  },
});
