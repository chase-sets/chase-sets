import { createTranslator } from "@chase-sets/localization/core";
import { bulkRepriceEnglishTranslations } from "./locales/en";

export const { t, has: hasTranslation } = createTranslator({ catalogs: { en: bulkRepriceEnglishTranslations } });
