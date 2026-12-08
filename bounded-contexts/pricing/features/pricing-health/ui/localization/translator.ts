import { createTranslator } from "@chase-sets/localization/core";
import { pricingHealthEnglishTranslations } from "./locales/en";

export const { t, has: hasTranslation } = createTranslator({ catalogs: { en: pricingHealthEnglishTranslations } });
