import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
  catalogProviderProfileVersionProductDomain,
} from "./provider-integration-profiles";

// The native lane asks the in-code registry two things a table does not say: which ingestion units a
// production signoff is for, and how a plan made under an older version named its Catalog fields.
it("gives the native bulk review lane the profile versions of the registry", async () => {
  const versions = catalogProviderIntegrationProfileVersions.map((version) => ({
    providerKey: version.providerKey,
    profileKey: version.profileKey,
    profileVersion: version.profileVersion,
    unitKey: catalogProviderProfileVersionIngestionUnitKey(version),
    productDomain: catalogProviderProfileVersionProductDomain(version),
    displayName: version.profile.displayName,
    normalizedKind: version.profile.normalizedObservationMapping.kind,
    catalogFieldMapping: version.profile.catalogFieldMapping,
  }));
  await expect(`${JSON.stringify(versions, null, 2)}\n`).toMatchFileSnapshot(
    fileURLToPath(new URL("./bulk-review-jobs-runner/registry.json", import.meta.url)),
  );
});
