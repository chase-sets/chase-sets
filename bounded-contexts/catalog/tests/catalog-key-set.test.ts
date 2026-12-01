import { createHash } from "node:crypto";
import { t as compatibilityT, translationCatalogs } from "@chase-sets/localization";
import { createTranslator } from "@chase-sets/localization/core";
import { describe, expect, it } from "vitest";
import { t as aliasT } from "../features/alias-equivalence/ui/localization/translator";
import { t as itemT } from "../features/catalog-items/ui/localization/translator";
import { t as dimensionT } from "../features/dimensions/ui/localization/translator";
import { t as fieldT } from "../features/fields/ui/localization/translator";
import { t as mappingT } from "../features/provider-scope-mapping/ui/localization/translator";
import { t as batchT } from "../features/scope-sync-batches/ui/localization/translator";
import { t as observationT } from "../features/source-observations/ui/localization/translator";
import { catalogEnglishTranslations } from "../support/shell-support/localization/catalog";

// Tripwire for unintended catalog locale key changes. Rebaseline this fingerprint
// in the same PR whenever you intentionally add/remove/rename catalog keys.
const englishCatalogKeySet = {
  count: 3181,
  sha256: "29f2a18e0acf494911cf43bcb61c3a6b588272931e54d07d21d921f5cbe13248",
} as const;

describe("catalog locale key set", () => {
  it("matches the committed English catalog key set", () => {
    expect(keySetFingerprint(Object.keys(catalogEnglishTranslations))).toEqual(englishCatalogKeySet);
  });

  it("retains every raw value in the flat compatibility catalog", () => {
    for (const [key, value] of Object.entries(catalogEnglishTranslations)) {
      expect(translationCatalogs.en[key], key).toBe(value);
    }
  });

  it("preserves feature filter labels, realtime interpolation, and computed workbench keys", () => {
    expect(dimensionT("catalog.support.shellSupport.ui.entityListPage.all.value.kinds")).toBe("All Value Kinds");
    expect(fieldT("catalog.support.shellSupport.ui.entityListPage.all.value.types")).toBe("All Value Types");
    expect(itemT("catalog.support.shellSupport.ui.realtimeConnectionStatus.staleSince", { value: "09:00" })).toBe(
      "Stale since 09:00",
    );
    const prefix = "catalog.features.sourceObservations.ui.primaryWorkbench.sourceOptions.status";
    for (const status of ["blocked", "degraded", "ready", "unavailable"]) {
      const key = `${prefix}.${status}`;
      expect(observationT(key)).toBe(compatibilityT(key));
      expect(observationT(key)).not.toMatch(/^\[missing:/);
    }
  });

  it("falls back to English and keeps unresolved placeholders and missing markers", () => {
    const { t } = createTranslator({ catalogs: { en: catalogEnglishTranslations }, locale: "fr-CA" });
    const key = "catalog.routes.admin.sourceObservationsDetail.named.title";
    expect(t(key, { name: "Pikachu" })).toBe(compatibilityT(key, { name: "Pikachu" }));
    expect(t(key)).toBe("{name} | Catalog Admin");
    const missing = "catalog.test.absent";
    expect(t(missing)).toBe("[missing:en:catalog.test.absent]");
    expect(observationT(missing)).toBe(compatibilityT(missing));
  });

  it("resolves rehomed evidence, coverage, and count spend only through their consuming owners", () => {
    const evidence = "catalog.features.sourceObservations.ui.aliasReview.evidence";
    const coverage = "catalog.features.sourceObservations.ui.scopeDetail.coverage";
    const cases = [
      {
        owner: aliasT,
        formerOwner: observationT,
        keys: [
          "sourceCategory",
          "provider",
          "profileVersion",
          "providerId",
          "evidenceKind",
          "sourceObservation",
          "nativeLanguage",
        ].map((suffix) => `${evidence}.${suffix}`),
      },
      {
        owner: mappingT,
        formerOwner: observationT,
        keys: [
          "summary.mapped",
          "summary.synced",
          "summary.settled",
          "loading.title",
          "loading.description",
          "partial.title",
          "partial.description",
        ].map((suffix) => `${coverage}.${suffix}`),
      },
      { owner: observationT, formerOwner: batchT, keys: ["catalog.features.scopeSyncBatches.count.spend"] },
    ];
    for (const { owner, formerOwner, keys } of cases) {
      for (const key of keys) {
        const params = { count: 42 };
        expect(owner(key, params), key).toBe(compatibilityT(key, params));
        expect(owner(key, params), key).not.toMatch(/^\[missing:/);
        expect(formerOwner(key), key).toBe(`[missing:en:${key}]`);
      }
    }
    expect(batchT("catalog.features.scopeSyncBatches.count.unobserved")).toBe("Unobserved");
  });
});

function keySetFingerprint(keys: readonly string[]) {
  const sortedKeys = [...keys].sort();

  return {
    count: sortedKeys.length,
    sha256: createHash("sha256").update(JSON.stringify(sortedKeys)).digest("hex"),
  };
}
