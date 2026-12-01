import { createTranslator } from "@chase-sets/localization/core";
import { catalogProviderScopeDiscoveryEnglishTranslations } from "./locales/en";

export const { t } = createTranslator({ catalogs: { en: catalogProviderScopeDiscoveryEnglishTranslations } });
