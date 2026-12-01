import { createTranslator } from "@chase-sets/localization/core";
import { browseApiEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: browseApiEnglishTranslations } });
