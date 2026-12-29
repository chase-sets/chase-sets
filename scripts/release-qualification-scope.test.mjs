import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { loadModuleResolutionContext } from "./check-structure/module-resolution.mjs";
import { classifySqlExecutionSurface } from "./check-structure/sql-execution-surface.mjs";
import { enumerateTrackedRoots } from "./check-structure/tracked-program.mjs";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import { buildReviewedSurfaceInventory } from "./release-qualification-scope-inventory.mjs";
import { evaluateReleaseQualificationApplicability } from "./release-qualification-scope-applicability.mjs";
import {
  RELEASE_QUALIFICATION_APPLICABILITY_KINDS,
  RELEASE_QUALIFICATION_APPLICABILITY_BINDINGS,
  RELEASE_QUALIFICATION_SCOPE_POLICY_VERSION,
  RELEASE_QUALIFICATION_SCOPE_SCHEMA_VERSION,
  classifyReleaseQualificationScope,
  collectReleaseWorkflowScriptReferences,
  listChangedFilesWithStatus,
  releaseQualificationScopeRegistry,
  renderAdvisorySummary,
  validateReleaseQualificationScopeRegistry,
} from "./release-qualification-scope.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(repoRoot, "scripts", "fixtures", "release-qualification-scope");
const classifierPath = path.join(repoRoot, "scripts", "release-qualification-scope.mjs");
const hash = (value) => createHash("sha256").update(value).digest("hex");
it("registers the production lock monitor as advisory, not release selection or deployment", () => {
  expect(releaseQualificationScopeRegistry.workflows["platform-production-lock-monitor.yml"]).toBe("ci");
});
it("applies persistent release qualification to changes in reusable preview teardown", () => {
  const filePath = ".github/workflows/platform-preview-cleanup-worker.yml";
  const record = runFixture({
    files: [{ path: filePath, status: "M", content: readFileSync(path.join(repoRoot, filePath), "utf8") }],
  });
  expect(record.class).toBe("persistent_required");
  expect(record.reasonCodes).toContain("deployment_release_workflow");
  expect(record.failClosed).toBeNull();
});
it("keeps the relocated Channels sale-recorder owner under persistent release qualification", () => {
  // The deleted channels-reconciliation-runners.ts was found by the discovery sweep's
  // path tokens; its replacement is only covered by the explicit registry rule.
  const filePath = "bounded-contexts/channels/support/runtime-support/worker-jobs.ts";
  const record = runFixture({
    files: [{ path: filePath, status: "M", content: readFileSync(path.join(repoRoot, filePath), "utf8") }],
  });
  expect(record.class).toBe("persistent_required");
  expect(record.reasonCodes).toContain("seed_bootstrap_import_reconciliation");
});
const emit = (label, value) => process.stdout.write(`${label} ${JSON.stringify(value)}\n`);

const DUMMY_BASE = Object.freeze({
  sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  treeSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
});
const DUMMY_CANDIDATE = Object.freeze({
  sha: "cccccccccccccccccccccccccccccccccccccccc",
  treeSha: "dddddddddddddddddddddddddddddddddddddddd",
});

function loadFixtures() {
  return readdirSync(fixturesDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ fileName: name, ...JSON.parse(readFileSync(path.join(fixturesDir, name), "utf8")) }));
}

function runFixture(fixture, overrides = {}) {
  const fileMap = new Map(fixture.files.map((file) => [file.path, file]));
  const extraFiles = fixture.extraFiles ?? {};
  return classifyReleaseQualificationScope({
    base: fixture.omitBase ? null : DUMMY_BASE,
    candidate: DUMMY_CANDIDATE,
    changedFiles: fixture.files.map(({ path: filePath, status, previousPath }) => ({
      path: filePath,
      status,
      previousPath,
    })),
    readFileAt: (ref, filePath) => {
      const entry = fileMap.get(filePath);
      if (entry) {
        return ref === "base" ? (entry.baseContent ?? entry.content ?? null) : (entry.content ?? null);
      }
      return extraFiles[filePath] ?? null;
    },
    // When a fixture omits the field, the classifier collects references
    // itself from the fixture's readable files (extraFiles workflows and
    // package.json), exercising the real pnpm-run alias resolution.
    releaseWorkflowScriptReferences: fixture.releaseWorkflowScriptReferences
      ? new Set(fixture.releaseWorkflowScriptReferences)
      : undefined,
    requestedPolicyVersion: fixture.requestedPolicyVersion ?? null,
    now: () => 1753100000000,
    ...overrides,
  });
}

describe("release-qualification-scope fixture matrix", () => {
  const fixtures = loadFixtures();
  const totalFixtureFiles = readdirSync(fixturesDir).length;
  let scanned = 0;

  for (const fixture of fixtures) {
    it(`classifies ${fixture.name} as ${fixture.expectedClass}`, () => {
      const record = runFixture(fixture);
      scanned += 1;
      expect(record.schemaVersion).toBe(RELEASE_QUALIFICATION_SCOPE_SCHEMA_VERSION);
      expect(record.policyVersion).toBe(RELEASE_QUALIFICATION_SCOPE_POLICY_VERSION);
      expect(record.class).toBe(fixture.expectedClass);
      expect(record.reasonCodes).toEqual([...fixture.expectedReasonCodes].sort());
      if (fixture.expectedFailClosedTrigger) {
        expect(record.failClosed?.trigger).toBe(fixture.expectedFailClosedTrigger);
      } else {
        expect(record.failClosed).toBeNull();
        expect(record.changedFileCount).toBe(fixture.files.length);
        expect(record.evaluatedFileCount).toBe(fixture.files.length);
        expect(record.files).toHaveLength(fixture.files.length);
      }
    });
  }

  it("scans the complete fixture matrix (scanned/total) through real directory discovery", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(30);
    expect(fixtures.length).toBe(totalFixtureFiles);
    expect(scanned).toBe(fixtures.length);
    // eslint-disable-next-line no-console
    console.log(`release-qualification-scope fixture matrix: scanned ${scanned}/${totalFixtureFiles} fixtures`);
  });

  it("proves renamed-copy catches and path-lookalike neutrality through discovered fixtures", () => {
    const renamedCopies = fixtures.filter((fixture) => fixture.proves?.includes("renamed_copy"));
    const lookalikes = fixtures.filter((fixture) => fixture.proves?.includes("path_lookalike"));
    expect(renamedCopies.length).toBeGreaterThanOrEqual(4);
    expect(lookalikes.length).toBeGreaterThanOrEqual(2);
    for (const fixture of renamedCopies) {
      expect(fixture.expectedClass).toBe("persistent_required");
    }
    for (const fixture of lookalikes) {
      expect(fixture.expectedClass).not.toBe("persistent_required");
    }
  });

  it("keeps long-lived compatibility fixtures distinct from a fresh empty database run", () => {
    const fresh = fixtures.find((fixture) => fixture.proves?.includes("fresh_database_create"));
    const longLived = fixtures.find((fixture) => fixture.proves?.includes("long_lived_upgrade"));
    expect(fresh).toBeDefined();
    expect(longLived).toBeDefined();
    const freshContent = fresh.files.map((file) => file.content ?? "").join("\n");
    const longLivedContent = longLived.files.map((file) => file.content ?? "").join("\n");
    expect(freshContent).toMatch(/CREATE TABLE IF NOT EXISTS/);
    expect(freshContent).not.toMatch(/ALTER TABLE/);
    expect(longLivedContent).toMatch(/ALTER TABLE/);
    expect(runFixture(fresh).class).toBe("persistent_required");
    expect(runFixture(longLived).class).toBe("persistent_required");
  });

  it("remains byte-stable across a second reconciliation run", () => {
    for (const fixture of fixtures.filter((entry) => entry.proves?.includes("second_run_stability"))) {
      const first = runFixture(fixture);
      const second = runFixture(fixture);
      expect(JSON.stringify(second, null, 2)).toBe(JSON.stringify(first, null, 2));
    }
  });
});

