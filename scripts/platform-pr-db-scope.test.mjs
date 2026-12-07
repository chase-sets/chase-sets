import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyChanges, resolveChangeScope } from "./change-scope.mjs";
import { createCiGatePlan } from "./ci-gate-plan.mjs";
import { platformPrChangeDoesNotAffectDb, platformPrWorkflow } from "./lib/platform-pr-db-scope.mjs";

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
    ["unchanged", workflow],
  ])("retains full scope for %s", (_name, candidate) => {
    expect(platformPrChangeDoesNotAffectDb(workflow, candidate)).toBe(false);
  });

  it("refuses even allowed job steps if DB depends on that job", () => {
    const base = workflow.replace("needs: change-scope", "needs: [change-scope, workflow-lint]");
    expect(platformPrChangeDoesNotAffectDb(base, base.replace("run: lint", "run: improved-lint"))).toBe(false);
  });
});

function resolve(
  candidate,
  otherFiles = [],
  { workflowStatus = "M", firstParent = false, enrollPublicPresence = false } = {},
) {
  const changedFiles = [platformPrWorkflow, ...otherFiles];
  const comparisonBase = firstParent ? "parent" : "base";
  const workspaces = [
    {
      name: "@chase-sets/discovery",
      root: "bounded-contexts",
      dirName: "discovery",
      dir: path.resolve("bounded-contexts/discovery"),
      packageJson: { scripts: { "test:db": "vitest run" } },
    },
  ];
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
    if (args[0] === "diff" && args.includes("--name-only")) return changedFiles.join("\n");
    if (args[0] === "diff" && args.includes("--name-status") && args.includes(`${comparisonBase}...head`)) {
      return `${workflowStatus}\t${platformPrWorkflow}\n`;
    }
    if (args[0] === "show" && args[1] === `${comparisonBase}:${platformPrWorkflow}`) return workflow;
    if (args[0] === "show" && args[1] === `head:${platformPrWorkflow}`) return candidate;
    throw new Error("Unexpected Git read");
  };
  return {
    resolved: resolveChangeScope("event-base", "head", { firstParent, execFileSync, workspaces }).scope,
    full: classifyChanges({ changedFiles, workspaces }),
  };
}

describe("DB selection across workflow changes", () => {
  it.each([false, true])("keeps paths, preview and E2E selected (first parent: %s)", (firstParent) => {
    const { resolved, full } = resolve(previewOnly, [], { firstParent });
    expect(full.dbTestsRequired).toBe(true);
    expect(full.e2eSuiteIds).toContain("admin_auth");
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
