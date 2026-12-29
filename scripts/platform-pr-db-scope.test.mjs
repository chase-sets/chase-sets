import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { classifyChanges, listChangedFiles, resolveChangeScope } from "./change-scope.mjs";
import { createCiGatePlan } from "./ci-gate-plan.mjs";
import { platformPrChangeDoesNotAffectDb, platformPrWorkflow, setupPnpmAction } from "./lib/platform-pr-db-scope.mjs";
import { listWorkspacePackages } from "./lib/repo.mjs";

vi.mock("./lib/repo.mjs", async (importOriginal) => {
  const repo = await importOriginal();
  return { ...repo, listWorkspacePackages: vi.fn(repo.listWorkspacePackages) };
});

const workflow = `name: Platform PR
on: [pull_request, merge_group]
permissions:
  contents: read
jobs:
  change-scope:
    runs-on: ubuntu-latest
    steps:
      - run: node scope.mjs
  db-tests:
    needs: change-scope
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:db
  workflow-lint:
    runs-on: ubuntu-latest
    steps:
      - run: lint
  preview-deploy-smoke:
    needs: db-tests
    runs-on: ubuntu-latest
    steps:
      - run: deploy-preview
  pr-required:
    needs: [db-tests, preview-deploy-smoke]
    runs-on: ubuntu-latest
    steps:
      - run: require-success
`;

const previewOnly = workflow.replace("run: deploy-preview", "run: guarded-preview");
const lintOnly = workflow.replace("run: lint", "run: improved-lint");
const localDbCallee = ".github/workflows/platform-preview-cleanup-worker.yml";
const computedDbHelper = "scripts/build-ci-actionlint-queue.sh";
const workflowWithComputedDbHelper = workflow.replace(
  "run: node scope.mjs",
  "run: |\n          helper=build-ci-actionlint\n          bash scripts/${helper}-queue.sh",
);
const workflowWithDbCallee = workflow.replace(
  "    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm test:db",
  `    uses: ./${localDbCallee}`,
);
const dbWorkspaces = [
  {
    name: "@chase-sets/discovery",
    root: "bounded-contexts",
    dirName: "discovery",
    dir: path.resolve("bounded-contexts/discovery"),
    packageJson: { scripts: { "test:db": "vitest run" } },
  },
  {
    name: "@chase-sets/app-platform-api",
    root: "deployables",
    dirName: "platform-api",
    dir: path.resolve("deployables/platform-api"),
    packageJson: { scripts: { "test:db": "vitest run" } },
  },
];