describe("fail-closed negative controls", () => {
  const docsOnlyDiff = {
    name: "inline",
    files: [{ path: "docs/runbooks/release-notes.md", status: "modified" }],
  };

  it("fails closed when the registry metadata is malformed", () => {
    const record = runFixture(docsOnlyDiff, {
      registry: { ...releaseQualificationScopeRegistry, deployables: { "platform-api": "mystery-role" } },
    });
    expect(record.class).toBe("persistent_required");
    expect(record.failClosed?.trigger).toBe("unreadable_metadata");
  });

  it("reports every malformed registry entry at the boundary", () => {
    const errors = validateReleaseQualificationScopeRegistry({
      ...releaseQualificationScopeRegistry,
      policyVersion: "release-qualification-scope/v9",
      workflows: { "platform-production.yml": "not-a-category" },
      migrationSurfacePatterns: ["not-a-regexp"],
    });
    expect(errors.some((error) => error.includes("policyVersion"))).toBe(true);
    expect(errors.some((error) => error.includes("workflows.platform-production.yml"))).toBe(true);
    expect(errors.some((error) => error.includes("migrationSurfacePatterns"))).toBe(true);
  });

  it("fails closed when the changed-file listing is unavailable", () => {
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: undefined,
      readFileAt: () => null,
    });
    expect(record.class).toBe("persistent_required");
    expect(record.failClosed?.trigger).toBe("unreadable_metadata");
  });

  it("fails closed per file when the reader throws", () => {
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: "bounded-contexts/auth/features/sign-in/api/route.ts", status: "modified" }],
      readFileAt: () => {
        throw new Error("read denied");
      },
      releaseWorkflowScriptReferences: new Set(),
    });
    expect(record.class).toBe("persistent_required");
    expect(record.reasonCodes).toEqual(["unreadable_file"]);
  });

  it("fails closed when the classifier itself throws", () => {
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: "bounded-contexts/auth/features/sign-in/api/route.ts", status: "modified" }],
      readFileAt: () => "export const ok = true;\n",
      releaseWorkflowScriptReferences: new Set(),
      // classifyChanges requires iterable workspace metadata; a corrupt value
      // must surface as classifier_error → persistent_required, never a crash.
      workspaces: 42,
    });
    expect(record.class).toBe("persistent_required");
    expect(record.failClosed?.trigger).toBe("classifier_error");
  });

  it("fails closed on unknown change statuses", () => {
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: "docs/runbooks/release-notes.md", status: "unknown:X" }],
      readFileAt: () => null,
      releaseWorkflowScriptReferences: new Set(),
    });
    expect(record.class).toBe("persistent_required");
    expect(record.reasonCodes).toEqual(["unknown_change_status"]);
  });
});

it("keeps the classifier and its test outside the production roots", () => {
  const production = new Set(enumerateTrackedRoots(repoRoot));
  expect(production.has("scripts/release-qualification-scope.mjs")).toBe(false);
  expect(production.has("scripts/release-qualification-scope.test.mjs")).toBe(false);
});

function pureApplicability() {
  return {
    kind: "pure-module/v1",
    modules: [{ path: "src/a.ts", specifiers: [{ specifier: "./b", binding: "value" }] }],
  };
}

function freezeApplicability(value, except) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeApplicability(child, except);
    if (value !== except) Object.freeze(value);
  }
  return value;
}

function registryWithApplicability(applicability) {
  return {
    ...releaseQualificationScopeRegistry,
    reviewedNonPersistentSurfaces: Object.freeze([
      Object.freeze({ ...releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces[0], applicability }),
      ...releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces.slice(1),
    ]),
  };
}

const applicabilityLabel = "reviewedNonPersistentSurfaces[0].applicability";
const moduleLabel = `${applicabilityLabel}.modules[0]`;
const specifierLabel = `${moduleLabel}.specifiers[0]`;
const freezeRows = [
  ["applicability", (value) => value, applicabilityLabel],
  ["modules array", (value) => value.modules, `${applicabilityLabel}.modules`],
  ["module record", (value) => value.modules[0], moduleLabel],
  ["specifiers array", (value) => value.modules[0].specifiers, `${moduleLabel}.specifiers`],
  ["specifier record", (value) => value.modules[0].specifiers[0], specifierLabel],
];

