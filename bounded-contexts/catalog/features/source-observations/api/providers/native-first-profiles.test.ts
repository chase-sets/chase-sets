import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { catalogProviderIntegrationProfileVersions } from "./registry";
import { catalogProviderProfileVersionIngestionUnitKey } from "./provider-integration-profiles";

// The native bootstrap stores the versions of this release itself. It has them as the rows the TypeScript seed writes.
it("gives the native bootstrap the profile versions of the registry", async () => {
  const rows = catalogProviderIntegrationProfileVersions.map((version) => ({
    provider_key: version.providerKey,
    profile_key: version.profileKey,
    profile_version: version.profileVersion,
    ingestion_unit_key: catalogProviderProfileVersionIngestionUnitKey(version),
    lifecycle: version.lifecycle,
    active: version.active,
    profile_json: version.profile,
    source_contract_json: version.sourceContract,
    fixture_contract_json: version.fixtures,
    retirement_plan_json: version.retirementPlan,
    executable_mapping_contract_json: version.executableMappingContract ?? null,
    migration_evidence_json: null,
    authoring_audit_json: null,
  }));
  expect(
    catalogProviderIntegrationProfileVersions.filter(
      (version) => "authoringAudit" in version || "migrationEvidence" in version,
    ),
  ).toEqual([]);
  await expect(`${JSON.stringify(rows, null, 2)}\n`).toMatchFileSnapshot(
    fileURLToPath(
      new URL("../../../../support/authoring-support/catalog-api/src/first-profiles.json", import.meta.url),
    ),
  );
});
