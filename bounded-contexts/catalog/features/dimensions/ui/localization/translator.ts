import { createTranslator } from "@chase-sets/localization/core";
import { catalogDimensionsEnglishTranslations } from "./locales/en/messages";
import { catalogDimensionsRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogDimensionsListFiltersEnglishTranslations } from "./locales/en/list-filters";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogDimensionsEnglishTranslations,
      ...catalogDimensionsRoutesEnglishTranslations,
      ...catalogDimensionsListFiltersEnglishTranslations,
    },
  },
});
