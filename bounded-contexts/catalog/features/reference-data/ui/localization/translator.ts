import { createTranslator } from "@chase-sets/localization/core";
import { catalogReferenceDataEnglishTranslations } from "./locales/en/messages";
import { catalogReferenceDataRoutesEnglishTranslations } from "./locales/en/routes";

export const { t } = createTranslator({
  catalogs: { en: { ...catalogReferenceDataEnglishTranslations, ...catalogReferenceDataRoutesEnglishTranslations } },
});
