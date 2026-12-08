import { createTranslator } from "@chase-sets/localization/core";
import { catalogFieldsEnglishTranslations } from "./locales/en/messages";
import { catalogFieldsRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogFieldsListFiltersEnglishTranslations } from "./locales/en/list-filters";
import { catalogShellSupportEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/shell";
import { catalogBooleanFiltersEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/boolean-filters";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogFieldsEnglishTranslations,
      ...catalogFieldsRoutesEnglishTranslations,
      ...catalogFieldsListFiltersEnglishTranslations,
      ...catalogShellSupportEnglishTranslations,
      ...catalogBooleanFiltersEnglishTranslations,
    },
  },
});
