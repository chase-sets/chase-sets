import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDesignSystemComponentDocs } from "./check-design-system-component-docs.mjs";

const roots = [];
function fixture({ declaration, baseline }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "chase-sets-component-docs-"));
  roots.push(root);
  mkdirSync(path.join(root, "packages/design-system/src"), { recursive: true });
  writeFileSync(path.join(root, "packages/design-system/src/index.ts"), 'export * from "./components";\n');
  writeFileSync(path.join(root, "packages/design-system/src/components.tsx"), declaration);
  writeFileSync(path.join(root, "packages/design-system/COMPONENT_DOCS_BASELINE.json"), JSON.stringify(baseline));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("design-system component documentation guard", () => {
  it("allows a documented baseline export", () => {
    const result = checkDesignSystemComponentDocs({
      repoRoot: fixture({
        declaration: "/** Existing purpose. */\nexport function Existing() {}\n",
        baseline: { version: 1, exports: ["Existing"] },
      }),
    });
    expect(result.passed).toBe(true);
  });
  it("rejects an export without a purpose comment", () => {
    const result = checkDesignSystemComponentDocs({
      repoRoot: fixture({
        declaration: "export function Existing() {}\n",
        baseline: { version: 1, exports: ["Existing"] },
      }),
    });
    expect(result.passed).toBe(false);
    expect(result.violations.join("\n")).toMatch(/Existing has no purpose comment/);
  });
  it("rejects a new export until it is documented and baselined", () => {
    const result = checkDesignSystemComponentDocs({
      repoRoot: fixture({
        declaration: "/** New thing purpose. */\nexport function NewThing() {}\n",
        baseline: { version: 1, exports: ["Existing"] },
      }),
    });
    expect(result.passed).toBe(false);
    expect(result.violations.join("\n")).toMatch(/NewThing is a new public export; add it to/);
  });
  it("rejects a baseline export that disappeared", () => {
    const result = checkDesignSystemComponentDocs({
      repoRoot: fixture({
        declaration: "/** Existing purpose. */\nexport function Existing() {}\n",
        baseline: { version: 1, exports: ["Existing", "Removed"] },
      }),
    });
    expect(result.passed).toBe(false);
    expect(result.violations.join("\n")).toMatch(/baseline export Removed is no longer public/);
  });
  it("rejects duplicate baseline entries", () => {
    const result = checkDesignSystemComponentDocs({
      repoRoot: fixture({
        declaration: "/** Existing purpose. */\nexport function Existing() {}\n",
        baseline: { version: 1, exports: ["Existing", "Existing"] },
      }),
    });
    expect(result.passed).toBe(false);
    expect(result.violations.join("\n")).toMatch(/duplicate export Existing/);
  });
});
