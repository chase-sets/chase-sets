import { t } from "@chase-sets/localization";
import { describe, expect, it } from "vitest";
import { lastSoldSaleCount } from "../../repricing-engine/domain/last-sold";

describe("last sold price copy", () => {
  it("names the number of sales the last-sold price is worked out from", () => {
    for (const key of [
      "editor.anchor.lastSold.help",
      "policyBody.anchor.lastSold",
      "activity.stratum.lastSold",
    ] as const) {
      expect(t(`pricing.features.repricingPolicies.ui.${key}`)).toContain(`last ${lastSoldSaleCount} sales`);
    }
  });
});
