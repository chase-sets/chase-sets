import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findGitKeySetTripwireViolations,
  findKeySetTripwireViolations,
  keySetFingerprint,
  updateKeySetBaselines,
} from "./catalog-localization-keyset-tripwire.mjs";

const catalogTestPath = "bounded-contexts/catalog/tests/catalog-key-set.test.ts";
const catalogMapPath = "bounded-contexts/catalog/support/shell-support/localization/catalog.ts";
const aliasLeafPath = "bounded-contexts/catalog/features/alias-equivalence/ui/localization/locales/en.ts";
const attentionLeafPath = "bounded-contexts/catalog/features/attention-queue/ui/localization/locales/en.ts";
const tempRoots = [];

function gitInitFixture() {
  const rootDir = mkdtempSync(path.join(tmpdir(), "cs-keyset-tripwire-"));
  tempRoots.push(rootDir);
  execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
  return rootDir;
}

function fixtureFiles(keys) {
  const fingerprint = keySetFingerprint(keys);
  return {
    [catalogTestPath]: `import { createHash } from "node:crypto";\nimport { catalogEnglishTranslations } from "../support/shell-support/localization/catalog";\nconst englishCatalogKeySet = {\n  count: ${fingerprint.count},\n  sha256: "${fingerprint.sha256}",\n} as const;\nexpect(keySetFingerprint(Object.keys(catalogEnglishTranslations))).toEqual(englishCatalogKeySet);\n`,
    [catalogMapPath]: `import { catalogAliasEquivalenceEnglishTranslations } from "../../../features/alias-equivalence/ui/localization/locales/en";\nexport const catalogEnglishTranslations = { ...catalogAliasEquivalenceEnglishTranslations };\n`,
    [aliasLeafPath]: keys.map((key) => `  "${key}": "${key}",`).join("\n"),
  };
}

function realOwnerFiles() {
  const { localeCatalogs } = JSON.parse(readFileSync("bounded-contexts/catalog/context.json", "utf8"));
  return Object.fromEntries(
    [catalogTestPath, catalogMapPath, ...localeCatalogs].map((file) => [file, readFileSync(file, "utf8")]),
  );
}

describe("catalog localization key-set tripwire", () => {
  afterEach(() => {
    for (const rootDir of tempRoots.splice(0)) rmSync(rootDir, { recursive: true, force: true });
  });

  it("returns no violations when origin/main cannot be resolved", () => {
    const rootDir = gitInitFixture();

    expect(() => findGitKeySetTripwireViolations({ rootDir })).not.toThrow();
    expect(findGitKeySetTripwireViolations({ rootDir })).toEqual([]);
  });

  it("resolves the real Catalog test and owner imports to the unchanged fingerprint", () => {
    const currentFiles = realOwnerFiles();
    expect(findKeySetTripwireViolations({ baseFiles: {}, currentFiles })).toEqual([]);
    expect(updateKeySetBaselines(currentFiles)[catalogTestPath]).toBe(currentFiles[catalogTestPath]);
  });

  it.each([
    [
      "one Alias Equivalence key",
      (files) => {
        files[aliasLeafPath] = files[aliasLeafPath].replace(
          /^  "catalog\.features\.aliasEquivalence\.api\.route\.no\.candidates":.*\r?\n/m,
          "",
        );
      },
    ],
    [
      "the entire Attention Queue leaf",
      (files) => {
        delete files[attentionLeafPath];
        files[catalogMapPath] = files[catalogMapPath]
          .replace(/^import \{ catalogAttentionQueueEnglishTranslations \} from "[^"]+";\r?\n/m, "")
          .replace(/^  \.\.\.catalogAttentionQueueEnglishTranslations,\r?\n/m, "");
      },
    ],
  ])("rejects loss of %s from the real owner import chain", (_label, remove) => {
    const baseFiles = realOwnerFiles();
    const currentFiles = { ...baseFiles };
    remove(currentFiles);
    const violations = findKeySetTripwireViolations({ baseFiles, currentFiles });

    expect(violations).toHaveLength(1);
    expect(violations[0].testPath).toBe(catalogTestPath);
    expect(violations[0].sourceRoot).toBe(catalogMapPath);
    expect(violations[0].message).toContain("--write-baseline");
  });

  it("passes the negative control after the full fingerprint regeneration", () => {
    const baseFiles = fixtureFiles(["catalog.alpha", "catalog.removed"]);
    const currentFiles = updateKeySetBaselines(fixtureFiles(["catalog.alpha"]));

    expect(findKeySetTripwireViolations({ baseFiles, currentFiles })).toEqual([]);
  });
});
