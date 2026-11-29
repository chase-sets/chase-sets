import { createTranslator } from "@chase-sets/localization/core";
import { supportReferenceLookupApiEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: supportReferenceLookupApiEnglishTranslations } });
