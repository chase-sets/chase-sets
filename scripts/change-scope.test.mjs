import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  apiHostImageCrates,
  categoryHostImageCrates,
  classifyChanges,
  deriveStaticChangedFiles,
  listChangedFiles,
  parseNameStatusZ,
  resolveChangeScope,
  resolveHostedChangeScopeArgs,
  toGithubOutputMap,
  toOutputMap,
} from "./change-scope.mjs";
import {
  batchE2eSuiteIds,
  cortenAdminBrowserSelectedByChangedFile,
  cortenMarketplaceBrowserSelectedByChangedFile,
  e2eSuiteById,
  e2eSuiteIdsForChangedFile,
  e2eSuites,
  estimatedE2eSuiteDurationSeconds,
} from "./e2e-suites.mjs";
import { listWorkspacePackages, repoRoot } from "./lib/repo.mjs";
import { classifyIntegrationRisk, classifyRisk } from "./lib/risk-policy-v1.mjs";
import { nativeCrateClosure, nativeHostRootCrate } from "./native-host-sources.mjs";
import { selectVerifyStaticGuardTests } from "./verify-static-surfaces.mjs";
import { ciGatePlanOutputMap, createCiGatePlan } from "./ci-gate-plan.mjs";
import {
  shouldRunDiscoverySuggestionImage,
  shouldRunDiscoverySuggestionParity,
} from "./lib/discovery-suggestion-parity-scope.mjs";
import {
  canonicalProofCommands,
  requireCanonicalProofResult,
  resolveRequiredProofPaths,
  unavailableChangeSetSelectionMode,
  validateRequiredProofPaths,
} from "./lib/context-proof-sets.mjs";

const REPOSITORY_SCAN_TEST_TIMEOUT_MS = 120_000;

const settlementProofPaths = [
  "bounded-contexts/marketplace/features/offers/api/route.test.ts",
  "bounded-contexts/marketplace/features/offers/api/runtime.test.ts",
  // The Corten marketplace's pilot tests prove the served Offer Match forms.
].map((testPath) => ({
  version: 1,
  ownerContext: "marketplace",
  proofSetId: "marketplace.offer-api-command-snapshots",
  path: testPath,
}));

function withProofRepository(check) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "canonical-proof-sets-"));
  const reference = { version: 1, ownerContext: "seller", proofSetId: "seller.control", reason: "Fresh-read proof" };
  const testPath = "bounded-contexts/seller/features/control.test.ts";
  const source = { contextName: "buyer", requiredProofSets: [reference] };
  const owner = {
    contextName: "seller",
    mutationConsistencyInventory: [{ id: "seller.control", owner: "seller", proof: { tests: [testPath] } }],
  };
  const write = (file, value) => {
    const destination = path.join(baseDir, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, typeof value === "string" ? value : JSON.stringify(value));
  };
  const save = () => {
    write("bounded-contexts/buyer/context.json", source);
    write("bounded-contexts/seller/context.json", owner);
  };
  write(testPath, "export {};");
  write("bounded-contexts/seller/package.json", { name: "@chase-sets/seller" });
  write("bounded-contexts/seller/tests/vitest.config.mjs", "export default {};");
  save();
  try {
    return check({ baseDir, source, owner, reference, testPath, write, save });
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

describe("canonical proof sets:", () => {
  it("canonical proof sets: resolves the canonical Settlement inventory without a workspace edge", () => {
    const changedFiles = ["bounded-contexts/settlement/features/wallets/api/runtime.ts"];
    const workspaces = listWorkspacePackages({ repoRoot });
    const scope = classifyChanges({ changedFiles, workspaces, baseDir: repoRoot });
    expect(scope.requiredProofPaths).toEqual(settlementProofPaths);
    expect(scope.affectedWorkspaces).not.toContain("@chase-sets/marketplace");
    expect(toOutputMap(scope).affected_workspaces).toBe(scope.affectedWorkspaces.join(","));
    expect(JSON.parse(toOutputMap(scope).affected_workspaces_json)).toEqual(scope.affectedWorkspaces);
    expect(JSON.parse(toOutputMap(scope).required_proof_paths_json)).toEqual(settlementProofPaths);
    expect(canonicalProofCommands(scope.requiredProofPaths)).toEqual([
      [
        "--filter",
        "@chase-sets/marketplace",
        "exec",
        "vitest",
        "run",
        "--config",
        "./tests/vitest.config.mjs",
        "features/offers/api/route.test.ts",
        "features/offers/api/runtime.test.ts",
      ],
    ]);
    const metadata = JSON.parse(readFileSync(path.join(repoRoot, "bounded-contexts/settlement/context.json"), "utf8"));
    expect(metadata.requiredProofSets).toEqual([
      {
        version: 1,
        ownerContext: "marketplace",
        proofSetId: "marketplace.offer-api-command-snapshots",
        reason: expect.stringMatching(/\S/),
      },
    ]);
    expect(metadata.allowedContextDependencies).not.toContain("@chase-sets/marketplace");
  });

  it("canonical proof sets: leaves undeclared changes empty", () => {
    const scope = classifyChanges({ changedFiles: ["bounded-contexts/identity/api.ts"] });
    expect(scope.requiredProofPaths).toEqual([]);
    expect(toOutputMap(scope).required_proof_paths_json).toBe("[]");
  });

  it("canonical proof sets: resolves directly, sorts owner ID and path, and coalesces shared requirements", () => {
    withProofRepository(({ baseDir, source, owner, reference, write, save }) => {
      owner.mutationConsistencyInventory.push({
        id: "seller.alpha",
        owner: "seller",
        proof: { tests: ["bounded-contexts/seller/z.test.ts", "bounded-contexts/seller/a.test.ts"] },
      });
      source.requiredProofSets.unshift({ ...reference, proofSetId: "seller.alpha" });
      write("bounded-contexts/seller/z.test.ts", "export {};");
      write("bounded-contexts/seller/a.test.ts", "export {};");
      owner.requiredProofSets = [{ ...reference, ownerContext: "missing", proofSetId: "not-traversed" }];
      write("bounded-contexts/another/context.json", source);
      write("bounded-contexts/alpha/context.json", {
        contextName: "alpha",
        mutationConsistencyInventory: [
          { id: "alpha.control", owner: "alpha", proof: { tests: ["bounded-contexts/alpha/control.test.ts"] } },
        ],
      });
      write("bounded-contexts/alpha/control.test.ts", "export {};");
      source.requiredProofSets.push({ version: 1, ownerContext: "alpha", proofSetId: "alpha.control" });
      save();
      const paths = resolveRequiredProofPaths({
        changedFiles: ["bounded-contexts/buyer/api.ts", "bounded-contexts/another/api.ts"],
        baseDir,
      });
      expect(paths.map(({ proofSetId, path: testPath }) => [proofSetId, testPath])).toEqual([
        ["alpha.control", "bounded-contexts/alpha/control.test.ts"],
        ["seller.alpha", "bounded-contexts/seller/a.test.ts"],
        ["seller.alpha", "bounded-contexts/seller/z.test.ts"],
        ["seller.control", "bounded-contexts/seller/features/control.test.ts"],
      ]);
    });
  });

  it.each([
    [
      "unsupported version",
      (f) => {
        f.reference.version = 2;
      },
    ],
    [
      "missing version",
      (f) => {
        delete f.reference.version;
      },
    ],
    [
      "missing owner",
      (f) => {
        delete f.reference.ownerContext;
      },
    ],
    [
      "missing ID",
      (f) => {
        delete f.reference.proofSetId;
      },
    ],
    [
      "extra field",
      (f) => {
        f.reference.tests = [];
      },
    ],
    [
      "blank reason",
      (f) => {
        f.reference.reason = " ";
      },
    ],
    [
      "non-array declaration",
      (f) => {
        f.source.requiredProofSets = {};
      },
    ],
    [
      "empty declaration",
      (f) => {
        f.source.requiredProofSets = [];
      },
    ],
    [
      "duplicate reference",
      (f) => {
        f.source.requiredProofSets.push({ ...f.reference });
      },
    ],
    [
      "absent owner",
      (f) => {
        f.reference.ownerContext = "missing";
      },
    ],
    [
      "owner traversal",
      (f) => {
        f.reference.ownerContext = "../seller";
      },
    ],
    [
      "unknown ID",
      (f) => {
        f.reference.proofSetId = "seller.unknown";
      },
    ],
    [
      "duplicate ID",
      (f) => {
        f.owner.mutationConsistencyInventory.push(f.owner.mutationConsistencyInventory[0]);
      },
    ],
    [
      "wrong canonical owner",
      (f) => {
        f.owner.mutationConsistencyInventory[0].owner = "other";
      },
    ],
    [
      "missing tests",
      (f) => {
        delete f.owner.mutationConsistencyInventory[0].proof.tests;
      },
    ],
    [
      "empty tests",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = [];
      },
    ],
    [
      "duplicate test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests.push(f.testPath);
      },
    ],
    [
      "absolute test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = ["/outside.test.ts"];
      },
    ],
    [
      "traversing test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = ["bounded-contexts/seller/../outside.test.ts"];
      },
    ],
    [
      "non-test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = ["bounded-contexts/seller/api.ts"];
      },
    ],
    [
      "runner option test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = ["bounded-contexts/seller/--option.test.ts"];
      },
    ],
    [
      "foreign test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = ["bounded-contexts/buyer/api.test.ts"];
      },
    ],
    [
      "stale test",
      (f) => {
        f.owner.mutationConsistencyInventory[0].proof.tests = ["bounded-contexts/seller/missing.test.ts"];
      },
    ],
  ])("canonical proof sets: rejects %s metadata before execution", (_name, mutate) => {
    withProofRepository((fixture) => {
      mutate(fixture);
      fixture.save();
      expect(() =>
        resolveRequiredProofPaths({ changedFiles: ["bounded-contexts/buyer/api.ts"], baseDir: fixture.baseDir }),
      ).toThrow(/Canonical proof sets:/);
    });
  });

  it("canonical proof sets: accepts optional reason and rejects malformed metadata", () => {
    withProofRepository(({ baseDir, reference, write, save }) => {
      delete reference.reason;
      save();
      expect(resolveRequiredProofPaths({ changedFiles: ["bounded-contexts/buyer/api.ts"], baseDir })).toHaveLength(1);
      for (const malformed of ["{", "null", "[]", "1"]) {
        write("bounded-contexts/buyer/context.json", malformed);
        expect(() => resolveRequiredProofPaths({ changedFiles: ["bounded-contexts/buyer/api.ts"], baseDir })).toThrow(
          /malformed metadata/,
        );
      }
    });
  });

  it("canonical proof sets: rejects missing malformed stale different or empty hosted output", () => {
    withProofRepository(({ baseDir, testPath, write, owner, save }) => {
      const input = { changedFiles: ["bounded-contexts/buyer/api.ts"], baseDir };
      const expected = [{ version: 1, ownerContext: "seller", proofSetId: "seller.control", path: testPath }];
      expect(validateRequiredProofPaths({ ...input, pathsJson: JSON.stringify(expected) })).toEqual(expected);
      for (const pathsJson of [
        undefined,
        "",
        "{",
        "{}",
        "null",
        "[]",
        JSON.stringify([{}]),
        JSON.stringify([...expected, ...expected]),
        JSON.stringify([{ ...expected[0], extra: true }]),
        JSON.stringify([{ ...expected[0], version: 2 }]),
        JSON.stringify([{ ...expected[0], proofSetId: "stale" }]),
      ]) {
        expect(() => validateRequiredProofPaths({ ...input, pathsJson }), String(pathsJson)).toThrow(
          /Canonical proof sets:/,
        );
      }
      write("bounded-contexts/seller/next.test.ts", "export {};");
      owner.mutationConsistencyInventory[0].proof.tests.push("bounded-contexts/seller/next.test.ts");
      save();
      expect(() => validateRequiredProofPaths({ ...input, pathsJson: JSON.stringify(expected) })).toThrow(
        /stale or different/,
      );
      expect(() => canonicalProofCommands(expected, path.join(baseDir, "missing"))).toThrow(/metadata/);
    });
    expect(validateRequiredProofPaths({ pathsJson: "[]", changedFiles: ["README.md"] })).toEqual([]);
    expect(() => validateRequiredProofPaths({ pathsJson: "[ ]", changedFiles: ["README.md"] })).toThrow(/exactly/);
  });

  it("canonical proof sets: requires the named job independently of green Unit results", () => {
    expect(() => requireCanonicalProofResult(settlementProofPaths, "success")).not.toThrow();
    expect(() => requireCanonicalProofResult([], "skipped")).not.toThrow();
    for (const result of ["skipped", "failure", "cancelled", "", undefined]) {
      expect(() => requireCanonicalProofResult(settlementProofPaths, result)).toThrow(/required job/);
    }
    for (const result of ["failure", "cancelled", ""]) expect(() => requireCanonicalProofResult([], result)).toThrow();
  });

  it("requires the Corten pilot export check for catalog and locale changes on PRs and merge groups", () => {
    const workflow = parseYaml(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.on.merge_group.types).toContain("checks_requested");

    for (const mode of ["pull-request", "merge-group"]) {
      for (const file of [
        "bounded-contexts/collections/features/saved-lists/ui/localization/locales/en.ts",
        "deployables/corten-pilot/marketplace/locales/item.en.json",
      ]) {
        const scope = classifyChanges({ changedFiles: [file] });
        const plan = createCiGatePlan({ mode, labels: [], provenance: "same-repository", scope });
        expect(ciGatePlanOutputMap(plan).static_required).toBe("true");
      }
    }

    const source = workflow.jobs["static-source"];
    expect(source.needs).toBe("change-scope");
    expect(source.if).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.static_required == 'true'",
    );
    const installIndex = source.steps.findIndex(
      (step) => step.uses === "./.github/actions/setup-pnpm-workspace" && step.with?.install === true,
    );
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(source.steps[installIndex + 1]).toEqual({
      name: "Check Corten pilot export",
      if: "matrix.phase == 'checks'",
      run: "node --import tsx deployables/corten-pilot/scripts/export.mjs --check",
    });

    const boundary = workflow.jobs.static;
    expect(boundary.needs).toBe("change-scope");
    expect(boundary.if).toMatch(/^\$\{\{ !cancelled\(\) && /);
    expect(boundary.if).not.toContain("always()");
    const required = workflow.jobs["pr-required"];
    expect(required.needs).toContain("static-source");
    expect(required.needs).toContain("static");
    expect(required.if).toBe("always()");
    const requiredJobs = required.steps.find((step) => step.name === "Verify required jobs")?.run;
    expect(requiredJobs).toContain(
      'require_job "Static Source Checks" "${{ needs[\'static-source\'].result }}" "${{ needs[\'change-scope\'].outputs.static_required }}"',
    );
    expect(requiredJobs).toContain(
      'require_job "Static Checks" "${{ needs.static.result }}" "${{ needs[\'change-scope\'].outputs.static_required }}"',
    );
  });

  it("requires both static source phases and every script-test shard with no optional matrix cells", () => {
    const workflow = parseYaml(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
    const source = workflow.jobs["static-source"];
    expect(source.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        include: [
          { phase: "checks", name: "Static Source Checks" },
          { phase: "tests", shard: "1/2", name: "Static Script Tests (1/2)" },
          { phase: "tests", shard: "2/2", name: "Static Script Tests (2/2)" },
        ],
      },
    });
    expect(source["continue-on-error"]).toBeUndefined();
    expect(source.steps.slice(-2)).toEqual(
      [
        ["Run static checks", "checks", "check:static -- --checks-only"],
        ["Run static script tests", "tests", "test:scripts --shard=${{ matrix.shard }}"],
      ].map(([name, phase, script]) => ({
        name,
        if: `matrix.phase == '${phase}'`,
        env: {
          CHANGED_FILES_JSON: "${{ needs.change-scope.outputs.changed_files_json }}",
          FORMAT_CHECK_SCOPE: "full",
        },
        run: `pnpm run ${script}`,
      })),
    );
  });

  it("opts only Static Source Checks out of the optional pnpm store cache", () => {
    const workflow = parseYaml(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
    const setupPath = "./.github/actions/setup-pnpm-workspace";
    const setup = parseYaml(readFileSync(path.join(repoRoot, setupPath, "action.yml"), "utf8"));
    const caller = (job) => job.steps.find((step) => step.uses === setupPath);
    expect(caller(workflow.jobs["static-source"]).with).toEqual({
      install: true,
      "cache-pnpm": "${{ matrix.phase != 'checks' }}",
    });
    expect(caller(workflow.jobs.static).with).toEqual({ install: true });
    expect(setup.inputs["cache-pnpm"].default).toBe("true");
    const node = setup.runs.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
    expect(node.with).toEqual({
      "node-version-file": "package.json",
      cache: "${{ inputs.cache-pnpm == 'true' && 'pnpm' || '' }}",
      "package-manager-cache": "${{ inputs.cache-pnpm == 'true' }}",
    });
    const install = setup.runs.steps.find((step) => step.name === "Install dependencies");
    expect(install.if).toBe("inputs.install == 'true'");
    expect(install.run.split("\n")).toContain("pnpm install --frozen-lockfile");
  });

  it("canonical proof sets: pins exact-head invocation and fail-closed workflow aggregation", () => {
    const workflow = parseYaml(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
    const job = workflow.jobs["canonical-proof-sets"];
    expect(job.name).toBe("Canonical Proof Sets");
    expect(job.needs).toBe("change-scope");
    expect(job.if).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.required_proof_paths_json != '[]'",
    );
    expect(job.steps[0].with.ref).toBe("${{ github.sha }}");
    const run = job.steps.find((step) => step.run);
    expect(run.run).toBe("node ./scripts/lib/context-proof-sets.mjs run");
    expect(run.env).toEqual({
      REQUIRED_PROOF_PATHS_JSON: "${{ needs['change-scope'].outputs.required_proof_paths_json }}",
      CHANGED_FILES_JSON: "${{ needs['change-scope'].outputs.changed_files_json }}",
      REQUIRED_PROOF_SELECTION_MODE: "${{ needs['change-scope'].outputs.required_proof_selection_mode }}",
    });
    const required = workflow.jobs["pr-required"];
    expect(required.needs).toContain("canonical-proof-sets");
    expect(required.if).toBe("always()");
    expect(required.steps[0].with.ref).toBe("${{ github.sha }}");
    const aggregate = required.steps.filter((step) => step.name === "Verify canonical proof sets");
    expect(aggregate).toEqual([
      {
        name: "Verify canonical proof sets",
        env: {
          ...run.env,
          CANONICAL_PROOF_RESULT: "${{ needs['canonical-proof-sets'].result }}",
        },
        run: "node ./scripts/lib/context-proof-sets.mjs require-result",
      },
    ]);
    expect(workflow.jobs["change-scope"].outputs.required_proof_paths_json).toBe(
      "${{ steps.scope.outputs.required_proof_paths_json }}",
    );
    expect(workflow.jobs["change-scope"].outputs.required_proof_selection_mode).toBe(
      "${{ fromJson(steps.scope.outputs.scope_json).requiredProofSelectionMode || '' }}",
    );
  });
});

