import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publicPresenceEnglishTranslations } from "./locales/en/public-presence";

// Tripwire for unintended changes to the remaining central catalog. Rebaseline
// when a key is intentionally added, removed, renamed, or moved to its owner.
const englishPublicPresenceKeySet = {
  count: 478,
  sha256: "76001d1e9bd13389569f2dfacb1c74489c41794de061da55e6a8bff60d151072",
} as const;

describe("public-presence locale key set", () => {
  it("matches the remaining central English public-presence key set", () => {
    expect(keySetFingerprint(Object.keys(publicPresenceEnglishTranslations))).toEqual(englishPublicPresenceKeySet);
  });
});

function keySetFingerprint(keys: readonly string[]) {
  const sortedKeys = [...keys].sort();

  return {
    count: sortedKeys.length,
    sha256: createHash("sha256").update(JSON.stringify(sortedKeys)).digest("hex"),
  };
}
