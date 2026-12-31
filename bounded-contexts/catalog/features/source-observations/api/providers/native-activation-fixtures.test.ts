import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { catalogProviderIntegrationProfileVersions } from "../provider-integration-profiles";
import { catalogProviderProfileFixtureCases } from "./provider-profile-fixture-cases";

const repository = fileURLToPath(new URL("../../../../../../", import.meta.url));

// Where a record of TCGplayer says it came from. Nothing asks there, and no case tells of it, so the crate gets the
// address without the host.
const host = /https:\/\/(?:[a-z0-9-]+\.)*tcgplayer\.com(?![\w-])/gi;

// The native host has no repository to read the fixtures of a profile from, so its crate has them, each with its case.
it("gives the native API every fixture that an activation runs, one a line", async () => {
  const lines = catalogProviderProfileFixtureCases().map((fixtureCase) => {
    const { providerKey, profileKey, profileVersion } = fixtureCase;
    const version = catalogProviderIntegrationProfileVersions.find(
      (one) =>
        one.providerKey === providerKey &&
        one.profileVersion === profileVersion &&
        (!profileKey || one.profileKey === profileKey),
    );
    if (!version) throw new Error(`${providerKey}@${profileVersion} has a fixture case and is no profile version`);
    const file = path.posix.join(version.fixtures.fixtureRoot, fixtureCase.payloadFile);
    const payload = JSON.parse(readFileSync(path.join(repository, file), "utf8")) as unknown;
    expect(JSON.stringify(fixtureCase)).not.toMatch(host);
    return JSON.stringify({ file, case: fixtureCase, payload }).replace(host, "https://provider.example");
  });
  await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(
    path.join(
      repository,
      "bounded-contexts/catalog/support/authoring-support/catalog-promotions-api/src/activation/fixtures.ndjson",
    ),
  );
});
