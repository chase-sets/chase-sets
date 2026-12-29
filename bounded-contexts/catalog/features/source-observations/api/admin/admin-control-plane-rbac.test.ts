import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { CatalogAuthoringEnv } from "../../../../support/authoring-support/api";
import {
  catalogIntegrationControlPlaneActionPolicies,
  requireCatalogIntegrationControlPlanePermission,
  type CatalogIntegrationControlPlaneActionKey,
} from "./admin-control-plane-rbac";

describe("Catalog integration control-plane permissions", () => {
  it("lets only catalog.manage take a destructive action", () => {
    const destructive = catalogIntegrationControlPlaneActionPolicies.filter((policy) => policy.destructive);

    expect(destructive.map((policy) => policy.action)).toEqual([
      "provider-profile-author",
      "provider-profile-lifecycle",
      "integration-job-write",
      "source-observation-review",
      "bulk-review-write",
    ]);
    for (const policy of destructive) {
      expect(policy.requiredPermission, policy.action).toBe("catalog.manage");
    }
  });

  it.each(catalogIntegrationControlPlaneActionPolicies)(
    "refuses $action without an actor or without $requiredPermission",
    async ({ action, requiredPermission }) => {
      const otherPermission = requiredPermission === "catalog.manage" ? "catalog.view" : "catalog.manage";

      expect(await requestStatus(action, null)).toBe(401);
      expect(await requestStatus(action, [])).toBe(403);
      expect(await requestStatus(action, [otherPermission])).toBe(403);
      expect(await requestStatus(action, [requiredPermission])).toBe(200);
    },
  );
});

async function requestStatus(
  action: CatalogIntegrationControlPlaneActionKey,
  permissions: readonly string[] | null,
): Promise<number> {
  const app = new Hono<CatalogAuthoringEnv>();
  app.get("/", (c) => {
    if (permissions) c.set("actor", { permissions } as never);
    return requireCatalogIntegrationControlPlanePermission(c, action) ?? c.text("allowed");
  });
  return (await app.request("/")).status;
}
