import { createTranslator } from "@chase-sets/localization/core";
import { catalogAttentionQueueEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: catalogAttentionQueueEnglishTranslations } });
