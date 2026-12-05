import { createTranslator } from "@chase-sets/localization/core";
import { catalogScopeSyncBatchesEnglishTranslations } from "./locales/en";
import { catalogScopeSyncBatchesCountEnglishTranslations } from "./locales/en/count";

export const { t } = createTranslator({
  catalogs: {
    en: { ...catalogScopeSyncBatchesCountEnglishTranslations, ...catalogScopeSyncBatchesEnglishTranslations },
  },
});
