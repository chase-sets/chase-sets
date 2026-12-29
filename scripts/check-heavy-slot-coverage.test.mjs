import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@chase-sets/typescript-compiler-api";
import { afterAll, test } from "vitest";
import { checkHeavySlotCoverage } from "./check-heavy-slot-coverage.mjs";
import {
  acquireHeavySlot,
  acquireVitestHeavySlot,
  heavySlotVitestGlobalSetupPath,
  isDatabaseVitestRun,
  isFocusedVitestFileRun,
} from "./lib/heavy-slot.mjs";
import setupScriptBatteryHeavySlot, { inheritedOwnerScriptTests } from "./lib/heavy-slot-script-battery.mjs";
import { defineWorkspaceTestConfig } from "../vitest.shared.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoots = [];
afterAll(() => {
  for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

function createControllerFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-controller-fixture-"));
  temporaryRoots.push(root);
  const orchestrator = path.join(root, ".orchestrator");
  const checkout = path.join(root, "checkout", "scripts");
  const marker = path.join(root, "admissions.txt");
  mkdirSync(orchestrator, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  writeFileSync(path.join(orchestrator, "invoke-heavy-verifier.ps1"), "# inert fixture\n");
  writeFileSync(
    path.join(orchestrator, "heavy-slot.cjs"),
    `const { appendFileSync } = require("node:fs");\nmodule.exports = (kind) => appendFileSync(${JSON.stringify(
      marker,
    )}, kind + "\\n");\n`,
  );
  return { checkout, marker };
}

function createScriptProjectFixture() {
  const fixture = createControllerFixture();
  const root = path.dirname(fixture.checkout);
  for (const relativePath of inheritedOwnerScriptTests) {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "export {};");
  }
  return { ...fixture, root };
}

function scriptProject(root, filters, watch = false) {
  return { vitest: { filenamePattern: filters }, config: { root, watch } };
}

function initializeTrackedFixture(root, files) {
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: root });
  execFileSync("git", ["add", "--all"], { cwd: root });
}

test("every heavy command a package script starts activates the guard", () => {
  const result = checkHeavySlotCoverage();
  assert.notDeepEqual(result.entrypoints, []);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.violations, []);
});

test("derives a workspace's own Vitest config and the Playwright config from the commands that use them", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-runner-config-fixture-"));
  temporaryRoots.push(root);
  const configs = ["contracts/example/vitest.config.ts", "playwright.config.ts"];
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({ private: true, scripts: { "test:e2e": "playwright test" } }),
    "contracts/example/package.json": JSON.stringify({ scripts: { test: "vitest run --passWithNoTests" } }),
    ...Object.fromEntries(configs.map((config) => [config, "export default {};\n"])),
    "scripts/lib/heavy-slot.mjs": "export const heavySlotVitestGlobalSetupPath = import.meta.filename;\n",
  });
  assert.deepEqual(checkHeavySlotCoverage(root), {
    entrypoints: configs,
    unresolved: [],
    violations: configs.map((config) => `${config} does not activate scripts/lib/heavy-slot.mjs`),
  });
});

test("fails through real tracked-file discovery when a derived entry point loses its guard", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-coverage-fixture-"));
  temporaryRoots.push(root);
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({
      private: true,
      scripts: {
        build: "node ./scripts/run-workspaces.mjs build",
        "format:check": "node ./scripts/format-check.mjs",
        "check:identity-creation-positions": "node ./scripts/identity-creation-position-guard.mjs",
      },
    }),
    "scripts/format-check.mjs": 'console.log("unguarded");\n',
    "scripts/identity-creation-position-guard.mjs": 'console.log("unguarded");\n',
    "scripts/managed-postgres-authority-guard.mjs": 'console.log("unguarded");\n',
    "scripts/run-workspaces.mjs": 'console.log("unguarded");\n',
    "scripts/lib/heavy-slot.mjs": "export function acquireHeavySlot() {}\n",
  });

  const violations = checkHeavySlotCoverage(root).violations.join("\n");
  assert.match(violations, /format-check\.mjs does not activate/);
  assert.match(violations, /identity-creation-position-guard\.mjs does not activate/);
  assert.match(violations, /managed-postgres-authority-guard\.mjs does not activate/);
  assert.match(violations, /run-workspaces\.mjs does not activate/);

  const guarded = 'import { acquireHeavySlot } from "./lib/heavy-slot.mjs";\nacquireHeavySlot("script-battery");\n';
  writeFileSync(path.join(root, "scripts", "format-check.mjs"), guarded);
  writeFileSync(path.join(root, "scripts", "identity-creation-position-guard.mjs"), guarded);
  writeFileSync(path.join(root, "scripts", "managed-postgres-authority-guard.mjs"), guarded);
  writeFileSync(path.join(root, "scripts", "run-workspaces.mjs"), guarded);
  assert.deepEqual(checkHeavySlotCoverage(root).violations, []);
});

