import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");
const sourceRoots = ["bounded-contexts", "contracts", "deployables", "infrastructure"];
const ignoredDirectories = new Set(["node_modules", "dist", "coverage", "tests", "__tests__", "e2e"]);
const roleComparison =
  /\broleKey\s*[!=]==?\s*(?:"platform-admin"|PLATFORM_ADMIN_ROLE_KEY)|"platform-admin"[^\]\n]*\]\s*\.includes\(/g;

/**
 * Files that compare the platform-admin role themselves, with how often. Everywhere else a role check decides
 * whether an actor reaches other accounts and people, and that is `actsAsPlatformAdmin`'s to answer.
 */
const approved = {
  // The rule itself, and the operator authority with the readers of its decision.
  "contracts/auth-context/index.ts": 1,
  "bounded-contexts/identity/features/memberships/api/operator-authority.ts": 2,
  "infrastructure/platform-runtime/mcp-contracts.ts": 1,
  "bounded-contexts/catalog/features/operator-session/api/grants.ts": 1,
  "bounded-contexts/fulfillment/features/seller-checkout-readiness/api/runtime.ts": 1,
  // Which role a member may hold, and where a sign-in leads.
  "bounded-contexts/identity/support/runtime-support/common.ts": 2,
  "bounded-contexts/identity/support/runtime-support/production-bootstrap.ts": 1,
  "bounded-contexts/identity/support/runtime-support/admin-qa-actor-fixtures.ts": 1,
  "bounded-contexts/auth/support/social-login-support/admin-destination.ts": 1,
  // The member's rank inside its own account.
  "bounded-contexts/inventory/features/inventory-items/api/mcp.ts": 1,
  "bounded-contexts/inventory/features/inventory-items/api/route.ts": 2,
  // The role together with a permission of the shared catalog or of platform operations, not of an account.
  "bounded-contexts/catalog/features/blueprints/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/catalog-items/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/categories/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/fields/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/operator-session/api/route.ts": 1,
  "bounded-contexts/catalog/features/product-contents/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/product-measures/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/provider-scope-discovery/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/provider-scope-mapping/api/mcp.ts": 2,
  "bounded-contexts/catalog/features/reference-data/api/mcp.ts": 2,
  "bounded-contexts/catalog/features/scope-registry/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/scope-sync-batches/api/count-capture-lifecycle.ts": 1,
  "bounded-contexts/catalog/features/scope-sync-batches/api/mcp.ts": 1,
  "bounded-contexts/catalog/features/scope-sync-batches/api/route.ts": 1,
  "bounded-contexts/catalog/features/source-observations/api/admin/primary-workbench-surface-read.ts": 1,
  "bounded-contexts/catalog/features/source-observations/api/mcp.ts": 1,
  "bounded-contexts/platform-operations/features/provider-connections/api/access.ts": 1,
};

describe("platform-admin role checks", () => {
  it("leaves reach beyond an actor's own account to actsAsPlatformAdmin", () => {
    const found = Object.fromEntries(
      sourceRoots
        .flatMap((root) => sourceFiles(path.join(repoRoot, root)))
        .map((file) => [
          path.relative(repoRoot, file).replaceAll("\\", "/"),
          [...readFileSync(file, "utf8").matchAll(roleComparison)].length,
        ])
        .filter(([, count]) => count > 0),
    );
    expect(found).toEqual(approved);
  });
});

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return ignoredDirectories.has(entry.name) ? [] : sourceFiles(file);
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name) ? [file] : [];
  });
}
