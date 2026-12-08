import { createTranslator } from "@chase-sets/localization/core";
import { catalogAuthoringSupportEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: catalogAuthoringSupportEnglishTranslations } });
