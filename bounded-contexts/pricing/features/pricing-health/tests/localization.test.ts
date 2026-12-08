import { hasTranslation as sharedHas, t as sharedT } from "@chase-sets/localization";
import { pricingEnglishTranslations } from "@chase-sets/localization/locales/en/pricing";
import { describe, expect, it } from "vitest";
import {
  goalLabel,
  healthReasonLabel,
  localizedEconomicsFact,
  localizedEconomicsReason,
  localizedEconomicsSource,
  localizedGoalStatus,
} from "../ui/copy";
import { pricingHealthEnglishTranslations } from "../ui/localization/locales/en";
import { hasTranslation, t } from "../ui/localization/translator";

describe("Pricing Health localization", () => {
  const prefix = "pricing.features.pricingHealth.";

  it("keeps every owner-local key, value and placeholder available through both compatibility surfaces", () => {
    expect(Object.entries(pricingHealthEnglishTranslations)).toEqual(
      Object.entries(pricingEnglishTranslations).filter(([key]) => key.startsWith(prefix)),
    );
    for (const [key, template] of Object.entries(pricingHealthEnglishTranslations)) {
      const values = Object.fromEntries(
        [...template.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)].map(([, token]) => [token, `sample-${token}`]),
      );
      expect(hasTranslation(key)).toBe(true);
      expect(sharedHas(key)).toBe(true);
      expect(t(key)).toBe(template);
      expect(sharedT(key)).toBe(template);
      expect(t(key, values)).toBe(sharedT(key, values));
    }
    const siblingCopy = "pricing.features.repricingPolicies.ui.editor.create";
    expect(sharedHas(siblingCopy)).toBe(true);
    expect(hasTranslation(siblingCopy)).toBe(false);
    const missing = `${prefix}missing`;
    expect(t(missing)).toBe(sharedT(missing));
    expect(t(missing)).toBe(`[missing:en:${missing}]`);
  });

  it("retains dynamic goal, status, provenance and evidence fallback behavior", () => {
    expect(goalLabel({ goalId: "fixed-percentile", parameters: { percentile: 70 } })).toBe(
      "Price at the 70th market percentile",
    );
    expect(goalLabel({ goalId: "future-goal", parameters: {} })).toBe("Market-evidence pricing goal");
    expect(localizedGoalStatus("running")).toBe("Running");
    expect(localizedGoalStatus("future-status")).toBe("Unknown");
    expect(localizedEconomicsFact("turnaroundDays")).toBe("Turnaround days");
    expect(localizedEconomicsFact("futureFact")).toBe("futureFact");
    expect(localizedEconomicsSource("policy-default")).toBe("Policy default");
    expect(localizedEconomicsSource("future-source")).toBe("future-source");
    expect(localizedEconomicsReason("terms-unavailable")).toBe("Terms unavailable");
    expect(localizedEconomicsReason("future-reason")).toBe("future-reason");
    expect(healthReasonLabel("future-reason")).toBe("Future Reason");
    expect(healthReasonLabel("<future-reason>")).toBe("Unrecognized evidence reason");
  });
});
