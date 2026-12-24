import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publicPresenceEnglishTranslations } from "./locales/en/public-presence";

// Tripwire for unintended changes to the remaining central catalog. Rebaseline
// when a key is intentionally added, removed, renamed, or moved to its owner.
const englishPublicPresenceKeySet = {
  count: 473,
  sha256: "124c455b689f0495a1a4ad507a95c60f5c85011889ecc7ab6e592421eb7ee1d6",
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
