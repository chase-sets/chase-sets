import { createTranslator } from "@chase-sets/localization/core";
import { catalogBlueprintsEnglishTranslations } from "./locales/en/messages";
import { catalogBlueprintsRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogShellSupportEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/shell";
import { catalogBooleanFiltersEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/boolean-filters";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogBlueprintsEnglishTranslations,
      ...catalogBlueprintsRoutesEnglishTranslations,
      ...catalogShellSupportEnglishTranslations,
      ...catalogBooleanFiltersEnglishTranslations,
    },
  },
});