test("derives only the proof entrypoint delta and rejects omission of its actual admission", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-proof-fixture-"));
  temporaryRoots.push(root);
  const proofPath = "scripts/check-structure/brand-foil-proof.mjs";
  const source = readFileSync(proofPath, "utf8");
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({ scripts: { "check:structure": manifest.scripts["check:structure"] } }),
    "scripts/check-structure.mjs": "export {};\n",
    [proofPath]: source,
    "scripts/lib/heavy-slot.mjs": "export function acquireHeavySlot() {}\n",
  });
  assert.deepEqual(checkHeavySlotCoverage(root), { entrypoints: [proofPath], unresolved: [], violations: [] });
  const admission = '  acquireHeavySlot("repository-gate");\n';
  assert.equal(source.split(admission).length, 2);
  writeFileSync(path.join(root, proofPath), source.replace(admission, ""));
  assert.deepEqual(checkHeavySlotCoverage(root).violations, [
    `${proofPath} does not activate scripts/lib/heavy-slot.mjs`,
  ]);
  writeFileSync(path.join(root, proofPath), source);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { "check:structure": "node ./scripts/check-structure.mjs" } }),
  );
  assert.deepEqual(checkHeavySlotCoverage(root), { entrypoints: [], unresolved: [], violations: [] });
});

test("admits only production launchers of their own generated bundle without a tracked hook", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-service-bundle-fixture-"));
  temporaryRoots.push(root);
  const bundler = "scripts/bundle-node-service.mjs";
  const bundlerSource = 'import { acquireHeavySlot } from "./lib/heavy-slot.mjs";\nacquireHeavySlot("build");\n';
  const manifest = (scripts) => JSON.stringify({ scripts });
  initializeTrackedFixture(root, {
    "deployables/service/package.json": manifest({
      build: `node ../../${bundler} service`,
      "start:production": "node --enable-source-maps dist/main.js",
      "bootstrap:production": "node --enable-source-maps dist/bootstrap.js",
    }),
    [bundler]: bundlerSource,
    "scripts/lib/heavy-slot.mjs": "export function acquireHeavySlot() {}\n",
  });
  assert.deepEqual(checkHeavySlotCoverage(root), { entrypoints: [bundler], unresolved: [], violations: [] });

  writeFileSync(
    path.join(root, "deployables/service/package.json"),
    manifest({
      build: `node ../../${bundler} service`,
      start: "node dist/main.js",
      "start:production": "node --enable-source-maps dist/other.js",
      "bootstrap:production": "node --enable-source-maps dist/start.js",
      "bootstrap:prod": "node --enable-source-maps dist/bootstrap.js",
    }),
  );
  assert.deepEqual(checkHeavySlotCoverage(root).unresolved, [
    "deployables/service: node --enable-source-maps dist/bootstrap.js",
    "deployables/service: node --enable-source-maps dist/other.js",
    "deployables/service: node --enable-source-maps dist/start.js",
    "deployables/service: node dist/main.js",
  ]);

  // Without the service bundler building this very package, nothing shows where the dist files come from.
  for (const build of [
    undefined,
    "node ./own-build.mjs",
    `node ../../${bundler}`,
    `node ../../${bundler} another-service`,
    `node ../../${bundler} service && node ./own-build.mjs`,
  ]) {
    writeFileSync(
      path.join(root, "deployables/service/package.json"),
      manifest({ build, "bootstrap:production": "node --enable-source-maps dist/bootstrap.js" }),
    );
    assert.ok(
      checkHeavySlotCoverage(root).unresolved.includes(
        "deployables/service: node --enable-source-maps dist/bootstrap.js",
      ),
    );
  }

  writeFileSync(
    path.join(root, "deployables/service/package.json"),
    manifest({ build: `node ../../${bundler} service` }),
  );
  writeFileSync(path.join(root, bundler), "export {};\n");
  assert.deepEqual(checkHeavySlotCoverage(root).violations, [
    `${bundler} does not activate scripts/lib/heavy-slot.mjs`,
  ]);
});

