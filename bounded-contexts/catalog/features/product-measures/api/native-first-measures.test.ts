import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { normalizeProfile } from "../domain/profile";
import { seededProductMeasureProfiles } from "./seed";

// The native bootstrap makes these itself.
it("gives the native bootstrap the first Product Measure Profiles", async () => {
  const profiles = seededProductMeasureProfiles().map((profile) => JSON.stringify(normalizeProfile(profile)));
  await expect(`[\n${profiles.join(",\n")}\n]\n`).toMatchFileSnapshot(
    fileURLToPath(new URL("../../../support/authoring-support/catalog-api/src/first/measures.json", import.meta.url)),
  );
});