it("links the locked workflow parser only for workflow comparisons on a clean runner", () => {
  const job = parse(readFileSync(platformPrWorkflow, "utf8")).jobs["change-scope"];
  const setup = job.steps.findIndex((step) => step.uses === "./.github/actions/setup-pnpm-workspace");
  expect(setup).toBeGreaterThanOrEqual(0);
  expect(setup).toBeLessThan(job.steps.findIndex((step) => step.id === "scope"));
  const action = parse(readFileSync(setupPnpmAction, "utf8"));
  const step = action.runs.steps.find((entry) => entry.name === "Prepare workflow comparison");
  expect(step.if).toBe("github.job == 'change-scope' && inputs.install != 'true'");
  expect(step.env.QUEUE_BASE).toBe("${{ github.event.merge_group.base_sha }}");
  const bash =
    process.platform === "win32"
      ? path.resolve(execGit("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
      : "bash";
  const run = (diffStatus, parserStatus = 0, queueBase = "") =>
    spawnSync(
      bash,
      [
        "-c",
        `
      git() { echo "$*"; return ${diffStatus}; }
      pnpm() { echo "$*"; }
      node() { return ${parserStatus}; }
      ${step.run}
    `,
      ],
      { encoding: "utf8", env: { ...process.env, QUEUE_BASE: queueBase } },
    );
  const diff = `diff --quiet --no-renames HEAD^1...HEAD -- ${platformPrWorkflow}\n`;
  expect(run(0)).toMatchObject({ status: 0, stdout: diff });
  expect(run(0, 0, "queue-base")).toMatchObject({ status: 0, stdout: diff.replace("HEAD^1", "queue-base") });
  expect(run(1)).toMatchObject({
    status: 0,
    stdout: diff + "--filter chase-sets install --frozen-lockfile --ignore-scripts\n",
  });
  expect(run(1, 1).status).toBe(1);
  expect(run(128, 1).status).toBe(1);
});

it("warns and keeps the full selection if the workflow parser cannot load", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { registerHooks } from "node:module";
    import { platformPrChangeDoesNotAffectDb } from "./scripts/lib/platform-pr-db-scope.mjs";
    registerHooks({ resolve(id, context, next) {
      if (id === "yaml") throw new Error("uninstalled");
      return next(id, context);
    } });
    console.log(platformPrChangeDoesNotAffectDb(${JSON.stringify(workflow)}, ${JSON.stringify(lintOnly)}));
  `,
    ],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("false");
  expect(result.stderr).toContain("Workflow YAML parser unavailable");
});

describe("Platform PR DB-scope proof", () => {
  it("accepts only isolated changes to existing jobs", () => {
    expect(platformPrChangeDoesNotAffectDb(workflow, previewOnly)).toBe(true);
    expect(
      platformPrChangeDoesNotAffectDb(
        workflow,
        workflow
          .replace("  workflow-lint:\n", "  workflow-lint:\n    permissions:\n      contents: read\n")
          .replace("run: lint", "run: improved-lint"),
      ),
    ).toBe(true);
  });

  it.each([
    ["DB command", previewOnly.replace("pnpm test:db", "pnpm test:db:other")],
    ["upstream scope", previewOnly.replace("node scope.mjs", "node other-scope.mjs")],
    ["required aggregator", previewOnly.replace("require-success", "other-requirement")],
    ["global permissions", previewOnly.replace("contents: read", "contents: write")],
    ["event trigger", previewOnly.replace("pull_request,", "workflow_dispatch,")],
    ["preview dependency", previewOnly.replace("needs: db-tests", "needs: change-scope")],
    ["job name", previewOnly.replace("  workflow-lint:\n", "  workflow-lint:\n    name: PR Required\n")],
    [
      "unexpected preview lock",
      previewOnly.replace("  preview-deploy-smoke:\n", "  preview-deploy-smoke:\n    concurrency: unqualified\n"),
    ],
    ["job set", previewOnly.replace("  workflow-lint:", "  changed-lint:")],
    ["duplicate key", previewOnly.replace("jobs:\n", "jobs: {}\njobs:\n")],
    [
      "alias",
      previewOnly
        .replace("steps:\n      - run: lint", "steps: &lintSteps\n      - run: lint")
        .replace("steps:\n      - run: guarded-preview", "steps: *lintSteps"),
    ],
    ["malformed YAML", "jobs: ["],
    ["scalar steps", workflow.replace("steps:\n      - run: lint", "steps: not-a-list")],
    ["unchanged", workflow],
  ])("retains full scope for %s", (_name, candidate) => {
    expect(platformPrChangeDoesNotAffectDb(workflow, candidate)).toBe(false);
  });

  it("refuses even allowed job steps if DB depends on that job", () => {
    const base = workflow.replace("needs: change-scope", "needs: [change-scope, workflow-lint]");
    expect(platformPrChangeDoesNotAffectDb(base, base.replace("run: lint", "run: improved-lint"))).toBe(false);
  });
});

const smokeOf = ({ clusterPreviewRequired, composeSmokeRequired }) => ({
  clusterPreviewRequired,
  composeSmokeRequired,
});

function resolve(
  candidate,
  otherFiles = [],
  {
    workflowStatus = "M",
    firstParent = false,
    enrollPublicPresence = false,
    baseWorkflow = workflow,
    workspaceInventory = dbWorkspaces,
    exactFiles,
    skippedPackage = false,
  } = {},
) {
  const changedFiles = [platformPrWorkflow, ...otherFiles];
  const comparisonBase = firstParent ? "parent" : "base";
  const workspaces = [...workspaceInventory];
  if (enrollPublicPresence) {
    workspaces.push({
      name: "@chase-sets/public-presence",
      root: "bounded-contexts",
      dirName: "public-presence",
      dir: path.resolve("bounded-contexts/public-presence"),
      packageJson: { scripts: { test: "vitest run" } },
    });
  }
  const execFileSync = (_git, args) => {
    if (args[0] === "rev-list") return "head parent topic\n";
    if (args[0] === "merge-base") return "base\n";
    if (args[0] === "diff" && args.includes("-z") && args.includes(`${comparisonBase}...head`)) {
      return `${(exactFiles ?? changedFiles).join("\0")}\0`;
    }
    if (args[0] === "diff" && args.includes("--name-only")) return changedFiles.join("\n");
    if (args[0] === "diff" && args.includes("--name-status") && args.includes(`${comparisonBase}...head`)) {
      return `${workflowStatus}\t${platformPrWorkflow}\n`;
    }
    if (args[0] === "show" && args[1] === `${comparisonBase}:${platformPrWorkflow}`) return baseWorkflow;
    if (args[0] === "show" && args[1] === `head:${platformPrWorkflow}`) return candidate;
    throw new Error("Unexpected Git read");
  };
  if (skippedPackage) {
    vi.mocked(listWorkspacePackages).mockImplementationOnce(({ onSkippedWorkspace }) => {
      onSkippedWorkspace({ packageJsonPath: path.resolve("deployables/unreadable/package.json"), reason: "fixture" });
      return workspaces;
    });
  }
  return {
    resolved: resolveChangeScope("event-base", "head", {
      firstParent,
      execFileSync,
      workspaces: skippedPackage ? undefined : workspaces,
    }).scope,
    full: classifyChanges({ changedFiles, workspaces }),
  };
}

describe("cluster preview across workflow changes", () => {
  const baseWorkflow =
    workflow +
    `
  e2e-tests:
    runs-on: ubuntu-latest
    steps:
      - run: test-browser
`;
  const browserSteps = baseWorkflow.replace("test-browser", "new-browser");

  it.each([
    ["changed steps", browserSteps],
    ["a job condition", baseWorkflow.replace("  e2e-tests:", "  e2e-tests:\n    if: false")],
    ["the DB job", baseWorkflow.replace("pnpm test:db", "pnpm test:db:other")],
    ["the final job", baseWorkflow.replace("require-success", "other-requirement")],
    [
      "a new job",
      `${baseWorkflow}  native-crate-tests:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo test\n`,
    ],
    ["a removed job", workflow],
  ])("leaves the smoke choice to the other files for %s", (_name, candidate) => {
    for (const [files, clusterPreviewRequired, composeSmokeRequired] of [
      [[], false, false],
      [["scripts/lib/native-crate-test-scope.mjs"], false, false],
      [[".dockerignore"], false, true],
      [["Dockerfile"], true, false],
      [["infrastructure/helm/platform/values.yaml"], true, false],
      [["scripts/preview-native-discovery-host.mjs"], true, false],
    ]) {
      const { resolved, full } = resolve(candidate, files, { baseWorkflow, firstParent: true });
      expect(full.clusterPreviewRequired).toBe(true);
      expect(resolved, files.join()).toEqual({ ...full, clusterPreviewRequired, composeSmokeRequired });
    }
  });

  it.each([
    ["the preview's steps", baseWorkflow.replace("deploy-preview", "deploy-other")],
    ["what the preview waits for", baseWorkflow.replace("needs: db-tests", "needs: change-scope")],
    ["the job that selects the preview", baseWorkflow.replace("node scope.mjs", "node other-scope.mjs")],
    ["a removed preview", cutJob("preview-deploy-smoke")],
    ["shared permissions", baseWorkflow.replace("contents: read", "contents: write")],
    ["an event", baseWorkflow.replace("pull_request,", "workflow_dispatch,")],
    ["shared environment values", baseWorkflow.replace("jobs:", "env:\n  MODE: other\njobs:")],
    ["an invalid workflow", "jobs: ["],
    ["an unreadable workflow", null],
  ])("keeps the cluster preview for %s", (_name, candidate) => {
    const { resolved, full } = resolve(candidate, [], { baseWorkflow });
    expect(resolved).toMatchObject({ clusterPreviewRequired: true, composeSmokeRequired: full.composeSmokeRequired });
  });

  function cutJob(name) {
    const start = baseWorkflow.indexOf(`  ${name}:\n`);
    const next = baseWorkflow.slice(start + 1).search(/^ {2}\S/m);
    return baseWorkflow.slice(0, start) + baseWorkflow.slice(start + 1 + next);
  }

  it("drops both the smoke and the DB tests for an edit that affects neither", () => {
    expect(resolve(lintOnly).resolved).toMatchObject({
      clusterPreviewRequired: false,
      composeSmokeRequired: false,
      dbTestsRequired: false,
    });
  });

  it("keeps the full selection when a workspace package cannot be read", () => {
    const { resolved, full } = resolve(lintOnly, [], { skippedPackage: true });
    expect(full).toMatchObject({ clusterPreviewRequired: true, dbTestsRequired: true });
    expect(resolved).toEqual(full);
  });

  it("still previews when the pull request asks for one", () => {
    const { resolved } = resolve(browserSteps, [], { baseWorkflow });
    for (const labels of [[], ["preview"]]) {
      const { gates } = createCiGatePlan({
        mode: "pull-request",
        provenance: "same-repository",
        labels,
        scope: resolved,
      });
      const required = gates.filter((gate) => gate.selection === "REQUIRED").map((gate) => gate.id);
      expect(required).toContain("e2e-tests");
      expect(required.includes("preview-deploy-smoke")).toBe(labels.includes("preview"));
    }
  });
});

describe("DB selection across workflow changes", () => {
  const withoutApiDb = dbWorkspaces.map((workspace) =>
    workspace.name === "@chase-sets/app-platform-api" ? { ...workspace, packageJson: { scripts: {} } } : workspace,
  );
  const changedLintWithDbCallee = workflowWithDbCallee.replace("run: lint", "run: improved-lint");
  it.each([
    ["a shared runtime helper changes", lintOnly, ["scripts/lib/process.mjs"], {}],
    [
      "a changed helper is invoked through a computed prerequisite path",
      workflowWithComputedDbHelper.replace("run: lint", "run: improved-lint"),
      [computedDbHelper],
      { baseWorkflow: workflowWithComputedDbHelper },
    ],
    ["preview steps change alongside separate cleanup code", previewOnly, ["scripts/lib/preview-cleanup-pr.mjs"], {}],
    ["the shared authority manifest changes", lintOnly, ["scripts/managed-postgres-authority-manifest.json"], {}],
    [
      "a local DB reusable callee changes",
      changedLintWithDbCallee,
      [localDbCallee],
      { baseWorkflow: workflowWithDbCallee },
    ],
    ["a local DB reusable callee is unresolved", changedLintWithDbCallee, [], { baseWorkflow: workflowWithDbCallee }],
    [
      "the API manifest loses DB scripts",
      lintOnly,
      ["deployables/platform-api/package.json"],
      { workspaceInventory: withoutApiDb },
    ],
    ["the API inventory is missing", lintOnly, [], { workspaceInventory: dbWorkspaces.slice(0, 1) }],
    [
      "the exact Git list differs",
      lintOnly,
      [],
      { exactFiles: [platformPrWorkflow, "infrastructure/runtime/main.mjs"] },
    ],
  ])("keeps DB selected in both gate modes when %s", (_name, candidate, files, options) => {
    const { resolved, full } = resolve(candidate, files, options);
    expect({ ...resolved, ...smokeOf(full) }).toEqual(full);
    for (const mode of ["pull-request", "merge-group"]) {
      const db = createCiGatePlan({ mode, provenance: "same-repository", scope: resolved }).gates.find(
        ({ id }) => id === "db-tests",
      ).selection;
      expect(db).toBe("REQUIRED");
    }
  });

  it("keeps DB on when Git quotes a native parity path", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "change-scope-git-path-"));
    const git = (...args) => execGit("git", ["-c", "core.quotePath=true", ...args], { cwd: dir, encoding: "utf8" });
    const write = (file, content) => {
      const target = path.join(dir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    try {
      git("init", "-q");
      git("config", "user.name", "Scope fixture");
      git("config", "user.email", "scope@example.invalid");
      write(platformPrWorkflow, workflow);
      git("add", ".");
      git("commit", "-qm", "Base workflow");
      const base = git("rev-parse", "HEAD").trim();
      write(platformPrWorkflow, lintOnly);
      const native =
        "bounded-contexts/discovery/features/search/read-model/suggestion-backend/src/synthetic-caf\u00e9.rs";
      write(native, "// Fixture path only\n");
      git("add", ".");
      git("commit", "-qm", "Lint and native path");
      const head = git("rev-parse", "HEAD").trim();
      const options = { cwd: dir, workspaces: dbWorkspaces, execFileSync: (_name, args) => git(...args) };
      const paths = listChangedFiles(base, head, options);
      expect(paths).toHaveLength(2);
      expect(paths).not.toContain(native);
      const { scope } = resolveChangeScope(base, head, options);
      expect(scope.changedFiles).toEqual(
        classifyChanges({ changedFiles: paths, workspaces: dbWorkspaces }).changedFiles,
      );
      expect(scope.dbTestsRequired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the old workflow of a filtered clone cannot be downloaded", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "change-scope-filtered-"));
    const origin = path.join(dir, "origin");
    const clone = path.join(dir, "clone");
    const git = (cwd, ...args) => execGit("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const commit = (source, message) => {
      const target = path.join(origin, platformPrWorkflow);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, source);
      git(origin, "add", ".");
      git(origin, "commit", "-qm", message);
      return git(origin, "rev-parse", "HEAD").trim();
    };
    const publicPresence = {
      name: "@chase-sets/public-presence",
      root: "bounded-contexts",
      dirName: "public-presence",
      dir: path.resolve("bounded-contexts/public-presence"),
      packageJson: { scripts: { test: "vitest run" } },
    };
    try {
      mkdirSync(origin);
      git(origin, "init", "-q");
      git(origin, "config", "user.name", "Scope fixture");
      git(origin, "config", "user.email", "scope@example.invalid");
      git(origin, "config", "uploadpack.allowFilter", "true");
      git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
      const base = commit(workflow, "Base workflow");
      const head = commit(previewOnly, "Preview step");
      git(dir, "clone", "-q", "--filter=blob:none", pathToFileURL(origin).href, clone);
      const resolveInClone = () =>
        resolveChangeScope(base, head, {
          workspaces: [...dbWorkspaces, publicPresence],
          execFileSync: (_name, args) => git(clone, ...args),
        });

      git(clone, "remote", "set-url", "origin", pathToFileURL(path.join(dir, "missing")).href);
      expect(resolveInClone).toThrow(`git show ${base}:${platformPrWorkflow}`);

      git(clone, "remote", "set-url", "origin", pathToFileURL(origin).href);
      const { scope, fallbackReason } = resolveInClone();
      expect(fallbackReason).toBe(null);
      expect(scope).toMatchObject({
        changedFiles: [platformPrWorkflow],
        unitTestsRequired: true,
        dbTestsRequired: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("keeps paths, preview and E2E selected (first parent: %s)", (firstParent) => {
    const { resolved, full } = resolve(previewOnly, [], { firstParent });
    expect(full.dbTestsRequired).toBe(true);
    // The workflow change selects the shared Chromium setup suite, Agent Apps since admin_auth retired with admin-web.
    expect(full.e2eSuiteIds).toContain("agent_apps");
    expect(full.clusterPreviewRequired).toBe(true);
    expect(full.workflowLintRequired).toBe(true);
    expect(resolved).toEqual({ ...full, dbTestsRequired: false });
  });

  it.each(["pull-request", "merge-group"])(
    "preserves required check selections and enrolls source tests (%s)",
    (mode) => {
      const { resolved, full } = resolve(previewOnly, [], { enrollPublicPresence: true });
      const plan = (scope) => createCiGatePlan({ mode, provenance: "same-repository", scope });
      const required = (scope) =>
        new Set(
          plan(scope)
            .gates.filter(({ selection }) => selection === "REQUIRED")
            .map(({ id }) => id),
        );
      const before = required(full);
      const after = required(resolved);
      expect([...before].filter((id) => !after.has(id))).toEqual(["db-tests"]);
      expect(resolved.affectedWorkspaces).toEqual(["@chase-sets/public-presence"]);
      expect(after.has("unit-tests")).toBe(true);
    },
  );

  it.each([
    ["actual DB parity input", previewOnly, ["pnpm-lock.yaml"], "M"],
    ["actual DB workspace", previewOnly, ["bounded-contexts/discovery/src/index.ts"], "M"],
    ["shared workflow action", previewOnly, [".github/actions/setup-pnpm-workspace/action.yml"], "M"],
    ["scope control edit", previewOnly, ["scripts/change-scope.mjs"], "M"],
    ["DB job edit", previewOnly.replace("pnpm test:db", "pnpm test:db:other"), [], "M"],
    ["workflow replacement", previewOnly, [], "T"],
    ["unreadable workflow", null, [], "M"],
  ])("retains current selection for %s", (_name, candidate, otherFiles, workflowStatus) => {
    const { resolved, full } = resolve(candidate, otherFiles, { workflowStatus });
    expect(full.dbTestsRequired).toBe(true);
    expect(resolved).toEqual(full);
  });
});
import { execFileSync as execGit, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { pathToFileURL } from "node:url";
