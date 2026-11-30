import { createTranslator } from "@chase-sets/localization/core";
import { catalogAliasEquivalenceEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: catalogAliasEquivalenceEnglishTranslations } });
