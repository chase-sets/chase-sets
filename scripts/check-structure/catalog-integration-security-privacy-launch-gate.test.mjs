import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The one-time Catalog Integration reset was never applied in production and never will be. These checks keep the
// record of that decision unchanged and stop the retired reset from coming back.
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const dispositionPath = "bounded-contexts/catalog/docs/catalog-integration-production-reset-disposition.json";
const archivedDisposition = {
  productionApply: "NOT RUN",
  decidedAt: "2026-11-22",
  decision: "https://github.com/chase-sets/chase-sets/issues/1900#issuecomment-7074059802",
  productionReadOnlyDryRun: "https://github.com/chase-sets/chase-sets/actions/runs/44984051710",
  stagingRehearsal: "https://github.com/chase-sets/chase-sets/actions/runs/29661390006",
  stagingSmoke: "https://github.com/chase-sets/chase-sets/actions/runs/29675148716",
};
const retiredResetPaths = [
  ".github/workflows/catalog-integration-staging-reset.yml",
  ".github/authority/catalog-integration-staging-reset/catalog-integration-reset.json",
  "scripts/catalog-integration-reset.ts",
  "scripts/run-catalog-integration-reset.mjs",
  "bounded-contexts/catalog/features/source-observations/api/catalog-integration-data-migration-reset.ts",
  "bounded-contexts/catalog/features/source-observations/api/governance/catalog-integration-data-migration-reset.ts",
];

function assertResetStaysRetired(root) {
  expect(JSON.parse(readFileSync(join(root, dispositionPath), "utf8"))).toStrictEqual(archivedDisposition);
  expect(retiredResetPaths.filter((path) => lstatSync(join(root, path), { throwIfNoEntry: false }))).toEqual([]);
  expect(readFileSync(join(root, "scripts/ops.mjs"), "utf8")).not.toContain("catalog:integration-reset");
}

describe("retired Catalog Integration reset", () => {
  let root;
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "catalog-reset-retirement-"));
    write(dispositionPath, JSON.stringify(archivedDisposition));
    write("scripts/ops.mjs", "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("keeps the archived NOT RUN record and no way to run the reset", () => {
    assertResetStaysRetired(repositoryRoot);
  });

  it("refuses a missing record", () => {
    assertResetStaysRetired(root);
    rmSync(join(root, dispositionPath));
    expect(() => assertResetStaysRetired(root)).toThrow("ENOENT");
  });

  it.each([
    { productionApply: "PASS" },
    { productionReadOnlyDryRun: "" },
    { stagingSmoke: null },
    { decision: "https://example.invalid/not-the-host-decision" },
    { addedLater: "anything" },
  ])("refuses a record changed to %j", (change) => {
    write(dispositionPath, JSON.stringify({ ...archivedDisposition, ...change }));
    expect(() => assertResetStaysRetired(root)).toThrow("to strictly equal");
  });

  it.each(retiredResetPaths)("refuses a restored %s", (path) => {
    write(path, "");
    expect(() => assertResetStaysRetired(root)).toThrow("to deeply equal []");
  });

  it("refuses a restored ops command", () => {
    write("scripts/ops.mjs", 'const ops = { "catalog:integration-reset": {} };');
    expect(() => assertResetStaysRetired(root)).toThrow("not to contain 'catalog:integration-reset'");
  });
});
