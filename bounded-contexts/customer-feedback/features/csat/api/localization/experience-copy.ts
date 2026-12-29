import { experienceEnglishTranslations } from "@chase-sets/localization/locales/en/experience";

// Temporary data-only bridge until the host supplies the Platform Operations translation.
const forbidden = "experience.api.csat.forbidden";
const exportForbidden = "experience.api.csat.export.forbidden";

export const csatAdminExperienceCopy = {
  [forbidden]: experienceEnglishTranslations[forbidden],
  [exportForbidden]: experienceEnglishTranslations[exportForbidden],
};
