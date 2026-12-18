import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkSemanticAliasUsage } from "./check-design-system-semantic-aliases.mjs";

function fixtureRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), "chase-sets-semantic-aliases-"));
  mkdirSync(path.join(root, "packages", "design-system", "src"), { recursive: true });
  mkdirSync(path.join(root, "bounded-contexts"), { recursive: true });
  mkdirSync(path.join(root, "deployables"), { recursive: true });
  return root;
}

describe("design-system semantic alias guard", () => {
  it("accepts unchanged compatibility usage", async () => {
    const root = fixtureRoot();
    const file = path.join(root, "packages", "design-system", "src", "legacy.ts");
    writeFileSync(file, 'export const tone = "trust";');
    await expect(
      checkSemanticAliasUsage({
        repoRoot: root,
        ledger: { files: { "packages/design-system/src/legacy.ts": 1 } },
      }),
    ).resolves.toMatchObject({ passed: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("rejects a new file without an explicit baseline", async () => {
    const root = fixtureRoot();
    writeFileSync(path.join(root, "bounded-contexts", "new.ts"), 'export const tone = "deal";');
    await expect(checkSemanticAliasUsage({ repoRoot: root, ledger: { files: {} } })).resolves.toMatchObject({
      passed: false,
      violations: [expect.stringContaining("introduces legacy")],
    });
    rmSync(root, { recursive: true, force: true });
  });
});
