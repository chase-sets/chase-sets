import { createTranslator } from "@chase-sets/localization/core";
import { catalogShellSupportEnglishTranslations } from "./locales/en/shell";
import { catalogBooleanFiltersEnglishTranslations } from "./locales/en/boolean-filters";

export const { t } = createTranslator({
  catalogs: { en: { ...catalogShellSupportEnglishTranslations, ...catalogBooleanFiltersEnglishTranslations } },
});
