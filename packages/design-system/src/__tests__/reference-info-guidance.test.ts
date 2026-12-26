import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

function repositoryRoot(): string {
  let candidate = process.cwd();
  while (!existsSync(join(candidate, "pnpm-workspace.yaml"))) {
    const parent = dirname(candidate);
    if (parent === candidate) {
      throw new Error(`Could not locate the repository root from ${process.cwd()}`);
    }
    candidate = parent;
  }
  return candidate;
}

const packageRoot = join(repositoryRoot(), "packages", "design-system");

function readPackageFile(path: string) {
  return readFileSync(resolve(packageRoot, path), "utf8");
}

function readRepoFile(path: string) {
  return readFileSync(resolve(repositoryRoot(), path), "utf8");
}

const referenceInfoGuidance = readPackageFile("REFERENCE_INFO.md");
const readme = readPackageFile("README.md");
const progressiveDisclosure = readPackageFile("PROGRESSIVE_DISCLOSURE.md");
const panelInteractions = readPackageFile("PANEL_INTERACTIONS.md");
const marketplaceSystem = readPackageFile("MARKETPLACE_SYSTEM.md");
const feedbackExports = readPackageFile("src/components/feedback/index.ts");
const docsIndex = readRepoFile("docs/README.md");

describe("Reference Info guidance", () => {
  it("documents Reference Info as the canonical popup primitive", () => {
    expect(referenceInfoGuidance).toContain("# Reference Info Popup");
    expect(referenceInfoGuidance).toContain("Use `ReferenceInfoTrigger` with `ReferenceInfoDialog`");
    expect(referenceInfoGuidance).toContain(
      "Admin, marketplace, and checkout surfaces should not create competing tooltip, popover, or local dialog treatments",
    );
    expect(referenceInfoGuidance).toContain("## Wrapper Rule");
    expect(referenceInfoGuidance).toContain("import `ReferenceInfoTrigger` and `ReferenceInfoDialog`");
    expect(referenceInfoGuidance).toContain("## Privacy And Telemetry");
    expect(referenceInfoGuidance).toContain("Do not expose private contact, shipping destination");
  });

  it("keeps the primitive exported from the design-system feedback package", () => {
    expect(feedbackExports).toContain('export { ReferenceInfoDialog, ReferenceInfoTrigger } from "./reference-info"');
    expect(feedbackExports).toContain(
      "export type { ReferenceInfoDialogProps, ReferenceInfoSection, ReferenceInfoTriggerProps }",
    );
  });

  it("links the canonical pattern from related design-system guidance", () => {
    for (const document of [readme, progressiveDisclosure, panelInteractions, marketplaceSystem]) {
      expect(document).toContain("Reference Info Popup");
      expect(document).toContain("./REFERENCE_INFO.md");
    }

    expect(docsIndex).toContain("[Reference Info Popup](../packages/design-system/REFERENCE_INFO.md)");
  });
});