describe("reviewed-ruling applicability schema", () => {
  it("AC1 keeps every reviewed ruling frozen, explained and below the persistent class", () => {
    const rulings = releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces;
    expect(validateReleaseQualificationScopeRegistry(releaseQualificationScopeRegistry)).toEqual([]);
    expect(Object.isFrozen(rulings)).toBe(true);
    for (const entry of rulings) {
      const label = entry.pattern.source;
      expect(Reflect.ownKeys(entry).sort(), label).toEqual(["applicability", "expectedClass", "pattern", "rationale"]);
      expect(Object.isFrozen(entry), label).toBe(true);
      expect(Object.isFrozen(entry.applicability), label).toBe(true);
      expect(RELEASE_QUALIFICATION_APPLICABILITY_KINDS, label).toContain(entry.applicability.kind);
      expect(entry.rationale.trim(), label).not.toBe("");
      expect(entry.expectedClass, label).not.toBe("persistent_required");
    }
  });

  it("AC2 pins the exact ordered frozen kind enum", () => {
    expect(RELEASE_QUALIFICATION_APPLICABILITY_KINDS).toEqual(["path-scope/v0", "pure-module/v1"]);
    expect(Object.isFrozen(RELEASE_QUALIFICATION_APPLICABILITY_KINDS)).toBe(true);
  });

  it("AC2 pins the exact ordered frozen binding vocabulary", () => {
    expect(RELEASE_QUALIFICATION_APPLICABILITY_BINDINGS).toEqual(["type-only", "value"]);
    expect(Object.isFrozen(RELEASE_QUALIFICATION_APPLICABILITY_BINDINGS)).toBe(true);
  });

  const withModule = (module) => ({ kind: "pure-module/v1", modules: [module] });
  const withSpecifier = (specifier) => withModule({ path: "src/a.ts", specifiers: [specifier] });
  const moduleKeysError = `${moduleLabel} must have exactly keys: path, specifiers.`;
  const specifierKeysError = `${specifierLabel} must have exactly keys: specifier, binding.`;
  const pathError = `${moduleLabel}.path must be a non-empty repository-relative path without backslashes, leading ./ or .. segments.`;
  const frozenModule = freezeApplicability(pureApplicability()).modules[0];
  const frozenSpecifier = frozenModule.specifiers[0];
  it.each([
    ["missing applicability", undefined, `${applicabilityLabel} must be an object.`],
    ["non-object applicability", "path-scope/v0", `${applicabilityLabel} must be an object.`],
    ["null applicability", null, `${applicabilityLabel} must be an object.`],
    ["array applicability", [], `${applicabilityLabel} must be an object.`],
    ["unknown kind", { kind: "unknown" }, `${applicabilityLabel}.kind must be one of: path-scope/v0, pure-module/v1.`],
    [
      "path-scope modules",
      { kind: "path-scope/v0", modules: [] },
      `${applicabilityLabel} must have exactly keys: kind.`,
    ],
    [
      "path-scope extra key",
      { kind: "path-scope/v0", extra: true },
      `${applicabilityLabel} must have exactly keys: kind.`,
    ],
    ["missing modules", { kind: "pure-module/v1" }, `${applicabilityLabel} must have exactly keys: kind, modules.`],
    [
      "pure-module extra key",
      { ...pureApplicability(), extra: true },
      `${applicabilityLabel} must have exactly keys: kind, modules.`,
    ],
    [
      "empty modules",
      { kind: "pure-module/v1", modules: [] },
      `${applicabilityLabel}.modules must be a non-empty array.`,
    ],
    [
      "non-array modules",
      { kind: "pure-module/v1", modules: {} },
      `${applicabilityLabel}.modules must be a non-empty array.`,
    ],
    [
      "modules array extra named key",
      { kind: "pure-module/v1", modules: Object.assign([frozenModule], { extra: true }) },
      `${applicabilityLabel}.modules must contain only indexed data elements.`,
    ],
    [
      "specifiers array extra named key",
      withModule({ path: "src/a.ts", specifiers: Object.assign([frozenSpecifier], { extra: true }) }),
      `${moduleLabel}.specifiers must contain only indexed data elements.`,
    ],
    [
      "modules array accessor element",
      { kind: "pure-module/v1", modules: Object.defineProperty([], "0", { get: () => frozenModule }) },
      `${applicabilityLabel}.modules must contain only indexed data elements.`,
    ],
    [
      "specifiers array accessor element",
      withModule({ path: "src/a.ts", specifiers: Object.defineProperty([], "0", { get: () => frozenSpecifier }) }),
      `${moduleLabel}.specifiers must contain only indexed data elements.`,
    ],
    ["missing path", withModule({ specifiers: [] }), moduleKeysError],
    ["missing specifiers", withModule({ path: "src/a.ts" }), moduleKeysError],
    ["module extra key", withModule({ path: "src/a.ts", specifiers: [], extra: true }), moduleKeysError],
    ...["", "/src/a.ts", "C:/src/a.ts", "C:src/a.ts", "src/../a.ts", "src\\a.ts", "./src/a.ts"].map((value) => [
      `invalid path ${JSON.stringify(value)}`,
      withModule({ path: value, specifiers: [] }),
      pathError,
    ]),
    [
      "non-array specifiers",
      withModule({ path: "src/a.ts", specifiers: {} }),
      `${moduleLabel}.specifiers must be an array.`,
    ],
    ["missing specifier", withSpecifier({ binding: "value" }), specifierKeysError],
    ["missing binding", withSpecifier({ specifier: "./b" }), specifierKeysError],
    ["specifier extra key", withSpecifier({ specifier: "./b", binding: "value", extra: true }), specifierKeysError],
    [
      "empty specifier",
      withSpecifier({ specifier: "", binding: "value" }),
      `${specifierLabel}.specifier must be a non-empty string.`,
    ],
    [
      "unknown binding",
      withSpecifier({ specifier: "./b", binding: "runtime" }),
      `${specifierLabel}.binding must be one of: type-only, value.`,
    ],
    [
      "symbol extra key",
      { kind: "path-scope/v0", [Symbol("extra")]: true },
      `${applicabilityLabel} must have exactly keys: kind.`,
    ],
  ])("AC3 recursively closes %s", (name, applicability, error) => {
    const registry = registryWithApplicability(freezeApplicability(applicability));
    if (name === "missing applicability") {
      const { applicability: _omitted, ...entry } = registry.reviewedNonPersistentSurfaces[0];
      registry.reviewedNonPersistentSurfaces = [Object.freeze(entry)];
    }
    expect(validateReleaseQualificationScopeRegistry(registry)).toEqual([error]);
    emit("AC3_SCHEMA_REFUSAL", { name, error });
  });

  it("AC3 refuses accessors and non-enumerable unknown own keys", () => {
    for (const get of [
      () => "path-scope/v0",
      () => {
        throw new Error("kind getter must not execute");
      },
    ]) {
      const accessor = Object.defineProperty({}, "kind", { get });
      const registry = registryWithApplicability(Object.freeze(accessor));
      expect(validateReleaseQualificationScopeRegistry(registry)).toEqual([
        `${applicabilityLabel} must contain only data properties.`,
      ]);
      const record = runFixture({ files: [{ path: "docs/test.md", status: "modified" }] }, { registry });
      expect(record.class).toBe("persistent_required");
      expect(record.reasonCodes).toEqual(["unreadable_metadata"]);
      expect(record.failClosed.trigger).toBe("unreadable_metadata");
    }
    const extra = Object.defineProperty({ kind: "path-scope/v0" }, "hidden", { value: true });
    expect(validateReleaseQualificationScopeRegistry(registryWithApplicability(Object.freeze(extra)))).toEqual([
      `${applicabilityLabel} must have exactly keys: kind.`,
    ]);
  });

  it("AC4 refuses duplicate module paths", () => {
    const value = pureApplicability();
    value.modules.push({ path: "src/a.ts", specifiers: [] });
    const errors = validateReleaseQualificationScopeRegistry(registryWithApplicability(freezeApplicability(value)));
    expect(errors).toEqual([`${applicabilityLabel}.modules[1].path must be unique within modules.`]);
    emit("AC4_DUPLICATE_MODULE", errors);
  });

  it("AC4 refuses duplicate specifiers including conflicting bindings", () => {
    const value = pureApplicability();
    value.modules[0].specifiers.push({ specifier: "./b", binding: "type-only" });
    const errors = validateReleaseQualificationScopeRegistry(registryWithApplicability(freezeApplicability(value)));
    expect(errors).toEqual([`${moduleLabel}.specifiers[1].specifier must be unique within its module.`]);
    emit("AC4_DUPLICATE_SPECIFIER", errors);
  });

  it("AC4 accepts valid plural modules and distinct specifiers, including empty leaves", () => {
    const value = pureApplicability();
    value.modules[0].specifiers.push({ specifier: "./types", binding: "type-only" });
    value.modules.push(
      { path: "src/b.ts", specifiers: [{ specifier: "./types", binding: "type-only" }] },
      { path: "src/types.ts", specifiers: [] },
    );
    expect(validateReleaseQualificationScopeRegistry(registryWithApplicability(freezeApplicability(value)))).toEqual(
      [],
    );
  });

  it.each(freezeRows)("AC5 requires a frozen %s with all other levels frozen", (name, select, label) => {
    const value = pureApplicability();
    const errors = validateReleaseQualificationScopeRegistry(
      registryWithApplicability(freezeApplicability(value, select(value))),
    );
    expect(errors).toEqual([`${label} must be frozen.`]);
    emit("AC5_FREEZE_REFUSAL", { name, errors });
  });

  it("AC6 strict and non-strict mutations preserve validated kind and nested binding", () => {
    const value = freezeApplicability(pureApplicability());
    const registry = registryWithApplicability(value);
    const kind = releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces[0].applicability;
    const binding = value.modules[0].specifiers[0];
    const sloppy = Function("target", "key", "value", "target[key] = value;");
    for (const [target, key, replacement, original] of [
      [kind, "kind", "pure-module/v1", "path-scope/v0"],
      [binding, "binding", "type-only", "value"],
    ]) {
      expect(() => {
        target[key] = replacement;
      }).toThrow(TypeError);
      expect(target[key]).toBe(original);
      sloppy(target, key, replacement);
      expect(target[key]).toBe(original);
      expect(validateReleaseQualificationScopeRegistry(registry)).toEqual([]);
      expect(validateReleaseQualificationScopeRegistry(releaseQualificationScopeRegistry)).toEqual([]);
    }
  });

  it.each(["missing applicability", "unknown kind", "unfrozen nested specifier"])(
    "AC7 %s preserves exact fail-closed record and policy",
    (name) => {
      const value = pureApplicability();
      let registry = registryWithApplicability(
        name === "unknown kind"
          ? Object.freeze({ kind: "unknown" })
          : freezeApplicability(value, value.modules[0].specifiers[0]),
      );
      if (name === "missing applicability") {
        const { applicability: _omitted, ...entry } = registry.reviewedNonPersistentSurfaces[0];
        registry = { ...registry, reviewedNonPersistentSurfaces: [Object.freeze(entry)] };
      }
      const record = runFixture({ files: [{ path: "docs/test.md", status: "modified" }] }, { registry });
      expect(record.class).toBe("persistent_required");
      expect(record.reasonCodes).toEqual(["unreadable_metadata"]);
      expect(record.failClosed.trigger).toBe("unreadable_metadata");
      expect(record.policyVersion).toBe("release-qualification-scope/v1");
      expect(RELEASE_QUALIFICATION_SCOPE_POLICY_VERSION).toBe("release-qualification-scope/v1");
      expect(JSON.stringify(record)).not.toContain('"applicability":');
    },
  );
});

