import { describe, expect, it, vi } from "vitest";
import type { SourceObservationRouteServices } from "../route";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../governance/catalog-integration-rollout-controls";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
} from "../provider-integration-profiles";
import { buildApp, viewOnlyActor } from "./route-test-harness";

const path = "/source-observations/integration-control-plane/rollout-evidence";
const reference = "SYNTHETIC_SIGNOFF_REFERENCE_DO_NOT_EXPORT";

function fixture() {
  const policy = createCatalogIntegrationRolloutControlPolicyFromEnv({
    DEPLOYMENT_ENVIRONMENT: "production",
    CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "open",
    CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "tcgdex,ygoprodeck,ygojson",
    CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE: reference,
    CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE: reference,
    CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE: reference,
    CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE: reference,
  });
  const getCatalogIntegrationRolloutControls = vi.fn(policy.snapshot);
  const getCatalogIntegrationControlPlaneReadiness = vi.fn(() => {
    throw new Error("The rollout evidence route must not call provider readiness.");
  });
  const services = {
    getCatalogIntegrationRolloutControls,
    getCatalogIntegrationControlPlaneReadiness,
  } satisfies Pick<
    SourceObservationRouteServices,
    "getCatalogIntegrationRolloutControls" | "getCatalogIntegrationControlPlaneReadiness"
  >;
  return {
    policy,
    services,
    appFor: (actor: Parameters<typeof buildApp>[2]) =>
      buildApp(services as unknown as SourceObservationRouteServices, undefined, actor),
  };
}

describe("Catalog rollout evidence", () => {
  it("returns the active policy decisions without provider readiness or approval text", async () => {
    const { policy, services, appFor } = fixture();
    const app = appFor(viewOnlyActor);
    const response = await app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const raw = await response.text();
    expect(raw).not.toContain(reference);
    const receipt = JSON.parse(raw);
    const snapshot = policy.snapshot();
    expect(receipt.schemaVersion).toBe("catalog-rollout-evidence/v1");
    expect(receipt.policyGeneratedAt).toBe(snapshot.generatedAt);
    expect(receipt.controls).toEqual(
      snapshot.controls.map(({ controlId, status, severity, capabilities, providerKeys, profileKeys, unitKeys }) => ({
        controlId,
        status,
        severity,
        capabilities,
        providerKeys,
        profileKeys,
        unitKeys,
      })),
    );
    const capabilities = ["provider-transport", "provider-option-query", "import", "promotion", "reapply"] as const;
    const keys = new Set<string>();
    for (const version of catalogProviderIntegrationProfileVersions) {
      const providerKey = version.providerKey;
      const unitKey = catalogProviderProfileVersionIngestionUnitKey(version);
      keys.add(`${providerKey}/${unitKey}`);
      expect(receipt.units).toContainEqual({
        providerKey,
        unitKey,
        decisions: Object.fromEntries(
          capabilities.map((capability) => [capability, policy.decide({ capability, providerKey, unitKey }).allowed]),
        ),
      });
    }
    expect(receipt.units).toHaveLength(keys.size);
    expect(services.getCatalogIntegrationRolloutControls).toHaveBeenCalledOnce();
    expect(services.getCatalogIntegrationControlPlaneReadiness).not.toHaveBeenCalled();
  });

  it.each([
    [null, 401],
    [{ permissions: ["catalog.manage"] }, 403],
  ] as const)("refuses actor %j before invoking a service", async (actor, status) => {
    const { services, appFor } = fixture();
    const app = appFor(actor);
    expect((await app.request(path)).status).toBe(status);
    expect(services.getCatalogIntegrationRolloutControls).not.toHaveBeenCalled();
    expect(services.getCatalogIntegrationControlPlaneReadiness).not.toHaveBeenCalled();
  });
});
