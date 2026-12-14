import { createTranslator } from "@chase-sets/localization/core";
import { channelFulfillmentEnglishTranslations } from "./locales/en";
export const { t } = createTranslator({ catalogs: { en: channelFulfillmentEnglishTranslations } });
