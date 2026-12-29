import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectImportedNames, createServerExportImporterCheck } from "./server-export-importers.mjs";

const root = "bounded-contexts/orders";
const specifier = "@chase-sets/orders/server";
const production = "deployables/platform-api/src/app.ts";
const hostTest = "deployables/platform-api/__tests__/app.test.ts";
const tempRepos = [];

afterEach(() => {
  for (const directory of tempRepos.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function check({ server, importers = {}, scheduledJobs, testOnly, testOnlyExports = new Map() }) {
  if (testOnly) testOnlyExports.set(root, new Set(testOnly));
  const repoRoot = mkdtempSync(path.join(tmpdir(), "server-export-importers-"));
  tempRepos.push(repoRoot);
  const directory = path.join(repoRoot, root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "@chase-sets/orders" }));
  writeFileSync(path.join(directory, "context.json"), JSON.stringify({ scheduledJobs }));
  writeFileSync(path.join(directory, "server.ts"), server);
  const guard = createServerExportImporterCheck({ repoRoot, testOnlyExports });
  for (const [file, content] of Object.entries(importers)) guard.observe(file, content);
  return guard.finish();
}

describe("server export importers", () => {
  it("refuses a value nothing imports, re-exported or declared, and ignores types", () => {
    const violations = check({
      server: [
        'export { place, cancel, type Line } from "./orders";',
        'export type { Order } from "./orders";',
        "export interface Input {}",
        "export type Output = string;",
        "export function refund() {}",
        "export const limit = 5;",
      ].join("\n"),
      importers: { [production]: `import { place } from "${specifier}";` },
    });
    expect(violations).toEqual(
      ["cancel", "refund", "limit"].map(
        (name) => `${root}/server.ts: nothing imports ${name} from ${specifier}; remove the export`,
      ),
    );
  });

  it("accepts a runner that a scheduled job names", () => {
    const server = 'export { createRunners } from "./jobs";';
    expect(check({ server })).toHaveLength(1);
    expect(check({ server, scheduledJobs: [{ id: "orders.sweep", runnerExport: "createRunners" }] })).toEqual([]);
  });

  it("refuses a name only tests import unless it is listed, and refuses a stale entry", () => {
    const input = {
      server: 'export { place } from "./orders";',
      importers: { [hostTest]: `import { place } from "${specifier}";` },
    };
    expect(check(input)).toEqual([expect.stringContaining("only tests import place")]);
    expect(check({ ...input, testOnly: ["place"] })).toEqual([]);

    const stale = [expect.stringContaining("place is no longer a test-only export")];
    const imported = { ...input.importers, [production]: `import { place } from "${specifier}";` };
    expect(check({ ...input, importers: imported, testOnly: ["place"] })).toEqual(stale);
    expect(check({ server: "export {};", testOnly: ["place"] })).toEqual(stale);
  });

  it("counts the names a test imports beside the whole module", () => {
    const content = `import * as orders from "${specifier}";\nimport { place } from "${specifier}";`;
    const input = { server: 'export { place } from "./orders";', importers: { [hostTest]: content } };
    expect(check({ ...input, testOnly: ["place"] })).toEqual([]);
    expect(check({ ...input, importers: { [production]: content } })).toEqual([
      expect.stringContaining(`${production}: import the names it needs`),
    ]);
  });

  it("refuses an entry for a context without a server.ts", () => {
    const testOnlyExports = new Map([["bounded-contexts/gone", new Set(["place"])]]);
    expect(check({ server: "export {};", testOnlyExports })).toEqual([
      expect.stringContaining("bounded-contexts/gone has no server.ts"),
    ]);
  });

  it("refuses production imports and exports that would hide an unused name", () => {
    const input = { server: "export const place = 1;" };
    for (const content of [
      `export * from "${specifier}";`,
      `import * as orders from "${specifier}";`,
      `const orders = await import("${specifier}");`,
    ]) {
      expect(check({ ...input, importers: { [production]: content } })).toContainEqual(
        expect.stringContaining(`${production}: import the names it needs`),
      );
    }
    expect(check({ server: 'export * from "./orders";' })).toEqual([
      `${root}/server.ts: name each export instead of using export *`,
    ]);
  });

  it.each([
    [`import { place as put, type Input } from "${specifier}";`, ["Input", "place"]],
    [`export { place } from "${specifier}";`, ["place"]],
    [`type A = import("${specifier}").Input;`, []],
    [`import { place } from "@chase-sets/orders";`, []],
  ])("reads %s", (content, expected) => {
    expect([...collectImportedNames("app.ts", content, specifier).names].sort()).toEqual(expected);
  });
});
