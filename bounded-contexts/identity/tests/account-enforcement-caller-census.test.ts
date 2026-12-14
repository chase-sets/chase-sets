import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findMcpTool } from "@chase-sets/platform-runtime/mcp-contracts";

const identityRoot = path.resolve(import.meta.dirname, "..");

function source(relativePath: string) {
  return readFileSync(path.join(identityRoot, relativePath), "utf8");
}

function productionSources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = path.join(directory, entry);
    if (statSync(fullPath).isDirectory()) {
      return ["tests", "node_modules"].includes(entry) ? [] : productionSources(fullPath);
    }
    return /\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.(ts|tsx)$/.test(entry) ? [fullPath] : [];
  });
}

describe("Account enforcement caller census", () => {
  it("keeps the complete production command-dispatcher list closed", () => {
    const commandObject = /type:\s*"(SuspendAccount|ReactivateAccount|CloseAccount)"/g;
    const callers = productionSources(identityRoot)
      .filter((file) => !file.endsWith(path.join("features", "accounts", "domain", "domain.ts")))
      .flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(commandObject)].map((match) => ({
          file: path.relative(identityRoot, file).replaceAll("\\", "/"),
          command: match[1],
        })),
      );

    expect(callers).toEqual([
      { file: "features/accounts/api/account-enforcement.ts", command: "SuspendAccount" },
      { file: "features/accounts/api/account-enforcement.ts", command: "ReactivateAccount" },
      { file: "features/accounts/api/account-enforcement.ts", command: "CloseAccount" },
      { file: "support/runtime-support/seed.ts", command: "SuspendAccount" },
    ]);

    const seed = source("support/runtime-support/seed.ts");
    expect(seed.match(/DORMANT_ACCOUNT_ENFORCEMENT_ACTION_ID/g)).toHaveLength(2);
    expect(seed).toContain('reason: "operator-other"');
    expect(seed).toContain("reference: null");
  });

  it("keeps the Corten admin operator chain and its account form intact", () => {
    const cortenAccess = path.resolve(identityRoot, "../../deployables/corten-pilot/admin/src/access");
    const action = readFileSync(path.join(cortenAccess, "account.rs"), "utf8");
    const accountPage = readFileSync(path.join(cortenAccess, "views", "account_page.rs"), "utf8");

    expect(action).toContain('action @ ("suspend" | "reactivate" | "close")');
    expect(action).toContain('format!("/accounts/{acc}/{action}")');
    const accountRoutes = source("features/accounts/api/route.ts");
    for (const intent of ["suspend", "reactivate", "close"]) {
      expect(accountPage).toContain(`intent="${intent}"`);
      expect(accountRoutes).toContain(`app.post("/:id/${intent}"`);
    }
    const mcp = source("features/accounts/api/mcp.ts");
    expect(mcp).toContain('"identity.suspend-account"');
    expect(mcp).toContain('"identity.reactivate-account"');
    expect(mcp).toContain('"identity.close-account"');
    expect(mcp).not.toMatch(/requiredScopes/);

    for (const name of ["suspend-account", "reactivate-account", "close-account"]) {
      const descriptor = findMcpTool(`identity.${name}`);
      expect(descriptor?.permissionBoundary).toMatchObject({
        scope: "operator",
        requiredPermissions: ["accounts.manage"],
        requiredScopes: [],
      });
      expect(descriptor?.inputSchema.required).toContain("reference");
      expect(descriptor?.inputSchema.properties?.reference?.type).toEqual(["object", "null"]);
    }
    expect(findMcpTool("identity.get-account")?.permissionBoundary).toMatchObject({ scope: "account" });
    expect(mcp).not.toContain('"identity.get-account": suspendAccount');
    expect(mcp).not.toContain('"identity.get-account": reactivateAccount');
    expect(mcp).not.toContain('"identity.get-account": closeAccount');
  });
});
