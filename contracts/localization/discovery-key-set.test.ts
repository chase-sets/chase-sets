import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { englishTranslations } from "./locales/en";
import { discoveryEnglishTranslations } from "./locales/en/discovery";

const englishDiscoveryKeySet = {
  count: 1073,
  sha256: "612ea6a771c136ccf0043ca16146b0a163b23f54f92c28f211526bf02336e471",
} as const;

describe("discovery locale key set", () => {
  it("matches the committed English discovery key set", () => {
    const browseNotFoundKey = "discovery.features.browse.api.route.set.not.found";
    expect(Object.hasOwn(discoveryEnglishTranslations, browseNotFoundKey)).toBe(false);
    expect(Object.hasOwn(englishTranslations, browseNotFoundKey)).toBe(true);
    expect(englishTranslations[browseNotFoundKey]).toBe("Set not found.");
    expect(keySetFingerprint([...Object.keys(discoveryEnglishTranslations), browseNotFoundKey])).toEqual(
      englishDiscoveryKeySet,
    );
  });

  it("labels every GoogleShoppingExclusionReason union member", () => {
    const source = readFileSync(
      new URL(
        "../../bounded-contexts/discovery/features/google-shopping-operations/api/export-row.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const union = source.match(/export type GoogleShoppingExclusionReason =([^;]+);/)?.[1];
    expect(union).toBeDefined();
    const reasons = [...union!.matchAll(/"([a-z-]+)"/g)].map((match) => match[1]!);
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) {
      const key = `discovery.googleShoppingOperations.exclusionReason.${reason}`;
      expect(Object.hasOwn(discoveryEnglishTranslations, key), reason).toBe(true);
      expect(Reflect.get(discoveryEnglishTranslations, key), reason).toEqual(expect.any(String));
    }
  });
});

function keySetFingerprint(keys: readonly string[]) {
  const sortedKeys = [...keys].sort();

  return {
    count: sortedKeys.length,
    sha256: createHash("sha256").update(JSON.stringify(sortedKeys)).digest("hex"),
  };
}