test("names the lockfile-bound regenerator when its script-battery admission is removed", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-regenerator-fixture-"));
  temporaryRoots.push(root);
  const regeneratorPath = "scripts/check-structure/regenerate-lockfile-bound-artifacts.mjs";
  const guardedRegenerator = [
    'import { acquireHeavySlot } from "../lib/heavy-slot.mjs";',
    'acquireHeavySlot("script-battery");',
    "",
  ].join("\n");
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({
      private: true,
      scripts: {
        "regenerate:lockfile-bound-artifacts": `node ./${regeneratorPath}`,
      },
    }),
    [regeneratorPath]: guardedRegenerator,
    "scripts/lib/heavy-slot.mjs": "export function acquireHeavySlot() {}\n",
  });

  assert.deepEqual(checkHeavySlotCoverage(root), {
    entrypoints: [regeneratorPath],
    unresolved: [],
    violations: [],
  });

  const admissionRemoved = guardedRegenerator.replace('acquireHeavySlot("script-battery");\n', "");
  assert.notEqual(admissionRemoved, guardedRegenerator);
  writeFileSync(path.join(root, regeneratorPath), admissionRemoved);
  const mutant = checkHeavySlotCoverage(root);
  assert.deepEqual(mutant.entrypoints, [regeneratorPath]);
  assert.deepEqual(mutant.unresolved, []);
  assert.match(
    mutant.violations.join("\n"),
    /scripts\/check-structure\/regenerate-lockfile-bound-artifacts\.mjs does not activate/,
  );
});

test("fails closed for an unreviewed tracked Node package-script entry point", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-unreviewed-node-fixture-"));
  temporaryRoots.push(root);
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({
      private: true,
      scripts: {
        "test:soak": "node ./scripts/mega-soak-runner.mjs",
      },
    }),
    "scripts/mega-soak-runner.mjs": 'console.log("unguarded");\n',
  });

  const result = checkHeavySlotCoverage(root);
  assert.deepEqual(result.entrypoints, ["scripts/mega-soak-runner.mjs"]);
  assert.deepEqual(result.unresolved, []);
  assert.match(result.violations.join("\n"), /mega-soak-runner\.mjs does not activate/);
});

test("keeps an explicitly reviewed cheap Node package-script entry point out of the heavy inventory", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-cheap-node-fixture-"));
  temporaryRoots.push(root);
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({
      private: true,
      scripts: {
        "check:docs-index": "node ./scripts/check-docs-index.mjs",
      },
    }),
    "scripts/check-docs-index.mjs": 'console.log("cheap");\n',
  });

  assert.deepEqual(checkHeavySlotCoverage(root), {
    entrypoints: [],
    unresolved: [],
    violations: [],
  });
});

test("structurally rejects a dev-system guard whose browser target condition can never acquire", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-dev-system-structure-fixture-"));
  temporaryRoots.push(root);
  const canonicalHelper = [
    "export function isBrowserE2eTarget(targetName) {",
    '  return targetName === "browser-e2e" || targetName === "browser-e2e-production";',
    "}",
    "export function acquireDevSystemHeavySlot(mode, targetName, acquireSlot) {",
    '  if (mode !== "dev" || !isBrowserE2eTarget(targetName)) return false;',
    '  return acquireSlot("script-battery");',
    "}",
    "",
  ].join("\n");
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({
      private: true,
      scripts: {
        "dev:browser-e2e": "node ./scripts/dev-system.mjs dev browser-e2e",
      },
    }),
    "scripts/dev-system.mjs": [
      'import { acquireDevSystemHeavySlot } from "./dev-system-config.mjs";',
      'import { acquireHeavySlot } from "./lib/heavy-slot.mjs";',
      'const mode = process.argv[2] ?? "dev";',
      'const target = process.argv[3] ?? "all";',
      "acquireDevSystemHeavySlot(mode, target, acquireHeavySlot);",
      "",
    ].join("\n"),
    "scripts/dev-system-config.mjs": canonicalHelper,
    "scripts/lib/heavy-slot.mjs": "export function acquireHeavySlot() {}\n",
  });

  assert.deepEqual(checkHeavySlotCoverage(root).violations, []);

  writeFileSync(
    path.join(root, "scripts", "dev-system-config.mjs"),
    canonicalHelper.replace("!isBrowserE2eTarget(targetName)", 'targetName !== "never-a-browser-target"'),
  );
  assert.match(checkHeavySlotCoverage(root).violations.join("\n"), /dev-system\.mjs does not activate/);
});

