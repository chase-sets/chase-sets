import { createTranslator } from "@chase-sets/localization/core";
import { catalogItemsEnglishTranslations } from "./locales/en/messages";
import { catalogCatalogItemsRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogItemsRealtimeEnglishTranslations } from "./locales/en/realtime";
import { catalogShellSupportEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/shell";
import { catalogBooleanFiltersEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/boolean-filters";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogItemsEnglishTranslations,
      ...catalogCatalogItemsRoutesEnglishTranslations,
      ...catalogItemsRealtimeEnglishTranslations,
      ...catalogShellSupportEnglishTranslations,
      ...catalogBooleanFiltersEnglishTranslations,
    },
  },
});
