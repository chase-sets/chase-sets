import { createTranslator } from "@chase-sets/localization/core";
import { catalogComponentsEnglishTranslations } from "./locales/en/messages";
import { catalogComponentsRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogShellSupportEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/shell";
import { catalogBooleanFiltersEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/boolean-filters";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogComponentsEnglishTranslations,
      ...catalogComponentsRoutesEnglishTranslations,
      ...catalogShellSupportEnglishTranslations,
      ...catalogBooleanFiltersEnglishTranslations,
    },
  },
});