test("derives explicit-file DB lifecycle configs instead of treating them as cheap focused runs", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-db-coverage-fixture-"));
  temporaryRoots.push(root);
  initializeTrackedFixture(root, {
    "package.json": JSON.stringify({
      private: true,
      scripts: {
        "test:db:1": "vitest run --config ./vitest.config.mjs focused.test.ts",
      },
    }),
    "focused.test.ts": "",
    "vitest.config.mjs": "export default { test: {} };\n",
    "scripts/lib/heavy-slot.mjs": "export const heavySlotVitestGlobalSetupPath = import.meta.filename;\n",
  });

  assert.match(checkHeavySlotCoverage(root).violations.join("\n"), /vitest\.config\.mjs does not activate/);
  writeFileSync(
    path.join(root, "vitest.config.mjs"),
    'import { heavySlotVitestGlobalSetupPath } from "./scripts/lib/heavy-slot.mjs";\n' +
      "export default { test: { globalSetup: [heavySlotVitestGlobalSetupPath] } };\n",
  );
  assert.deepEqual(checkHeavySlotCoverage(root).violations, []);
});

test("no-ops when no ancestor controller client exists", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-no-container-"));
  temporaryRoots.push(root);
  assert.equal(acquireHeavySlot("script-battery", { startDirectory: root }), false);
});

test("direct guard invocation delegates to the controller client discovered from the artifact tree", () => {
  const { checkout, marker } = createControllerFixture();
  assert.equal(acquireHeavySlot("build", { startDirectory: checkout }), true);
  assert.equal(readFileSync(marker, "utf8"), "build\n");
});

test("skips Vitest admission only for positive in-process evidence of explicit test files", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-vitest-focus-"));
  temporaryRoots.push(root);
  const focusedFile = path.join(root, "focused.test.mjs");
  writeFileSync(focusedFile, "");

  assert.equal(
    isFocusedVitestFileRun({ vitest: { filenamePattern: [focusedFile] }, config: { root, watch: false } }),
    true,
  );
  assert.equal(isFocusedVitestFileRun({ vitest: { filenamePattern: [] }, config: { root, watch: false } }), false);
  assert.equal(
    isFocusedVitestFileRun({ vitest: { filenamePattern: ["focused"] }, config: { root, watch: false } }),
    false,
  );
  assert.equal(
    isFocusedVitestFileRun({ vitest: { filenamePattern: [focusedFile] }, config: { root, watch: true } }),
    false,
  );
  assert.equal(isFocusedVitestFileRun({ vitest: {}, config: { root, watch: false } }), false);
});

test("DB lifecycle and custom-runner database environments acquire even with explicit test files", () => {
  const { checkout, marker } = createControllerFixture();
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-db-focus-"));
  temporaryRoots.push(root);
  const focusedFile = path.join(root, "focused.test.mjs");
  writeFileSync(focusedFile, "");
  const project = { vitest: { filenamePattern: [focusedFile] }, config: { root, watch: false } };

  assert.equal(acquireVitestHeavySlot(project, "vitest-full", { startDirectory: checkout, env: {} }), false);
  assert.equal(existsSync(marker), false);

  assert.equal(isDatabaseVitestRun({ npm_lifecycle_event: "test:db:1" }), true);
  assert.equal(
    acquireVitestHeavySlot(project, "vitest-full", {
      startDirectory: checkout,
      env: { npm_lifecycle_event: "test:db:1" },
    }),
    true,
  );
  assert.equal(isDatabaseVitestRun({ TEST_DATABASE_URL: "postgres://fixture" }), true);
  assert.equal(
    acquireVitestHeavySlot(project, "vitest-full", {
      startDirectory: checkout,
      env: { TEST_DATABASE_URL: "postgres://fixture" },
    }),
    true,
  );
  assert.equal(readFileSync(marker, "utf8"), "vitest-full\nvitest-full\n");
});

