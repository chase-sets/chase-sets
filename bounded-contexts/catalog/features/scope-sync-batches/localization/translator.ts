import { createTranslator } from "@chase-sets/localization/core";
import { catalogScopeSyncBatchesEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: catalogScopeSyncBatchesEnglishTranslations } });
