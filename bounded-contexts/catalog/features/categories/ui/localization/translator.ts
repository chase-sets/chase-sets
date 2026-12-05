import { createTranslator } from "@chase-sets/localization/core";
import { catalogCategoriesEnglishTranslations } from "./locales/en/messages";
import { catalogCategoriesRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogShellSupportEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/shell";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogCategoriesEnglishTranslations,
      ...catalogCategoriesRoutesEnglishTranslations,
      ...catalogShellSupportEnglishTranslations,
    },
  },
});
