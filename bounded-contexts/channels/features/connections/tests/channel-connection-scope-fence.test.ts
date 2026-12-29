import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "../../../context.json" with { type: "json" };
import packageJson from "../../../package.json" with { type: "json" };

describe("channel-connection-scope-fence", () => {
  it("keeps provider execution, setup replacement, provider integrations, and alternative connect routes absent", () => {
    const sliceRoot = path.resolve(import.meta.dirname, "..");
    const files = listFiles(sliceRoot);
    const route = readFileSync(path.join(sliceRoot, "api/route.ts"), "utf8");
    // The account-scoped connection list/detail seller surface (issue #7539) owns
    // the ui/ bucket; provider integrations remain out of scope for this slice.
    expect(files.some((file) => file.startsWith("integrations/"))).toBe(false);
    expect(findForbiddenRoutes(route)).toEqual([]);
    expect(route).not.toMatch(/credentialReference\?|bindings\s*:/);
    expect(JSON.stringify(manifest)).not.toContain("landing");
    expect(JSON.stringify(manifest)).not.toMatch(/providerRegistry/);
    expect((manifest.readAfterWriteRouteInventory ?? []).map((entry) => entry.id)).toEqual([
      "channels.activation-to-manual-sync",
      "channels.connect-to-detail",
      "channels.publication-settings-to-detail",
    ]);

    const mutant = `${route}\napp.post("/connect", handler);\n`;
    expect(findForbiddenRoutes(mutant)).toEqual(["/connect"]);
  });

  it("runs with the DB test profile", () => {
    expect(packageJson.chaseSets).toEqual({ testProfile: "db" });
  });
});

function findForbiddenRoutes(source: string): string[] {
  return [...source.matchAll(/app\.post\("(\/[^"\n]*)"/g)]
    .map((match) => match[1])
    .filter((route) => route === "/connect" || (route.includes("/activate") && route !== "/:id/activate"));
}

function listFiles(root: string, directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(root, absolute) : [path.relative(root, absolute).replaceAll("\\", "/")];
  });
}