describe("applicability one-variable mutants with byte-exact restoration", () => {
  // Exact source anchors keep each mutant one-variable; update them with intentional source reformatting.
  it.each([
    ["third kind", '["path-scope/v0", "pure-module/v1"]', '["path-scope/v0", "pure-module/v1", "pure-module/v2"]'],
    ["third binding", '["type-only", "value"]', '["type-only", "value", "runtime"]'],
    [
      "dropped specifier freeze",
      "if (!Object.isFrozen(value))",
      'if (!label.includes(".specifiers[") && !Object.isFrozen(value))',
    ],
  ])("AC2/AC5 %s: green, discriminating mutant, restored green", async (name, before, after) => {
    const original = readFileSync(classifierPath, "utf8");
    expect(original.split(before)).toHaveLength(2);
    const isolated = original.replace(
      /from "(\.\/[^"]+)"/g,
      (_match, specifier) => `from ${JSON.stringify(import.meta.resolve(specifier))}`,
    );
    const directory = mkdtempSync(path.join(tmpdir(), "ruling-schema-"));
    expect(path.dirname(directory)).toBe(path.resolve(tmpdir()));
    const target = path.join(directory, "scope.mjs");
    let revision = 0;
    const load = async (source) => {
      writeFileSync(target, source);
      return import(`${pathToFileURL(target).href}?revision=${revision++}`);
    };
    const check = (module) => {
      if (name === "third kind")
        expect(module.RELEASE_QUALIFICATION_APPLICABILITY_KINDS).toEqual(["path-scope/v0", "pure-module/v1"]);
      else if (name === "third binding")
        expect(module.RELEASE_QUALIFICATION_APPLICABILITY_BINDINGS).toEqual(["type-only", "value"]);
      else {
        for (const [, select, label] of freezeRows) {
          const value = pureApplicability();
          expect(
            module.validateReleaseQualificationScopeRegistry(
              registryWithApplicability(freezeApplicability(value, select(value))),
            ),
          ).toEqual([`${label} must be frozen.`]);
        }
      }
    };
    try {
      check(await load(isolated));
      const mutant = await load(isolated.replace(before, after));
      expect(() => check(mutant)).toThrow();
      if (name === "dropped specifier freeze") {
        for (const [row, select, label] of freezeRows) {
          const value = pureApplicability();
          const errors = mutant.validateReleaseQualificationScopeRegistry(
            registryWithApplicability(freezeApplicability(value, select(value))),
          );
          expect(errors).toEqual(row === "specifier record" ? [] : [`${label} must be frozen.`]);
          emit("AC5_MUTANT_ROW", { row, errors });
        }
      }
      emit("APPLICABILITY_MUTANT_RED", { name });
    } finally {
      try {
        check(await load(isolated));
        expect(hash(readFileSync(target))).toBe(hash(isolated));
        expect(hash(readFileSync(classifierPath))).toBe(hash(original));
        emit("APPLICABILITY_RESTORED", {
          name,
          isolatedSha256: hash(readFileSync(target)),
          sourceSha256: hash(readFileSync(classifierPath)),
        });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
});

describe("advisory CLI exit polarity", () => {
  it("classification stays exit zero when fail-closed; usage stays exit one", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ruling-cli-"));
    expect(path.dirname(directory)).toBe(path.resolve(tmpdir()));
    const run = (args) =>
      spawnSync(process.execPath, [classifierPath, ...args], {
        cwd: directory,
        encoding: "utf8",
        windowsHide: true,
      });
    try {
      const classified = run(["classify", "--candidate", "a".repeat(40), "--git", path.join(directory, "missing-git")]);
      expect(classified.status, classified.stderr).toBe(0);
      const record = JSON.parse(classified.stdout);
      expect(record.class).toBe("persistent_required");
      expect(record.failClosed).not.toBeNull();
      expect(record.policyVersion).toBe("release-qualification-scope/v1");
      expect(record).not.toHaveProperty("applicability");
      expect(run([]).status).toBe(1);
      expect(run(["classify"]).status).toBe(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("caller inventory (seed/bootstrap/import/reconciliation) — issue #5837 AC 2", () => {
  const trackedFiles = execFileSync("git", ["ls-files"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replaceAll("\\", "/"));

  const excludedPattern =
    /\.(?:md|mdx)$|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|__fixtures__|tests|test-support|fixtures)\//;
  const pathTokenPattern =
    /(?:^|[-_./])(?:seed|seeds|seeding|bootstrap|reconcile|reconciliation|backfill)(?=[-_./]|$)|import-to-promotion|representative-commerce|integration-reset/i;
  const seedImportPattern = /from\s+["'][^"']*(?:runtime-support\/seed|seed-support\/|\/seeding)["']/;

  const sweepRoots = ["bounded-contexts", "contracts", "deployables", "infrastructure", "scripts"];
  const discovered = trackedFiles.filter((filePath) => {
    if (!sweepRoots.some((root) => filePath.startsWith(`${root}/`)) || excludedPattern.test(filePath)) {
      return false;
    }
    if (pathTokenPattern.test(filePath)) {
      return true;
    }
    if (/\.(?:ts|tsx|mjs)$/.test(filePath)) {
      try {
        return seedImportPattern.test(readFileSync(path.join(repoRoot, filePath), "utf8"));
      } catch {
        return false;
      }
    }
    return false;
  });

  const realReadFileAt = (ref, filePath) => {
    try {
      return readFileSync(path.join(repoRoot, filePath), "utf8");
    } catch {
      return null;
    }
  };
  const releaseWorkflowScriptReferences = collectReleaseWorkflowScriptReferences({
    registry: releaseQualificationScopeRegistry,
    readFileAt: realReadFileAt,
  });

  it("classifies the shared authoritative seed-state primitive as persistence-sensitive", () => {
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [
        {
          path: "infrastructure/bounded-context-runtime/seed-aggregate-state.ts",
          status: "modified",
        },
      ],
      readFileAt: realReadFileAt,
      releaseWorkflowScriptReferences,
      now: () => 1753100000000,
    });

    expect(record.class).toBe("persistent_required");
    expect(record.reasonCodes).toContain("seed_bootstrap_import_reconciliation");
  });

  it("classifies every discovered caller persistent_required unless a reviewed ruling covers it", () => {
    const inventory = buildReviewedSurfaceInventory({
      paths: discovered,
      readFileAt: realReadFileAt,
      registry: releaseQualificationScopeRegistry,
      classify: classifyReleaseQualificationScope,
      evaluateApplicability: (input) =>
        evaluateReleaseQualificationApplicability({
          ...input,
          repoRoot,
          readFile: (file) => realReadFileAt("candidate", file),
          resolutionContext: loadModuleResolutionContext(repoRoot),
          sqlClassifier: classifySqlExecutionSurface,
        }),
      releaseWorkflowScriptReferences,
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      now: () => 1753100000000,
    });
    expect(inventory.registryStatus).toBe("valid");
    expect(inventory.misses).toEqual([]);
    expect(discovered).toContain("bounded-contexts/identity/support/seed-support/account-management-browser.ts");
    expect(discovered).toContain(
      "bounded-contexts/pricing/features/pricing-health/read-model/pricing-health-browser-seed.ts",
    );
    expect(discovered).toContain(
      "bounded-contexts/catalog/features/source-observations/api/seeding/representative-catalog-asset-preparation.ts",
    );
    expect(discovered).toContain(
      "bounded-contexts/marketplace/features/offer-payment-authorization/integrations/payments/reconcile.ts",
    );
    expect(inventory.counts.discovered).toBe(discovered.length);
    expect(inventory.counts.persistentRequired + inventory.counts.ruled).toBe(discovered.length);
  });

  it("classifies Catalog card rules and feature seed IDs as persistence-sensitive", () => {
    for (const filePath of [
      "bounded-contexts/catalog/features/dimensions/api/seed.ts",
      "bounded-contexts/inventory/features/restock-decisions/integrations/seed/ids.ts",
    ]) {
      expect(discovered).toContain(filePath);
      const record = classifyReleaseQualificationScope({
        base: DUMMY_BASE,
        candidate: DUMMY_CANDIDATE,
        changedFiles: [{ path: filePath, status: "modified" }],
        readFileAt: realReadFileAt,
        releaseWorkflowScriptReferences,
        now: () => 1753100000000,
      });
      expect(record.class, filePath).toBe("persistent_required");
      expect(record.reasonCodes, filePath).toContain("seed_bootstrap_import_reconciliation");
    }
  });

  // What keeps each ruling narrow. A ruling lets a caller stay out of persistent qualification, so it may not
  // reach files the registry itself names as migration or seed machinery, or a money context's entry point.
  const rulingProblems = (rulings) => {
    const {
      moneyMovementContexts,
      migrationSurfacePatterns,
      seedBootstrapImportReconciliationPatterns,
      operationalScriptPaths,
    } = releaseQualificationScopeRegistry;
    const persistentPatterns = [...migrationSurfacePatterns, ...seedBootstrapImportReconciliationPatterns];
    const persistentPaths = [
      ...operationalScriptPaths,
      ...moneyMovementContexts.map((name) => `bounded-contexts/${name}/index.ts`),
      ...trackedFiles.filter((file) => persistentPatterns.some((pattern) => pattern.test(file))),
    ];
    return rulings.flatMap(({ pattern }) => {
      const covered = persistentPaths.find((file) => pattern.test(file));
      return [
        ...(trackedFiles.some((file) => pattern.test(file)) ? [] : [`${pattern.source} covers no tracked file`]),
        ...(covered ? [`${pattern.source} covers ${covered}, which must stay persistent`] : []),
      ];
    });
  };

  it("keeps every reviewed ruling narrow and in use", () => {
    expect(rulingProblems(releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces)).toEqual([]);
  });

  it.each([
    [/^bounded-contexts\/[^/]+\/index\.ts$/, "covers bounded-contexts/checkout/index.ts, which must stay persistent"],
    [/^deployables\//, "covers deployables/"],
    [/^bounded-contexts\/identity\/support\//, "covers bounded-contexts/identity/support/"],
    [/^scripts\/staging-/, "covers scripts/staging-"],
    [/^scripts\/no-such-bootstrap\.mjs$/, "covers no tracked file"],
  ])("refuses the ruling %s", (pattern, problem) => {
    expect(rulingProblems([{ pattern }])).toEqual([expect.stringContaining(problem)]);
  });

  it.each([
    ["bounded-contexts/catalog/index.ts", "isolated"],
    ["bounded-contexts/catalog/features/source-observations/ui/contracts.ts", "isolated"],
    ["deployables/corten-pilot/e2e/support/seed-contract.ts", "not_applicable"],
    ["scripts/browser-e2e-bootstrap-observation.mjs", "not_applicable"],
    ["bounded-contexts/checkout/index.ts", null],
    ["bounded-contexts/catalog/features/source-observations/api/runtime.ts", null],
    ["bounded-contexts/catalog/features/catalog-items/index.ts", null],
    ["deployables/platform-api/src/bootstrap.ts", null],
    ["scripts/browser-e2e-bootstrap-observation-copy.mjs", null],
  ])("rules %s as %s", (filePath, expectedClass) => {
    const ruling = releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces.find((entry) =>
      entry.pattern.test(filePath),
    );
    expect(ruling?.expectedClass ?? null).toBe(expectedClass);
  });

  it("pins both browser bootstrap callers and discriminates the exact inventory ruling", () => {
    const bootstrap = "scripts/provider-object-disposition/browser-boundary/bootstrap.mjs";
    const controls = "scripts/provider-object-disposition/browser-boundary/bootstrap-controls.mjs";
    const adjacent = "scripts/provider-object-disposition/browser-boundary/SYNTHETIC-bootstrap.mjs";
    const classify = (filePath, readFileAt = realReadFileAt) =>
      classifyReleaseQualificationScope({
        base: DUMMY_BASE,
        candidate: DUMMY_CANDIDATE,
        changedFiles: [{ path: filePath, status: "modified" }],
        readFileAt,
        releaseWorkflowScriptReferences,
        now: () => 1753100000000,
      });
    const rulings = releaseQualificationScopeRegistry.reviewedNonPersistentSurfaces;
    const meetsInventory = (filePath, record, entries = rulings) => {
      const expected = entries.find((entry) => entry.pattern.test(filePath))?.expectedClass ?? "persistent_required";
      return record.class === expected || record.class === "persistent_required";
    };
    expect(discovered).toEqual(expect.arrayContaining([bootstrap, controls]));
    const record = classify(bootstrap);
    expect(record.class).toBe("not_applicable");
    expect(classify(controls).class).toBe("persistent_required");
    expect(rulings.some((entry) => entry.pattern.test(controls))).toBe(false);
    expect(meetsInventory(bootstrap, record)).toBe(true);
    expect(
      meetsInventory(
        bootstrap,
        record,
        rulings.filter((entry) => !entry.pattern.test(bootstrap)),
      ),
    ).toBe(false);
    expect(pathTokenPattern.test(adjacent)).toBe(true);
    expect(excludedPattern.test(adjacent)).toBe(false);
    expect(
      meetsInventory(
        adjacent,
        classify(adjacent, () => realReadFileAt("candidate", bootstrap)),
      ),
    ).toBe(false);
    const persistent = classify(bootstrap, () => "CREATE TABLE synthetic_persistent_control (id integer);\n");
    expect(persistent.class).toBe("persistent_required");
    expect(meetsInventory(bootstrap, persistent)).toBe(true);
  });

  it("discovers and classifies the retained market-following seed caller as persistent_required", () => {
    const filePath = "bounded-contexts/identity/support/seed-support/market-following-verification.ts";
    expect(discovered).toContain(filePath);
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: filePath, status: "modified" }],
      readFileAt: realReadFileAt,
      releaseWorkflowScriptReferences,
      now: () => 1753100000000,
    });
    expect(record.class).toBe("persistent_required");
    expect(record.reasonCodes).toContain("seed_bootstrap_import_reconciliation");
  });

  it("AC8 compares every discovered path across two valid registries without emitted applicability", () => {
    const original = releaseQualificationScopeRegistry;
    const alternate = registryWithApplicability(Object.freeze({ kind: "path-scope/v0" }));
    alternate.reviewedNonPersistentSurfaces = Object.freeze([
      ...alternate.reviewedNonPersistentSurfaces,
      Object.freeze({
        pattern: /^synthetic-no-tracked-path$/,
        expectedClass: "isolated",
        rationale: "Synthetic schema-only control.",
        applicability: freezeApplicability(pureApplicability()),
      }),
    ]);
    expect(alternate.reviewedNonPersistentSurfaces[0].applicability).not.toBe(
      original.reviewedNonPersistentSurfaces[0].applicability,
    );
    expect(trackedFiles.some((file) => alternate.reviewedNonPersistentSurfaces.at(-1).pattern.test(file))).toBe(false);
    expect(validateReleaseQualificationScopeRegistry(original)).toEqual([]);
    expect(validateReleaseQualificationScopeRegistry(alternate)).toEqual([]);
    const classify = (registry) =>
      discovered.map((filePath) =>
        classifyReleaseQualificationScope({
          base: DUMMY_BASE,
          candidate: DUMMY_CANDIDATE,
          changedFiles: [{ path: filePath, status: "modified" }],
          registry,
          readFileAt: realReadFileAt,
          releaseWorkflowScriptReferences,
          now: () => 1753100000000,
        }),
      );
    const records = classify(original);
    expect(classify(alternate)).toEqual(records);
    expect(records.every((record) => record.failClosed === null)).toBe(true);
    expect(JSON.stringify(records)).not.toContain('"applicability":');
    emit("AC8_VALID_REGISTRY_NEUTRALITY", { comparedPaths: discovered.length });
  });

  it.each([
    ["a relative import", 'import { seed } from "../../../support/runtime-support/seed";', true],
    ["a re-export", 'export { seed } from "../../../support/seed-support/ids";', true],
    ["a lazy import", 'const seed = await import("../api/seed");', true],
    ["a require call", 'const seed = require("@chase-sets/catalog-seed/cards");', true],
    ["a package import", 'import { cards } from "@chase-sets/catalog-seed/cards";', true],
    ["an import with a similar name", 'import { seedling } from "../../../support/runtime-support/seedling";', false],
    ["an import of another module", 'import { price } from "../domain/price";', false],
  ])("follows %s to seed machinery", (_name, content, persistent) => {
    const record = runFixture({
      files: [{ path: "bounded-contexts/pricing/features/quotes/ui/quote.ts", status: "added", content }],
    });
    expect(record.failClosed).toBeNull();
    expect(record.reasonCodes.includes("seed_bootstrap_import_reconciliation")).toBe(persistent);
    expect(record.class === "persistent_required").toBe(persistent);
  });

  it("re-runs the full inventory sweep stably (second reconciliation run)", () => {
    const classify = () =>
      discovered.map((filePath) =>
        JSON.stringify(
          classifyReleaseQualificationScope({
            base: DUMMY_BASE,
            candidate: DUMMY_CANDIDATE,
            changedFiles: [{ path: filePath, status: "modified" }],
            readFileAt: realReadFileAt,
            releaseWorkflowScriptReferences,
            now: () => 1753100000000,
          }),
        ),
      );
    expect(classify()).toEqual(classify());
  });
});

describe("registration contract drift (fail-closed registration)", () => {
  it("classifies inventory draft receipts as a persistent release surface", () => {
    expect(releaseQualificationScopeRegistry.contracts["inventory-draft-listing"]).toBe("event-store-persistence");
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: "contracts/inventory-draft-listing/index.ts", status: "modified" }],
      readFileAt: (_ref, filePath) => readFileSync(path.join(repoRoot, filePath), "utf8"),
      releaseWorkflowScriptReferences: new Set(),
      now: () => 1753100000000,
    });
    expect(record.class).toBe("persistent_required");
    expect(record.reasonCodes).toEqual(["migration_schema"]);
  });

  it("classifies market observation event payloads as a persistent release surface", () => {
    expect(releaseQualificationScopeRegistry.contracts["tcgplayer-market-observations"]).toBe(
      "event-store-persistence",
    );
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: "contracts/tcgplayer-market-observations/index.ts", status: "modified" }],
      readFileAt: (_ref, filePath) => readFileSync(path.join(repoRoot, filePath), "utf8"),
      releaseWorkflowScriptReferences: new Set(),
      now: () => 1753100000000,
    });
    expect(record.class).toBe("persistent_required");
    expect(record.reasonCodes).toEqual(["migration_schema"]);
  });

  it("classifies provider credential vocabulary as a runtime library, not a live provider", () => {
    expect(releaseQualificationScopeRegistry.contracts["provider-credentials"]).toBe("runtime-library");
    const record = classifyReleaseQualificationScope({
      base: DUMMY_BASE,
      candidate: DUMMY_CANDIDATE,
      changedFiles: [{ path: "contracts/provider-credentials/index.ts", status: "modified" }],
      readFileAt: (_ref, filePath) => readFileSync(path.join(repoRoot, filePath), "utf8"),
      releaseWorkflowScriptReferences: new Set(),
      now: () => 1753100000000,
    });
    expect(record.class).toBe("isolated");
    expect(record.reasonCodes).toEqual(["application_runtime"]);
  });

  it("registers Google Merchant provider and Shopping export contract as live providers", () => {
    expect(releaseQualificationScopeRegistry.infrastructure["google-merchant"]).toBe("live-provider");
    expect(releaseQualificationScopeRegistry.contracts["google-shopping-export"]).toBe("live-provider");
  });

  it("registers the neutral theme contract as a runtime library", () => {
    expect(releaseQualificationScopeRegistry.contracts["embedded-surface-theme"]).toBe("runtime-library");
  });

  it("classifies the managed Postgres authority action and a real consumer as persistent release surfaces", () => {
    const actionPath = ".github/actions/export-managed-postgres-authority/action.yml";
    const workflowPath = ".github/workflows/catalog-provider-refresh-watch.yml";
    const readFileAt = (ref, filePath) => {
      try {
        return readFileSync(path.join(repoRoot, filePath), "utf8");
      } catch {
        return null;
      }
    };

    expect(readFileAt("candidate", actionPath)).toContain("using: composite");
    expect(readFileAt("candidate", workflowPath)).toContain(
      "uses: ./.github/actions/export-managed-postgres-authority",
    );

    for (const filePath of [actionPath, workflowPath]) {
      const record = classifyReleaseQualificationScope({
        base: DUMMY_BASE,
        candidate: DUMMY_CANDIDATE,
        changedFiles: [{ path: filePath, status: "modified" }],
        readFileAt,
        releaseWorkflowScriptReferences: new Set(),
        now: () => 1753100000000,
      });

      expect(record.class).toBe("persistent_required");
      expect(record.reasonCodes).toEqual(["deployment_release_workflow"]);
    }
  });

  it("registers every workflow, action, deployable, and infrastructure directory", () => {
    expect(releaseQualificationScopeRegistry.workflows["browser-boundary-timeout-verifier.yml"]).toBe("ci");
    const tracked = execFileSync("git", ["ls-files"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    })
      .split(/\r?\n/)
      .map((line) => line.trim().replaceAll("\\", "/"))
      .filter(Boolean);

    const workflows = [
      ...new Set(
        tracked
          .filter((filePath) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(filePath))
          .map((filePath) => filePath.split("/").at(-1)),
      ),
    ].sort();
    const actions = [
      ...new Set(
        tracked
          .filter((filePath) => /^\.github\/actions\/[^/]+\//.test(filePath))
          .map((filePath) => filePath.split("/")[2]),
      ),
    ].sort();
    const deployables = [
      ...new Set(
        tracked.filter((filePath) => /^deployables\/[^/]+\//.test(filePath)).map((filePath) => filePath.split("/")[1]),
      ),
    ].sort();
    const infrastructure = [
      ...new Set(
        tracked
          .filter((filePath) => /^infrastructure\/[^/]+\//.test(filePath))
          .map((filePath) => filePath.split("/")[1]),
      ),
    ].sort();
    const contracts = [
      ...new Set(
        tracked.filter((filePath) => /^contracts\/[^/]+\//.test(filePath)).map((filePath) => filePath.split("/")[1]),
      ),
    ].sort();

    expect(workflows).toEqual(Object.keys(releaseQualificationScopeRegistry.workflows).sort());
    expect(actions).toEqual(Object.keys(releaseQualificationScopeRegistry.actions).sort());
    expect(deployables).toEqual(Object.keys(releaseQualificationScopeRegistry.deployables).sort());
    expect(infrastructure).toEqual(Object.keys(releaseQualificationScopeRegistry.infrastructure).sort());
    expect(contracts).toEqual(Object.keys(releaseQualificationScopeRegistry.contracts).sort());
    // eslint-disable-next-line no-console
    console.log(
      `registration drift: scanned ${workflows.length}/${workflows.length} workflows, ${actions.length}/${actions.length} actions, ${deployables.length}/${deployables.length} deployables, ${infrastructure.length}/${infrastructure.length} infrastructure roots, ${contracts.length}/${contracts.length} contracts — all registered`,
    );
  });
});

describe("advisory summary rendering", () => {
  const baseRecordFixture = {
    name: "inline",
    files: [{ path: "docs/runbooks/release-notes.md", status: "modified" }],
  };

  it("renders all three classes", () => {
    const notApplicable = runFixture(baseRecordFixture);
    expect(renderAdvisorySummary(notApplicable)).toContain("Class: `not_applicable`");

    const isolated = runFixture({
      name: "inline",
      files: [{ path: "Dockerfile", status: "modified", content: "FROM node:24-alpine\n" }],
    });
    expect(renderAdvisorySummary(isolated)).toContain("Class: `isolated`");

    const persistent = runFixture({
      name: "inline",
      files: [{ path: "infrastructure/helm/platform/values.yaml", status: "modified", content: "replicaCount: 2\n" }],
    });
    const rendered = renderAdvisorySummary(persistent);
    expect(rendered).toContain("Class: `persistent_required`");
    expect(rendered).toContain("`helm_doks_ingress_dns_spaces`");
    expect(rendered).toContain("Changed files evaluated: 1 of 1 (untruncated)");
    expect(rendered).toContain("advisory only");
  });

  it("renders fail-closed errors", () => {
    const record = runFixture({ ...baseRecordFixture, omitBase: true });
    const rendered = renderAdvisorySummary(record);
    expect(rendered).toContain("Class: `persistent_required`");
    expect(rendered).toContain("Fail-closed trigger: `missing_base`");
  });

  it("records Actions minutes when a job start is provided", () => {
    const record = runFixture(baseRecordFixture, { jobStartedAt: new Date(1753100000000 - 90000).toISOString() });
    expect(record.actionsMinutes).toEqual({ elapsedSeconds: 90, billedEstimate: 2 });
    expect(renderAdvisorySummary(record)).toContain("billed estimate 2 minute(s)");
  });
});

describe("git plumbing", () => {
  it("parses name-status output including renames", () => {
    const exec = (command, args) => {
      if (args[0] === "merge-base") {
        return `${DUMMY_BASE.sha}\n`;
      }
      return "M\tdocs/runbooks/notes.md\nA\tscripts/new-tool.mjs\nD\tscripts/old-tool.mjs\nR094\tbounded-contexts/identity/support/runtime-support/seed.ts\tbounded-contexts/identity/support/runtime-support/scenario-data.ts\n";
    };
    const files = listChangedFilesWithStatus(DUMMY_BASE.sha, DUMMY_CANDIDATE.sha, { execFileSync: exec, cwd: "." });
    expect(files).toEqual([
      {
        path: "bounded-contexts/identity/support/runtime-support/scenario-data.ts",
        status: "renamed",
        previousPath: "bounded-contexts/identity/support/runtime-support/seed.ts",
      },
      { path: "docs/runbooks/notes.md", status: "modified" },
      { path: "scripts/new-tool.mjs", status: "added" },
      { path: "scripts/old-tool.mjs", status: "deleted" },
    ]);
  });

  it("collects scripts referenced by release workflows only", () => {
    const references = collectReleaseWorkflowScriptReferences({
      registry: releaseQualificationScopeRegistry,
      readFileAt: (ref, filePath) => {
        if (filePath === ".github/workflows/platform-production.yml") {
          return "run: node ./scripts/promoted-release.mjs verify\n";
        }
        if (filePath === ".github/workflows/platform-coverage.yml") {
          return "run: node ./scripts/coverage-summary.mjs\n";
        }
        return null;
      },
    });
    expect(references.has("scripts/promoted-release.mjs")).toBe(true);
    expect(references.has("scripts/coverage-summary.mjs")).toBe(false);
  });

  it("resolves pnpm-run aliases from the candidate package.json, transitively", () => {
    const references = collectReleaseWorkflowScriptReferences({
      registry: releaseQualificationScopeRegistry,
      readFileAt: (ref, filePath) => {
        if (filePath === ".github/workflows/platform-production.yml") {
          return "run: pnpm run smoke:chained --record\n";
        }
        if (filePath === ".github/workflows/platform-coverage.yml") {
          return "run: pnpm run coverage:digest\n";
        }
        if (filePath === "package.json") {
          return JSON.stringify({
            scripts: {
              "smoke:chained": "pnpm run smoke:platform && pnpm run ops",
              "smoke:platform": "node ./scripts/platform-smoke.mjs",
              ops: "node ./scripts/ops.mjs",
              "coverage:digest": "node ./scripts/coverage-summary.mjs",
              "self:loop": "pnpm run self:loop",
            },
          });
        }
        return null;
      },
    });
    expect(references.has("scripts/platform-smoke.mjs")).toBe(true);
    expect(references.has("scripts/ops.mjs")).toBe(true);
    // Referenced only by a ci-category workflow: not release machinery.
    expect(references.has("scripts/coverage-summary.mjs")).toBe(false);
    // Self-referencing aliases terminate.
    expect(references.size).toBe(2);
  });

  it("collects real release-gate scripts reached via pnpm-run aliases in the working tree", () => {
    const references = collectReleaseWorkflowScriptReferences({
      registry: releaseQualificationScopeRegistry,
      readFileAt: (ref, filePath) => {
        try {
          return readFileSync(path.join(repoRoot, filePath), "utf8");
        } catch {
          return null;
        }
      },
    });
    // Probe 1x set from the max-scrutiny review: gate scripts release
    // workflows invoke only through root pnpm-run aliases.
    for (const scriptPath of [
      "scripts/platform-smoke.mjs",
      "scripts/stripe-money-smoke-test.mjs",
      "scripts/ops.mjs",
      "scripts/rollback-readiness.mjs",
      "scripts/staging-wake-drills.mjs",
      "scripts/platform-kubernetes-deployment.mjs",
    ]) {
      expect(references.has(scriptPath), `${scriptPath} must be release-referenced`).toBe(true);
    }
  });
});
