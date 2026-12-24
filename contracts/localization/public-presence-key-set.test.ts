import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publicPresenceEnglishTranslations } from "./locales/en/public-presence";

// Tripwire for unintended changes to the remaining central catalog. Rebaseline
// when a key is intentionally added, removed, renamed, or moved to its owner.
const englishPublicPresenceKeySet = {
  count: 483,
  sha256: "469b811b104b4a8689f5e4a3efa25d7c1e425b29bde0d847321ddb67e0a2b031",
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
