import { createTranslator } from "@chase-sets/localization/core";
import { catalogSourceObservationsRoutesEnglishTranslations } from "./locales/en/routes";
import { catalogSourceObservationsAliasReviewEnglishTranslations } from "./locales/en/alias-review";
import { catalogSourceObservationsApiDetailMappingEnglishTranslations } from "./locales/en/api-detail-mapping";
import { catalogSourceObservationsControlPlaneEnglishTranslations } from "./locales/en/control-plane";
import { catalogSourceObservationsCountSpendEnglishTranslations } from "./locales/en/count-spend";
import { catalogSourceObservationsScopeAliasReviewEnglishTranslations } from "./locales/en/scope-alias-review";
import { catalogSourceObservationsScopeDetailEnglishTranslations } from "./locales/en/scope-detail";
import { catalogSourceObservationsScopeLandingEnglishTranslations } from "./locales/en/scope-landing";
import { catalogSourceObservationsWorkbenchHealthCopyEnglishTranslations } from "./locales/en/workbench-health-copy";
import { catalogSourceObservationsWorkbenchOperationsEnglishTranslations } from "./locales/en/workbench-operations";
import { catalogSourceObservationsWorkbenchProfileValidationEnglishTranslations } from "./locales/en/workbench-profile-validation";
import { catalogSourceObservationsWorkbenchProviderDetailEnglishTranslations } from "./locales/en/workbench-provider-detail";
import { catalogShellSupportEnglishTranslations } from "../../../../support/shell-support/localization/locales/en/shell";

export const { t } = createTranslator({
  catalogs: {
    en: {
      ...catalogSourceObservationsRoutesEnglishTranslations,
      ...catalogSourceObservationsAliasReviewEnglishTranslations,
      ...catalogSourceObservationsApiDetailMappingEnglishTranslations,
      ...catalogSourceObservationsControlPlaneEnglishTranslations,
      ...catalogSourceObservationsCountSpendEnglishTranslations,
      ...catalogSourceObservationsScopeDetailEnglishTranslations,
      ...catalogSourceObservationsScopeAliasReviewEnglishTranslations,
      ...catalogSourceObservationsScopeLandingEnglishTranslations,
      ...catalogSourceObservationsWorkbenchHealthCopyEnglishTranslations,
      ...catalogSourceObservationsWorkbenchOperationsEnglishTranslations,
      ...catalogSourceObservationsWorkbenchProfileValidationEnglishTranslations,
      ...catalogSourceObservationsWorkbenchProviderDetailEnglishTranslations,
      ...catalogShellSupportEnglishTranslations,
    },
  },
});
