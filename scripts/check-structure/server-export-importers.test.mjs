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

function check({ server, files = {}, importers = {}, scheduledJobs, testOnly = [] }) {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "server-export-importers-"));
  tempRepos.push(repoRoot);
  const sources = {
    "package.json": JSON.stringify({ name: "@chase-sets/orders" }),
    "context.json": JSON.stringify({ scheduledJobs }),
    "server.ts": server,
    ...files,
  };
  for (const [file, content] of Object.entries(sources)) {
    const target = path.join(repoRoot, root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const guard = createServerExportImporterCheck({ repoRoot, checked: new Map([[root, new Set(testOnly)]]) });
  for (const [file, content] of Object.entries(importers)) guard.observe(file, content);
  return guard.finish();
}

describe("server export importers", () => {
  it("refuses a name nothing imports and accepts one production code imports", () => {
    const server = 'export { place, cancel } from "./orders";';
    const files = { "orders.ts": "export function place(): void {}\nexport function cancel(): void {}" };
    const violations = check({
      server,
      files,
      importers: { [production]: `import { place } from "${specifier}";` },
    });
    expect(violations).toEqual([`${root}/server.ts: nothing imports cancel from ${specifier}; remove the export`]);
  });

  it("accepts a runner that a scheduled job names", () => {
    const input = {
      server: 'export { createRunners } from "./jobs";',
      files: { "jobs.ts": "export const createRunners = 1;" },
    };
    expect(check(input)).toHaveLength(1);
    expect(check({ ...input, scheduledJobs: [{ id: "orders.sweep", runnerExport: "createRunners" }] })).toEqual([]);
  });

  it("accepts types that a used export names, through other files and types, and refuses the rest", () => {
    const violations = check({
      server: [
        'export { place } from "./api";',
        'export type { Input, Line, Policy, Inferred, Unused } from "./contracts";',
        'export { lineLimit } from "./contracts";',
      ].join("\n"),
      files: {
        "api.ts": [
          'import type { Input, Inferred, Unused } from "./contracts";',
          "const hidden = (): Inferred => 1;",
          "export function place(input: Input): ReturnType<typeof build> { const local: Unused = 1; return build(); }",
          "function build() { return hidden() as Inferred; }",
        ].join("\n"),
        "contracts.ts": [
          'export type Input = { lines: Line[]; policy: import("./policy").Policy };',
          "export interface Line { limit: typeof lineLimit }",
          "export type Inferred = number;",
          "export type Unused = number;",
          "export const lineLimit = 5;",
          'export type { Policy } from "./policy";',
        ].join("\n"),
        "policy.ts": "export type Policy = string;",
      },
      importers: { [production]: `import { place } from "${specifier}";` },
    });
    expect(violations.map((violation) => violation.match(/imports (\w+)/)?.[1])).toEqual(["Unused", "lineLimit"]);
  });

  it("refuses a name only tests import unless it is listed, and refuses a stale entry", () => {
    const input = {
      server: 'export { place } from "./orders";',
      files: { "orders.ts": "export function place(): void {}" },
      importers: { [hostTest]: `import { place } from "${specifier}";` },
    };
    expect(check(input)).toEqual([expect.stringContaining("only tests import place")]);
    expect(check({ ...input, testOnly: ["place"] })).toEqual([]);

    const stale = [expect.stringContaining("place is no longer a test-only export")];
    const imported = { ...input.importers, [production]: `import { place } from "${specifier}";` };
    expect(check({ ...input, importers: imported, testOnly: ["place"] })).toEqual(stale);
    expect(check({ server: "export {};", testOnly: ["place"] })).toEqual(stale);
  });

  it("refuses production imports and exports that would hide an unused name", () => {
    const input = { server: "export const place = 1;" };
    for (const content of [`export * from "${specifier}";`, `const server = await import("${specifier}");`]) {
      expect(check({ ...input, importers: { [production]: content } })).toContainEqual(
        expect.stringContaining(`${production}: import the names it needs`),
      );
    }
    expect(check({ server: 'export * from "./orders";', files: { "orders.ts": "" } })).toEqual([
      `${root}/server.ts: name each export instead of using export *`,
    ]);
  });

  it.each([
    [`import { place as put, type Input } from "${specifier}";`, ["Input", "place"]],
    [`export { place } from "${specifier}";`, ["place"]],
    [`type A = import("${specifier}").Input;`, ["Input"]],
    [`import * as orders from "${specifier}"; orders.place(); let a: orders.Input;`, ["Input", "place"]],
    [`import * as orders from "${specifier}"; run({ orders: 1 }, other.orders);`, []],
    [`import * as orders from "${specifier}"; run({ all: orders });`, null],
    [`import { place } from "@chase-sets/orders";`, []],
  ])("reads %s", (content, expected) => {
    const names = collectImportedNames("app.ts", content, specifier);
    expect(names && [...names].sort()).toEqual(expected);
  });
});