test("custom Vitest runners with directory filters acquire instead of masquerading as focused files", () => {
  const { checkout, marker } = createControllerFixture();
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-directory-focus-"));
  temporaryRoots.push(root);
  const project = { vitest: { filenamePattern: [root] }, config: { root, watch: false } };

  assert.equal(isFocusedVitestFileRun(project), false);
  assert.equal(acquireVitestHeavySlot(project, "vitest-full", { startDirectory: checkout, env: {} }), true);
  assert.equal(readFileSync(marker, "utf8"), "vitest-full\n");
});

test("focused script tests stay concurrent while the scripts battery stays exclusive", () => {
  const { checkout, marker, root } = createScriptProjectFixture();
  const ordinary = path.join(root, "scripts", "ordinary.test.mjs");
  writeFileSync(ordinary, "export {};");

  setupScriptBatteryHeavySlot(scriptProject(root, ["scripts/ordinary.test.mjs"]), { startDirectory: checkout });
  assert.equal(existsSync(marker), false);
});

test("the scripts battery global setup acquires script-battery for a run with no filters", () => {
  const { checkout, marker, root } = createScriptProjectFixture();
  setupScriptBatteryHeavySlot(scriptProject(root, undefined), { startDirectory: checkout });
  assert.equal(readFileSync(marker, "utf8"), "script-battery\n");
});

test.each([
  ["directory filter", ["scripts"], {}],
  ["glob filter", ["scripts/**/*.test.mjs"], {}],
  ["missing file", ["scripts/missing.test.mjs"], {}],
  ["non-test file", ["scripts/ordinary.mjs"], {}],
  ["watch mode", ["scripts/ordinary.test.mjs"], { watch: true }],
  ["database lifecycle", ["scripts/ordinary.test.mjs"], { env: { npm_lifecycle_event: "test:db" } }],
  ["database URL", ["scripts/ordinary.test.mjs"], { env: { TEST_DATABASE_URL: "postgres://fixture" } }],
])("scripts battery global setup acquires script-battery for a %s", (_name, filters, options) => {
  const { checkout, marker, root } = createScriptProjectFixture();
  writeFileSync(path.join(root, "scripts", "ordinary.test.mjs"), "export {};");
  writeFileSync(path.join(root, "scripts", "ordinary.mjs"), "export {};");
  setupScriptBatteryHeavySlot(scriptProject(root, filters, options.watch ?? false), {
    startDirectory: checkout,
    env: options.env,
  });
  assert.equal(readFileSync(marker, "utf8"), "script-battery\n");
});

test.each([
  ["repo-relative", (relative) => relative],
  ["absolute", (relative, root) => path.join(root, relative)],
  ["forward-slash absolute", (relative, root) => path.join(root, relative).replaceAll("\\", "/")],
  [
    "vitest-normalized",
    (relative, root) => path.join(root, relative).replaceAll("\\", "/"),
    (root) => root.replaceAll("\\", "/"),
  ],
  ["dot-relative", (relative) => `./${relative}`],
  ["line suffix", (relative) => `${relative}:42`],
  ["backslash", (relative) => relative.replaceAll("/", "\\")],
])("a listed inherited-owner test keeps the setup admission with %s spelling", (_name, format, formatRoot) => {
  for (const relative of inheritedOwnerScriptTests) {
    const { checkout, marker, root } = createScriptProjectFixture();
    const projectRoot = formatRoot ? formatRoot(root) : root;
    setupScriptBatteryHeavySlot(scriptProject(projectRoot, [format(relative, root)]), { startDirectory: checkout });
    assert.equal(readFileSync(marker, "utf8"), "script-battery\n");
  }
});

test("a listed inherited-owner test keeps setup admission alongside unlisted files", () => {
  const { checkout, marker, root } = createScriptProjectFixture();
  const ordinary = path.join(root, "scripts", "ordinary.test.mjs");
  writeFileSync(ordinary, "export {};");
  setupScriptBatteryHeavySlot(scriptProject(root, ["scripts/ordinary.test.mjs", "scripts/verify-ci-local.test.mjs"]), {
    startDirectory: checkout,
  });
  assert.equal(readFileSync(marker, "utf8"), "script-battery\n");
});

// These tests start a guarded script only to see it refuse its arguments, before it asks for the slot.
const refusedBeforeAdmission = new Set(["scripts/check-structure/brand-foil-sites.test.mjs"]);