describe("changed-path parsing and derivation", () => {
  it("parses added, deleted, and rename name-status records", () => {
    expect(parseNameStatusZ("A\0added.ts\0D\0deleted.ts\0R100\0old.ts\0new.ts\0")).toEqual([
      "added.ts",
      "deleted.ts",
      "old.ts",
      "new.ts",
    ]);
  });

  it("derives explicit changed paths without consulting git", () => {
    expect(
      deriveStaticChangedFiles({ repoRoot: process.cwd(), env: { CHANGED_FILES_JSON: '["contracts/added.ts"]' } }),
    ).toEqual({ source: "CHANGED_FILES_JSON", files: ["contracts/added.ts"] });
  });

  it("derives the merge-base diff and fails closed on malformed records", () => {
    const calls = [];
    const execGit = (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return "true";
      if (args[0] === "merge-base") return "base\n";
      return "M\0scripts/changed.mjs\0";
    };
    expect(deriveStaticChangedFiles({ repoRoot: process.cwd(), env: {}, execGit })).toEqual({
      source: "git merge-base",
      files: ["scripts/changed.mjs"],
    });
    expect(calls.map(([command]) => command)).toEqual(["rev-parse", "merge-base", "diff"]);
    expect(() => parseNameStatusZ("R100\0old.ts\0")).toThrow(/incomplete/);
  });

  it("uses the complete git argument contract and reports derivation error codes", () => {
    const calls = [];
    expect(
      deriveStaticChangedFiles({
        repoRoot: process.cwd(),
        env: {},
        execGit: (args) => {
          calls.push(args);
          if (args[0] === "rev-parse") return "true\n";
          if (args[0] === "merge-base") return "base123\n";
          return "R087\0old.ts\0new.ts\0";
        },
      }),
    ).toEqual({ source: "git merge-base", files: ["old.ts", "new.ts"] });
    expect(calls).toEqual([
      ["rev-parse", "--is-inside-work-tree"],
      ["merge-base", "refs/remotes/origin/main", "HEAD"],
      ["diff", "--name-status", "-z", "--find-renames", "--diff-filter=ACMRTD", "base123...HEAD", "--"],
    ]);
    expect(() => deriveStaticChangedFiles({ repoRoot: process.cwd(), env: { CHANGED_FILES_JSON: "{" } })).toThrow(
      expect.objectContaining({ code: "STATIC_SCOPE_CHANGED_FILES_INVALID" }),
    );
    expect(() =>
      deriveStaticChangedFiles({ repoRoot: process.cwd(), env: { CHANGED_FILES_JSON: '["../outside"]' } }),
    ).toThrow(expect.objectContaining({ code: "STATIC_SCOPE_CHANGED_FILES_INVALID" }));
    expect(() =>
      deriveStaticChangedFiles({
        repoRoot: process.cwd(),
        env: {},
        execGit: () => {
          throw new Error("not git");
        },
      }),
    ).toThrow(expect.objectContaining({ code: "STATIC_SCOPE_NOT_GIT_REPOSITORY" }));
    expect(() =>
      deriveStaticChangedFiles({
        repoRoot: process.cwd(),
        env: {},
        execGit: (args) =>
          args[0] === "rev-parse"
            ? "true\n"
            : (() => {
                throw new Error("no base");
              })(),
      }),
    ).toThrow(expect.objectContaining({ code: "STATIC_SCOPE_MERGE_BASE_FAILED" }));
  });

  it("ignores a stray local origin/main and uses the remote-tracking ref", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "change-scope-remote-main-"));
    try {
      const git = (...args) =>
        execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
          cwd: directory,
          encoding: "utf8",
        }).trim();
      git("init", "--quiet");
      writeFileSync(path.join(directory, "base.txt"), "base\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      writeFileSync(path.join(directory, "changed.ts"), "changed\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "change");
      git("update-ref", "refs/heads/origin/main", "HEAD");
      expect(deriveStaticChangedFiles({ repoRoot: directory, env: {} })).toEqual({
        source: "git merge-base",
        files: ["changed.ts"],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it("uses the synthetic merge commit first parent for a PR's own changed files", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "change-scope-pr-merge-"));
  try {
    const prChanges = [
      ["pr-change-one.txt", "PR one"],
      ["pr-change-two.txt", "PR two"],
    ];
    const [eventBase, , , , syntheticMergeHead] = importPathFixtureHistory(
      directory,
      [
        [["base.txt", "base"]],
        [["main-advance-one.txt", "main one"]],
        [["main-advance-two.txt", "main two"]],
        prChanges,
        prChanges,
      ],
      { 4: [1], 5: [3, 4] },
    );

    expect(listChangedFiles(eventBase, syntheticMergeHead, { cwd: directory })).toEqual([
      "main-advance-one.txt",
      "main-advance-two.txt",
      "pr-change-one.txt",
      "pr-change-two.txt",
    ]);
    expect(listChangedFiles(eventBase, syntheticMergeHead, { cwd: directory, firstParent: true })).toEqual([
      "pr-change-one.txt",
      "pr-change-two.txt",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  [
    "synthetic-parent-lookup-failed",
    {
      firstParent: true,
      exec: () => {
        throw new Error("rev-list unavailable");
      },
    },
  ],
  ["synthetic-parent-lookup-empty", { firstParent: true, exec: () => "" }],
  [
    "merge-base-failed",
    {
      exec: (_command, args) => {
        if (args[0] === "merge-base") throw new Error("merge-base unavailable");
        return "";
      },
    },
  ],
  ["merge-base-empty", { exec: (_command, args) => (args[0] === "merge-base" ? "" : "") }],
  [
    "diff-failed",
    {
      exec: (_command, args) => {
        if (args[0] === "merge-base") return "abc123\n";
        throw new Error("diff unavailable");
      },
    },
  ],
  ["diff-empty", { exec: (_command, args) => (args[0] === "merge-base" ? "abc123\n" : "") }],
])("widens to full scope when %s prevents PR-owned change derivation", (reason, fixture) => {
  const result = resolveChangeScope("base", "head", {
    ...fixture,
    execFileSync: fixture.exec,
    workspaces: [],
    baseDir: process.cwd(),
  });

  expect(result.fallbackReason).toBe(reason);
  expect(result.scope).toMatchObject({
    changedFiles: [],
    requiredProofSelectionMode: unavailableChangeSetSelectionMode,
    localChecksRequired: true,
    unitTestsRequired: true,
    dbTestsRequired: true,
    e2eTestsRequired: true,
    integrationRiskRequired: true,
    buildRequired: true,
    dockerImageRequired: true,
    terraformRequired: true,
    workflowLintRequired: true,
    deployRequired: true,
    clusterPreviewRequired: true,
    composeSmokeRequired: true,
  });
  expect(toOutputMap(result.scope).integration_risk_reason).toContain(reason);
});

it.each([
  [
    "synthetic-parent-lookup-failed",
    {
      firstParent: true,
      exec: () => {
        throw new Error("rev-list unavailable");
      },
    },
  ],
  ["synthetic-parent-lookup-empty", { firstParent: true, exec: () => "" }],
  [
    "merge-base-failed",
    {
      exec: (_command, args) => {
        if (args[0] === "merge-base") throw new Error("merge-base unavailable");
        return "";
      },
    },
  ],
  ["merge-base-empty", { exec: (_command, args) => (args[0] === "merge-base" ? "" : "") }],
  [
    "diff-failed",
    {
      exec: (_command, args) => {
        if (args[0] === "merge-base") return "abc123\n";
        throw new Error("diff unavailable");
      },
    },
  ],
  ["diff-empty", { exec: (_command, args) => (args[0] === "merge-base" ? "abc123\n" : "") }],
  ["diff-invalid", { exec: (_command, args) => (args[0] === "merge-base" ? "abc123\n" : null) }],
  ["scope-derivation-failed", { unexpectedError: true }],
])("canonical proof sets: round-trips unavailable selection for %s", (reason, fixture) => {
  withProofRepository(({ baseDir, testPath, write }) => {
    write("bounded-contexts/buyer/package.json", { name: "@chase-sets/buyer" });
    const workspaces = listWorkspacePackages({ repoRoot: baseDir, roots: ["bounded-contexts"] });
    expect(workspaces).toHaveLength(2);
    const options = { ...fixture, execFileSync: fixture.exec, workspaces, baseDir };
    if (fixture.unexpectedError) {
      Object.defineProperty(options, "cwd", {
        get() {
          throw new Error("synthetic unexpected derivation error");
        },
      });
    }
    const result = resolveChangeScope("base", "head", options);
    expect(result.fallbackReason).toBe(reason);
    const output = toGithubOutputMap(result.scope);
    const scope = JSON.parse(output.scope_json);
    const expected = [{ version: 1, ownerContext: "seller", proofSetId: "seller.control", path: testPath }];
    expect(scope.changedFiles).toEqual([]);
    expect(scope.affectedWorkspaces).toEqual(["@chase-sets/buyer", "@chase-sets/seller"]);
    expect(scope.requiredProofSelectionMode).toBe(unavailableChangeSetSelectionMode);
    expect(scope.requiredProofPaths).toEqual(expected);
    const validation = {
      pathsJson: output.required_proof_paths_json,
      changedFiles: JSON.parse(output.changed_files_json),
      selectionMode: scope.requiredProofSelectionMode,
      baseDir,
    };
    const paths = validateRequiredProofPaths(validation);
    expect(paths).toEqual(expected);
    expect(canonicalProofCommands(paths, baseDir)[0].slice(7)).toEqual(["features/control.test.ts"]);
    expect(() => requireCanonicalProofResult(paths, "success")).not.toThrow();
    for (const result of ["skipped", "failure", "cancelled"]) {
      expect(() => requireCanonicalProofResult(paths, result)).toThrow(/required job/);
    }
    expect(() => validateRequiredProofPaths({ ...validation, pathsJson: "[]" })).toThrow(/stale or different/);
    expect(() => validateRequiredProofPaths({ ...validation, selectionMode: undefined })).toThrow(/stale or different/);
  });
});

it("canonical proof sets: shares fallback validation before run and require-result", () => {
  const { scope } = resolveChangeScope("synthetic-base", "synthetic-head", {
    execFileSync() {
      throw new Error("synthetic unavailable change set");
    },
  });
  const env = {
    ...process.env,
    REQUIRED_PROOF_PATHS_JSON: JSON.stringify(scope.requiredProofPaths),
    CHANGED_FILES_JSON: JSON.stringify(scope.changedFiles),
    REQUIRED_PROOF_SELECTION_MODE: scope.requiredProofSelectionMode,
    CANONICAL_PROOF_RESULT: "success",
  };
  const cli = (mode, override = {}) =>
    spawnSync(process.execPath, ["scripts/lib/context-proof-sets.mjs", mode], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...env, ...override },
    });
  expect(scope.requiredProofPaths).toEqual(settlementProofPaths);
  expect(cli("require-result").status).toBe(0);
  for (const mode of ["run", "require-result"]) {
    const result = cli(mode, { REQUIRED_PROOF_PATHS_JSON: "[]" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("stale or different canonical proof paths");
    expect(result.stdout).not.toContain("Canonical proof invocation");
  }
});

it("canonical proof sets: retains source-context validation for the fallback inventory", () => {
  withProofRepository(({ baseDir, write }) => {
    write("bounded-contexts/invalid_context/package.json", { name: "@chase-sets/invalid_context" });
    expect(() =>
      resolveRequiredProofPaths({ changedFiles: [], selectionMode: unavailableChangeSetSelectionMode, baseDir }),
    ).toThrow(/invalid source context/);
  });
});

it("canonical proof sets: keeps an ordinary unrelated empty selection valid", () => {
  expect(
    validateRequiredProofPaths({
      pathsJson: "[]",
      changedFiles: ["bounded-contexts/identity/api.ts"],
      baseDir: repoRoot,
    }),
  ).toEqual([]);
  expect(resolveRequiredProofPaths({ changedFiles: [], baseDir: repoRoot })).toEqual([]);
  expect(() => requireCanonicalProofResult([], "skipped")).not.toThrow();
  for (const selectionMode of ["unknown", null, 1]) {
    expect(() => resolveRequiredProofPaths({ changedFiles: [], selectionMode })).toThrow(
      /unsupported proof selection mode/,
    );
  }
  expect(() =>
    resolveRequiredProofPaths({
      changedFiles: ["bounded-contexts/settlement/api.ts"],
      selectionMode: unavailableChangeSetSelectionMode,
    }),
  ).toThrow(/must retain empty changed paths/);
});

it("enables first-parent scope for both hosted PR merge events", () => {
  const workflow = readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8");
  expect(workflow).toContain("CHANGE_SCOPE_EVENT_NAME: ${{ github.event_name }}");
  expect(workflow).toContain("node ./scripts/change-scope.mjs hosted-github-output");
  expect(workflow).not.toContain('first_parent="--first-parent"');
});

it("resolves hosted event inputs without inline workflow shell", () => {
  const git = (args) => {
    if (args[0] === "rev-parse") return "main-head";
    if (args[0] === "rev-list") return "root-head";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  expect(
    resolveHostedChangeScopeArgs({
      eventName: "pull_request",
      pullRequestBase: "base-pr",
      sha: "head-pr",
      execGit: git,
    }),
  ).toEqual({ base: "base-pr", head: "head-pr", firstParent: true });
  expect(
    resolveHostedChangeScopeArgs({
      eventName: "merge_group",
      mergeGroupBase: "base-merge",
      mergeGroupHead: "head-merge",
      sha: "fallback-sha",
      execGit: git,
    }),
  ).toEqual({ base: "base-merge", head: "head-merge", firstParent: true });
  expect(resolveHostedChangeScopeArgs({ eventName: "push", before: "0", sha: "head-push", execGit: git })).toEqual({
    base: "root-head",
    head: "head-push",
    firstParent: false,
  });
  expect(resolveHostedChangeScopeArgs({ eventName: "push", before: "", sha: "head-push", execGit: git })).toEqual({
    base: "main-head",
    head: "head-push",
    firstParent: false,
  });
});

async function importChangeScopeVariant(source, e2eSpecifier) {
  const directory = mkdtempSync(path.join(tmpdir(), "change-scope-mutant-"));
  for (const specifier of [
    "./e2e-suites.mjs",
    "./lib/repo.mjs",
    "./lib/risk-policy-v1.mjs",
    "./lib/context-proof-sets.mjs",
    "./lib/discovery-suggestion-parity-scope.mjs",
    "./lib/platform-pr-db-scope.mjs",
  ]) {
    const quoted = JSON.stringify(specifier);
    if (!source.includes(quoted)) throw new Error(`Mutant source no longer imports ${specifier}`);
    source = source.replace(
      quoted,
      JSON.stringify(
        specifier === "./e2e-suites.mjs" && e2eSpecifier
          ? e2eSpecifier
          : pathToFileURL(path.join(repoRoot, "scripts", specifier)).href,
      ),
    );
  }
  const file = path.join(directory, "change-scope.mjs");
  writeFileSync(file, source);
  try {
    return await import(`${pathToFileURL(file).href}?mutant=${Date.now()}-${Math.random()}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("kills a source mutant that removes unavailable-scope widening", async () => {
  const source = readFileSync(path.join(repoRoot, "scripts/change-scope.mjs"), "utf8");
  const mutation = "scope: fullScopeForUnavailableChangeSet(workspaces, reason, baseDir),";
  const mutatedSource = source.replace(mutation, "scope: classifyChanges({ changedFiles: [], workspaces, baseDir }),");
  expect(mutatedSource).not.toBe(source);
  const mutant = await importChangeScopeVariant(mutatedSource);
  const result = mutant.resolveChangeScope("base", "head", {
    execFileSync: (_command, args) => {
      if (args[0] === "merge-base") return "abc123\n";
      throw new Error("diff unavailable");
    },
    workspaces: [],
    baseDir: process.cwd(),
  });

  expect(result.fallbackReason).toBe("diff-failed");
  expect(result.scope.unitTestsRequired).toBe(false);
  expect(
    resolveChangeScope("base", "head", {
      execFileSync: (_command, args) => {
        if (args[0] === "merge-base") return "abc123\n";
        throw new Error("diff unavailable");
      },
      workspaces: [],
      baseDir: process.cwd(),
    }).scope.unitTestsRequired,
  ).toBe(true);
});

it("kills a source mutant that lets an empty diff narrow the PR scope", async () => {
  const source = readFileSync(path.join(repoRoot, "scripts/change-scope.mjs"), "utf8");
  const mutation = "if (changedFiles.length === 0)";
  const mutatedSource = source.replace(mutation, "if (changedFiles.length < 0)");
  expect(mutatedSource).not.toBe(source);
  const mutant = await importChangeScopeVariant(mutatedSource);
  const emptyDiff = {
    execFileSync: (_command, args) => (args[0] === "merge-base" ? "abc123\n" : ""),
    workspaces: [],
    baseDir: process.cwd(),
  };

  expect(mutant.resolveChangeScope("base", "head", emptyDiff).fallbackReason).toBe(null);
  expect(resolveChangeScope("base", "head", emptyDiff).fallbackReason).toBe("diff-empty");
});

it("keeps fallback notices off json stdout", () => {
  const args = ["scripts/change-scope.mjs", "json", "--base=HEAD", "--head=HEAD"];
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8" });

  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).integrationRiskReason).toContain("diff-empty");
  expect(result.stderr).toContain("Change-scope derivation fallback: diff-empty");
});

it("kills a source mutant that sends the fallback notice to json stdout", () => {
  const source = readFileSync(path.join(repoRoot, "scripts/change-scope.mjs"), "utf8");
  const mutatedSource = source.replace(
    "console.error(`Change-scope derivation fallback:",
    "console.log(`Change-scope derivation fallback:",
  );
  expect(mutatedSource).not.toBe(source);
  const mutantPath = path.join(repoRoot, "scripts", `.change-scope-mutant-${process.pid}-${Date.now()}.mjs`);
  writeFileSync(mutantPath, mutatedSource, "utf8");
  try {
    const result = spawnSync(process.execPath, [mutantPath, "json", "--base=HEAD", "--head=HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(() => JSON.parse(result.stdout)).toThrow();
  } finally {
    rmSync(mutantPath, { force: true });
  }
});

describe("shared E2E setup selection", () => {
  const workspaces = listWorkspacePackages({ repoRoot });
  const setupPaths = [".github/workflows/platform-pr.yml", "scripts/playwright-chromium-install.mjs"];
  // admin_auth was the shortest Chromium suite until it retired with admin-web; Agent Apps is now.
  const setupSuite = "agent_apps";
  const nearMisses = [
    "scripts/playwright-chromium-install.test.mjs",
    ".github/workflows/platform-pr.yaml",
    ".github/workflows/platform-pr-scope.yml",
    "scripts/install-playwright-chromium.sh",
    "scripts/install-playwright-chromium.test.mjs",
    "scripts/provider-browser-install-timeout.mjs",
    ".github/workflows/playwright-chromium-install-diagnostics.yml",
    "README.md",
    "scripts/clean-logs.mjs",
    ".github/workflows/platform-coverage.yml",
  ];
  const classifierSource = readFileSync("scripts/change-scope.mjs", "utf8");
  const selectorSource = readFileSync("scripts/e2e-suites.mjs", "utf8");
  async function loadSelectorClassifier(source) {
    const directory = mkdtempSync(path.join(tmpdir(), "setup-e2e-selector-"));
    const file = path.join(directory, "e2e-suites.mjs");
    writeFileSync(
      file,
      source.replace(
        '"./lib/risk-policy-v1.mjs"',
        JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts/lib/risk-policy-v1.mjs")).href),
      ),
    );
    try {
      const variant = await importChangeScopeVariant(
        classifierSource.replace(
          'const rootDir = fileURLToPath(new URL("../", import.meta.url));',
          `const rootDir = ${JSON.stringify(repoRoot)};`,
        ),
        pathToFileURL(file).href,
      );
      return { ...variant, classifyChanges: (options) => variant.classifyChanges({ workspaces, ...options }) };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  const inputs = [[setupPaths[0]], [setupPaths[1]], setupPaths];
  function assertSelected(classifier, changedFiles, options = {}) {
    const scope = classifier.classifyChanges({ changedFiles, workspaces, ...options });
    expect(scope.e2eSuiteIds).toEqual([setupSuite]);
    expect(scope.e2eTestsRequired).toBe(true);
    expect(classifier.toOutputMap(scope)).toMatchObject({
      e2e_tests: "true",
      e2e_suites: setupSuite,
      e2e_suites_json: JSON.stringify([setupSuite]),
      e2e_suite_batches_json: JSON.stringify([setupSuite]),
    });
    for (const mode of ["pull-request", "merge-group"]) {
      const plan = createCiGatePlan({ mode, labels: [], provenance: "same-repository", scope });
      expect(plan.gates.find(({ id }) => id === "e2e-tests")).toMatchObject({
        selection: "REQUIRED",
        e2eBatches: [setupSuite],
      });
      expect(ciGatePlanOutputMap(plan).e2e_tests_required).toBe("true");
    }
  }

  it("selects each setup path and their union once, independent of order and duplicates", () => {
    for (const paths of [...inputs, [...setupPaths].reverse(), [...setupPaths, ...setupPaths]]) {
      assertSelected({ classifyChanges, toOutputMap }, paths);
    }
  });

  it.each(
    inputs.flatMap((paths) =>
      ["add", "modify", "delete", "rename-away", "rename-to"].map((operation) => ({ paths, operation })),
    ),
  )(
    "discovers $operation $paths through real Git and first-parent synthetic merges",
    { timeout: REPOSITORY_SCAN_TEST_TIMEOUT_MS },
    ({ paths, operation }) =>
      withGitRepository(({ baseDir, git, write, commit, workspaces }) => {
        const destinations = paths.map((file) => `${file}.unowned`);
        if (operation === "rename-to") destinations.forEach((file) => write(file, "Synthetic setup baseline\n"));
        else if (operation !== "add") paths.forEach((file) => write(file, "Synthetic setup baseline\n"));
        const eventBase = commit();
        git("branch", "pr");
        write("deployables/marketplace/app/root.tsx", "Synthetic unrelated main advance\n");
        commit();
        git("switch", "pr");
        for (const [index, file] of paths.entries()) {
          if (operation === "delete") git("rm", file);
          else if (operation === "rename-away") git("mv", file, destinations[index]);
          else if (operation === "rename-to") {
            mkdirSync(path.dirname(path.join(baseDir, file)), { recursive: true });
            git("mv", destinations[index], file);
          } else write(file, "Synthetic setup changed\n");
        }
        const head = commit();
        const expected = [...paths, ...(operation.startsWith("rename") ? destinations : [])].sort();
        expect(listChangedFiles(eventBase, head, { cwd: baseDir })).toEqual(expected);
        git("switch", "main");
        git("-c", "commit.gpgsign=false", "merge", "--no-ff", "--quiet", "--no-edit", "pr");
        const merge = git("rev-parse", "HEAD");
        expect(git("rev-list", "--parents", "-n", "1", merge).split(/\s+/)).toHaveLength(3);
        const discovered = listChangedFiles(eventBase, merge, { cwd: baseDir, firstParent: true });
        expect(discovered).toEqual(expected);
        assertSelected({ classifyChanges, toOutputMap }, discovered, { baseDir, workspaces });
      }),
  );

  it("adds the setup suite to what a change selects anyway, and not to a near miss", () => {
    const both = (changedFiles) => classifyChanges({ changedFiles: [...changedFiles, ...setupPaths], workspaces });
    const auth = ["bounded-contexts/auth/features/auth/api/route.ts"];
    expect(classifyChanges({ changedFiles: auth, workspaces }).e2eSuiteIds).toEqual([]);
    expect(both(auth)).toMatchObject({
      e2eSuiteIds: [setupSuite],
      cortenMarketplaceBrowserRequired: true,
      cortenAdminBrowserRequired: true,
    });
    const operator = "deployables/tcgplayer-operator-extension/package.json";
    expect(both([operator]).e2eSuiteIds).toEqual([setupSuite, "tcgplayer_operator_extension"]);
    for (const file of nearMisses) {
      expect(classifyChanges({ changedFiles: [file], workspaces }).e2eSuiteIds, file).toEqual([]);
    }
  });

  it("kills removal of either setup mapping, which leaves the other mapping and every near miss as they are", async () => {
    for (const removed of setupPaths) {
      const mutantSource = selectorSource.replace(`normalized === "${removed}"`, "false");
      expect(mutantSource).not.toBe(selectorSource);
      const mutant = await loadSelectorClassifier(mutantSource);
      expect(() => assertSelected(mutant, [removed])).toThrow();
      expect(mutant.classifyChanges({ changedFiles: [removed] }).e2eSuiteIds).toEqual([]);
      assertSelected(
        mutant,
        setupPaths.filter((file) => file !== removed),
      );
      for (const file of nearMisses)
        expect(mutant.classifyChanges({ changedFiles: [file] })).toEqual(
          classifyChanges({ changedFiles: [file], workspaces }),
        );
    }
  });
});

function importPathFixtureHistory(directory, commits, parentMarks = {}) {
  const git = (args, input) => execFileSync("git", args, { cwd: directory, input, encoding: "utf8", timeout: 30_000 });
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}`;
  const refs = commits.map((_, index) => `refs/heads/path-fixture-${index + 1}`);
  const stream = commits.flatMap((changes, index) => {
    const [firstParent, ...mergeParents] = parentMarks[index + 1] ?? (index > 0 ? [index] : []);
    return [
      `commit ${refs[index]}`,
      `mark :${index + 1}`,
      "committer Scope fixture <scope@example.invalid> 1700000000 +0000",
      data("Synthetic path operation"),
      ...(firstParent === undefined ? [] : [`from :${firstParent}`]),
      ...mergeParents.map((parent) => `merge :${parent}`),
      ...changes.map(([file, content]) =>
        content === null ? `D ${JSON.stringify(file)}` : `M 100644 inline ${JSON.stringify(file)}\n${data(content)}`,
      ),
    ];
  });
  git(["init", "--quiet"]);
  git(["fast-import", "--quiet"], `${stream.join("\n")}\n`);
  return refs;
}

const googleMerchantProviderChangeCorpus = [
  {
    operation: "modified",
    changedFiles: ["infrastructure/google-merchant/index.ts"],
    reason: "provider workspace remains selected for a modified adapter path",
  },
  {
    operation: "added",
    changedFiles: ["infrastructure/google-merchant/config.ts"],
    reason: "provider workspace remains selected for an added adapter path",
  },
  {
    operation: "deleted",
    changedFiles: ["infrastructure/google-merchant/auth.ts"],
    reason: "provider workspace remains selected for a deleted adapter path",
  },
  {
    operation: "renamed",
    changedFiles: [
      "deployables/platform-worker/src/google-merchant-client.ts",
      "infrastructure/google-merchant/index.ts",
    ],
    reason: "both sides of the provider move remain in the selected scope",
  },
];

it.each(googleMerchantProviderChangeCorpus)(
  "keeps Google Merchant scope for $operation changes",
  ({ changedFiles, reason }) => {
    const scope = classifyChanges({ changedFiles });
    expect(scope.affectedWorkspaces, reason).toContain("@chase-sets/google-merchant");
    expect(scope.affectedWorkspaces, reason).toContain("@chase-sets/app-platform-worker");
    expect(scope.unitTestsRequired, reason).toBe(true);
    expect(scope.dbTestsRequired, reason).toBe(true);
  },
);

it("does not select the Google Merchant workspace for an infrastructure path lookalike", () => {
  const scope = classifyChanges({ changedFiles: ["infrastructure/google-merchant-notes/index.ts"] });
  expect(scope.affectedWorkspaces).not.toContain("@chase-sets/google-merchant");
});

it.each(["sidecar-only", "renamed-source", "removed-source"])(
  "lost-update selection survives real Git %s changes",
  (kind) => {
    const directory = mkdtempSync(path.join(tmpdir(), "lost-update-selection-"));
    const source = "bounded-contexts/pricing/features/market-estimates/read-model/queries.ts";
    const sidecar = `${source}.lost-update-exceptions.json`;
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
        cwd: directory,
        encoding: "utf8",
        timeout: 10000,
      });
    try {
      git("init", "--quiet", "--initial-branch=main");
      mkdirSync(path.dirname(path.join(directory, source)), { recursive: true });
      writeFileSync(path.join(directory, source), "const sql = `DELETE FROM rows WHERE id = $1`;\n");
      writeFileSync(path.join(directory, sidecar), "[]\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "seed owner pair");
      const base = git("rev-parse", "HEAD").trim();
      if (kind === "sidecar-only") writeFileSync(path.join(directory, sidecar), "[{}]\n");
      else if (kind === "removed-source") git("rm", source, sidecar);
      else {
        mkdirSync(path.join(directory, "archive"));
        git("mv", source, "archive/queries.ts");
        git("mv", sidecar, "archive/queries.ts.lost-update-exceptions.json");
      }
      git("add", ".");
      git("commit", "--quiet", "-m", kind);
      const changedFiles = listChangedFiles(base, "HEAD", { cwd: directory });
      expect(changedFiles).toContain(sidecar);
      if (kind !== "sidecar-only") expect(changedFiles).toContain(source);
      expect(selectVerifyStaticGuardTests({ changedFiles })).toContain(
        "scripts/check-structure/lost-update-write-guard.test.mjs",
      );
      expect(classifyChanges({ changedFiles }).changedFiles).toContain(sidecar);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

const contextMetadataRisk = "Bounded-context metadata, including event subscriptions, changed";
const compositionRisk = "Cross-context subscription or runtime composition changed";
const integrationRiskCases = [
  ["modified", "bounded-contexts/pricing/context.json", contextMetadataRisk],
  ["added", "bounded-contexts/pricing/context.json", contextMetadataRisk],
  ["removed", "bounded-contexts/pricing/context.json", contextMetadataRisk],
  ["removed", "infrastructure/platform-runtime/runtime.ts", compositionRisk],
  ["modified", "infrastructure/platform-runtime/runtime.test.ts", compositionRisk],
  ["added", "infrastructure/platform-runtime/README.md", compositionRisk],
  ["removed", "infrastructure/bounded-context-runtime/compose.test.ts", compositionRisk],
  ["modified", "infrastructure/bounded-context-runtime/docs/composition.md", compositionRisk],
  ["modified", "deployables/platform-worker/src/context-registry.ts", compositionRisk],
  ["modified", "deployables/platform-api/src/context-registry.ts", compositionRisk],
  ["modified", "deployables/marketplace/app/context-registry.ts", compositionRisk],
  ["renamed", "infrastructure/platform-runtime/legacy-runtime.ts", compositionRisk, "archive/legacy-runtime.ts"],
  ["modified", "deployables/admin-web/app/admin-root-shell.tsx", "Shared application shell or router changed"],
  ["modified", "packages/design-system/src/components/actions/navigation-menu.tsx", "Design-system navigation changed"],
  ["modified", "contracts/primitives/typed-ids.ts", null],
  ["added", "contracts/http/client.ts", null],
  ["modified", "docs/runbooks/integration-risk.md", null],
  // Moved out of the runtime, a file no longer composes contexts.
  ["renamed", "archive/legacy-runtime.ts", null, "infrastructure/platform-runtime/legacy-runtime.ts"],
];

const schedulerOwnedArtifacts = [
  "scripts/run-workspaces.mjs",
  "scripts/run-workspaces.test.mjs",
  "scripts/workspace-test-duration-hints-v1.json",
];

// Paths that carry the scheduler's filename vocabulary without being members of
// the frozen set above. They are planted, not real repository files: the point
// is that selection is exact-path set membership, so a near-miss name must
// classify exactly like any other unrelated script.
const schedulerVocabularyLookalikePaths = [
  "scripts/run-workspaces-report.mjs",
  "scripts/lib/run-workspaces-support.mjs",
  "scripts/fixtures/run-workspaces-legacy-v1.json",
  "scripts/workspace-test-duration-hints-v2.json",
];

const publicPresenceWorkspaceName = "@chase-sets/public-presence";

// What a change to runtime code needs beyond the checks every change gets.
const checksOnly = ["localChecksRequired", "unitTestsRequired"];
const runtimeChange = [
  ...checksOnly,
  "dbTestsRequired",
  "buildRequired",
  "dockerImageRequired",
  "deployRequired",
  "composeSmokeRequired",
];
const servedInBrowsers = ["cortenMarketplaceBrowserRequired", "cortenAdminBrowserRequired"];
const workflowChange = [
  "localChecksRequired",
  "dbTestsRequired",
  "e2eTestsRequired",
  "workflowLintRequired",
  "clusterPreviewRequired",
];

// One row per kind of change. `flags` names every flag that is on, so a flag that turns on or off without a
// reason fails its row. `affected` is "all" for the whole repository, or the exact list; `direct` names what the
// changed files themselves touch beside Public Presence, for changes whose dependents also run.
const changeKinds = [
  { name: "nothing", changedFiles: [], flags: [], affected: [] },
  { name: "blank paths", changedFiles: ["", "./"], flags: [], affected: [] },
  {
    name: "a readme",
    changedFiles: ["README.md"],
    flags: ["docsOnly", ...checksOnly],
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "a rollout policy runbook",
    changedFiles: ["docs/runbooks/release-process-evolution.md"],
    flags: ["docsOnly", ...checksOnly, "exposurePostureChanged"],
    exposure: ["rollout-policy"],
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "an ordinary script and its test",
    changedFiles: ["scripts/change-scope.mjs", "scripts/change-scope.test.mjs"],
    flags: checksOnly,
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "the DB test preflight",
    changedFiles: ["scripts/db-test-preflight.mjs"],
    flags: checksOnly,
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "a context's documentation",
    changedFiles: ["bounded-contexts/identity/GLOSSARY.md"],
    flags: checksOnly,
    affected: ["@chase-sets/identity", publicPresenceWorkspaceName],
  },
  {
    name: "a context's unit test",
    changedFiles: ["bounded-contexts/marketplace/features/listings/api/runtime.test.ts"],
    flags: checksOnly,
    affected: ["@chase-sets/marketplace", publicPresenceWorkspaceName],
  },
  {
    name: "a context's runtime",
    changedFiles: ["bounded-contexts/identity/api.ts"],
    flags: runtimeChange,
    direct: ["@chase-sets/identity"],
  },
  {
    name: "a context's runtime that sets tax",
    changedFiles: ["bounded-contexts/ordering/features/tax-quotes/domain/tax-quote.ts"],
    flags: [...runtimeChange, "exposurePostureChanged"],
    exposure: ["live-money-provider", "tax-posture"],
    direct: ["@chase-sets/ordering"],
  },
  {
    name: "a context's reconciliation of money",
    changedFiles: [
      "bounded-contexts/settlement/features/liability-reconciliation/read-model/liability-reconciliation.ts",
    ],
    flags: [...runtimeChange, "exposurePostureChanged"],
    exposure: ["live-money-provider"],
    direct: ["@chase-sets/settlement"],
  },
  {
    name: "a context's seed",
    changedFiles: ["bounded-contexts/catalog/features/source-observations/api/seed.ts"],
    flags: [...runtimeChange, ...servedInBrowsers],
    direct: ["@chase-sets/catalog"],
  },
  {
    name: "a context's provider import",
    changedFiles: [
      "bounded-contexts/catalog/features/source-observations/api/source-observation-provider-import-runtime.ts",
    ],
    flags: [...runtimeChange, ...servedInBrowsers],
    direct: ["@chase-sets/catalog"],
  },
  {
    name: "a context's browser extension protocol",
    changedFiles: ["bounded-contexts/catalog/features/operator-session/domain/extension/protocol.ts"],
    flags: [...runtimeChange, "e2eTestsRequired"],
    suites: ["tcgplayer_operator_extension"],
    direct: ["@chase-sets/catalog"],
  },
  {
    name: "a context's metadata",
    changedFiles: ["bounded-contexts/pricing/context.json"],
    flags: [...runtimeChange, "integrationRiskRequired", "cortenPilotCheckRequired"],
    direct: ["@chase-sets/app-platform-api", "@chase-sets/platform-runtime", "@chase-sets/pricing"],
  },
  {
    name: "a provider adapter",
    changedFiles: ["infrastructure/stripe-payments/index.ts"],
    flags: runtimeChange,
    direct: ["@chase-sets/stripe-payments"],
  },
  {
    name: "a shared contract",
    changedFiles: ["contracts/provider-credentials/index.ts"],
    flags: runtimeChange,
    direct: ["@chase-sets/provider-credentials"],
  },
  {
    name: "the API's bootstrap",
    changedFiles: ["deployables/platform-api/src/bootstrap.ts"],
    flags: [...runtimeChange, ...servedInBrowsers],
    affected: ["@chase-sets/app-platform-api", publicPresenceWorkspaceName],
  },
  {
    name: "a script of a deployable that has DB tests",
    changedFiles: ["deployables/platform-api/scripts/check-bootstrap-db-enrollment.mjs"],
    flags: [...runtimeChange, ...servedInBrowsers],
    affected: ["@chase-sets/app-platform-api", publicPresenceWorkspaceName],
  },
  {
    name: "the shared Vitest configuration",
    changedFiles: ["vitest.shared.mjs"],
    flags: [...checksOnly, "dbTestsRequired"],
    affected: "all",
  },
  // An empty workspace list with DB tests on is how the DB jobs know to run every DB workspace.
  {
    name: "the PR workflow",
    changedFiles: [".github/workflows/platform-pr.yml"],
    flags: workflowChange,
    suites: ["agent_apps"],
    affected: [],
  },
  {
    name: "the PR workflow with files no workspace owns",
    changedFiles: [".github/workflows/platform-pr.yml", "README.md", "scripts/verify-static-surfaces.mjs"],
    flags: workflowChange,
    suites: ["agent_apps"],
    affected: [],
  },
  {
    name: "the PR workflow with a context's documentation",
    changedFiles: [".github/workflows/platform-pr.yml", "bounded-contexts/identity/GLOSSARY.md"],
    flags: [...workflowChange, "unitTestsRequired"],
    suites: ["agent_apps"],
    affected: ["@chase-sets/identity", publicPresenceWorkspaceName],
  },
  {
    name: "the PR workflow with the workspace scheduler",
    changedFiles: [".github/workflows/platform-pr.yml", "scripts/db-test-preflight.mjs", "scripts/run-workspaces.mjs"],
    flags: [...workflowChange, "unitTestsRequired"],
    suites: ["agent_apps"],
    affected: "all",
  },
  {
    name: "a Helm value",
    changedFiles: ["infrastructure/helm/platform/values.yaml"],
    flags: [...checksOnly, "workflowLintRequired", "deployRequired", "clusterPreviewRequired"],
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "the platform's Terraform",
    changedFiles: ["infrastructure/digitalocean/platform/main.tf"],
    flags: [...checksOnly, "terraformRequired", "deployRequired", "clusterPreviewRequired"],
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "a deployment script",
    changedFiles: ["scripts/platform-kubernetes-deployment.mjs"],
    flags: [...checksOnly, "terraformRequired", "deployRequired", "clusterPreviewRequired"],
    affected: [publicPresenceWorkspaceName],
  },
  {
    name: "the workspace scheduler with a Helm value",
    changedFiles: ["infrastructure/helm/platform/values.yaml", "scripts/run-workspaces.mjs"],
    flags: [...checksOnly, "dbTestsRequired", "workflowLintRequired", "deployRequired", "clusterPreviewRequired"],
    affected: "all",
  },
];

function workspaceWithScripts(baseDir, root, dirName, name, scripts) {
  return {
    name,
    dir: path.join(baseDir, root, dirName),
    dirName,
    root,
    packageJson: { name, dependencies: {}, scripts },
  };
}

function workspace(baseDir, root, dirName, name, dependencies = {}, chaseSets) {
  return {
    name,
    dir: path.join(baseDir, root, dirName),
    dirName,
    root,
    packageJson: {
      name,
      dependencies,
      chaseSets,
    },
  };
}

function withGitRepository(check) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "change-scope-git-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.autocrlf=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: baseDir, encoding: "utf8", windowsHide: true },
    ).trim();
  const write = (file, content) => {
    const target = path.join(baseDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const commit = () => {
    git("add", "--all");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Synthetic change-scope operation");
    return git("rev-parse", "HEAD");
  };
  const workspaces = [
    workspace(baseDir, "bounded-contexts", "catalog", "@test/catalog"),
    workspace(baseDir, "deployables", "platform-api", "@test/platform-api"),
  ];
  try {
    git("init", "--quiet", "--initial-branch=main");
    git("config", "diff.renames", "true");
    write("README.md", "Synthetic repository\n");
    return check({ baseDir, git, write, commit, workspaces });
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

// Files Public Presence's tests cite or read without owning them, and files it has nothing to do with: its unit
// tests run for every change.
const publicPresenceReaderInputs = [
  "bounded-contexts/identity/api.ts",
  "bounded-contexts/pricing/features/repricing-engine/api/runtime.ts",
  "bounded-contexts/identity/GLOSSARY.md",
  "bounded-contexts/authenticity/README.md",
  "bounded-contexts/marketplace/features/listings/api/runtime.test.ts",
  "scripts/clean-logs.mjs",
  "README.md",
  "docs/runbooks/release-process-evolution.md",
];

const publicPresenceCitationFenceInputs = [
  "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.ts",
  "bounded-contexts/public-presence/features/policies/domain/privacy-policy.ts",
  "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.test.ts",
  "scripts/verify-static-surfaces.mjs",
];

function publicPresenceOccurrences(names) {
  return names.filter((name) => name === publicPresenceWorkspaceName).length;
}

function batchDurationSeconds(batch) {
  return batch
    .split(",")
    .filter(Boolean)
    .reduce((total, suiteId) => total + estimatedE2eSuiteDurationSeconds(suiteId), 0);
}

describe("change-scope", () => {
  it("runs a kept Corten marketplace browser spec in the Corten marketplace job only", () => {
    const scope = classifyChanges({ changedFiles: ["deployables/corten-pilot/e2e/critical-flows.spec.ts"] });
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.e2eTestsRequired).toBe(false);
    expect(scope.e2eSuiteIds).toEqual([]);
  });
  it("selects the Chromium authority caller for package and connector-client changes", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const extension = workspaceWithScripts(
      baseDir,
      "deployables",
      "tcgplayer-connector-extension",
      "@chase-sets/app-tcgplayer-connector-extension",
      { test: "test", "test:chromium": "test:chromium" },
    );
    for (const changedFile of [
      "deployables/tcgplayer-connector-extension/src/background.ts",
      "bounded-contexts/channels/features/connector-client/domain/identity.ts",
    ]) {
      const scope = classifyChanges({
        baseDir,
        changedFiles: [changedFile],
        workspaces: [extension, workspace(baseDir, "bounded-contexts", "channels", "@chase-sets/channels")],
      });
      expect(scope.e2eSuiteIds, changedFile).toEqual(["tcgplayer_connector_extension"]);
      expect(scope.e2eTestsRequired, changedFile).toBe(true);
    }
  });

  it.each(publicPresenceCitationFenceInputs)("selects public-presence for citation fence input %s", (file) => {
    const scope = classifyChanges({ changedFiles: [file] });
    expect(publicPresenceOccurrences(scope.affectedWorkspaces)).toBe(1);
    expect(scope.unitTestsRequired).toBe(true);
  });

  it.each(publicPresenceReaderInputs)("enrolls public-presence exactly once, test-only, for %s", (file) => {
    const scope = classifyChanges({ changedFiles: [file] });
    const output = toOutputMap(scope);
    expect(publicPresenceOccurrences(scope.affectedWorkspaces)).toBe(1);
    expect(publicPresenceOccurrences(output.affected_workspaces.split(","))).toBe(1);
    expect(publicPresenceOccurrences(JSON.parse(output.affected_workspaces_json))).toBe(1);
    expect(scope.directlyTestOnlyAffectedWorkspaces).toContain(publicPresenceWorkspaceName);
    expect(scope.runtimeAffectedWorkspaces).not.toContain(publicPresenceWorkspaceName);
    expect(scope.unitTestsRequired).toBe(true);
    expect(output.unit_tests).toBe("true");
  });

  it("requires DB tests for Public Presence's own DB proof only when its runtime or proof changes", () => {
    const workspaces = listWorkspacePackages({ repoRoot });
    const publicPresence = workspaces.find(({ name }) => name === publicPresenceWorkspaceName);
    expect(publicPresence.packageJson.scripts["test:db"]).toContain("promo-bar-legacy-claim-retirement.db.test.ts");
    const db = (changedFiles) => classifyChanges({ changedFiles, workspaces, baseDir: repoRoot }).dbTestsRequired;
    const citation = ["scripts/verify-static-surfaces.mjs"];
    expect(db(citation)).toBe(false);
    expect(db(["bounded-contexts/public-presence/features/promo-bar/api/seed.ts"])).toBe(true);
    expect(db(["bounded-contexts/public-presence/tests/promo-bar-legacy-claim-retirement.db.test.ts"])).toBe(true);
    expect(db([...citation, "bounded-contexts/inventory/features/import-batches/api/runtime.ts"])).toBe(true);
    const sweep = classifyChanges({
      changedFiles: [".github/workflows/platform-pr.yml"],
      workspaces,
      baseDir: repoRoot,
    });
    expect(sweep.dbTestsRequired).toBe(true);
    expect(sweep.affectedWorkspaces).toEqual([]);
  });

  it("treats a lockfile change as a runtime change of every workspace", () => {
    const workspaces = listWorkspacePackages({ repoRoot });
    const scope = classifyChanges({ changedFiles: ["pnpm-lock.yaml"], workspaces, baseDir: repoRoot });
    const on = Object.keys(scope).filter((key) => scope[key] === true);
    expect(on.sort()).toEqual([...runtimeChange, ...servedInBrowsers].sort());
    expect(scope.affectedWorkspaces).toEqual(workspaces.map(({ name }) => name));
  });

  it.each(changeKinds)(
    "requires for $name only what that change needs",
    ({ changedFiles, flags, suites = [], affected, direct, exposure = [] }) => {
      const workspaces = listWorkspacePackages({ repoRoot });
      const scope = classifyChanges({ changedFiles, workspaces, baseDir: repoRoot });
      const on = Object.keys(scope).filter((key) => scope[key] === true);
      expect(on.sort()).toEqual([...flags].sort());
      expect(scope.e2eSuiteIds).toEqual(suites);
      expect(scope.exposurePostureCategories).toEqual(exposure);
      if (direct) {
        const expected = [...direct, publicPresenceWorkspaceName];
        expect(scope.directlyAffectedWorkspaces).toEqual([...expected].sort());
        expect(scope.affectedWorkspaces).toEqual(expect.arrayContaining(expected));
      } else {
        expect(scope.affectedWorkspaces).toEqual(affected === "all" ? workspaces.map(({ name }) => name) : affected);
      }
      // Public Presence joins every nonempty list once, and never by itself makes a change need its runtime.
      const listed = scope.affectedWorkspaces.length > 0;
      expect(publicPresenceOccurrences(scope.affectedWorkspaces)).toBe(listed ? 1 : 0);
      expect(publicPresenceOccurrences(scope.directlyRuntimeAffectedWorkspaces)).toBe(0);
    },
  );

  it("enrolls public-presence for modified, added, deleted and both renamed paths from listChangedFiles", () => {
    const workspaces = listWorkspacePackages({ repoRoot });
    const temporary = mkdtempSync(path.join(tmpdir(), "change-scope-public-presence-"));
    const paths = [
      "bounded-contexts/identity/api.ts",
      "bounded-contexts/pricing/features/repricing-engine/api/runtime.ts",
      "bounded-contexts/identity/GLOSSARY.md",
      "scripts/clean-logs.mjs",
    ];
    const check = (base, head, expectedPaths) => {
      const changedFiles = listChangedFiles(base, head, { cwd: temporary });
      expect(changedFiles).toEqual([...expectedPaths].sort());
      for (const files of [changedFiles, ...changedFiles.map((file) => [file])]) {
        const scope = classifyChanges({ changedFiles: files, workspaces, baseDir: repoRoot });
        expect(scope.directlyTestOnlyAffectedWorkspaces, JSON.stringify(files)).toContain(publicPresenceWorkspaceName);
        expect(scope.unitTestsRequired, JSON.stringify(files)).toBe(true);
        expect(publicPresenceOccurrences(scope.affectedWorkspaces), JSON.stringify(files)).toBe(1);
      }
    };
    try {
      const files = (content) => paths.map((file) => [file, content]);
      const source = "bounded-contexts/identity/api.ts";
      const archive = "archive/identity-api.ts";
      const relocated = "bounded-contexts/pricing/features/repricing-engine/api/runtime-relocated.ts";
      const content = "Synthetic fixture added\n";
      const [base, modified, deleted, added, renamedOut, renamedIn] = importPathFixtureHistory(temporary, [
        files("Synthetic fixture baseline\n"),
        files("Synthetic fixture modified\n"),
        files(null),
        files(content),
        [
          [source, null],
          [archive, content],
        ],
        [
          [archive, null],
          [relocated, content],
        ],
      ]);
      check(base, modified, paths);
      check(modified, deleted, paths);
      check(deleted, added, paths);
      check(added, renamedOut, [archive, source]);
      check(renamedOut, renamedIn, [archive, relocated]);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("adds no phantom package for an empty diff or an inventory without public-presence", () => {
    for (const changedFiles of [[], [""], ["./"]]) {
      const scope = classifyChanges({ changedFiles });
      expect(scope.changedFiles).toEqual([]);
      expect(scope.affectedWorkspaces).toEqual([]);
      expect(scope.directlyAffectedWorkspaces).toEqual([]);
      expect(scope.unitTestsRequired).toBe(false);
    }
    const baseDir = path.join(process.cwd(), "repo");
    const changedFiles = ["README.md", "scripts/clean-logs.mjs", "bounded-contexts/identity/api.ts"];
    for (const [workspaces, expectedAffected] of [
      [[], []],
      [[workspace(baseDir, "bounded-contexts", "identity", "@test/identity")], ["@test/identity"]],
      // Discovery is the bounded-contexts/public-presence directory, not a name.
      [[workspace(baseDir, "packages", "public-presence", "@test/public-presence")], []],
    ]) {
      const scope = classifyChanges({ baseDir, changedFiles, workspaces });
      expect(scope.affectedWorkspaces).toEqual(expectedAffected);
      expect(scope.directlyTestOnlyAffectedWorkspaces).toEqual([]);
      expect(scope.unitTestsRequired).toBe(expectedAffected.length > 0);
    }
  });

  it("enrolls a discovered public-presence workspace without runtime, build, deploy or DB capability", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const dependent = workspace(baseDir, "deployables", "public-web", "@test/public-web", {
      "@test/public-presence": "workspace:*",
    });
    for (const scripts of [
      { test: "vitest run" },
      { "test:db": "vitest run" },
      { test: "vitest", "test:db": "a.md" },
    ]) {
      const publicPresence = workspaceWithScripts(
        baseDir,
        "bounded-contexts",
        "public-presence",
        "@test/public-presence",
        scripts,
      );
      const scope = classifyChanges({ baseDir, changedFiles: ["a.md"], workspaces: [publicPresence, dependent] });
      expect(scope.affectedWorkspaces).toEqual(["@test/public-presence"]);
      expect(scope.directlyTestOnlyAffectedWorkspaces).toEqual(["@test/public-presence"]);
      expect(scope.runtimeAffectedWorkspaces).toEqual([]);
      expect(scope.docsOnly).toBe(true);
      expect(scope.unitTestsRequired).toBe(true);
      expect(scope.dbTestsRequired).toBe(false);
      expect(scope.buildRequired).toBe(false);
      expect(scope.dockerImageRequired).toBe(false);
      expect(scope.deployRequired).toBe(false);
    }
  });

  it("keeps the native-crate CI selector out of cluster preview while retaining workflow checks", () => {
    const scope = classifyChanges({
      changedFiles: [
        ".github/workflows/platform-pr.yml",
        "scripts/lib/native-crate-test-scope.mjs",
        "scripts/native-crate-test-scope.test.mjs",
        "scripts/change-scope.mjs",
        "scripts/change-scope.test.mjs",
      ],
    });

    expect(scope).toMatchObject({
      workflowLintRequired: true,
      clusterPreviewRequired: false,
      composeSmokeRequired: false,
    });
  });

  it.each([
    ["an unrelated source file", "scripts/clean-logs.mjs"],
    ["a deployment workflow", ".github/workflows/platform-production.yml"],
    ["a Helm value", "deployables/platform-worker/helm/values.yaml"],
  ])("does not exempt native-crate CI when the change also includes %s", (_name, extraFile) => {
    const scope = classifyChanges({
      changedFiles: [
        ".github/workflows/platform-pr.yml",
        "scripts/lib/native-crate-test-scope.mjs",
        "scripts/native-crate-test-scope.test.mjs",
        extraFile,
      ],
    });

    expect(scope.clusterPreviewRequired).toBe(true);
  });

  it("keeps native crate source parity fixes in the CI/image lane", () => {
    const scope = classifyChanges({
      changedFiles: [
        ".github/workflows/platform-pr.yml",
        "scripts/lib/native-crate-test-scope.mjs",
        "bounded-contexts/catalog/features/source-observations/read-model/control-plane-readiness-native/src/activity/extension_diagnostics.rs",
      ],
    });

    expect(scope).toMatchObject({
      clusterPreviewRequired: false,
      dockerImageRequired: false,
      composeSmokeRequired: false,
      deployRequired: false,
    });
  });

  it("writes every scope output the PR workflow reads", () => {
    const written = Object.keys(toGithubOutputMap(classifyChanges({ changedFiles: ["README.md"] })));
    const workflow = readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8");
    const read = [...workflow.matchAll(/\bsteps\.scope\.outputs\.(\w+)/g)].map((match) => match[1]);
    expect(read).not.toEqual([]);
    expect(read.filter((name) => !written.includes(name))).toEqual([]);
  });

  it("exposes the exact classifier result for the shared CI gate plan", () => {
    const scope = classifyChanges({ changedFiles: ["README.md"] });
    const output = toGithubOutputMap(scope);

    expect(JSON.parse(output.scope_json)).toEqual(scope);
  });

  it.each([
    "docker-compose.dev.yml",
    "scripts/lib/sandbox.mjs",
    "scripts/dev-system.mjs",
    "scripts/dev-system-config.mjs",
  ])("selects hosted browser coverage for shared sandbox runtime %s", (file) => {
    const scope = classifyChanges({ changedFiles: [file], workspaces: [] });
    const output = toOutputMap(scope);
    expect(scope.e2eTestsRequired).toBe(false);
    expect(scope.e2eSuiteIds).toEqual([]);
    expect(JSON.parse(output.e2e_suite_batches_json)).toEqual([]);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.cortenAdminBrowserRequired).toBe(true);
  });

  it("diffs changed files from the merge-base instead of the moving base branch tip", () => {
    const calls = [];
    const changedFiles = listChangedFiles("origin/main", "HEAD", {
      cwd: "/repo",
      execFileSync: (_command, args, options) => {
        calls.push({ args, cwd: options.cwd });
        if (args[0] === "merge-base") {
          return "abc123\n";
        }
        if (args[0] === "diff") {
          return "bounded-contexts/catalog/domain.ts\n";
        }
        throw new Error(`Unexpected git call: ${args.join(" ")}`);
      },
    });

    expect(changedFiles).toEqual(["bounded-contexts/catalog/domain.ts"]);
    expect(calls).toEqual([
      { args: ["merge-base", "origin/main", "HEAD"], cwd: "/repo" },
      { args: ["diff", "--no-renames", "--name-only", "abc123...HEAD"], cwd: "/repo" },
    ]);
  });

  it("treats documentation-only changes as non-deployable", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["docs/runbooks/digitalocean-platform-deployment.md", "README.md"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.docsOnly).toBe(true);
    expect(scope.localChecksRequired).toBe(true);
    expect(scope.deployRequired).toBe(false);
    expect(scope.dockerImageRequired).toBe(false);
    expect(scope.terraformRequired).toBe(false);
    expect(scope.exposurePostureChanged).toBe(false);
    expect(scope.affectedWorkspaces).toEqual([]);
  });

  it("maps marketplace OpenAPI docs to platform-api parity coverage", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["docs/api/marketplace.openapi.json"],
      workspaces: [
        {
          ...workspace(baseDir, "deployables", "platform-api", "@test/platform-api"),
          packageJson: {
            name: "@test/platform-api",
            dependencies: {},
            scripts: { test: "vitest run" },
          },
        },
      ],
    });

    expect(scope.docsOnly).toBe(false);
    expect(scope.localChecksRequired).toBe(true);
    expect(scope.affectedWorkspaces).toEqual(["@test/platform-api"]);
    expect(scope.directlyTestOnlyAffectedWorkspaces).toEqual(["@test/platform-api"]);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.buildRequired).toBe(false);
    expect(scope.deployRequired).toBe(false);
  });

  it("maps context metadata route changes to platform-runtime and OpenAPI parity coverage", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/inventory/context.json"],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "inventory", "@test/inventory"),
        workspace(baseDir, "infrastructure", "platform-runtime", "@test/platform-runtime"),
        workspace(baseDir, "deployables", "platform-api", "@test/app-platform-api", {
          "@test/inventory": "workspace:*",
        }),
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/inventory", "@test/platform-runtime", "@test/app-platform-api"]);
    expect(scope.directlyTestOnlyAffectedWorkspaces).toEqual(["@test/app-platform-api", "@test/platform-runtime"]);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.buildRequired).toBe(true);
  });

  it("classifies every source-context wake registry shard exactly like the pre-split single file", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const workspaces = [
      workspace(baseDir, "infrastructure", "platform-runtime", "@test/platform-runtime"),
      workspace(baseDir, "deployables", "platform-api", "@test/app-platform-api", {
        "@test/platform-runtime": "workspace:*",
      }),
    ];
    // `changedFiles` is the echoed input, not a classification; every other
    // key must be identical for a shard and for the pre-split single file.
    const classify = (changedFile) => {
      const { changedFiles, ...classification } = classifyChanges({
        baseDir,
        changedFiles: [changedFile],
        workspaces,
      });
      return classification;
    };
    const aggregate = classify("infrastructure/platform-runtime/source-context-wake-registry.ts");

    // The pre-split baseline: the registry feeds platform-api contract
    // coverage, so it lands in both the directly affected and the test-only
    // sets. A shard that only matched the workspace directory would drop
    // @test/app-platform-api from both and silently stop running those tests.
    expect(aggregate.directlyAffectedWorkspaces).toEqual(["@test/app-platform-api", "@test/platform-runtime"]);
    expect(aggregate.directlyTestOnlyAffectedWorkspaces).toEqual(["@test/app-platform-api", "@test/platform-runtime"]);

    for (const familyPath of [
      "infrastructure/platform-runtime/source-context-wake-registry/catalog.ts",
      "infrastructure/platform-runtime/source-context-wake-registry/commercial-terms.ts",
      "infrastructure/platform-runtime/source-context-wake-registry-entry.ts",
    ]) {
      expect(classify(familyPath), familyPath).toEqual(aggregate);
    }
  });

  it("classifies renamed and deleted wake registry shard paths as context metadata routes", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const workspaces = [
      workspace(baseDir, "infrastructure", "platform-runtime", "@test/platform-runtime"),
      workspace(baseDir, "deployables", "platform-api", "@test/app-platform-api", {
        "@test/platform-runtime": "workspace:*",
      }),
    ];

    // `listChangedFiles` reports renames and deletions as plain paths, so a
    // shard that is removed or moved must still route the platform-api
    // coverage its membership change invalidates.
    const renamed = classifyChanges({
      baseDir,
      workspaces,
      changedFiles: [
        "infrastructure/platform-runtime/source-context-wake-registry/catalog.ts",
        "infrastructure/platform-runtime/source-context-wake-registry/catalog-authoring.ts",
      ],
    });
    const deleted = classifyChanges({
      baseDir,
      workspaces,
      changedFiles: ["infrastructure/platform-runtime/source-context-wake-registry/notifications.ts"],
    });

    for (const scope of [renamed, deleted]) {
      expect(scope.directlyAffectedWorkspaces).toEqual(["@test/app-platform-api", "@test/platform-runtime"]);
      expect(scope.directlyTestOnlyAffectedWorkspaces).toEqual(["@test/app-platform-api", "@test/platform-runtime"]);
    }
  });

  it("escalates pricing event-subscription metadata to targeted DB admission", () => {
    const scope = classifyChanges({
      changedFiles: ["bounded-contexts/pricing/context.json"],
    });

    expect(scope.integrationRiskRequired).toBe(true);
    expect(scope.integrationRiskReason).toBe("Bounded-context metadata, including event subscriptions, changed");
    expect(scope.dbTestsRequired).toBe(true);
    expect(toOutputMap(scope).integration_risk_required).toBe("true");
    expect(toOutputMap(scope).integration_risk_reason).toBe(scope.integrationRiskReason);
  });

  it("escalates cross-context runtime composition to targeted DB admission", () => {
    const scope = classifyChanges({
      changedFiles: ["infrastructure/bounded-context-runtime/subscriptions.ts"],
    });

    expect(scope.integrationRiskRequired).toBe(true);
    expect(scope.integrationRiskReason).toBe("Cross-context subscription or runtime composition changed");
    expect(scope.dbTestsRequired).toBe(true);
  });

  it("keeps the deleted admin-web shell paths as shell risk without selecting browser coverage", () => {
    const scope = classifyChanges({
      changedFiles: ["deployables/admin-web/app/admin-root-shell.tsx"],
    });

    expect(scope.integrationRiskRequired).toBe(true);
    expect(scope.integrationRiskReason).toBe("Shared application shell or router changed");
    expect(scope.e2eSuiteIds).toEqual([]);
    expect(scope.cortenAdminBrowserRequired).toBe(false);
  });

  it("escalates design-system navigation changes to affected browser E2E", () => {
    const scope = classifyChanges({
      changedFiles: ["packages/design-system/src/components/actions/section-navigation.tsx"],
    });

    expect(scope.integrationRiskRequired).toBe(true);
    expect(scope.integrationRiskReason).toBe("Design-system navigation changed");
    expect(scope.e2eSuiteIds).toEqual([]);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.cortenAdminBrowserRequired).toBe(true);
  });

  it("selects the Corten admin browser job for a seed change in a context its kept specs read", () => {
    for (const changedFile of [
      "bounded-contexts/settlement/support/runtime-support/seed.ts",
      "bounded-contexts/catalog/support/authoring-support/seed.ts",
      "bounded-contexts/inventory/support/runtime-support/seed.ts",
      "bounded-contexts/catalog/support/seed-support/context.ts",
      "bounded-contexts/inventory/support/seed-support/mutation-command.ts",
    ]) {
      const scope = classifyChanges({ changedFiles: [changedFile] });
      expect(scope.e2eSuiteIds, changedFile).toEqual([]);
      expect(scope.cortenAdminBrowserRequired, changedFile).toBe(true);
    }
    for (const changedFile of [
      "bounded-contexts/discovery/support/runtime-support/seed.ts",
      "bounded-contexts/channels/support/seed-support/manual-sync-browser.ts",
    ]) {
      expect(classifyChanges({ changedFiles: [changedFile] }).cortenAdminBrowserRequired, changedFile).toBe(false);
    }
  });

  it("keeps docs and ordinary single-slice changes on the fast lane", () => {
    const docsScope = classifyChanges({
      changedFiles: ["docs/runbooks/integration-risk.md"],
    });
    const sliceScope = classifyChanges({
      changedFiles: ["bounded-contexts/pricing/features/recommendations/domain/recommendation.ts"],
    });

    expect(docsScope.integrationRiskRequired).toBe(false);
    expect(docsScope.integrationRiskReason).toBe("No integration-risk change detected");
    expect(sliceScope.integrationRiskRequired).toBe(false);
    expect(sliceScope.integrationRiskReason).toBe("No integration-risk change detected");
  });

  it.each(integrationRiskCases)(
    "classifies the integration risk of a %s %s as: %s",
    (status, filename, reason, previousFilename) => {
      const change = { filename, status, ...(previousFilename ? { previousFilename } : {}) };
      const scope = classifyChanges({ changedFiles: [filename] });

      expect(classifyIntegrationRisk({ changedFiles: [change] })).toEqual({
        required: reason !== null,
        reasons: reason === null ? [] : [reason],
      });
      expect(scope.integrationRiskRequired).toBe(reason !== null);
      expect(scope.integrationRiskReason).toBe(reason ?? "No integration-risk change detected");
    },
  );

  it("keeps the rename-out advisory delta explicit without widening the required battery", () => {
    const change = {
      filename: "archive/legacy-runtime.ts",
      previousFilename: "infrastructure/platform-runtime/legacy-runtime.ts",
      status: "renamed",
    };

    expect(classifyIntegrationRisk({ changedFiles: [change] })).toEqual({ required: false, reasons: [] });
    expect(classifyRisk({ changedFiles: [change] })).toMatchObject({
      classification: "high",
      categories: expect.arrayContaining(["cross-context-contract"]),
    });
  });

  it("keeps unrelated bounded-context changes from pulling platform-runtime into scope", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/inventory/features/import-batches/domain/import-batch.ts"],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "inventory", "@test/inventory"),
        workspace(baseDir, "infrastructure", "platform-runtime", "@test/platform-runtime"),
        workspace(baseDir, "deployables", "platform-api", "@test/app-platform-api", {
          "@test/inventory": "workspace:*",
        }),
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/inventory", "@test/app-platform-api"]);
    expect(scope.directlyTestOnlyAffectedWorkspaces).toEqual([]);
    expect(scope.affectedWorkspaces).not.toContain("@test/platform-runtime");
  });

  it("includes provider credential vocabulary and its real Catalog dependents", () => {
    const scope = classifyChanges({ changedFiles: ["contracts/provider-credentials/index.ts"] });

    expect(scope.directlyAffectedWorkspaces).toEqual(["@chase-sets/provider-credentials", publicPresenceWorkspaceName]);
    expect(scope.affectedWorkspaces).toEqual(
      expect.arrayContaining([
        "@chase-sets/provider-credentials",
        "@chase-sets/catalog",
        "@chase-sets/app-platform-api",
      ]),
    );
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.buildRequired).toBe(true);
  });

  it("expands affected workspaces through workspace dependents", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["contracts/primitives/typed-ids.ts"],
      workspaces: [
        workspace(baseDir, "contracts", "primitives", "@test/primitives"),
        workspace(baseDir, "bounded-contexts", "catalog", "@test/catalog", {
          "@test/primitives": "workspace:*",
        }),
        workspace(baseDir, "deployables", "public-web", "@test/public-web", {
          "@test/catalog": "workspace:*",
        }),
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/primitives", "@test/catalog", "@test/public-web"]);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.buildRequired).toBe(true);
    expect(scope.deployRequired).toBe(true);
    expect(scope.exposurePostureCategories).toEqual([]);
    // #4864: a pure app-code change (no Helm/Terraform/deploy-script/deploy-
    // workflow surface touched) still needs a docker image, but must not get
    // a chase-sets-pr-<n> cluster preview -- it gets the CI compose
    // boot+smoke job instead.
    expect(scope.dockerImageRequired).toBe(true);
    expect(scope.clusterPreviewRequired).toBe(false);
    expect(scope.composeSmokeRequired).toBe(true);
  });

  it("reruns tests for dev-dependents of runtime changes without fanning out to their dependents", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/catalog/features/catalog-items/domain/catalog-item.ts"],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "catalog", "@test/catalog"),
        {
          ...workspace(baseDir, "bounded-contexts", "inventory", "@test/inventory"),
          packageJson: {
            name: "@test/inventory",
            dependencies: {},
            devDependencies: { "@test/catalog": "workspace:*" },
            scripts: { "test:db": "test:db" },
          },
        },
        workspace(baseDir, "bounded-contexts", "marketplace", "@test/marketplace", {
          "@test/inventory": "workspace:*",
        }),
        workspace(baseDir, "deployables", "platform-api", "@test/platform-api", {
          "@test/catalog": "workspace:*",
        }),
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/catalog", "@test/inventory", "@test/platform-api"]);
    expect(scope.runtimeAffectedWorkspaces).toEqual(["@test/catalog", "@test/platform-api"]);
    expect(scope.devDependencyTestAffectedWorkspaces).toEqual(["@test/inventory"]);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.dbTestsRequired).toBe(true);
    expect(scope.buildRequired).toBe(true);
  });

  it("keeps a catalog-internal domain edit inside the catalog runtime boundary", () => {
    const scope = classifyChanges({
      changedFiles: ["bounded-contexts/catalog/features/catalog-items/domain/catalog-item.ts"],
    });

    expect(scope.affectedWorkspaces.length).toBeLessThanOrEqual(10);
    expect(scope.affectedWorkspaces).toContain("@chase-sets/catalog");
    for (const workspaceName of [
      "@chase-sets/checkout",
      "@chase-sets/payments",
      "@chase-sets/settlement",
      "@chase-sets/marketplace",
      "@chase-sets/ordering",
    ]) {
      expect(scope.affectedWorkspaces).not.toContain(workspaceName);
    }
    // Acceptance tests in inventory, discovery, and pricing mount the catalog module, so
    // their tests rerun without dragging their own dependents along.
    expect(scope.devDependencyTestAffectedWorkspaces).toEqual([
      "@chase-sets/discovery",
      "@chase-sets/inventory",
      "@chase-sets/pricing",
    ]);
    expect(scope.dbTestsRequired).toBe(true);
  });

  it("fans a catalog-seed fixture edit out to every seed consumer", () => {
    const scope = classifyChanges({
      changedFiles: ["contracts/catalog-seed/ids.ts"],
    });

    for (const workspaceName of [
      "@chase-sets/catalog",
      "@chase-sets/catalog-seed",
      "@chase-sets/checkout",
      "@chase-sets/inventory",
      "@chase-sets/marketplace",
      "@chase-sets/marketplace-seed-testing",
      "@chase-sets/ordering",
    ]) {
      expect(scope.affectedWorkspaces).toContain(workspaceName);
    }
  });

  it("detects DB tests only when an affected workspace publishes a DB test script", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const fastScope = classifyChanges({
      baseDir,
      changedFiles: ["packages/design-system/button.tsx"],
      workspaces: [
        workspace(baseDir, "packages", "design-system", "@test/design-system"),
        {
          ...workspace(baseDir, "deployables", "platform-api", "@test/platform-api", {}, { testProfile: "db" }),
          packageJson: {
            name: "@test/platform-api",
            dependencies: {},
            chaseSets: { testProfile: "db" },
            scripts: { "test:db": "test:db" },
          },
        },
      ],
    });

    expect(fastScope.dbTestsRequired).toBe(false);

    const dbScope = classifyChanges({
      baseDir,
      changedFiles: ["deployables/platform-api/src/main.ts"],
      workspaces: [
        workspace(baseDir, "packages", "design-system", "@test/design-system"),
        {
          ...workspace(baseDir, "deployables", "platform-api", "@test/platform-api", {}, { testProfile: "db" }),
          packageJson: {
            name: "@test/platform-api",
            dependencies: {},
            chaseSets: { testProfile: "db" },
            scripts: { "test:db": "test:db" },
          },
        },
      ],
    });

    expect(dbScope.dbTestsRequired).toBe(true);
  });

  it("keeps DB-backed context test-only changes scoped to the owning workspace", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/catalog/tests/catalog-authoring/acceptance/admin-page-projections.test.ts"],
      workspaces: [
        {
          ...workspace(baseDir, "bounded-contexts", "catalog", "@test/catalog", {}, { testProfile: "db" }),
          packageJson: {
            name: "@test/catalog",
            dependencies: {},
            chaseSets: { testProfile: "db" },
            scripts: {
              "test:unit": "test:unit",
              "test:db": "vitest run tests/catalog-authoring/acceptance/admin-page-projections.test.ts",
            },
          },
        },
        workspace(baseDir, "bounded-contexts", "discovery", "@test/discovery", {
          "@test/catalog": "workspace:*",
        }),
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/catalog"]);
    expect(scope.runtimeAffectedWorkspaces).toEqual([]);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.dbTestsRequired).toBe(true);
    expect(scope.buildRequired).toBe(false);
    expect(scope.e2eTestsRequired).toBe(false);
  });

  it("routes a test-only change enrolled only in a non-default DB partition", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["deployables/platform-api/__tests__/partition-two.db.test.ts"],
      workspaces: [
        {
          ...workspace(baseDir, "deployables", "platform-api", "@test/platform-api", {}, { testProfile: "db" }),
          packageJson: {
            name: "@test/platform-api",
            dependencies: {},
            chaseSets: { testProfile: "db" },
            scripts: {
              "test:unit":
                "vitest run --exclude __tests__/partition-one.db.test.ts --exclude __tests__/partition-two.db.test.ts",
              "test:db:1": "vitest run __tests__/partition-one.db.test.ts",
              "test:db:2": "vitest run __tests__/partition-two.db.test.ts",
            },
          },
        },
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/platform-api"]);
    expect(scope.dbTestsRequired).toBe(true);
  });

  it("requires DB tests only for affected workspaces that publish a DB test script", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["deployables/platform-api/__tests__/config.test.ts"],
      workspaces: [
        {
          ...workspace(baseDir, "deployables", "platform-api", "@test/platform-api", {}, { testProfile: "db" }),
          packageJson: {
            name: "@test/platform-api",
            dependencies: {},
            chaseSets: { testProfile: "db" },
            scripts: { test: "test", "test:unit": "test:unit" },
          },
        },
      ],
    });

    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.dbTestsRequired).toBe(false);
  });

  it("narrows E2E requirements to marketplace-facing user journey surfaces", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const domainScope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/ordering/features/orders/domain/domain.ts"],
      workspaces: [workspace(baseDir, "bounded-contexts", "ordering", "@test/ordering")],
    });

    expect(domainScope.unitTestsRequired).toBe(true);
    expect(domainScope.e2eTestsRequired).toBe(false);
    expect(domainScope.e2eSuiteIds).toEqual([]);
    expect(domainScope.cortenMarketplaceBrowserRequired).toBe(false);

    const routeScope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/marketplace/routes/account-listing.tsx"],
      workspaces: [workspace(baseDir, "bounded-contexts", "marketplace", "@test/marketplace")],
    });

    expect(routeScope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(routeScope.e2eTestsRequired).toBe(false);
    expect(routeScope.e2eSuiteIds).toEqual([]);

    const deployableTestScope = classifyChanges({
      baseDir,
      changedFiles: ["deployables/admin-web/app/routes/catalog-items.test.tsx"],
      workspaces: [workspace(baseDir, "deployables", "admin-web", "@test/admin-web")],
    });

    expect(deployableTestScope.e2eTestsRequired).toBe(false);
    expect(deployableTestScope.e2eSuiteIds).toEqual([]);

    const deployableTestSupportScope = classifyChanges({
      baseDir,
      changedFiles: ["deployables/admin-web/app/routes/test-support/http.ts"],
      workspaces: [
        {
          ...workspace(baseDir, "deployables", "admin-web", "@test/admin-web"),
          packageJson: {
            name: "@test/admin-web",
            dependencies: {},
            scripts: { test: "vitest run" },
          },
        },
      ],
    });

    expect(deployableTestSupportScope.affectedWorkspaces).toEqual(["@test/admin-web"]);
    expect(deployableTestSupportScope.runtimeAffectedWorkspaces).toEqual([]);
    expect(deployableTestSupportScope.unitTestsRequired).toBe(true);
    expect(deployableTestSupportScope.buildRequired).toBe(false);
    expect(deployableTestSupportScope.dockerImageRequired).toBe(false);
    expect(deployableTestSupportScope.e2eTestsRequired).toBe(false);
    expect(deployableTestSupportScope.e2eSuiteIds).toEqual([]);

    for (const changedFile of [
      "deployables/corten-pilot/marketplace/src/app.rs",
      "deployables/corten-pilot/e2e/critical-flows.spec.ts",
    ]) {
      const cortenScope = classifyChanges({ baseDir, changedFiles: [changedFile], workspaces: [] });
      expect(cortenScope.cortenMarketplaceBrowserRequired, changedFile).toBe(true);
      expect(cortenScope.e2eTestsRequired, changedFile).toBe(false);
      expect(cortenScope.e2eSuiteIds, changedFile).toEqual([]);
    }
  });

  it("routes root browser runtime changes to both Corten browser jobs", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["package.json", "pnpm-lock.yaml"],
      workspaces: [workspace(baseDir, "deployables", "agent-apps", "@test/agent-apps")],
    });

    expect(scope.e2eSuiteIds).toEqual([]);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.cortenAdminBrowserRequired).toBe(true);
  });

  it("keeps test typecheck configuration changes out of runtime fanout", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["tsconfig.tests.json", "test-env.d.ts"],
      workspaces: [workspace(baseDir, "deployables", "marketplace", "@test/marketplace-web")],
    });

    expect(scope.localChecksRequired).toBe(true);
    expect(scope.unitTestsRequired).toBe(false);
    expect(scope.buildRequired).toBe(false);
    expect(scope.e2eTestsRequired).toBe(false);
  });

  it("re-runs every workspace's tests for root vitest configuration changes without runtime fanout", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["vitest.shared.mjs"],
      workspaces: [
        workspace(baseDir, "deployables", "marketplace", "@test/marketplace-web"),
        workspace(baseDir, "bounded-contexts", "catalog", "@test/catalog"),
      ],
    });

    expect(scope.localChecksRequired).toBe(true);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.affectedWorkspaces).toEqual(["@test/marketplace-web", "@test/catalog"]);
    expect(scope.runtimeAffectedWorkspaces).toEqual([]);
    expect(scope.buildRequired).toBe(false);
    expect(scope.dockerImageRequired).toBe(false);
    expect(scope.deployRequired).toBe(false);
    expect(scope.e2eTestsRequired).toBe(false);
  });

  it("runs browser verification for Playwright configuration changes without releasing the app", () => {
    const scope = classifyChanges({ changedFiles: ["playwright.config.ts"] });

    // No Playwright suite is left in the e2e battery; the Corten admin and marketplace browser jobs run the kept specs.
    expect(scope).toMatchObject({
      localChecksRequired: true,
      unitTestsRequired: true,
      e2eTestsRequired: false,
      catalogUatSyntheticRequired: true,
      cortenAdminBrowserRequired: true,
      cortenMarketplaceBrowserRequired: true,
      runtimeAffectedWorkspaces: [],
      buildRequired: false,
      dockerImageRequired: false,
      deployRequired: false,
      clusterPreviewRequired: false,
      composeSmokeRequired: false,
    });
    expect(classifyChanges({ changedFiles: ["playwright.config.ts", "Dockerfile"] }).deployRequired).toBe(true);
  });

  it.each(schedulerOwnedArtifacts)(
    "re-runs every workspace's unit tests for scheduler artifact %s without unrelated gate fanout",
    (schedulerOwnedArtifact) => {
      const currentWorkspaceNames = listWorkspacePackages({ repoRoot }).map((entry) => entry.name);
      const scope = classifyChanges({ changedFiles: [schedulerOwnedArtifact] });

      expect(scope.affectedWorkspaces).toEqual(currentWorkspaceNames);
      expect(scope.unitTestsRequired).toBe(true);
      expect(scope).toMatchObject({
        runtimeAffectedWorkspaces: [],
        devDependencyTestAffectedWorkspaces: [],
        // #9670: Public Presence's nonempty-diff enrollment is the only direct member.
        directlyAffectedWorkspaces: [publicPresenceWorkspaceName],
        directlyRuntimeAffectedWorkspaces: [],
        directlyTestOnlyAffectedWorkspaces: [publicPresenceWorkspaceName],
        dbTestsRequired: true,
        e2eSuiteIds: [],
        e2eTestsRequired: false,
        integrationRiskRequired: false,
        buildRequired: false,
        dockerImageRequired: false,
        terraformRequired: false,
        workflowLintRequired: false,
        deployRequired: false,
        clusterPreviewRequired: false,
        composeSmokeRequired: false,
        exposurePostureChanged: false,
        exposurePostureCategories: [],
      });
    },
  );

  it.each([...schedulerVocabularyLookalikePaths, "scripts/change-scope.mjs", "scripts/db-test-preflight.mjs"])(
    "treats %s as an ordinary script, not as part of the workspace scheduler",
    (file) => {
      const scope = classifyChanges({ changedFiles: [file] });
      expect(scope).toEqual({
        ...classifyChanges({ changedFiles: ["scripts/unrelated-maintenance.mjs"] }),
        changedFiles: [file],
      });
      expect(scope.affectedWorkspaces).toEqual([publicPresenceWorkspaceName]);
      expect(scope.dbTestsRequired).toBe(false);
    },
  );

  it("requires the complete DB sweep for the isolation mechanism without deploying the scheduler", () => {
    for (const changedFiles of [["scripts/run-workspaces.mjs"], [".github/workflows/platform-pr.yml"]]) {
      const scope = classifyChanges({ changedFiles });
      expect(scope.dbTestsRequired).toBe(true);
      expect(scope.affectedWorkspaces).toEqual(
        changedFiles[0].startsWith("scripts/") ? listWorkspacePackages({ repoRoot }).map((entry) => entry.name) : [],
      );
    }
    const drift = classifyChanges({ changedFiles: ["scripts/release-health-db-duration-drift.mjs"] });
    expect(drift.affectedWorkspaces).toEqual([publicPresenceWorkspaceName]);
    expect(drift.dbTestsRequired).toBe(false);
  });

  it.each([".github/workflows/platform-coverage.yml", ".github/actions/setup-pnpm-workspace/action.yml"])(
    "does not broaden DB selection to the workflow family: %s",
    (filename) => {
      const scope = classifyChanges({ changedFiles: [filename] });
      expect(scope.dbTestsRequired).toBe(false);
      expect(scope.affectedWorkspaces).toEqual([publicPresenceWorkspaceName]);
    },
  );

  it("registers hosted Agent Apps Chromium for the app, view, and resource policy", () => {
    for (const file of [
      "deployables/agent-apps/tests/product-cards.chromium.spec.ts",
      "bounded-contexts/discovery/features/search/ui/agent-product-cards-view.tsx",
      "bounded-contexts/checkout/features/cart/ui/agent-cart-review-view.tsx",
      "bounded-contexts/checkout/features/sessions/ui/agent-checkout-handoff-view.tsx",
      "bounded-contexts/checkout/features/sessions/ui/agent-checkout-fixtures.json",
      "bounded-contexts/checkout/support/ui-support/agent-checkout-result.ts",
      "bounded-contexts/checkout/support/ui-support/agent-checkout-views.ts",
      "bounded-contexts/checkout/web.ts",
      "infrastructure/platform-runtime/mcp-widget-resources.ts",
    ]) {
      expect(e2eSuiteIdsForChangedFile(file)).toContain("agent_apps");
    }
    expect(e2eSuiteIdsForChangedFile("bounded-contexts/checkout/features/cart/ui/other-view.tsx")).not.toContain(
      "agent_apps",
    );
    // A copy-only change to the Checkout widgets touches only the locale source and its generated aggregate.
    expect(
      classifyChanges({
        changedFiles: ["contracts/localization/locales/en/checkout.ts", "contracts/localization/locales/en.ts"],
      }).e2eSuiteIds,
    ).toContain("agent_apps");
    expect(e2eSuiteById("agent_apps").command).toEqual([
      "--filter",
      "@chase-sets/app-agent-apps",
      "run",
      "test:chromium",
    ]);
    expect(e2eSuiteIdsForChangedFile("deployables/platform-api/__tests__/mcp-sdk-agent-journey.e2e.test.ts")).toEqual([
      "platform_mcp_sdk",
    ]);
  });

  it("still reports no DB tests for a scheduler-owned change when no workspace exposes a DB script", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const workspacesWithoutDbScripts = [
      workspaceWithScripts(baseDir, "packages", "design-system", "@test/design-system", { test: "test" }),
      workspaceWithScripts(baseDir, "deployables", "platform-api", "@test/platform-api", {
        test: "test",
        "test:unit": "test:unit",
      }),
    ];

    for (const schedulerOwnedArtifact of schedulerOwnedArtifacts) {
      const scope = classifyChanges({
        baseDir,
        changedFiles: [schedulerOwnedArtifact],
        workspaces: workspacesWithoutDbScripts,
      });

      // The fan-out still names every workspace; only the DB requirement is
      // withheld, because there is no DB execution unit to run.
      expect(scope.affectedWorkspaces).toEqual(["@test/design-system", "@test/platform-api"]);
      expect(scope.unitTestsRequired).toBe(true);
      expect(scope.dbTestsRequired).toBe(false);
      expect(toOutputMap(scope).db_tests).toBe("false");
    }
  });

  it("requires DB tests for a scheduler-owned change as soon as one injected workspace exposes a DB script", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const workspacesWithOneDbScript = [
      workspaceWithScripts(baseDir, "packages", "design-system", "@test/design-system", { test: "test" }),
      workspaceWithScripts(baseDir, "deployables", "platform-api", "@test/platform-api", {
        "test:unit": "test:unit",
        "test:db:1": "vitest run __tests__/partition-one.db.test.ts",
      }),
    ];

    for (const schedulerOwnedArtifact of schedulerOwnedArtifacts) {
      const scope = classifyChanges({
        baseDir,
        changedFiles: [schedulerOwnedArtifact],
        workspaces: workspacesWithOneDbScript,
      });

      expect(scope.affectedWorkspaces).toEqual(["@test/design-system", "@test/platform-api"]);
      expect(scope.dbTestsRequired).toBe(true);
      expect(toOutputMap(scope).db_tests).toBe("true");
    }
  });

  // A rename away from a frozen scheduler-owned path is the one Git status form
  // `git diff --name-only` does not report faithfully: rename detection collapses
  // the pair to its destination, so the frozen source path never reaches the
  // classifier and the DB profile job it owns is silently unselected. These cases
  // drive real Git objects through the production
  // `listChangedFiles -> classifyChanges -> toOutputMap` chain, and each carries
  // the rename-detected name list alongside as a control, so dropping
  // `--no-renames` from the production diff fails them.
  describe("scheduler-owned artifacts renamed away from their frozen paths", () => {
    const renameAwayCases = schedulerOwnedArtifacts.map((sourcePath, index) => ({
      index,
      sourcePath,
      destinationPath: `archive/${path.posix.basename(sourcePath)}`,
    }));
    let fixtureRoot;
    let fixtureCommits;

    // `diff.renames` is pinned on rather than inherited so the control below
    // observes Git's own default rename detection on any host.
    function fixtureGit(args) {
      return execFileSync(
        "git",
        [
          "-c",
          "core.autocrlf=false",
          "-c",
          "diff.renames=true",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          ...args,
        ],
        { cwd: fixtureRoot, encoding: "utf8", windowsHide: true },
      );
    }

    beforeAll(() => {
      fixtureRoot = mkdtempSync(path.join(tmpdir(), "change-scope-rename-away-"));
      fixtureGit(["init", "--quiet", "--initial-branch=main"]);
      for (const { sourcePath } of renameAwayCases) {
        const target = path.join(fixtureRoot, sourcePath);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, `scheduler-owned fixture body for ${sourcePath}\n`, "utf8");
      }
      mkdirSync(path.join(fixtureRoot, "archive"), { recursive: true });
      fixtureGit(["add", "--all"]);
      fixtureGit(["commit", "--quiet", "-m", "seed scheduler-owned artifacts"]);

      // One commit per case, each renaming exactly one artifact away. Case i is
      // then the diff from commit i to commit i+1, so every case observes a
      // single rename with no checkout churn between them.
      for (const { sourcePath, destinationPath } of renameAwayCases) {
        fixtureGit(["mv", sourcePath, destinationPath]);
        fixtureGit(["commit", "--quiet", "-m", `rename ${sourcePath} away`]);
      }
      fixtureCommits = fixtureGit(["log", "--format=%H", "--reverse"]).trim().split(/\r?\n/);
    });

    afterAll(() => {
      if (fixtureRoot) {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    });

    it("covers every frozen scheduler-owned artifact with its own rename-away commit", () => {
      expect(renameAwayCases.map((entry) => entry.sourcePath)).toEqual(schedulerOwnedArtifacts);
      expect(fixtureCommits).toHaveLength(schedulerOwnedArtifacts.length + 1);
      expect(new Set(fixtureCommits).size).toBe(fixtureCommits.length);
    });

    it.each(renameAwayCases)(
      "requires DB tests when $sourcePath is renamed away to $destinationPath",
      ({ index, sourcePath, destinationPath }) => {
        const base = fixtureCommits[index];
        const head = fixtureCommits[index + 1];

        // Control: Git really does record this as a 100%-similarity rename, and
        // the rename-detected name list names only the destination. That list is
        // exactly what the production diff would return without `--no-renames`,
        // and it does not contain the frozen path.
        expect(fixtureGit(["diff", "--name-status", `${base}...${head}`]).trim()).toBe(
          `R100\t${sourcePath}\t${destinationPath}`,
        );
        expect(
          fixtureGit(["diff", "--name-only", `${base}...${head}`])
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean),
        ).toEqual([destinationPath]);

        // Production path: real Git objects through the exported `listChangedFiles`.
        const changedFiles = listChangedFiles(base, head, { cwd: fixtureRoot });
        expect([...changedFiles].sort()).toEqual([destinationPath, sourcePath].sort());

        const scope = classifyChanges({ changedFiles });
        const outputs = toOutputMap(scope);

        expect(scope.dbTestsRequired).toBe(true);
        expect(outputs.db_tests).toBe("true");

        // Nothing else moves: the result is that of changing the artifact in place.
        expect(scope).toEqual({ ...classifyChanges({ changedFiles: [sourcePath] }), changedFiles });
        expect(scope.affectedWorkspaces).toEqual(listWorkspacePackages({ repoRoot }).map(({ name }) => name));

        // Discriminator: the destination path alone carries none of this, so the
        // frozen source path recovered by `--no-renames` is what selects the job.
        const destinationOnly = classifyChanges({ changedFiles: [destinationPath] });
        expect(destinationOnly.dbTestsRequired).toBe(false);
        expect(toOutputMap(destinationOnly).db_tests).toBe("false");
        expect(destinationOnly.affectedWorkspaces).toEqual([publicPresenceWorkspaceName]);
      },
    );
  });

  it.each([
    "scripts/discovery-search-identity-terms-populate.mjs",
    "scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest",
    "scripts/native-host-sources.mjs",
  ])("requires an image and deploy without cluster preview for population asset %s", (file) => {
    const scope = classifyChanges({ changedFiles: [file] });
    const unrelated = classifyChanges({ changedFiles: ["scripts/unrelated-maintenance.mjs"] });
    expect(scope).toEqual({
      ...unrelated,
      changedFiles: [file],
      dockerImageRequired: true,
      deployRequired: true,
      composeSmokeRequired: true,
    });
    expect(scope.clusterPreviewRequired).toBe(false);
  });

  it.each([
    "scripts/discovery-search-identity-terms-populate.test.mjs",
    "scripts/discovery-search-identity-terms-populate.mjs.bak",
    "scripts/typescript-resolver-caller-manifests/discovery-search-identity-terms-populate.manifest.bak",
    "scripts/native-host-sources.test.mjs",
  ])("keeps population asset lookalikes out of image and deploy scope: %s", (file) => {
    expect(classifyChanges({ changedFiles: [file] })).toEqual({
      ...classifyChanges({ changedFiles: ["scripts/unrelated-maintenance.mjs"] }),
      changedFiles: [file],
    });
  });

  it("keeps unrelated scripts-only changes to Public Presence test enrollment without other fanout", () => {
    const scope = classifyChanges({ changedFiles: ["scripts/unrelated-maintenance.mjs"] });

    expect(scope.localChecksRequired).toBe(true);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.affectedWorkspaces).toEqual([publicPresenceWorkspaceName]);
    expect(scope).toMatchObject({
      runtimeAffectedWorkspaces: [],
      devDependencyTestAffectedWorkspaces: [],
      directlyAffectedWorkspaces: [publicPresenceWorkspaceName],
      directlyRuntimeAffectedWorkspaces: [],
      directlyTestOnlyAffectedWorkspaces: [publicPresenceWorkspaceName],
      dbTestsRequired: false,
      e2eSuiteIds: [],
      e2eTestsRequired: false,
      integrationRiskRequired: false,
      buildRequired: false,
      dockerImageRequired: false,
      terraformRequired: false,
      workflowLintRequired: false,
      deployRequired: false,
      clusterPreviewRequired: false,
      composeSmokeRequired: false,
      exposurePostureChanged: false,
      exposurePostureCategories: [],
    });
  });

  it("requires deployment for the isolated Kubernetes deployment helper and test pair", () => {
    const scope = classifyChanges({
      changedFiles: ["scripts/platform-kubernetes-deployment.mjs", "scripts/platform-kubernetes-deployment.test.mjs"],
    });

    expect(scope).toMatchObject({
      deployRequired: true,
      clusterPreviewRequired: true,
      dockerImageRequired: false,
      buildRequired: false,
    });
  });

  it("keeps the exact production stale Helm recovery workflow out of cluster preview", () => {
    const scope = classifyChanges({
      changedFiles: [".github/workflows/platform-production-stale-helm-recovery.yml"],
    });

    expect(scope).toMatchObject({
      deployRequired: true,
      clusterPreviewRequired: false,
      dockerImageRequired: false,
      buildRequired: false,
    });
    expect(
      classifyChanges({ changedFiles: [".github/workflows/synthetic-unrelated-advisory.yml"] }).deployRequired,
    ).toBe(false);
  });

  it("does not require deployment for an unrelated scripts path", () => {
    expect(classifyChanges({ changedFiles: ["scripts/synthetic-unrelated-maintenance.mjs"] }).deployRequired).toBe(
      false,
    );
  });

  it("does not expand bounded-context unit test changes to runtime dependents or E2E", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/catalog/features/catalog-items/ui/catalog-item-list-page.test.tsx"],
      workspaces: [
        {
          ...workspace(baseDir, "bounded-contexts", "catalog", "@test/catalog", {}, { testProfile: "db" }),
          packageJson: {
            name: "@test/catalog",
            dependencies: {},
            chaseSets: { testProfile: "db" },
            scripts: {
              "test:unit": "test:unit",
              "test:db": "vitest run tests/catalog-authoring/acceptance/admin-page-projections.test.ts",
            },
          },
        },
        workspace(baseDir, "bounded-contexts", "discovery", "@test/discovery", {
          "@test/catalog": "workspace:*",
        }),
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/catalog"]);
    expect(scope.runtimeAffectedWorkspaces).toEqual([]);
    expect(scope.unitTestsRequired).toBe(true);
    expect(scope.dbTestsRequired).toBe(false);
    expect(scope.buildRequired).toBe(false);
    expect(scope.deployRequired).toBe(false);
    expect(scope.e2eTestsRequired).toBe(false);
  });

  it("emits duration-balanced suite batches for E2E matrix fanout", () => {
    const suiteIds = e2eSuites.map(({ id }) => id);
    const batches = batchE2eSuiteIds(suiteIds);
    // The connector extension always runs alone; the short suites pair by duration.
    expect(batches).toEqual([
      "platform_mcp_sdk",
      "agent_apps,tcgplayer_operator_extension",
      "tcgplayer_connector_extension",
    ]);
    expect(batches.flatMap((batch) => batch.split(",")).sort()).toEqual([...suiteIds].sort());
    expect(Math.max(...batches.slice(0, -1).map(batchDurationSeconds))).toBeLessThan(
      batchDurationSeconds("tcgplayer_connector_extension"),
    );
    const scope = classifyChanges({ changedFiles: ["package.json"], workspaces: [] });
    expect(toOutputMap(scope)).not.toHaveProperty("coverage_fast");
    expect(toOutputMap(scope)).not.toHaveProperty("coverage_summary");
    expect(toOutputMap(scope).exposure_posture_changed).toBe("false");
  });

  it.each([
    {
      // Suite-selecting paths of the settlement change whose account/extension job hit the 25-minute limit.
      changedFiles: [
        "bounded-contexts/channels/features/connector-client/tests/coordinator-test-support.ts",
        "bounded-contexts/channels/features/outbound-sync/api/runtime.ts",
        "bounded-contexts/channels/features/tcgplayer-csv/api/runtime.ts",
        "deployables/tcgplayer-connector-extension/__tests__/harness/executors.harness.ts",
      ],
      // Their marketplace account and seller coverage now runs in the Corten marketplace job.
      suites: ["tcgplayer_connector_extension"],
      batches: ["tcgplayer_connector_extension_authority", "tcgplayer_connector_extension_restart_probe"],
      cortenMarketplaceBrowser: true,
    },
    {
      changedFiles: [
        "bounded-contexts/identity/routes/admin/users.tsx",
        "deployables/tcgplayer-connector-extension/src/background.ts",
      ],
      // The Access route's admin coverage now runs in the Corten admin job.
      suites: ["tcgplayer_connector_extension"],
      batches: ["tcgplayer_connector_extension_authority", "tcgplayer_connector_extension_restart_probe"],
      cortenMarketplaceBrowser: false,
    },
  ])(
    "emits two dedicated connector extension matrix batches for $suites",
    ({ changedFiles, suites, batches, cortenMarketplaceBrowser }) => {
      const scope = classifyChanges({ changedFiles });
      const output = toOutputMap(scope);
      expect(scope.cortenMarketplaceBrowserRequired).toBe(cortenMarketplaceBrowser);
      expect(scope.e2eTestsRequired).toBe(true);
      expect(scope.e2eSuiteIds).toEqual(suites);
      expect(output.e2e_tests).toBe("true");
      expect(output.e2e_suites).toBe(suites.join(","));
      expect(JSON.parse(output.e2e_suite_batches_json)).toEqual(batches);
    },
  );

  it("routes context UI and API slices to owned E2E suites", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: [
        "bounded-contexts/discovery/features/search/ui/search-page.tsx",
        "bounded-contexts/checkout/features/cart/api/cart-routes.ts",
        "bounded-contexts/inventory/features/inventory/ui/account-inventory.tsx",
        "bounded-contexts/ordering/features/postage-policies/ui/postage-policy-detail-drawer.tsx",
        "bounded-contexts/identity/features/invitations/ui/contracts.ts",
      ],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "discovery", "@test/discovery"),
        workspace(baseDir, "bounded-contexts", "checkout", "@test/checkout"),
        workspace(baseDir, "bounded-contexts", "inventory", "@test/inventory"),
        workspace(baseDir, "bounded-contexts", "ordering", "@test/ordering"),
        workspace(baseDir, "bounded-contexts", "identity", "@test/identity"),
      ],
    });

    expect(scope.e2eTestsRequired).toBe(false);
    expect(scope.e2eSuiteIds).toEqual([]);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.cortenAdminBrowserRequired).toBe(true);
  });

  // admin-web's Catalog suites split modeling from integrations; with admin-web gone, every Catalog admin route,
  // its feature route module and the operator panel select the Corten Admin Browser Tests job instead, and the
  // provider UAT and near misses select neither.
  it("routes Catalog admin routes, feature routes and panels to the Corten admin browser job", () => {
    const catalog = "bounded-contexts/catalog";
    const workspaces = [workspace(repoRoot, "bounded-contexts", "catalog", "@test/catalog")];
    const classifyFile = (file) => classifyChanges({ baseDir: repoRoot, changedFiles: [file], workspaces });
    const routeNames = [
      ["catalog-items", ["catalog-items", "catalog-items-detail"]],
      [
        "reference-data",
        ["reference-types", "reference-types-detail", "reference-records", "reference-records-detail"],
      ],
      ["provider-scope-mapping", ["scope-coverage", "scope-coverage-detail"]],
      [
        "source-observations",
        ["catalog-provider-detail", "source-observations-detail", "scope-landing", "scope-detail"],
      ],
      ["scope-sync-batches", ["scope-sync-batches"]],
      [
        "source-observations",
        ["integrations", "integrations-governance", "integrations-settings", "integrations-health"],
      ],
      ["source-observations", ["integrations-observation-evidence"]],
      ["dimensions", ["dimensions", "dimensions-detail"]],
      ["blueprints", ["blueprints", "blueprints-detail"]],
      ["categories", ["categories", "categories-detail"]],
      ["components", ["components", "components-detail"]],
      ["display-templates", ["display-templates", "display-templates-detail"]],
      ["fields", ["fields", "fields-detail"]],
    ];
    const selected = [
      ...routeNames.flatMap(([owner, names]) =>
        names.flatMap((name) => [
          `${catalog}/routes/admin/${name}.tsx`,
          `${catalog}/features/${owner}/ui/routes/${name}.tsx`,
        ]),
      ),
      catalog + "/features/operator-session/ui/admin-panel/operator-session-panel.tsx",
      catalog + "/features/categories/ui/routes/categories-summary.tsx",
      catalog + "/features/source-observations/ui/routes/integrations-health-extra.tsx",
    ];
    for (const file of selected) {
      expect(e2eSuiteIdsForChangedFile(file), file).toEqual([]);
      expect(cortenAdminBrowserSelectedByChangedFile(file), file).toBe(true);
      expect(classifyFile(file), file).toMatchObject({
        e2eSuiteIds: [],
        e2eTestsRequired: false,
        catalogUatSyntheticRequired: false,
        cortenAdminBrowserRequired: true,
      });
    }

    const uat = "deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts";
    expect(existsSync(path.join(repoRoot, uat)), uat).toBe(true);
    for (const [file, synthetic] of [
      [catalog + "/features/categories/ui/routes/categories-detail.test.tsx", false],
      [catalog + "/tests/admin-record-scope-routes.test.ts", false],
      [uat, true],
    ]) {
      expect(e2eSuiteIdsForChangedFile(file), file).toEqual([]);
      expect(classifyFile(file), file).toMatchObject({
        e2eSuiteIds: [],
        e2eTestsRequired: false,
        catalogUatSyntheticRequired: synthetic,
        cortenAdminBrowserRequired: false,
        cortenMarketplaceBrowserRequired: false,
      });
    }
  });

  it("routes support and platform admin routes to the Corten admin browser job", () => {
    const baseDir = path.join(process.cwd(), "repo");
    for (const file of [
      "bounded-contexts/platform-operations/routes/admin/platform-feedback.tsx",
      "bounded-contexts/platform-operations/routes/admin/projection-operations.tsx",
    ]) {
      const scope = classifyChanges({
        baseDir,
        changedFiles: [file],
        workspaces: [workspace(baseDir, "bounded-contexts", "platform-operations", "@test/platform-operations")],
      });
      expect(scope.e2eTestsRequired, file).toBe(false);
      expect(scope.e2eSuiteIds, file).toEqual([]);
      expect(scope.cortenAdminBrowserRequired, file).toBe(true);
    }
  });

  it("routes bounded-context marketplace and admin routes by owned journey", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const marketplaceAccountScope = classifyChanges({
      baseDir,
      changedFiles: [
        "bounded-contexts/identity/routes/marketplace/account.tsx",
        "bounded-contexts/support/routes/marketplace/account-support.tsx",
        "bounded-contexts/marketplace/routes/marketplace/account-written-reviews.tsx",
      ],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "identity", "@test/identity"),
        workspace(baseDir, "bounded-contexts", "support", "@test/support"),
        workspace(baseDir, "bounded-contexts", "marketplace", "@test/marketplace"),
      ],
    });

    expect(marketplaceAccountScope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(marketplaceAccountScope.e2eTestsRequired).toBe(false);
    expect(marketplaceAccountScope.e2eSuiteIds).toEqual([]);

    const adminScope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/identity/routes/admin/users.tsx"],
      workspaces: [workspace(baseDir, "bounded-contexts", "identity", "@test/identity")],
    });

    expect(adminScope.e2eTestsRequired).toBe(false);
    expect(adminScope.e2eSuiteIds).toEqual([]);
    expect(adminScope.cortenAdminBrowserRequired).toBe(true);
    expect(adminScope.cortenMarketplaceBrowserRequired).toBe(false);
  });

  it("routes decomposed marketplace routes to the Corten marketplace browser job", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: [
        "bounded-contexts/discovery/routes/item-detail.tsx",
        "bounded-contexts/checkout/routes/sell-checkout-session.tsx",
        "bounded-contexts/payments/routes/marketplace/account-payment.tsx",
        "bounded-contexts/payments/routes/marketplace/checkout-payment.tsx",
      ],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "discovery", "@test/discovery"),
        workspace(baseDir, "bounded-contexts", "checkout", "@test/checkout"),
        workspace(baseDir, "bounded-contexts", "payments", "@test/payments"),
      ],
    });

    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.e2eTestsRequired).toBe(false);
    expect(scope.e2eSuiteIds).toEqual([]);
  });

  // Which Corten browser job a file runs, one example for each way a file is owned.
  it.each([
    [
      "both browser jobs",
      { marketplace: true, admin: true },
      [
        ".npmrc",
        "bounded-contexts/auth/features/account-selection/ui/account-selection-page.tsx",
        "bounded-contexts/auth/support/runtime-support/seed.ts",
        "bounded-contexts/catalog/features/alias-equivalence/api/alias-review-admin-contracts.ts",
        "bounded-contexts/catalog/features/operator-session/api/route.ts",
        "bounded-contexts/identity/features/access-hub/api/contracts.ts",
        "bounded-contexts/ordering/features/orders/api/authenticity-fee-policy-resolver.ts",
        "bounded-contexts/platform-operations/features/commercial-terms-attention/api/routes.ts",
        "bounded-contexts/public-presence/features/developer-portal/ui/developer-pages.tsx",
        "deployables/platform-api/src/index.ts",
        "docker-compose.dev.yml",
        "infrastructure/playwright-evidence/index.ts",
        "package.json",
        "packages/design-system/src/components/actions/navigation.tsx",
        "packages/design-system/src/theme/provider.tsx",
        "playwright.config.ts",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "react-router.config.ts",
        "scripts/dev-system-config.mjs",
        "scripts/dev-system.mjs",
        "scripts/e2e-suites.mjs",
        "scripts/lib/sandbox.mjs",
        "scripts/run-e2e-suite.mjs",
        "scripts/validate-responsive-evidence-artifacts.mjs",
        "tailwind.config.ts",
        "tsconfig.base.json",
        "tsconfig.json",
        "vite.config.ts",
      ],
    ],
    [
      "the marketplace job alone",
      { marketplace: true, admin: false },
      [
        "bounded-contexts/auth/routes/marketplace/account-agents-detail.tsx",
        "bounded-contexts/channels/features/connection-attention/api/lifecycle.ts",
        "bounded-contexts/channels/features/listing-composition/ui/routes/account-channels-publication-connection.tsx",
        "bounded-contexts/channels/features/listing-composition/ui/routes/account-channels-publication.tsx",
        "bounded-contexts/channels/routes/marketplace/account-channel-connection-manual-sync-download.tsx",
        "bounded-contexts/channels/routes/marketplace/account-channels-connection.tsx",
        "bounded-contexts/channels/routes/marketplace/account-channels-publication-connection.tsx",
        "bounded-contexts/channels/routes/marketplace/account-channels-publication.tsx",
        "bounded-contexts/checkout/features/cart/api/cart-readiness-observability.ts",
        "bounded-contexts/checkout/routes/account-cart.tsx",
        "bounded-contexts/checkout/routes/sell-checkout-session.tsx",
        "bounded-contexts/commercial-terms/features/marketplace-sales-fee/api/route.ts",
        "bounded-contexts/commercial-terms/features/marketplace-sales-fee/ui/routes/sales-fees.tsx",
        "bounded-contexts/commercial-terms/routes/public/sales-fees.tsx",
        "bounded-contexts/discovery/features/browse/api/contracts.ts",
        "bounded-contexts/discovery/routes/account-product-alerts.tsx",
        "bounded-contexts/discovery/routes/item-detail-market-history.tsx",
        "bounded-contexts/discovery/routes/marketplace/search.tsx",
        "bounded-contexts/fulfillment/features/shipments/ui/routes/account-shipments.tsx",
        "bounded-contexts/fulfillment/routes/marketplace/account-sale-shipment-packing-slips.tsx",
        "bounded-contexts/fulfillment/routes/seller-shipping-setup.tsx",
        "bounded-contexts/identity/routes/marketplace/account-consents.tsx",
        "bounded-contexts/inventory/features/channel-allocations/api/contracts.ts",
        "bounded-contexts/inventory/features/import-batches/ui/routes/account-inventory-imports.tsx",
        "bounded-contexts/inventory/features/inventory-items/ui/routes/account-inventory-item.tsx",
        "bounded-contexts/inventory/features/inventory-items/ui/routes/account-inventory.tsx",
        "bounded-contexts/inventory/features/restock-decisions/ui/routes/account-inventory-restock-decisions.tsx",
        "bounded-contexts/inventory/features/storage-locations/ui/routes/account-inventory-locations.tsx",
        "bounded-contexts/inventory/routes/marketplace/account-inventory-imports.tsx",
        "bounded-contexts/inventory/routes/marketplace/account-inventory-item.tsx",
        "bounded-contexts/inventory/routes/marketplace/account-inventory-locations.tsx",
        "bounded-contexts/inventory/routes/marketplace/account-inventory-restock-decisions.tsx",
        "bounded-contexts/inventory/routes/marketplace/account-inventory.tsx",
        "bounded-contexts/marketplace/features/channel-inbound-clamp/api/capability.ts",
        "bounded-contexts/marketplace/routes/account-desk.tsx",
        "bounded-contexts/marketplace/routes/account-listing.tsx",
        "bounded-contexts/marketplace/routes/marketplace/account-purchase-review.tsx",
        "bounded-contexts/notifications/features/notification-center/api/provider-webhook-paths.ts",
        "bounded-contexts/notifications/features/notification-center/ui/routes/account-notifications.tsx",
        "bounded-contexts/notifications/routes/account-notifications.tsx",
        "bounded-contexts/ordering/routes/account-purchase.tsx",
        "bounded-contexts/payments/features/payments/api/balance-credit-request.ts",
        "bounded-contexts/payments/features/payments/api/request-client.ts",
        "bounded-contexts/payments/features/payments/ui/localization/locales/en.ts",
        "bounded-contexts/payments/features/payments/ui/routes/account-payment-methods.tsx",
        "bounded-contexts/payments/features/payments/ui/routes/account-payment-new.tsx",
        "bounded-contexts/payments/features/payments/ui/routes/account-payment.tsx",
        "bounded-contexts/payments/features/payments/ui/routes/checkout-payment.tsx",
        "bounded-contexts/payments/routes/marketplace/account-payment-methods.tsx",
        "bounded-contexts/payments/routes/marketplace/account-payment.tsx",
        "bounded-contexts/platform-operations/routes/marketplace/account-support-detail.tsx",
        "bounded-contexts/pricing/features/bulk-reprice-ingestion/api/route.ts",
        "bounded-contexts/pricing/routes/marketplace/account-desk-repricing-policy.tsx",
        "bounded-contexts/pricing/routes/marketplace/account-repricing.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/agent-terms.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/authenticity-terms.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/founders.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/payments-terms.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/privacy.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/seller-agreement.tsx",
        "bounded-contexts/public-presence/features/policies/ui/routes/terms.tsx",
        "bounded-contexts/public-presence/routes/developers/article.tsx",
        "bounded-contexts/public-presence/routes/marketplace/agent-terms.tsx",
        "bounded-contexts/settlement/features/liability-allocation/api/ports.ts",
        "bounded-contexts/settlement/routes/marketplace/account-desk-money.tsx",
        "deployables/corten-pilot/e2e/buyer-purchase-journey.spec.ts",
        "deployables/corten-pilot/e2e/critical-flows.spec.ts",
        "deployables/corten-pilot/e2e/marketplace-shell-header.spec.ts",
        "deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts",
      ],
    ],
    [
      "the admin job alone",
      { marketplace: false, admin: true },
      [
        "bounded-contexts/auth/routes/access-admin/account-select.tsx",
        "bounded-contexts/catalog/features/blueprints/ui/routes/blueprints.tsx",
        "bounded-contexts/catalog/features/catalog-items/ui/routes/catalog-items.tsx",
        "bounded-contexts/catalog/features/categories/ui/routes/categories.tsx",
        "bounded-contexts/catalog/features/dimensions/api/route.ts",
        "bounded-contexts/catalog/features/scope-sync-batches/ui/routes/scope-sync-batches.tsx",
        "bounded-contexts/catalog/features/source-observations/ui/routes/integrations.tsx",
        "bounded-contexts/catalog/routes/admin/blueprints-detail.tsx",
        "bounded-contexts/catalog/routes/admin/dimensions-detail.tsx",
        "bounded-contexts/catalog/routes/admin/integrations-governance.tsx",
        "bounded-contexts/catalog/routes/admin/integrations.tsx",
        "bounded-contexts/channels/routes/admin/ebay-account-deletion.tsx",
        "bounded-contexts/commercial-terms/features/agreements/api/account-id.ts",
        "bounded-contexts/commercial-terms/features/agreements/ui/routes/account-agreement-new.tsx",
        "bounded-contexts/commercial-terms/features/agreements/ui/routes/agreements-detail.tsx",
        "bounded-contexts/commercial-terms/features/agreements/ui/routes/agreements.tsx",
        "bounded-contexts/commercial-terms/features/home/ui/routes/home.tsx",
        "bounded-contexts/commercial-terms/features/schedules/ui/routes/schedules-detail.tsx",
        "bounded-contexts/commercial-terms/features/schedules/ui/routes/schedules.tsx",
        "bounded-contexts/commercial-terms/routes/admin/account-agreement-new.tsx",
        "bounded-contexts/commercial-terms/routes/admin/agreements-detail.tsx",
        "bounded-contexts/commercial-terms/routes/admin/agreements.tsx",
        "bounded-contexts/commercial-terms/routes/admin/home.tsx",
        "bounded-contexts/commercial-terms/routes/admin/schedules-detail.tsx",
        "bounded-contexts/commercial-terms/routes/admin/schedules.tsx",
        "bounded-contexts/customer-feedback/features/attention/api/access.ts",
        "bounded-contexts/customer-feedback/features/attention/ui/localization/locales/en.ts",
        "bounded-contexts/customer-feedback/features/attention/ui/routes/attention.tsx",
        "bounded-contexts/customer-feedback/routes/admin/attention.tsx",
        "bounded-contexts/discovery/features/google-shopping-operations/api/export-row.ts",
        "bounded-contexts/discovery/routes/admin/google-shopping.tsx",
        "bounded-contexts/fulfillment/features/return-shipments/api/evidence.ts",
        "bounded-contexts/fulfillment/routes/admin/return-intake.tsx",
        "bounded-contexts/identity/features/accounts/api/contracts.ts",
        "bounded-contexts/identity/features/api-keys/api/contracts.ts",
        "bounded-contexts/identity/features/invitations/api/contracts.ts",
        "bounded-contexts/identity/routes/admin/access-home.tsx",
        "bounded-contexts/identity/routes/admin/accounts-detail.tsx",
        "bounded-contexts/identity/routes/admin/api-keys-detail.tsx",
        "bounded-contexts/identity/routes/admin/invitations-detail.tsx",
        "bounded-contexts/inventory/features/recovered-items/api/route.ts",
        "bounded-contexts/inventory/features/recovered-items/ui/routes/recovered-items.tsx",
        "bounded-contexts/inventory/routes/admin/recovered-items.tsx",
        "bounded-contexts/marketplace/features/listing-evidence-policy/api/client.ts",
        "bounded-contexts/marketplace/routes/admin/listing-evidence-policy.tsx",
        "bounded-contexts/ordering/features/postage-policies/api/route.ts",
        "bounded-contexts/ordering/features/postage-policies/ui/routes/postage-policies-detail.tsx",
        "bounded-contexts/ordering/features/postage-policies/ui/routes/postage-policies.tsx",
        "bounded-contexts/ordering/routes/admin/postage-policies-detail.tsx",
        "bounded-contexts/platform-operations/features/support-requests/api/attachments.ts",
        "bounded-contexts/platform-operations/routes/admin/csat-dashboard.tsx",
        "bounded-contexts/platform-operations/routes/admin/platform-feedback-detail.tsx",
        "bounded-contexts/platform-operations/routes/admin/projection-operations-reference.tsx",
        "bounded-contexts/platform-operations/routes/admin/request-detail.tsx",
        "bounded-contexts/public-presence/features/waitlist/api/analytics.ts",
        "bounded-contexts/public-presence/features/waitlist/ui/public-pages.tsx",
        "bounded-contexts/public-presence/routes/admin/campaign-analytics.tsx",
        "bounded-contexts/public-presence/routes/admin/promo-bar.tsx",
        "bounded-contexts/public-presence/routes/admin/waitlist.tsx",
        "bounded-contexts/settlement/features/payouts/ui/routes/money-health.tsx",
        "bounded-contexts/settlement/routes/admin/money-health.tsx",
        "deployables/corten-pilot/e2e/admin/access-account-badges.spec.ts",
        "deployables/corten-pilot/e2e/admin/admin-cross-cutting-topology.spec.ts",
        "deployables/corten-pilot/e2e/admin/admin-tablet-navigation.spec.ts",
        "deployables/corten-pilot/e2e/admin/auth-shell-rbac.spec.ts",
        "deployables/corten-pilot/e2e/admin/catalog-integrations.spec.ts",
        "deployables/corten-pilot/e2e/admin/catalog-modeling.spec.ts",
        "deployables/corten-pilot/e2e/admin/catalog-scopes.spec.ts",
        "deployables/corten-pilot/e2e/admin/commerce-commercial-terms.spec.ts",
        "deployables/corten-pilot/e2e/admin/growth-google-shopping-waitlist.spec.ts",
        "deployables/corten-pilot/e2e/admin/support-platform-feedback.spec.ts",
      ],
    ],
    [
      "neither job",
      { marketplace: false, admin: false },
      [
        "README.md",
        "bounded-contexts/catalog/tests/catalog.test.ts",
        "bounded-contexts/channels/features/listing-composition/api/request-client.test.ts",
        "bounded-contexts/notifications/routes/account-notifications.test.tsx",
        "bounded-contexts/payments/features/payments/ui/routes/account-payment-new-wallet-status.test.tsx",
        "bounded-contexts/payments/features/payments/ui/routes/account-payment-route.test.tsx",
        "bounded-contexts/unmapped/features/example/api/runtime.ts",
        "deployables/corten-pilot/e2e/account-payment-stripe-embed.uat.spec.ts",
        "deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts",
        "deployables/corten-pilot/e2e/public/landing-disclosure.spec.ts",
        "infrastructure/digitalocean/platform/main.tf",
        "scripts/ci-gate-plan.mjs",
      ],
    ],
  ])("runs %s for the files it covers", (_name, { marketplace, admin }, files) => {
    for (const file of files) {
      expect(
        {
          marketplace: cortenMarketplaceBrowserSelectedByChangedFile(file),
          admin: cortenAdminBrowserSelectedByChangedFile(file),
          suites: e2eSuiteIdsForChangedFile(file),
        },
        file,
      ).toEqual({ marketplace, admin, suites: [] });
      const scope = classifyChanges({ changedFiles: [file], workspaces: [] });
      expect([scope.cortenMarketplaceBrowserRequired, scope.cortenAdminBrowserRequired], file).toEqual([
        marketplace,
        admin,
      ]);
    }
  });

  it("selects only the Corten marketplace job for a Bounded Context-only marketplace change", () => {
    const scope = classifyChanges({ changedFiles: ["bounded-contexts/checkout/features/sessions/api/route.ts"] });
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.e2eTestsRequired).toBe(false);
    expect(scope.e2eSuiteIds).toEqual([]);
    for (const mode of ["pull-request", "merge-group"]) {
      const plan = ciGatePlanOutputMap(createCiGatePlan({ mode, scope }));
      expect(plan.corten_marketplace_browser_required, mode).toBe("true");
    }
  });

  it("routes context changes to the consolidated marketplace seed DB acceptance suite", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["bounded-contexts/ordering/features/orders/domain/order.ts"],
      workspaces: [
        workspace(baseDir, "bounded-contexts", "ordering", "@test/ordering"),
        {
          ...workspace(baseDir, "deployables", "marketplace-seed-testing", "@test/marketplace-seed-testing", {
            "@test/ordering": "workspace:*",
          }),
          packageJson: {
            name: "@test/marketplace-seed-testing",
            dependencies: {
              "@test/ordering": "workspace:*",
            },
            chaseSets: { testProfile: "db" },
            scripts: { "test:db": "test:db" },
          },
        },
      ],
    });

    expect(scope.affectedWorkspaces).toEqual(["@test/ordering", "@test/marketplace-seed-testing"]);
    expect(scope.dbTestsRequired).toBe(true);
  });

  it("keeps workflow-only changes out of deployment but scopes platform-*.yml to a cluster preview", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: [".github/workflows/platform-pr.yml"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.workflowLintRequired).toBe(true);
    expect(scope.localChecksRequired).toBe(true);
    expect(scope.deployRequired).toBe(false);
    // #4864: a deploy-pipeline workflow file is a deploy surface even though
    // it never touches app code, so it still earns the real cluster preview
    // (this is also why this issue's own PR self-tests the new rule).
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);
  });

  it("keeps non-platform workflow changes off the cluster-preview surface", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: [".github/workflows/public-docs-stale-review.yml"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.workflowLintRequired).toBe(true);
    expect(scope.deployRequired).toBe(false);
    expect(scope.clusterPreviewRequired).toBe(false);
    expect(scope.composeSmokeRequired).toBe(false);
  });

  it.each([
    [".github/workflows/platform-pr.yml", true],
    [".github/workflows/platform-ephemeral-verification.yml", false],
    [".github/workflows/platform-production.yml", false],
    [".github/workflows/platform-production-stale-helm-recovery.yml", false],
    [".github/workflows/platform-compose-boot-smoke.yml", false],
    [".github/workflows/platform-pr-scope.yml", false],
  ])("limits platform workflow cluster-preview admission to preview caller %s", (file, expected) => {
    expect(classifyChanges({ changedFiles: [file] }).clusterPreviewRequired, file).toBe(expected);
  });

  it.each([
    ["scripts/doks-cluster-addons.mjs", true],
    ["scripts/doks-preview-node-pool.test.mjs", false],
    ["scripts/digitalocean-platform-config.mjs", true],
    ["scripts/digitalocean-platform-config.test.mjs", false],
    ["scripts/platform-smoke.mjs", true],
    ["scripts/platform-smoke.test.mjs", false],
    ["scripts/platform-smoke.spec.mjs", false],
  ])("keeps test-only platform script paths off cluster preview: %s", (file, expected) => {
    expect(classifyChanges({ changedFiles: [file] }).clusterPreviewRequired, file).toBe(expected);
  });

  it("keeps DOKS foundation config verification in Terraform planning without requesting an automatic deploy", () => {
    const changedFiles = [
      ".github/workflows/platform-doks-foundation.yml",
      "infrastructure/digitalocean/doks/variables.tf",
      "scripts/digitalocean-platform-config.test.mjs",
    ];
    expect(classifyChanges({ changedFiles })).toMatchObject({
      localChecksRequired: true,
      workflowLintRequired: true,
      terraformRequired: true,
      deployRequired: false,
      clusterPreviewRequired: false,
    });
  });

  it.each([
    ["scripts/digitalocean-platform-config.mjs", true],
    ["scripts/digitalocean-platform-config.test.mjs.backup", false],
    ["scripts/digitalocean-example/runtime.test.mjs", false],
  ])("preserves deployment and cluster preview scope for DigitalOcean path %s", (file, clusterPreviewRequired) => {
    expect(classifyChanges({ changedFiles: [file, "scripts/digitalocean-platform-config.test.mjs"] })).toMatchObject({
      deployRequired: true,
      terraformRequired: true,
      clusterPreviewRequired,
    });
  });

  const clusterPreviewSafetyFixtures = [
    ["Helm", "infrastructure/helm/platform/values.yaml"],
    ["preview Terraform", "infrastructure/digitalocean/platform/main.tf"],
    ["Dockerfile", "Dockerfile"],
    ["deploy script", "scripts/platform-kubernetes-deployment.mjs"],
    ["secret script", "scripts/platform-kubernetes-secret.mjs"],
    ["ingress script", "scripts/platform-ingress-wait.mjs"],
    ["platform PR preview workflow", ".github/workflows/platform-pr.yml"],
  ];

  it("kills one recorded source safety mutant per deploy guard", async () => {
    const source = readFileSync(path.join(repoRoot, "scripts/change-scope.mjs"), "utf8");
    const workspaces = listWorkspacePackages({ repoRoot });
    const predicateMutations = [
      ["helmChanged", "false ||"],
      ["previewDeployTerraformChanged", "false ||"],
      ["dockerChanged", "false ||"],
      ["clusterPreviewScriptChanged", "false ||"],
      ["clusterPreviewWorkflowChanged", "false;"],
    ];
    const mutantTable = [];
    const clusterBlockStart = source.indexOf("const clusterPreviewRequired =");
    const clusterBlockEnd = source.indexOf("const composeSmokeRequired", clusterBlockStart);
    const clusterBlock = source.slice(clusterBlockStart, clusterBlockEnd);
    for (const [guard, replacement] of predicateMutations) {
      const search = guard === "clusterPreviewWorkflowChanged" ? `${guard};` : `${guard} ||`;
      const mutatedBlock = clusterBlock.replace(search, replacement);
      const mutatedSource = `${source.slice(0, clusterBlockStart)}${mutatedBlock}${source.slice(clusterBlockEnd)}`;
      expect(mutatedSource, guard).not.toBe(source);
      const mutantClassifier = await importChangeScopeVariant(mutatedSource);
      const file = clusterPreviewSafetyFixtures.find(
        ([fixtureGuard]) =>
          fixtureGuard ===
          {
            helmChanged: "Helm",
            previewDeployTerraformChanged: "preview Terraform",
            dockerChanged: "Dockerfile",
            clusterPreviewScriptChanged: "deploy script",
            clusterPreviewWorkflowChanged: "platform PR preview workflow",
          }[guard],
      )?.[1];
      const scopeInput = { changedFiles: [file], baseDir: repoRoot, workspaces };
      const baseline = classifyChanges(scopeInput).clusterPreviewRequired;
      const mutant = mutantClassifier.classifyChanges(scopeInput).clusterPreviewRequired;
      mutantTable.push({ guard, file, baseline, mutant, killed: baseline && !mutant });
    }

    expect(mutantTable.every(({ killed }) => killed)).toBe(true);
    console.info("cluster-preview safety mutant table", mutantTable);
  });

  it.each([
    [[], [], "fork", false],
    [[], [], "same-repository", false],
    [["deployables/corten-pilot/public/src/home.rs"], [], "same-repository", false],
    [[], ["preview"], "same-repository", true],
    [["Dockerfile"], [], "same-repository", true],
    [["infrastructure/helm/platform/values.yaml"], [], "same-repository", true],
  ])("builds and smoke-tests image context changes with %j, labels %j, %s", (files, labels, provenance, cluster) => {
    const scope = classifyChanges({ changedFiles: [".dockerignore", ...files] });
    expect(scope).toMatchObject({ dockerImageRequired: true, deployRequired: true });
    const plan = createCiGatePlan({ mode: "pull-request", labels, provenance, scope });
    expect(ciGatePlanOutputMap(plan)).toMatchObject({
      preview_deploy_smoke_required: String(cluster),
      compose_preview_smoke_required: String(!cluster),
    });
  });

  it("preserves a compose-or-cluster gate for every runtime fixture", () => {
    const runtimeFixtures = [
      "deployables/platform-api/src/main.ts",
      "infrastructure/helm/platform/values.yaml",
      "infrastructure/digitalocean/platform/main.tf",
      "Dockerfile",
      ".dockerignore",
      "scripts/platform-kubernetes-deployment.mjs",
    ];
    const results = runtimeFixtures.map((file) => {
      const scope = classifyChanges({ changedFiles: [file] });
      return {
        file,
        composeSmoke: scope.composeSmokeRequired,
        clusterPreview: scope.clusterPreviewRequired,
        covered: scope.composeSmokeRequired || scope.clusterPreviewRequired,
      };
    });

    expect(results.every(({ covered }) => covered)).toBe(true);
    console.info("runtime gate coverage table", results);
  });

  it("treats Terraform and deployment helper changes as deployable infrastructure needing a cluster preview", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["infrastructure/digitalocean/platform/main.tf", "scripts/render-platform-helm-values.mjs"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.terraformRequired).toBe(true);
    expect(scope.deployRequired).toBe(true);
    expect(scope.dockerImageRequired).toBe(false);
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);
  });

  it.each(["infrastructure/digitalocean/doks/main.tf", "infrastructure/digitalocean/doks/variables.tf"])(
    "keeps DOKS-only Terraform changes plan-only and off cluster preview: %s",
    (file) => {
      const baseDir = path.join(process.cwd(), "repo");
      const scope = classifyChanges({
        baseDir,
        changedFiles: [file],
        workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
      });

      expect(scope.terraformRequired).toBe(true);
      expect(scope.deployRequired).toBe(false);
      expect(scope.dockerImageRequired).toBe(false);
      expect(scope.clusterPreviewRequired).toBe(false);
      expect(scope.composeSmokeRequired).toBe(false);
    },
  );

  it.each([
    "deployables/corten-pilot/admin/src/app.rs",
    "deployables/corten-pilot/marketplace/src/checkout.rs",
    "deployables/corten-pilot/marketplace/src/views/search_page.css",
    "deployables/corten-pilot/marketplace/locales/checkout.en.json",
    "deployables/corten-pilot/public/src/app.rs",
    "deployables/corten-pilot/platform/src/api.rs",
    "deployables/corten-pilot/Cargo.toml",
    "deployables/corten-pilot/Cargo.lock",
    "deployables/corten-pilot/scripts/export.mjs",
    "Dockerfile.corten-marketplace",
    "Dockerfile.corten-public.dockerignore",
    "Dockerfile.corten-app",
    "Dockerfile.corten-app.dockerignore",
  ])("deploys a Corten pilot change that ships in a pilot image: %s", (file) => {
    const scope = classifyChanges({ changedFiles: [file], workspaces: [] });

    expect(scope.docsOnly).toBe(false);
    expect(scope.deployRequired).toBe(true);
  });

  it.each([
    "deployables/corten-pilot/README.md",
    "deployables/corten-pilot/AGENTS.md",
    "deployables/corten-pilot/workarounds/open/chase-sets-5736.md",
    "deployables/corten-pilot/marketplace/README.md",
  ])("keeps Corten pilot Markdown off the deploy: %s", (file) => {
    const scope = classifyChanges({ changedFiles: [file], workspaces: [] });

    expect(scope.docsOnly).toBe(true);
    expect(scope.deployRequired).toBe(false);
  });

  it("does not deploy a Corten pilot smoke script, which no image or deploy step reads", () => {
    const scope = classifyChanges({
      changedFiles: ["deployables/corten-pilot/scripts/smoke-marketplace.mjs"],
      workspaces: [],
    });

    expect(scope.deployRequired).toBe(false);
  });

  it.each([
    "bounded-contexts/catalog/native/src/lib.rs",
    "bounded-contexts/catalog/native/Cargo.toml",
    "infrastructure/event-core/native/Cargo.lock",
    "infrastructure/platform-runtime/native/target/debug/build/output.json",
  ])("keeps unwired Rust inputs out of incumbent runtime scope: %s", (file) => {
    expect(classifyChanges({ changedFiles: [file] })).toMatchObject({
      directlyRuntimeAffectedWorkspaces: [],
      buildRequired: false,
      dockerImageRequired: false,
      deployRequired: false,
      composeSmokeRequired: false,
      docsOnly: false,
      localChecksRequired: true,
    });
  });

  it.each([
    "bounded-contexts/discovery/features/categories/read-model/category-projection-runner/src/postgres.rs",
    "bounded-contexts/discovery/features/search/read-model/search-projection-runner/src/postgres.rs",
    "bounded-contexts/discovery/features/search/read-model/search-projection-backend/src/document.rs",
    "bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-runner/src/postgres.rs",
    "bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-projection/src/lib.rs",
    "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner/src/postgres.rs",
    "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-projection/src/lib.rs",
    "infrastructure/platform-runtime/native/src/worker_lease.rs",
    "infrastructure/event-core-postgres/native/Cargo.toml",
    "infrastructure/bounded-context-runtime/native-projection-runner/Cargo.lock",
    "deployables/platform-worker/native/src/bin/discovery-projections.rs",
    "infrastructure/event-core-postgres/native-event-store/src/lib.rs",
    "deployables/platform-api/native/src/relay.rs",
    "deployables/platform-api/native/Cargo.lock",
  ])("rebuilds the platform image for a native host input without a cluster preview: %s", (file) => {
    expect(classifyChanges({ changedFiles: [file] })).toMatchObject({
      dockerImageRequired: true,
      deployRequired: true,
      composeSmokeRequired: true,
    });
  });

  it.each([
    "infrastructure/platform-runtime/native/target/release/discovery-projections",
    "infrastructure/event-core-postgres/native/fuzz/target/debug/out.rs",
    "deployables/platform-api/native/target/release/chase-sets-platform-api",
  ])("keeps native host build output out of image scope: %s", (file) => {
    expect(classifyChanges({ changedFiles: [file] })).toMatchObject({ dockerImageRequired: false });
  });

  it("lists exactly the crates the native host stages build and the build context re-includes", () => {
    const dockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8").replaceAll("\r\n", "\n");
    const stage = (name) => {
      const start = dockerfile.indexOf(` AS ${name}\n`);
      expect(start).toBeGreaterThan(-1);
      const end = dockerfile.indexOf("\nFROM ", start);
      return dockerfile.slice(start, end);
    };
    // Each host builds only what its sources stage projects, offline from these roots alone: its
    // root crate's Cargo path closure.
    const apiRootCrate = "deployables/platform-api/native";
    for (const [name, rootCrate, argument] of [
      ["category-host", nativeHostRootCrate, ""],
      ["api-host", apiRootCrate, ` ${apiRootCrate}`],
    ]) {
      const sources = stage(`${name}-sources`);
      expect(sources).toContain("RUN --network=none \\\n");
      expect([...sources.matchAll(/--mount=(\S+)/gu)].map((match) => match[1])).toEqual(
        ["scripts/native-host-sources.mjs", "bounded-contexts", "infrastructure", rootCrate].map(
          (root) => `type=bind,source=${root},target=/context/${root}`,
        ),
      );
      expect(`${sources}\n`).toContain(`node /context/scripts/native-host-sources.mjs /context /out${argument}\n`);
      expect([...stage(name).matchAll(/^(?:COPY|ADD) .*$/gmu)].map((match) => match[0])).toEqual([
        `COPY --from=${name}-sources /out/ /src/`,
      ]);
      expect(stage(name)).toContain(`WORKDIR /src/${rootCrate}\n`);
    }
    const worker = nativeCrateClosure(repoRoot);
    expect(worker).toEqual([...categoryHostImageCrates].sort());
    expect(nativeCrateClosure(repoRoot, apiRootCrate).filter((crate) => !worker.includes(crate))).toEqual([
      ...apiHostImageCrates,
    ]);
    const ignore = readFileSync(path.join(repoRoot, ".dockerignore"), "utf8").split(/\r?\n/u);
    for (const crate of [...categoryHostImageCrates, ...apiHostImageCrates]) {
      const target = ignore.indexOf(crate + "/**/target");
      expect(target).toBeGreaterThan(-1);
      if (crate.startsWith("deployables/")) continue;
      for (const input of ["*.rs", "Cargo.toml", "Cargo.lock"]) {
        const negation = ignore.indexOf(`!${crate}/**/${input}`);
        expect(negation).toBeGreaterThan(-1);
        // The later rule wins: build output stays excluded even where it holds .rs files.
        expect(target).toBeGreaterThan(negation);
      }
    }
  });

  it.each([
    "bounded-contexts/catalog/native/targeting.ts",
    "bounded-contexts/catalog/native/shared.sql",
    "infrastructure/platform-runtime/native/shared.json",
  ])("keeps adjacent workspace runtime inputs in scope: %s", (file) => {
    expect(classifyChanges({ changedFiles: [file] })).toMatchObject({
      buildRequired: true,
      dockerImageRequired: true,
      deployRequired: true,
      composeSmokeRequired: true,
    });
  });

  it.each([
    ["bounded-contexts/discovery/features/search/read-model/suggestion-backend/src/postgres.rs", false, false],
    // The platform image also builds its native hosts from these two crates.
    ["infrastructure/event-core-postgres/native/src/lib.rs", true, true],
    ["bounded-contexts/discovery/features/search/read-model/suggestion-backend/Cargo.toml", true, false],
    ["infrastructure/event-core-postgres/native/Cargo.toml", true, true],
    ["infrastructure/observability/native/src/lib.rs", true, true],
    ["infrastructure/observability/native/Cargo.toml", true, true],
  ])("preserves Corten consumers independently of incumbent image scope: %s", (file, deployRequired, platformImage) => {
    const changedFiles = [file];
    expect(classifyChanges({ changedFiles })).toMatchObject({
      directlyRuntimeAffectedWorkspaces: [],
      dockerImageRequired: platformImage,
      composeSmokeRequired: platformImage,
      deployRequired,
      cortenPilotCheckRequired: true,
      dbTestsRequired: true,
    });
    const changedFilesJson = JSON.stringify(changedFiles);
    expect(shouldRunDiscoverySuggestionParity(changedFilesJson)).toBe(true);
    expect(shouldRunDiscoverySuggestionImage(changedFilesJson)).toBe(true);
  });

  it("requires the Corten pilot check when the route visual contract changes, whose states it tests", () => {
    const designSystem = "packages/design-system/";
    const select = (file) => classifyChanges({ changedFiles: [file], workspaces: [] }).cortenPilotCheckRequired;

    expect(select(designSystem + "ROUTE_VISUAL_CONTRACT.json")).toBe(true);
    expect(select(designSystem + "README.md")).toBe(false);
  });

  it("requires the Corten pilot check for Discovery export and serving inputs on their own", () => {
    const itemDetail = "bounded-contexts/discovery/features/item-detail/domain/";
    const search = "bounded-contexts/discovery/features/search/";
    const select = (file) => classifyChanges({ changedFiles: [file], workspaces: [] }).cortenPilotCheckRequired;

    expect(select(itemDetail + "rail-analytics-vocabulary.json")).toBe(true);
    expect(select(itemDetail + "rail-analytics-vocabulary-example.json")).toBe(false);
    expect(select(search + "domain/query-vocabulary-default.json")).toBe(true);
    expect(select(search + "read-model/suggestion-backend/src/postgres.rs")).toBe(true);
    expect(select(search + "read-model/suggestion-backend/examples/native_suggestion_parity.rs")).toBe(false);
    expect(select("infrastructure/event-core-postgres/native/src/lib.rs")).toBe(true);
    expect(select("deployables/corten-pilot/discovery-api/src/lib.rs")).toBe(true);
    expect(select("deployables/corten-pilot/discovery-api/README.md")).toBe(false);
  });

  it("requires the Corten pilot check when Catalog's option list changes, whose labels it tests", () => {
    const dimensions = "bounded-contexts/catalog/features/dimensions/api/";
    const select = (file) => classifyChanges({ changedFiles: [file], workspaces: [] }).cortenPilotCheckRequired;

    expect(select(dimensions + "seed.ts")).toBe(true);
    expect(select(dimensions + "route.ts")).toBe(false);
  });

  it("requires the Corten pilot check when Catalog's seed ids change, whose printing field it tests", () => {
    const seed = "contracts/catalog-seed/";
    const select = (file) => classifyChanges({ changedFiles: [file], workspaces: [] }).cortenPilotCheckRequired;

    expect(select(seed + "ids.ts")).toBe(true);
    expect(select(seed + "ids.test.ts")).toBe(false);
  });

  it("requires the Corten pilot check when the agent activity reasons change, whose sentences it tests", () => {
    const runtime = "infrastructure/platform-runtime/";
    const select = (file) => classifyChanges({ changedFiles: [file], workspaces: [] }).cortenPilotCheckRequired;

    expect(select(runtime + "mcp-activity-reasons.ts")).toBe(true);
    expect(select(runtime + "mcp-activity-reasons.test.ts")).toBe(false);
  });

  it("routes Helm chart changes through ordinary staged deployment without a docker image", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["infrastructure/helm/platform/templates/deployment.yaml"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.workflowLintRequired).toBe(true);
    expect(scope.terraformRequired).toBe(false);
    expect(scope.deployRequired).toBe(true);
    expect(scope.dockerImageRequired).toBe(false);
    // #4864: Helm changes are a deploy surface in their own right, even
    // without a docker image, because they alter what the cluster preview
    // (and staging/production) actually deploys.
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);

    const docsScope = classifyChanges({
      baseDir,
      changedFiles: ["docs/runbooks/digitalocean-platform-deployment.md"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });
    expect(docsScope.docsOnly).toBe(true);
    expect(docsScope.deployRequired).toBe(false);
  });

  it.each(["scripts/actionlint-queue.patch", "scripts/build-ci-actionlint-queue.sh"])(
    "runs workflow lint without a deployment for %s",
    (file) => {
      const scope = classifyChanges({ baseDir: process.cwd(), changedFiles: [file], workspaces: [] });
      expect(scope).toMatchObject({
        workflowLintRequired: true,
        deployRequired: false,
        clusterPreviewRequired: false,
        composeSmokeRequired: false,
      });
    },
  );

  it("routes the platform Kubernetes Secret helper through workflow lint and a cluster preview without deploying", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["scripts/platform-kubernetes-secret.mjs"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.workflowLintRequired).toBe(true);
    expect(scope.localChecksRequired).toBe(true);
    expect(scope.deployRequired).toBe(false);
    expect(scope.dockerImageRequired).toBe(false);
    expect(scope.terraformRequired).toBe(false);
    // #4864: this script builds the runtime Secret every preview/staging/
    // production release applies, so a change here is env plumbing that
    // needs the real cluster preview, not just the dry-run in workflow lint.
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);
  });

  it("routes the platform ingress wait helper through workflow lint and a cluster preview without deploying", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["scripts/platform-ingress-wait.mjs"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.workflowLintRequired).toBe(true);
    expect(scope.localChecksRequired).toBe(true);
    expect(scope.deployRequired).toBe(false);
    expect(scope.dockerImageRequired).toBe(false);
    expect(scope.terraformRequired).toBe(false);
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);
  });

  it("routes DOKS and platform Kubernetes deploy script changes onto the cluster-preview surface", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: ["scripts/doks-cluster-addons.mjs", "scripts/platform-kubernetes-deployment.mjs"],
      workspaces: [workspace(baseDir, "deployables", "public-web", "@test/public-web")],
    });

    expect(scope.dockerImageRequired).toBe(false);
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);
  });

  it.each(["preview", "release"])("runs a change to the %s image build in a cluster preview", (image) => {
    const changed = (suffix) => classifyChanges({ changedFiles: [`scripts/build-${image}-image${suffix}`] });
    expect(changed(".mjs")).toMatchObject({ clusterPreviewRequired: true, composeSmokeRequired: false });
    expect(changed(".test.mjs").clusterPreviewRequired).toBe(false);
  });

  it("classifies exposure-posture changes for targeted release gates", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const scope = classifyChanges({
      baseDir,
      changedFiles: [
        "scripts/marketplace-tax-readiness-evidence.mjs",
        "scripts/marketplace-stripe-money-operations-evidence.mjs",
        "scripts/release-lock.mjs",
        "docs/adr/0002-adopt-ucp-for-agent-commerce.md",
      ],
      workspaces: [workspace(baseDir, "bounded-contexts", "platform-operations", "@test/platform-operations")],
    });

    expect(scope.exposurePostureChanged).toBe(true);
    expect(scope.exposurePostureCategories).toEqual([
      "live-money-provider",
      "rollout-policy",
      "tax-posture",
      "ucp-signed-write",
    ]);
    expect(JSON.parse(toOutputMap(scope).exposure_posture_categories_json)).toEqual(scope.exposurePostureCategories);
  });

  it.each([
    "scripts/release-lock-monitor.mjs",
    "scripts/release-lock-monitor.test.mjs",
    ".github/workflows/platform-production-lock-monitor.yml",
  ])("classifies %s as rollout policy", (file) => {
    expect(classifyChanges({ changedFiles: [file] }).exposurePostureCategories).toContain("rollout-policy");
  });
});
