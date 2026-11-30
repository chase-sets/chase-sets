import { createTranslator } from "@chase-sets/localization/core";
import { catalogOperatorSessionEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: catalogOperatorSessionEnglishTranslations } });