/** Script tests that take the heavy slot themselves or start a script that takes it. */
function findHeavySlotStarters(root = repositoryRoot) {
  const scripts = execFileSync("git", ["-C", root, "ls-files", "-z", "--", "scripts"], {
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.startsWith("scripts/lib/heavy-slot"));
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const guarded = new Set(
    scripts
      .filter((file) => !file.endsWith(".test.mjs") && read(file).includes("acquireHeavySlot("))
      .map((file) => path.posix.basename(file)),
  );
  return scripts
    .filter((file) => file.endsWith(".test.mjs"))
    .flatMap((file) => {
      const starts = findGuardedStart(file, read(file), guarded);
      return starts ? [{ file, starts }] : [];
    });
}

function findGuardedStart(file, content, guarded) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const values = new Map();
  const calls = [];
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      values.set(node.name.text, node.initializer);
    }
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, collect);
  };
  collect(source);

  const guardedPathIn = (node, seen = new Set()) => {
    if (ts.isStringLiteralLike(node)) {
      const name = path.posix.basename(node.text);
      return guarded.has(name) ? name : undefined;
    }
    if (ts.isIdentifier(node) && values.has(node.text) && !seen.has(node.text)) {
      return guardedPathIn(values.get(node.text), seen.add(node.text));
    }
    return ts.forEachChild(node, (child) => guardedPathIn(child, seen));
  };
  for (const call of calls) {
    const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
    if (!ts.isIdentifier(callee)) continue;
    if (callee.text === "acquireHeavySlot" && call.arguments.length === 1) return "acquireHeavySlot";
    if (!/^(?:exec|fork|run|spawn)/i.test(callee.text)) continue;
    for (const argument of call.arguments) {
      const started = ts.isObjectLiteralExpression(argument) ? undefined : guardedPathIn(argument);
      if (started) return started;
    }
  }
  return undefined;
}

test("every script test that starts a guarded script holds the heavy slot first", () => {
  const starters = findHeavySlotStarters();
  assert.ok(starters.some(({ file }) => inheritedOwnerScriptTests.includes(file)));
  assert.deepEqual(
    starters
      .filter(({ file }) => !inheritedOwnerScriptTests.includes(file) && !refusedBeforeAdmission.has(file))
      .map(({ file, starts }) => `${file} starts ${starts}; add it to inheritedOwnerScriptTests`),
    [],
  );
});

test("finds a test that starts a guarded script and ignores one that only names it", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "heavy-slot-inherited-owner-fixture-"));
  temporaryRoots.push(root);
  const guardedPath = 'path.join(root, "scripts/guarded.mjs")';
  initializeTrackedFixture(root, {
    "scripts/guarded.mjs":
      'import { acquireHeavySlot } from "./lib/heavy-slot.mjs";\nacquireHeavySlot("script-battery");\n',
    "scripts/lib/heavy-slot.mjs": "export function acquireHeavySlot() {}\n",
    "scripts/direct.test.mjs": `spawnSync(process.execPath, [${guardedPath}, "--check"]);\n`,
    "scripts/named.test.mjs": `const cli = ${guardedPath};\nconst args = ["--flag", cli];\nawait execFileAsync(node, args);\n`,
    "scripts/helper.test.mjs": 'const cli = "scripts/guarded.mjs";\nawait runCli(cli, root);\n',
    "scripts/own.test.mjs": 'acquireHeavySlot("script-battery");\n',
    "scripts/mention.test.mjs":
      'import { helper } from "./guarded.mjs";\nspawnSync("git", ["init"]);\nexpect(helper("scripts/guarded.mjs")).toBe(true);\n',
  });
  assert.deepEqual(findHeavySlotStarters(root), [
    { file: "scripts/direct.test.mjs", starts: "guarded.mjs" },
    { file: "scripts/helper.test.mjs", starts: "guarded.mjs" },
    { file: "scripts/named.test.mjs", starts: "guarded.mjs" },
    { file: "scripts/own.test.mjs", starts: "acquireHeavySlot" },
  ]);
});

test("the canonical Vitest guard runs before consumer global setup", () => {
  const consumerSetup = path.join(os.tmpdir(), "consumer-global-setup.mjs");
  const config = defineWorkspaceTestConfig({ test: { globalSetup: consumerSetup } });
  assert.deepEqual(config.test.globalSetup, [heavySlotVitestGlobalSetupPath, consumerSetup]);
});
