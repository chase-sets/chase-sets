import { execFileSync, spawnSync } from "node:child_process";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { classifyChanges, listChangedFiles, resolveChangeScope, toOutputMap } from "./change-scope.mjs";
import {
  CI_GATE_CATEGORIES,
  CI_GATE_DEFINITIONS,
  CI_GATE_EXECUTABILITY,
  CI_GATE_SELECTIONS,
  FULL_BATTERY_LABELS,
  ciGatePlanOutputMap,
  createCiGatePlan,
  validateCiGatePlan,
} from "./ci-gate-plan.mjs";
import {
  batchE2eSuiteIds,
  cortenAdminBrowserSelection,
  cortenMarketplaceBrowserSelection,
  e2eSuites,
} from "./e2e-suites.mjs";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { ALWAYS_RUN, VERIFY_STATIC_SURFACES } from "./verify-static-surfaces.mjs";
import { prepareHostedResponsiveEvidenceArtifact } from "./validate-responsive-evidence-artifacts.mjs";

const REPOSITORY_SCAN_TEST_TIMEOUT_MS = 120_000;
const selectionFixture = JSON.parse(readFileSync("scripts/fixtures/ci-e2e-selection.json", "utf8"));
const E2E_SELECTION_BASE_SHA = "6dd05a038a8863a1b28a96d68ccdb7906a16bed4";
const priorPlannerSource = execFileSync("git", ["show", `${E2E_SELECTION_BASE_SHA}:scripts/ci-gate-plan.mjs`], {
  encoding: "utf8",
}).replace('"./e2e-suites.mjs"', JSON.stringify(pathToFileURL(path.resolve("scripts/e2e-suites.mjs")).href));
const priorDirectory = mkdtempSync(path.join(os.tmpdir(), "ci-e2e-baseline-"));
let priorPlanner;
try {
  const priorFile = path.join(priorDirectory, "ci-gate-plan.mjs");
  writeFileSync(priorFile, priorPlannerSource);
  priorPlanner = await import(pathToFileURL(priorFile).href);
} finally {
  rmSync(priorDirectory, { recursive: true, force: true });
}
const { createCiGatePlan: priorCreateCiGatePlan, ciGatePlanOutputMap: priorOutputMap } = priorPlanner;
const workspaces = listWorkspacePackages();
const scopedCases = selectionFixture.cases.map((entry) => ({
  ...entry,
  scope: classifyChanges({ changedFiles: entry.changedFiles, workspaces }),
}));

const connectorBatches = ["tcgplayer_connector_extension_authority", "tcgplayer_connector_extension_restart_probe"];

// Browser dispatch runs each connector extension Playwright project in its own batch.
function expectedBrowserBatches(batches) {
  return batches.flatMap((batch) => (batch === "tcgplayer_connector_extension" ? connectorBatches : [batch]));
}

function executedSuiteIds(plan, outputMap = ciGatePlanOutputMap) {
  const gate = plan.gates.find(({ id }) => id === "e2e-tests");
  return outputMap(plan).e2e_tests_required === "true"
    ? gate.e2eBatches.flatMap((batch) => batch.split(",")).sort()
    : [];
}

function assertExecutableParity(planner = createCiGatePlan) {
  for (const entry of scopedCases) {
    const group = executedSuiteIds(planner({ mode: "merge-group", scope: entry.scope }));
    for (const scenario of scenarios.filter(({ mode }) => mode === "pull-request")) {
      expect(
        executedSuiteIds(planner({ ...scenario, scope: entry.scope })),
        JSON.stringify(entry.changedFiles),
      ).toEqual(group);
    }
  }
}

function assertPreservedSelection(planner = createCiGatePlan) {
  for (const entry of scopedCases) {
    expect(entry.scope.e2eSuiteIds).toEqual(entry.suiteIds);
    expect(entry.scope.cortenMarketplaceBrowserRequired, JSON.stringify(entry.changedFiles)).toBe(
      entry.cortenMarketplaceBrowser,
    );
    for (const scenario of scenarios) {
      const inputs = { ...scenario, scope: entry.scope };
      const prior = priorCreateCiGatePlan(inputs);
      const candidate = planner(inputs);
      const expected = withPostBaseGates(structuredClone(prior), entry.scope);
      const guard = expected.gates.find(({ id }) => id === "known-failure-guard");
      expect(guard.selection).toBe("REQUIRED");
      guard.category = "merge-group-only";
      guard.selection = scenario.mode === "merge-group" ? "REQUIRED" : "NOT_REQUIRED";
      guard.reason = scenario.mode;
      const staticGate = expected.gates.find(({ id }) => id === "static");
      expect(staticGate.name).toBe("Static Checks");
      staticGate.name = "Static Source Checks";
      const e2e = expected.gates.find(({ id }) => id === "e2e-tests");
      expect(e2e.e2eBatches).toEqual(entry.batches);
      e2e.e2eBatches = expectedBrowserBatches(entry.batches);
      e2e.category = "scope-gated";
      e2e.selection = entry.suiteIds.length > 0 ? "REQUIRED" : "NOT_REQUIRED";
      e2e.reason = entry.suiteIds.length > 0 ? "scope" : "not-affected";
      expect(candidate, `${JSON.stringify(entry.changedFiles)} ${JSON.stringify(scenario)}`).toEqual(expected);
      expect(executedSuiteIds(candidate)).toEqual(
        expectedBrowserBatches(entry.batches)
          .flatMap((batch) => batch.split(","))
          .sort(),
      );
    }
  }
}

// The gates added after both parity bases, in order right after E2E Tests, each selected only by its
// own classifier flag: the Catalog UAT spec's synthetic tests, marketplace-web's kept browser specs
// against the Corten marketplace, admin-web's kept browser specs against the Corten admin, and the
// Corten pilot check.
const postBaseGates = [
  { id: "catalog-uat-synthetic", name: "Catalog UAT Synthetic Tests", capability: "catalogUatSyntheticRequired" },
  {
    id: "corten-marketplace-browser",
    name: "Corten Marketplace Browser Tests",
    capability: "cortenMarketplaceBrowserRequired",
  },
  { id: "corten-admin-browser", name: "Corten Admin Browser Tests", capability: "cortenAdminBrowserRequired" },
  { id: "corten-public-browser", name: "Corten Public Browser Tests", capability: "cortenPublicBrowserRequired" },
  { id: "corten-pilot-check", name: "Corten Pilot Check", capability: "cortenPilotCheckRequired" },
];

function expectedPostBaseGate(id, scope) {
  const { name, capability } = postBaseGates.find((gate) => gate.id === id);
  return {
    id,
    name,
    category: "scope-gated",
    selection: scope[capability] ? "REQUIRED" : "NOT_REQUIRED",
    executability: "REPOSITORY_LOCAL",
    reason: scope[capability] ? "scope" : "not-affected",
    hostedOnlyReason: null,
    affectedWorkspaces: [...scope.affectedWorkspaces],
    e2eBatches: [],
  };
}

function expectedCatalogUatSyntheticGate(scope) {
  return expectedPostBaseGate("catalog-uat-synthetic", scope);
}

function withPostBaseGates(plan, scope) {
  const index = plan.gates.findIndex(({ id }) => id === "e2e-tests");
  plan.gates.splice(index + 1, 0, ...postBaseGates.map(({ id }) => expectedPostBaseGate(id, scope)));
  return plan;
}

function withPostBaseNeeds(ids) {
  const index = ids.indexOf("e2e-tests");
  return [...ids.slice(0, index + 1), ...postBaseGates.map(({ id }) => id), ...ids.slice(index + 1)];
}

const IMPLEMENTATION_BASE_SHA = "0b4bf3adde0adda5bae2060dd898443cb4dcdb21";
execFileSync("git", ["cat-file", "-e", `${IMPLEMENTATION_BASE_SHA}^{commit}`], { stdio: "ignore" });
const baseWorkflow = execFileSync("git", ["show", `${IMPLEMENTATION_BASE_SHA}:.github/workflows/platform-pr.yml`], {
  encoding: "utf8",
});
const headWorkflow = readFileSync(".github/workflows/platform-pr.yml", "utf8");

function workflowJobs(source) {
  const matches = [...source.matchAll(/^  ([a-z0-9-]+):\n(?=    name:)/gm)];
  return matches.map((match, index) => {
    const end = matches[index + 1]?.index ?? source.length;
    const text = source.slice(match.index, end);
    const name = text.match(/^    name:\s+(.+)$/m)?.[1].replace(/ \(.+$/, "");
    return { id: match[1], name, text };
  });
}

function workflowJob(source, id) {
  const job = workflowJobs(source).find((entry) => entry.id === id);
  if (!job) throw new Error(`Missing workflow job ${id}`);
  return job;
}

function workflowCondition(source, id) {
  const lines = workflowJob(source, id).text.replaceAll("\r\n", "\n").split("\n");
  const index = lines.findIndex((line) => line.startsWith("    if: "));
  if (index === -1) return null;
  if (lines[index] !== "    if: >") return lines[index].slice("    if: ".length).trim();
  const parts = [];
  for (const line of lines.slice(index + 1)) {
    if (/^    \S/.test(line)) break;
    if (line.trim()) parts.push(line.trim());
  }
  return parts.join(" ");
}

function requiredNeeds(source) {
  const job = workflowJob(source, "pr-required").text;
  const block = job.match(/    needs:\n((?:      - [a-z0-9-]+\n)+)/)?.[1];
  if (!block) throw new Error("Missing pr-required needs list");
  return [...block.matchAll(/- ([a-z0-9-]+)/g)].map((match) => match[1]);
}

function requiredCalls(source) {
  return [
    ...workflowJob(source, "pr-required").text.matchAll(
      /^\s+(require(?:_targeted_heavy|_heavy)?_job) "([A-Z][^"]+)" "([^"]+)" "([^"]+)"$/gm,
    ),
  ].map((match) => ({ helper: match[1], name: match[2], result: match[3], required: match[4] }));
}

function derivedCategories(source) {
  const jobs = workflowJobs(source);
  const idsByName = new Map(jobs.map(({ id, name }) => [name, id]));
  const categories = new Map();
  for (const call of requiredCalls(source)) {
    const id = idsByName.get(call.name);
    if (!id) throw new Error(`Required call has no job: ${call.name}`);
    const category =
      call.helper === "require_targeted_heavy_job"
        ? "targeted-heavy"
        : call.helper === "require_heavy_job"
          ? "full-battery-only"
          : call.required === "true"
            ? "always-required"
            : "scope-gated";
    categories.set(id, category);
  }
  for (const id of requiredNeeds(source)) if (!categories.has(id)) categories.set(id, "pr-complement");
  categories.set("pr-required", "aggregation");
  return new Map([...requiredNeeds(source), "pr-required"].map((id) => [id, categories.get(id)]));
}

function scopeOutputs(scope) {
  return {
    local_checks: scope.localChecksRequired,
    unit_tests: scope.unitTestsRequired,
    db_tests: scope.dbTestsRequired,
    e2e_tests: scope.e2eTestsRequired,
    integration_risk_required: scope.integrationRiskRequired,
    build: scope.buildRequired,
    docker_image: scope.dockerImageRequired,
    workflow_lint: scope.workflowLintRequired,
    terraform: scope.terraformRequired,
    cluster_preview: scope.clusterPreviewRequired,
    compose_smoke: scope.composeSmokeRequired,
  };
}

function fullBattery(mode, labels) {
  return mode === "merge-group" || labels.some((label) => FULL_BATTERY_LABELS.includes(label));
}

function evaluateBaseExpression(expression, { mode, labels, provenance, scope }) {
  let value = expression;
  for (const label of FULL_BATTERY_LABELS) {
    value = value.replaceAll(
      `contains(github.event.pull_request.labels.*.name, '${label}')`,
      JSON.stringify(labels.includes(label)),
    );
  }
  value = value
    .replaceAll(
      "github.event.pull_request.head.repo.full_name == github.repository",
      JSON.stringify(provenance === "same-repository"),
    )
    .replaceAll("github.event_name", JSON.stringify(mode === "pull-request" ? "pull_request" : "merge_group"));
  const outputs = {
    ...scopeOutputs(scope),
    full_battery_required: fullBattery(mode, labels),
  };
  for (const [key, output] of Object.entries(outputs)) {
    value = value.replaceAll(`needs['change-scope'].outputs.${key}`, JSON.stringify(String(output)));
  }
  if (/\b(?:github|needs|contains)\b/.test(value)) throw new Error(`Unresolved workflow expression: ${value}`);
  if (!/^[\s()!&|='"a-z_-]+$/.test(value)) throw new Error(`Unsafe workflow expression: ${value}`);
  return Function(`"use strict"; return Boolean(${value});`)();
}

function baseComplementExpression(source, variable) {
  const match = workflowJob(source, "pr-required").text.match(
    new RegExp(`^\\s+${variable}=\"\\$\\{\\{ (.+) \\}\\}\"$`, "m"),
  );
  if (!match) throw new Error(`Missing ${variable} expression`);
  return match[1];
}

function baseSelection(id, inputs) {
  if (["known-failure-guard", "change-scope", "typecheck", "pr-required"].includes(id)) return true;
  if (id === "preview-deploy-smoke") {
    return evaluateBaseExpression(baseComplementExpression(baseWorkflow, "preview_required"), inputs);
  }
  if (id === "compose-preview-smoke") {
    return evaluateBaseExpression(baseComplementExpression(baseWorkflow, "compose_required"), inputs);
  }
  return evaluateBaseExpression(workflowCondition(baseWorkflow, id), inputs);
}

function expectedReason(id, category, required, { mode, labels, scope, provenance }) {
  if (category === "merge-group-only") return mode;
  if (category === "always-required" || category === "aggregation") return "always";
  if (category === "pr-complement") {
    if (mode === "merge-group") return "merge-group";
    if (id === "preview-deploy-smoke") {
      if (provenance === "fork") return "fork";
      if (labels.includes("preview")) return "preview-label";
      return required ? "scope" : "not-affected";
    }
    if (labels.includes("preview")) return "preview-label";
    return required ? "scope" : "not-affected";
  }
  const capability = CI_GATE_DEFINITIONS.find((entry) => entry.id === id).capability;
  if (!scope[capability]) return "not-affected";
  if (category === "scope-gated") return "scope";
  if (!required) return "pr-fast-lane";
  if (mode === "merge-group") return "merge-group";
  if (labels.length > 0) return "label";
  return `integration-risk: ${scope.integrationRiskReason}`;
}

const corpus = [
  { name: "modified documentation", changedFiles: ["README.md"] },
  { name: "workflow-only change", changedFiles: [".github/workflows/platform-pr.yml"] },
  {
    name: "added test-only provider path",
    changedFiles: ["bounded-contexts/payments/tests/payments-api-error.test.ts"],
  },
  {
    name: "modified real provider runtime",
    changedFiles: ["bounded-contexts/payments/features/payments/api/provider-webhook-paths.ts"],
  },
  { name: "integration-risk metadata", changedFiles: ["bounded-contexts/payments/context.json"] },
  { name: "deleted infrastructure path", changedFiles: ["infrastructure/digitalocean/platform/main.tf"] },
  {
    name: "renamed provider path",
    changedFiles: [
      "bounded-contexts/payments/features/payments/api/provider-webhook-paths.ts",
      "bounded-contexts/settlement/features/payouts/api/provider-webhook-paths.ts",
    ],
  },
];

const scenarios = [
  ...[[], ...FULL_BATTERY_LABELS.map((label) => [label])].flatMap((labels) =>
    ["same-repository", "fork"].map((provenance) => ({ mode: "pull-request", labels, provenance })),
  ),
  { mode: "merge-group", labels: [], provenance: undefined },
];

describe("shared E2E setup regression and enforcement", () => {
  const baseSha = "4e22cd5906069f661bc129e7e15f4b43b3cdf780";
  const workflowPath = ".github/workflows/platform-pr.yml";
  const helperPath = "scripts/playwright-chromium-install.mjs";
  const acquisitionRows = [
    "M\t.github/workflows/platform-pr.yml",
    "D\t.github/workflows/playwright-chromium-install-diagnostics.yml",
    "M\tscripts/check-github-actions-runtime.mjs",
    "M\tscripts/check-github-actions-runtime.test.mjs",
    "D\tscripts/check-structure/playwright-chromium-install-diagnostics.test.mjs",
    "D\tscripts/playwright-chromium-install-diagnostics.mjs",
    "D\tscripts/playwright-chromium-install-diagnostics.test.mjs",
    "M\tscripts/playwright-chromium-install.mjs",
    "M\tscripts/playwright-chromium-install.test.mjs",
    "M\tscripts/provider-browser-install-timeout.mjs",
    "M\tscripts/provider-browser-install-timeout.test.mjs",
    "M\tscripts/release-qualification-scope.mjs",
  ];

  it("turns the head-bound installation and revert regressions from unselected into required Chromium", async () => {
    const historical = [
      { sha: "6ffb36ec1cf50544038869348542157ad256f721", status: "A" },
      { sha: "909dd142ae54a67f97be0b411ce7698b0b45a1b0", status: "D" },
    ].map(({ sha, status }) => {
      const rows = execFileSync(
        "git",
        ["diff-tree", "--no-commit-id", "--no-renames", "--name-status", "-r", `${sha}^`, sha],
        { encoding: "utf8" },
      )
        .trim()
        .split(/\r?\n/);
      expect(rows).toEqual([
        `M\t${workflowPath}`,
        `${status}\tscripts/install-playwright-chromium.sh`,
        `${status}\tscripts/install-playwright-chromium.test.mjs`,
      ]);
      return { head: sha, rows };
    });
    // The acquisition head is squash-prone: retain its independently captured rows, not a Git-object dependency.
    expect(
      createHash("sha256")
        .update(`${acquisitionRows.join("\n")}\n`)
        .digest("hex"),
    ).toBe("8a526750040eb9cd9046f0d3f532b848e44d8bd25aacf4dd89158a330c8cba74");
    const directory = mkdtempSync(path.join(os.tmpdir(), "setup-e2e-regression-"));
    try {
      const selectorFile = path.join(directory, "e2e-suites.mjs");
      const classifierFile = path.join(directory, "change-scope.mjs");
      writeFileSync(
        selectorFile,
        execFileSync("git", ["show", `${baseSha}:scripts/e2e-suites.mjs`], { encoding: "utf8" }).replace(
          '"./lib/risk-policy-v1.mjs"',
          JSON.stringify(pathToFileURL(path.resolve("scripts/lib/risk-policy-v1.mjs")).href),
        ),
      );
      let source = execFileSync("git", ["show", `${baseSha}:scripts/change-scope.mjs`], { encoding: "utf8" });
      for (const specifier of ["./lib/repo.mjs", "./lib/risk-policy-v1.mjs", "./lib/context-proof-sets.mjs"]) {
        source = source.replace(
          JSON.stringify(specifier),
          JSON.stringify(pathToFileURL(path.resolve("scripts", specifier)).href),
        );
      }
      source = source.replace(
        'const rootDir = fileURLToPath(new URL("../", import.meta.url));',
        `const rootDir = ${JSON.stringify(process.cwd())};`,
      );
      writeFileSync(
        classifierFile,
        source.replace('"./e2e-suites.mjs"', JSON.stringify(pathToFileURL(selectorFile).href)),
      );
      const baseline = await import(pathToFileURL(classifierFile).href);
      const regressions = [...historical, { head: "31a3165b1c9ef49a1a0a903930a7a60f1b0314b9", rows: acquisitionRows }];
      for (const { head, rows } of regressions) {
        expect(
          rows.every((row) => /^[AMD]\t[^\r\n]+$/.test(row)),
          head,
        ).toBe(true);
        const files = rows.map((row) => row.split("\t")[1]);
        for (const changedFiles of [files, [workflowPath]]) {
          const previous = baseline.classifyChanges({ changedFiles, workspaces });
          const scope = classifyChanges({ changedFiles, workspaces });
          expect(previous.e2eSuiteIds, head).toEqual([]);
          expect(baseline.toOutputMap(previous).e2e_suite_batches_json).toBe("[]");
          // #11230 also drops the base's W1-W5 Platform API unit selection.
          expect(scope).toEqual({
            ...previous,
            e2eSuiteIds: ["agent_apps"],
            e2eTestsRequired: true,
            unitTestsRequired: previous.affectedWorkspaces.length > 0,
            catalogUatSyntheticRequired: false,
            cortenMarketplaceBrowserRequired: false,
            cortenAdminBrowserRequired: false,
            cortenPublicBrowserRequired: changedFiles.includes(helperPath),
            cortenPilotCheckRequired: false,
          });
          for (const mode of ["pull-request", "merge-group"]) {
            const inputs = { mode, labels: [], provenance: "same-repository" };
            expect(
              createCiGatePlan({
                ...inputs,
                scope: {
                  ...previous,
                  catalogUatSyntheticRequired: false,
                  cortenMarketplaceBrowserRequired: false,
                  cortenAdminBrowserRequired: false,
                  cortenPublicBrowserRequired: false,
                  cortenPilotCheckRequired: false,
                },
              }).gates.find(({ id }) => id === "e2e-tests"),
            ).toMatchObject({ selection: "NOT_REQUIRED", e2eBatches: [] });
            const plan = createCiGatePlan({ ...inputs, scope });
            expect(plan.gates.find(({ id }) => id === "e2e-tests")).toMatchObject({
              selection: "REQUIRED",
              e2eBatches: ["agent_apps"],
            });
            expect(ciGatePlanOutputMap(plan).e2e_tests_required).toBe("true");
            expect(executedSuiteIds(plan)).toEqual(["agent_apps"]);
          }
        }
      }
      for (const changedFiles of [
        ["scripts/install-playwright-chromium.sh", "scripts/install-playwright-chromium.test.mjs"],
        [helperPath],
      ]) {
        expect(classifyChanges({ changedFiles }).e2eSuiteIds).toEqual(
          changedFiles.includes(helperPath) ? ["agent_apps"] : [],
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(
    [[workflowPath], [helperPath], [workflowPath, helperPath], ["README.md"]].flatMap((changedFiles) =>
      ["pull-request", "merge-group"].map((mode) => ({ changedFiles, mode })),
    ),
  )(
    "enforces actual Required bash for $changedFiles in $mode, with unselected skip neutral",
    ({ changedFiles, mode }) => {
      const workflow = parseYaml(headWorkflow);
      const gate = workflow.jobs["pr-required"].steps.find(({ name }) => name === "Verify required jobs");
      const bash =
        process.platform === "win32"
          ? path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
          : "bash";
      const scope = classifyChanges({ changedFiles, workspaces });
      const outputs = ciGatePlanOutputMap(createCiGatePlan({ mode, labels: [], provenance: "same-repository", scope }));
      const selected = changedFiles.includes(workflowPath) || changedFiles.includes(helperPath);
      expect(outputs.e2e_tests_required).toBe(String(selected));
      for (const [id, result, missingPlan] of [
        ["change-scope", "failure"],
        ["change-scope", "failure", true],
        ["e2e-tests", "success"],
        ["e2e-tests", "failure"],
        ["e2e-tests", "skipped"],
        ["known-failure-guard", "failure"],
        ["known-failure-guard", "skipped"],
        ["known-failure-guard", "cancelled"],
      ]) {
        const run = gate.run.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => {
          if (expression === `needs['${id}'].result`) return result;
          if (expression === "needs['known-failure-guard'].result")
            return mode === "merge-group" ? "success" : "skipped";
          if (expression.endsWith(".result")) return id === "change-scope" ? "skipped" : "success";
          const key = expression.match(/^needs\['change-scope'\]\.outputs\.(\w+)$/)?.[1];
          if (key && key in outputs) return missingPlan ? "" : outputs[key];
          throw new Error(`Unexpected Required expression: ${expression}`);
        });
        const execution = spawnSync(bash, ["-c", run], {
          encoding: "utf8",
          env: {
            ...process.env,
            AC4_E2E_REQUIRED: missingPlan ? "" : outputs.e2e_tests_required,
            AC4_E2E_SUITES_JSON: missingPlan ? "" : toOutputMap(scope).e2e_suites_json,
          },
        });
        if (execution.error) throw execution.error;
        if (missingPlan) {
          // Scope resolution can fail before the plan exists. The ancestry guard runs after it.
          expect(execution.status).toBe(1);
          expect(execution.stderr).toContain("unknown or missing gate-plan requirement");
          continue;
        }
        const required = id === "e2e-tests" ? selected : id === "change-scope" || mode === "merge-group";
        expect(execution.status, execution.stdout + execution.stderr).toBe(
          result === "success" || (!required && result === "skipped") ? 0 : 1,
        );
        if (required && result !== "success") {
          const name = id === "e2e-tests" ? "E2E Tests" : workflow.jobs[id].name;
          expect(execution.stderr).toContain(`${name} was required but finished with result '${result}'`);
        }
      }
    },
  );

  it("preserves matrix, budgets, retries and success-only publication wiring", () => {
    const workflow = parseYaml(headWorkflow);
    const job = workflow.jobs["e2e-tests"];
    expect(job.name).toBe("E2E Tests (${{ matrix.suite_batch }})");
    expect(job["timeout-minutes"]).toBe(25);
    expect(job.strategy).toEqual({
      "fail-fast": false,
      matrix: { suite_batch: "${{ fromJson(needs['change-scope'].outputs.e2e_suite_batches_json) }}" },
    });
    expect(job.steps.find(({ id }) => id === "e2e-producer")["continue-on-error"]).toBeUndefined();
    expect(job.steps.find(({ name }) => name === "Upload successful responsive evidence").if).toBe(
      "steps.responsive-evidence.outputs.publish == 'true'",
    );
    expect(job.steps.find(({ name }) => name === "Publish Playwright flake report")).toMatchObject({
      if: "${{ !cancelled() && steps.e2e-producer.outcome != 'skipped' }}",
      uses: "./.github/actions/publish-playwright-flake-report",
      with: { lane: "e2e-${{ strategy.job-index }}" },
    });

    const pinned = {
      landing: "ff0d9dba9bec81852185bf0a76caac58e2eeb102",
      parent: "8f227bbda3c2a3379c694d41f3c2a6b4286a7193",
      baseline: baseSha,
    };
    for (const [role, sha] of Object.entries(pinned)) {
      expect(sha, `E2E_NEUTRALITY_PINNED_ROLE_INVALID: ${role}`).toMatch(/^[a-f0-9]{40}$/);
      expect(
        spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { encoding: "utf8" }).status,
        `E2E_NEUTRALITY_OBJECT_MISSING: ${role}`,
      ).toBe(0);
    }
    const parents = execFileSync("git", ["show", "-s", "--format=%P", pinned.landing], { encoding: "utf8" })
      .trim()
      .split(" ");
    expect(parents, "E2E_NEUTRALITY_PARENTAGE_MISMATCH").toEqual([pinned.parent]);
    const rows = execFileSync("git", ["diff", "--no-renames", "--name-status", pinned.parent, pinned.landing], {
      encoding: "utf8",
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    })
      .trim()
      .split(/\r?\n/);
    expect(rows, "E2E_NEUTRALITY_CHANGED_ROWS_MISMATCH").toEqual([
      "M\tscripts/change-scope.test.mjs",
      "M\tscripts/ci-gate-plan.test.mjs",
      "M\tscripts/e2e-suites.mjs",
      "M\tscripts/fixtures/ci-e2e-selection.json",
    ]);
    for (const [role, sha] of Object.entries(pinned)) {
      const blob = execFileSync("git", ["rev-parse", `${sha}:${workflowPath}`], { encoding: "utf8" }).trim();
      expect(blob, `E2E_NEUTRALITY_WORKFLOW_BLOB_MISMATCH: ${role}`).toBe("849088b6d52a1dd508985ec337c4a83ff19988ae");
    }
  });

  it.each(["failure", "skipped"])("publishes no responsive evidence for a selected %s producer", async (outcome) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "setup-e2e-publication-"));
    const sha = "a".repeat(40);
    try {
      const result = await prepareHostedResponsiveEvidenceArtifact({
        repoRoot: directory,
        selectedGreps: ["@admin-auth"],
        outputRoot: "synthetic-hosted-output",
        producer: {
          outcome,
          repository: "synthetic/example",
          workflow: "Synthetic PR",
          workflowRef: "synthetic/ref",
          eventName: "pull_request",
          job: "e2e-tests",
          suiteBatch: "admin_auth",
          runId: 1,
          runAttempt: 1,
          jobIndex: 0,
          workflowSha: sha,
          checkoutSha: sha,
          checkoutTreeSha: sha,
          checkoutParentShas: [sha, sha],
          executedBaseSha: sha,
          executedBaseTreeSha: sha,
          sourceHeadSha: sha,
          sourceHeadTreeSha: sha,
          eventBaseSha: sha,
        },
        gitIdentity: {
          checkoutCommit: sha,
          checkoutTree: sha,
          checkoutParents: [sha, sha],
          executedBase: sha,
          executedBaseTree: sha,
          sourceHead: sha,
          sourceHeadTree: sha,
          shallow: false,
        },
      });
      expect(result).toEqual({
        publish: false,
        violations: [`responsive evidence producer outcome must be 'success', got '${outcome}'.`],
        expectedClaimIds: [],
        files: [],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("shared CI gate plan", () => {
  it("incident #8493 executes the complete 29-path suite set before merge queue admission", () => {
    expect(selectionFixture.incidentHead).toBe("6ad07d20f93f9e6fa5baef975583b71d9b4a1aac");
    // Bound to the verified historical diff, without depending on retention of
    // a squashed PR's branch in future CI checkouts.
    expect(
      createHash("sha256")
        .update(`${selectionFixture.incident.join("\n")}\n`)
        .digest("hex"),
    ).toBe("2c6566fc3de548289721f453200a2e5cf04414ef1a94d9352bfe1b1dc860f3d7");
    expect(selectionFixture.incident).toHaveLength(25);
    const scope = classifyChanges({ changedFiles: selectionFixture.incident, workspaces });
    expect(scope.integrationRiskRequired).toBe(false);
    // marketplace_browse and catalog_admin_integrations retired with marketplace-web and admin-web; the same
    // Catalog ownership now selects both Corten browser jobs, which run before merge queue admission.
    expect(scope.e2eSuiteIds).toEqual([]);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(scope.cortenAdminBrowserRequired).toBe(true);
    const inputs = { mode: "pull-request", provenance: "same-repository", labels: [], scope };
    const baseline = priorCreateCiGatePlan(inputs);
    expect(baseline.gates.find(({ id }) => id === "e2e-tests")).toMatchObject({
      selection: "NOT_REQUIRED",
      e2eBatches: [],
    });
    expect(executedSuiteIds(baseline, priorOutputMap)).toEqual([]);
    for (const mode of ["pull-request", "merge-group"]) {
      const plan = createCiGatePlan({ ...inputs, mode });
      expect(plan.gates.find(({ id }) => id === "corten-marketplace-browser").selection).toBe("REQUIRED");
      expect(plan.gates.find(({ id }) => id === "corten-admin-browser").selection).toBe("REQUIRED");
      expect(executedSuiteIds(plan)).toEqual([]);
    }
  });

  it("plans the observed account, seller and connector extension selection with the extension alone", () => {
    // Suite-selecting paths of the settlement change whose account/extension job hit the 25-minute limit.
    const scope = classifyChanges({
      changedFiles: [
        "bounded-contexts/channels/features/connector-client/tests/coordinator-test-support.ts",
        "bounded-contexts/channels/features/outbound-sync/api/runtime.ts",
        "bounded-contexts/channels/features/tcgplayer-csv/api/runtime.ts",
        "deployables/tcgplayer-connector-extension/__tests__/harness/executors.harness.ts",
      ],
      workspaces,
    });
    // The account and seller coverage moved to the Corten Marketplace Browser Tests job with marketplace-web's
    // retirement, so only the two extension projects run in the E2E matrix.
    expect(scope.e2eSuiteIds).toEqual(["tcgplayer_connector_extension"]);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    expect(JSON.parse(toOutputMap(scope).e2e_suite_batches_json)).toEqual(connectorBatches);
    for (const scenario of scenarios) {
      const plan = createCiGatePlan({ ...scenario, scope });
      expect(
        plan.gates.find(({ id }) => id === "e2e-tests"),
        JSON.stringify(scenario),
      ).toMatchObject({
        selection: "REQUIRED",
        reason: "scope",
        e2eBatches: connectorBatches,
      });
      expect(ciGatePlanOutputMap(plan).e2e_tests_required).toBe("true");
      expect(executedSuiteIds(plan)).toEqual(connectorBatches);
      expect(plan.gates.find(({ id }) => id === "corten-marketplace-browser").selection).toBe("REQUIRED");
    }
  });

  it("enumerates every canonical mapping shape and its real executable territory", () => {
    const source = readFileSync("scripts/e2e-suites.mjs", "utf8");
    const names = [
      "browserRuntimePatterns",
      "contextSuiteOwnership",
      "marketplaceContextRouteSuiteOwnership",
      "adminContextRouteSuiteOwnership",
      "e2eSpecSuiteOwnership",
      "e2eNoSuiteExclusions",
      "boundedContextRouteSuiteOwnership",
    ];
    // Inspect ownership data only; the real classifier remains the sole selector.
    const inventory = runInNewContext(
      source
        .slice(source.indexOf("const suiteOrder"), source.indexOf("function normalizeFilePath"))
        .replaceAll("export const", "const") + `\n({${names.join(",")}})`,
      { e2eSuites, marketplaceBrowser: cortenMarketplaceBrowserSelection, adminBrowser: cortenAdminBrowserSelection },
    );
    const families = Object.entries(inventory).flatMap(([name, entries]) =>
      [...entries].map((entry, index) => {
        if (Array.isArray(entry)) {
          const suffix =
            name === "contextSuiteOwnership"
              ? "features/[^/]+/(?:api|ui)/"
              : name === "marketplaceContextRouteSuiteOwnership"
                ? "routes/marketplace/"
                : "routes/(?:admin|access-admin|catalog-admin)/";
          return {
            family: `${name}:${entry[0]}`,
            pattern: String(new RegExp(`^bounded-contexts/${entry[0]}/${suffix}`)),
            suites: entry[1],
          };
        }
        return { family: `${name}:${index}`, pattern: String(entry.pattern ?? entry), suites: entry.suites ?? null };
      }),
    );
    expect(families).toEqual(
      selectionFixture.families.map(({ family, pattern, suites }) => ({ family, pattern, suites })),
    );
    const tracked = new Set(
      execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: GIT_LISTING_MAX_BUFFER }).split("\0"),
    );
    for (const family of selectionFixture.families) {
      const pattern = new RegExp(family.pattern.slice(1, -1));
      expect(pattern.test(family.path), family.family).toBe(true);
      expect(selectionFixture.cases.some(({ changedFiles }) => changedFiles.includes(family.path))).toBe(true);
      if (!family.synthetic) expect(tracked.has(family.path), family.family).toBe(true);
    }
    // Every registered suite is reached by some case; rendered_copy only through a seed whose owning suites
    // hold no sweep tuple, since its own corpus covers the rest.
    expect(new Set(scopedCases.flatMap(({ suiteIds }) => suiteIds))).toEqual(new Set(e2eSuites.map(({ id }) => id)));
    const prefixes = [...source.matchAll(/normalized\.startsWith\("([^"]+)"\)/g)].map((match) => match[1]);
    expect(prefixes).toEqual([
      "deployables/tcgplayer-operator-extension/",
      "bounded-contexts/catalog/features/operator-session/domain/extension/",
      "bounded-contexts/catalog/features/operator-session/ui/extension-popup/",
      "bounded-contexts/catalog/features/operator-session/tests/extension/",
      "deployables/tcgplayer-connector-extension/",
      "bounded-contexts/channels/features/connector-client/",
      "deployables/platform-api/",
      "packages/design-system/",
      "deployables/agent-apps/",
    ]);
    for (const prefix of prefixes)
      expect(scopedCases.some(({ changedFiles }) => changedFiles.some((file) => file.startsWith(prefix)))).toBe(true);
    const exactPaths = [...source.matchAll(/normalized === "([^"]+)"/g)].map((match) => match[1]);
    for (const file of exactPaths) {
      expect(tracked.has(file), file).toBe(true);
      expect(
        scopedCases.some(({ changedFiles }) => changedFiles.includes(file)),
        file,
      ).toBe(true);
    }
    // Three synthetic families named marketplace-web route paths and left with it; 28 more named the
    // bounded-context marketplace route modules deleted with marketplace-web, four the route modules deleted
    // with public-web, and two the feature UI only public-web rendered. Another 38 named the bounded-context
    // admin route modules and admin-only feature UI deleted with admin-web. The last three named contract files
    // deleted with the request clients of Discovery and Identity. They keep their ownership patterns.
    expect(selectionFixture.families.filter(({ synthetic }) => synthetic)).toHaveLength(78);
  });

  it("selects identical executable E2E sets across modes, provenance and labels", () => {
    assertExecutableParity();
  });

  it(
    "feeds real modified, added, deleted and both renamed paths through the classifier and output consumers",
    { timeout: REPOSITORY_SCAN_TEST_TIMEOUT_MS },
    () => {
      const temporary = mkdtempSync(path.join(os.tmpdir(), "ci-e2e-path-operations-"));
      const git = (args) =>
        execFileSync("git", args, { cwd: temporary, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      const paths = scopedCases
        .filter(({ changedFiles }) => changedFiles.length === 1)
        .map(({ changedFiles }) => changedFiles[0]);
      const writePaths = (content) => {
        for (const file of paths) {
          const target = path.join(temporary, file);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, content);
        }
      };
      const commit = () => {
        git(["add", "--all"]);
        git([
          "-c",
          "user.name=CI selection fixture",
          "-c",
          "user.email=ci-selection@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--quiet",
          "-m",
          "Synthetic path operation",
        ]);
        return git(["rev-parse", "HEAD"]);
      };
      const check = (base, head, expectedPaths) => {
        const changedFiles = listChangedFiles(base, head, { cwd: temporary });
        expect(changedFiles).toEqual([...expectedPaths].sort());
        for (const files of [changedFiles, ...changedFiles.map((file) => [file])]) {
          const scope = classifyChanges({ changedFiles: files, workspaces });
          const batches = JSON.parse(toOutputMap(scope).e2e_suite_batches_json);
          const group = createCiGatePlan({ mode: "merge-group", scope });
          const priorGroup = priorCreateCiGatePlan({ mode: "merge-group", scope });
          expect(executedSuiteIds(group)).toEqual(
            expectedBrowserBatches(priorGroup.gates.find((gate) => gate.id === "e2e-tests").e2eBatches)
              .flatMap((batch) => batch.split(","))
              .sort(),
          );
          expect(group.gates.find(({ id }) => id === "e2e-tests").e2eBatches).toEqual(batches);
          for (const scenario of scenarios.filter(({ mode }) => mode === "pull-request")) {
            expect(executedSuiteIds(createCiGatePlan({ ...scenario, scope }))).toEqual(executedSuiteIds(group));
          }
        }
      };
      try {
        git(["init", "--quiet"]);
        writePaths("Synthetic fixture baseline\n");
        let base = commit();
        writePaths("Synthetic fixture modified\n");
        let head = commit();
        check(base, head, paths);
        base = head;
        for (const file of paths) rmSync(path.join(temporary, file));
        head = commit();
        check(base, head, paths);
        base = head;
        writePaths("Synthetic fixture added\n");
        head = commit();
        check(base, head, paths);
        base = head;
        const renameCase = scopedCases.find(
          ({ changedFiles }) =>
            changedFiles.length === 2 &&
            changedFiles[0] === "bounded-contexts/catalog/features/operator-session/api/route.ts" &&
            changedFiles[1] === "bounded-contexts/inventory/features/listings/ui/listing.tsx",
        );
        expect(renameCase, "Catalog-provider/Inventory-listing rename fixture must be present").toBeDefined();
        const rename = renameCase.changedFiles;
        mkdirSync(path.dirname(path.join(temporary, rename[1])), { recursive: true });
        git(["mv", rename[0], rename[1]]);
        head = commit();
        check(base, head, rename);
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it("locks baseline-versus-candidate selection with enumerated E2E and static label deltas", () => {
    expect(selectionFixture.baseSha).toBe(E2E_SELECTION_BASE_SHA);
    assertPreservedSelection();
  });

  it(
    "kills arbitrary-path merge-group-only mapping, blanket-all-suites and group-shard-removal mutants independently",
    { timeout: REPOSITORY_SCAN_TEST_TIMEOUT_MS },
    () => {
      const mutate = (change) => (inputs) => {
        const plan = createCiGatePlan(inputs);
        change(plan, inputs);
        return plan;
      };
      const groupOnlyMapping = mutate((plan, inputs) => {
        if (inputs.mode === "merge-group" && inputs.scope.changedFiles.includes("scripts/ci-gate-plan.mjs")) {
          const gate = plan.gates.find(({ id }) => id === "e2e-tests");
          gate.selection = "REQUIRED";
          gate.e2eBatches = ["admin_access"];
        }
      });
      expect(() => assertExecutableParity(groupOnlyMapping)).toThrow();
      const blanketAllSuites = mutate((plan) => {
        const gate = plan.gates.find(({ id }) => id === "e2e-tests");
        gate.selection = "REQUIRED";
        gate.e2eBatches = batchE2eSuiteIds(e2eSuites.map(({ id }) => id));
      });
      expect(() => assertPreservedSelection(blanketAllSuites)).toThrow();
      const removeGroupShard = mutate((plan, inputs) => {
        if (inputs.mode === "merge-group") plan.gates.find(({ id }) => id === "e2e-tests").e2eBatches.pop();
      });
      expect(() => assertPreservedSelection(removeGroupShard)).toThrow();
      assertExecutableParity();
      assertPreservedSelection();
    },
  );

  it("binds real PR github-output CLI admission to hosted E2E condition and scope batch wiring", () => {
    // The #8493 incident now runs only in the Corten browser jobs, so a connector-extension change, which still
    // selects a matrix suite, exercises the hosted E2E admission wiring.
    const scope = classifyChanges({
      changedFiles: [
        "deployables/tcgplayer-connector-extension/__tests__/harness/executors.harness.ts",
        "bounded-contexts/channels/features/outbound-sync/api/runtime.ts",
      ],
      workspaces,
    });
    const temporary = mkdtempSync(path.join(os.tmpdir(), "ci-e2e-output-"));
    const outputFile = path.join(temporary, "github-output");
    try {
      execFileSync(process.execPath, ["scripts/ci-gate-plan.mjs", "github-output"], {
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputFile,
          CI_GATE_PLAN_MODE: "pull-request",
          CI_GATE_PLAN_LABELS_JSON: "[]",
          CI_GATE_PLAN_PROVENANCE: "same-repository",
          CI_GATE_PLAN_SCOPE_JSON: JSON.stringify(scope),
        },
        stdio: "pipe",
      });
      const outputs = Object.fromEntries(
        readFileSync(outputFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => {
            const delimiter = line.indexOf("=");
            return [line.slice(0, delimiter), line.slice(delimiter + 1)];
          }),
      );
      expect(outputs.e2e_tests_required).toBe("true");
      expect(outputs.full_battery_required).toBe("false");
      expect(outputs.targeted_heavy_required).toBe("false");
      expect(executedSuiteIds(JSON.parse(outputs.plan_json))).toEqual(connectorBatches);
      expect(outputs.corten_marketplace_browser_required).toBe("true");
      expect(workflowCondition(headWorkflow, "e2e-tests")).toBe(
        "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.e2e_tests_required == 'true'",
      );
      expect(workflowJob(headWorkflow, "e2e-tests").text).toContain(
        "suite_batch: ${{ fromJson(needs['change-scope'].outputs.e2e_suite_batches_json) }}",
      );
      expect(workflowJob(headWorkflow, "change-scope").text).toContain(
        "e2e_tests_required: ${{ steps.gate-plan.outputs.e2e_tests_required }}",
      );
      expect(workflowJob(headWorkflow, "change-scope").text).toContain(
        "e2e_suite_batches_json: ${{ steps.scope.outputs.e2e_suite_batches_json }}",
      );
      expect(workflowJob(headWorkflow, "change-scope").text).toContain(
        "CI_GATE_PLAN_SCOPE_JSON: ${{ steps.scope.outputs.scope_json }}",
      );
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  it.each(["pull-request", "merge-group"])(
    "requires Public Presence unit coverage for every nonempty diff in %s plans",
    (mode) => {
      const membership = (changedFiles) => {
        const scope = classifyChanges({ changedFiles });
        const plan = createCiGatePlan({ mode, provenance: "same-repository", labels: [], scope });
        const unitGate = plan.gates.find(({ id }) => id === "unit-tests");
        return {
          selection: unitGate.selection,
          publicPresence: unitGate.affectedWorkspaces.filter((name) => name === "@chase-sets/public-presence").length,
        };
      };
      for (const file of [
        "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.ts",
        "bounded-contexts/public-presence/features/policies/domain/privacy-policy.ts",
        "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.test.ts",
        "scripts/verify-static-surfaces.mjs",
        "bounded-contexts/identity/api.ts",
        "bounded-contexts/pricing/features/repricing-engine/api/runtime.ts",
        "bounded-contexts/identity/GLOSSARY.md",
        "bounded-contexts/authenticity/README.md",
        "bounded-contexts/marketplace/features/listings/api/runtime.test.ts",
        "scripts/clean-logs.mjs",
        "README.md",
      ]) {
        expect(membership([file]), file).toEqual({ selection: "REQUIRED", publicPresence: 1 });
      }
      // Controls: an empty diff selects nothing, and the platform-pr workflow's
      // all-DB sweep keeps its empty workspace list.
      expect(membership([])).toEqual({ selection: "NOT_REQUIRED", publicPresence: 0 });
      expect(membership([".github/workflows/platform-pr.yml"])).toEqual({
        selection: "NOT_REQUIRED",
        publicPresence: 0,
      });
    },
  );

  it("requires DB tests for platform-pr workflow alone without narrowing the all-DB workspace list", () => {
    const scope = classifyChanges({ changedFiles: [".github/workflows/platform-pr.yml"] });
    const plan = createCiGatePlan({ mode: "pull-request", provenance: "same-repository", labels: [], scope });
    expect(scope.affectedWorkspaces).toEqual([]);
    expect(scope.dbTestsRequired).toBe(true);
    expect(plan.gates.find(({ id }) => id === "db-tests")).toMatchObject({
      selection: "REQUIRED",
      reason: "scope",
      affectedWorkspaces: [],
    });
  });

  it("runs the guard only for merge groups, beside Change Scope, and requires it before a merge", () => {
    const { jobs } = parseYaml(headWorkflow);
    const guard = jobs["known-failure-guard"];
    const scope = jobs["change-scope"];
    const evaluate = guard.steps.find(({ run }) => run?.includes("--command guard"));
    expect(evaluate.run).toContain("--lane merge-group");
    expect(evaluate.if).toBeUndefined();
    expect(scope.needs).toBeUndefined();
    expect(scope.if).toBeUndefined();
    // "enforces actual Required bash" proves that a failed, cancelled or skipped guard fails this job.
    expect(jobs["pr-required"].if).toBe("always()");
    expect(jobs["pr-required"].needs).toContain("known-failure-guard");
    const changed = classifyChanges({ changedFiles: ["README.md"] });
    for (const scenario of scenarios) {
      const merge = scenario.mode === "merge-group";
      const github = { event_name: merge ? "merge_group" : "pull_request" };
      const outputs = ciGatePlanOutputMap(createCiGatePlan({ ...scenario, scope: changed }));
      expect(outputs.known_failure_guard_required).toBe(String(merge));
      expect(runInNewContext(guard.if, { github })).toBe(merge);
    }
  });

  it("holds every job with a secret, a write permission or an environment behind the guard", () => {
    const workflow = parseYaml(headWorkflow);
    const canChangeSomething = ({ permissions, environment, ...job }) =>
      environment !== undefined ||
      /write/.test(JSON.stringify(permissions ?? workflow.permissions)) ||
      /\$\{\{[^}]*\bsecrets\b/.test(JSON.stringify(job)) ||
      job.secrets !== undefined;
    // A called workflow has its own jobs, so read those too.
    const called = ({ uses }) => {
      if (!uses) return [];
      const { permissions, jobs } = parseYaml(readFileSync(uses, "utf8"));
      return Object.values(jobs).map((job) => ({ permissions, ...job }));
    };
    const held = Object.entries(workflow.jobs)
      .filter(([id, job]) => id !== "known-failure-guard" && [job, ...called(job)].some(canChangeSomething))
      .map(([id]) => id);
    expect(held).toEqual(["docker-image", "preview-deploy-smoke"]);

    const outputs = new Proxy({}, { get: () => "true" });
    for (const id of held) {
      const job = workflow.jobs[id];
      expect(job.needs, id).toContain("known-failure-guard");
      const admits = (event_name, result, cancelled = false) =>
        runInNewContext(job.if, {
          github: { event_name },
          needs: {
            ...Object.fromEntries(job.needs.map((need) => [need, { result: "success", outputs }])),
            "known-failure-guard": { result },
          },
          always: () => true,
          cancelled: () => cancelled,
        });
      expect(admits("pull_request", "skipped"), id).toBe(true);
      expect(admits("merge_group", "success"), id).toBe(true);
      for (const result of ["failure", "cancelled", "skipped"]) expect(admits("merge_group", result), id).toBe(false);
      if (id === "docker-image") expect(admits("merge_group", "success", true)).toBe(false);
    }
  });

  it("does not inherit an implicit success check from the skipped PR guard", () => {
    const { jobs } = parseYaml(headWorkflow);
    const consumers = Object.entries(jobs).filter(
      ([, job]) => [job.needs].flat().includes("change-scope") && !job.if.includes("always()"),
    );
    expect(consumers.map(([id]) => id)).toEqual(expect.arrayContaining(["typecheck", "docker-image"]));
    for (const [id, job] of consumers) {
      expect(job.if, id).toContain("!cancelled()");
      expect(job.if, id).toContain("needs['change-scope'].result == 'success'");
    }
  });

  it("matches the base workflow over the full parity corpus", () => {
    const baseCategories = derivedCategories(baseWorkflow);
    baseCategories.set("known-failure-guard", "merge-group-only");
    const deltas = [];
    for (const testCase of corpus) {
      const scope = classifyChanges({ changedFiles: testCase.changedFiles });
      for (const scenario of scenarios) {
        const plan = createCiGatePlan({ ...scenario, scope });
        for (const gate of plan.gates) {
          // E2E Tests moved to scope-gated, and the post-base gates are new; each follows the scope alone.
          const scopeOnly = {
            "e2e-tests": "e2eTestsRequired",
            ...Object.fromEntries(postBaseGates.map(({ id, capability }) => [id, capability])),
          };
          const category = gate.id in scopeOnly ? "scope-gated" : baseCategories.get(gate.id);
          const required =
            category === "merge-group-only"
              ? scenario.mode === "merge-group"
              : gate.id in scopeOnly
                ? scope[scopeOnly[gate.id]]
                : baseSelection(gate.id, { ...scenario, scope });
          const expected = required ? "REQUIRED" : "NOT_REQUIRED";
          const reason = expectedReason(gate.id, category, required, { ...scenario, scope });
          if (gate.selection !== expected || gate.reason !== reason) {
            deltas.push({ case: testCase.name, scenario, gate: gate.id, expected, actual: gate.selection, reason });
          }
          expect(gate.category).toBe(category);
          expect(gate.affectedWorkspaces).toEqual(scope.affectedWorkspaces);
          expect(gate.e2eBatches).toEqual(
            gate.id === "e2e-tests" ? expectedBrowserBatches(batchE2eSuiteIds(scope.e2eSuiteIds)) : [],
          );
        }
      }
    }
    expect(deltas).toEqual([]);
    expect(IMPLEMENTATION_BASE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  it("anchors the parity oracle to the immutable implementation base", () => {
    expect(IMPLEMENTATION_BASE_SHA).toBe("0b4bf3adde0adda5bae2060dd898443cb4dcdb21");
    expect(baseWorkflow).not.toBe(headWorkflow);
    expect(baseWorkflow).toContain("require_heavy_job()");
    expect(baseWorkflow).toContain("preview_required=");
    expect(new Set(derivedCategories(baseWorkflow).values())).toEqual(
      new Set(CI_GATE_CATEGORIES.filter((category) => category !== "merge-group-only")),
    );
    const scope = classifyChanges({ changedFiles: ["README.md"] });
    expect(
      baseSelection("static", { mode: "pull-request", labels: [], provenance: "same-repository", scope }),
    ).toBeTypeOf("boolean");
  });

  it("derives six disjoint categories over the closed required-check universe", () => {
    const needs = requiredNeeds(baseWorkflow);
    const categories = derivedCategories(baseWorkflow);
    const universe = [...needs, "pr-required"];
    expect([...categories.keys()]).toEqual(universe);
    expect(new Set(categories.values())).toEqual(
      new Set(CI_GATE_CATEGORIES.filter((category) => category !== "merge-group-only")),
    );
    expect(categories.get("db-tests")).toBe("scope-gated");
    expect(categories.get("terraform-observability-plan")).toBe("scope-gated");
    expect(categories.get("e2e-tests")).toBe("targeted-heavy");
    expect(CI_GATE_DEFINITIONS.find(({ id }) => id === "e2e-tests").category).toBe("scope-gated");
    expect(new Set(CI_GATE_DEFINITIONS.map(({ category }) => category))).toEqual(
      new Set(CI_GATE_CATEGORIES.filter((category) => category !== "targeted-heavy")),
    );
    expect(categories.get("preview-deploy-smoke")).toBe("pr-complement");
    expect(categories.get("compose-preview-smoke")).toBe("pr-complement");
    const outside = workflowJobs(baseWorkflow)
      .map(({ id }) => id)
      .filter((id) => !universe.includes(id));
    expect(outside).toEqual(["release-status", "release-qualification-scope-advisory"]);

    const scope = classifyChanges({ changedFiles: ["README.md"] });
    const forcePreviewIntoScopeGated = CI_GATE_DEFINITIONS.map((definition) =>
      definition.id === "preview-deploy-smoke"
        ? { ...definition, category: "scope-gated", capability: "clusterPreviewRequired" }
        : definition,
    );
    expect(() =>
      createCiGatePlan({
        mode: "pull-request",
        provenance: "same-repository",
        scope,
        definitions: forcePreviewIntoScopeGated,
      }),
    ).toThrow("GATE_CATEGORY_MISMATCH: preview-deploy-smoke");
    const omitComplementCategory = CI_GATE_DEFINITIONS.filter(({ id }) => id !== "compose-preview-smoke");
    expect(() =>
      createCiGatePlan({
        mode: "pull-request",
        provenance: "same-repository",
        scope,
        definitions: omitComplementCategory,
      }),
    ).toThrow("UNKNOWN_OR_MISSING_GATE_IDS");
  });

  it("closes executability over the base's seventeen gates plus the two post-base gates", () => {
    const universe = [...withPostBaseNeeds(requiredNeeds(baseWorkflow)), "pr-required"];
    expect(CI_GATE_DEFINITIONS.map(({ id }) => id)).toEqual(universe);
    expect([...requiredNeeds(headWorkflow), "pr-required"].filter((id) => universe.includes(id))).toEqual(universe);
    expect(CI_GATE_DEFINITIONS.every(({ executability }) => CI_GATE_EXECUTABILITY.includes(executability))).toBe(true);
    expect(
      CI_GATE_DEFINITIONS.filter(({ executability }) => executability === "REPOSITORY_LOCAL").map(({ id }) => id),
    ).toEqual([
      "change-scope",
      "static",
      "typecheck",
      "unit-tests",
      "db-tests",
      "e2e-tests",
      "catalog-uat-synthetic",
      "corten-marketplace-browser",
      "corten-admin-browser",
      "corten-public-browser",
      "corten-pilot-check",
      "build",
    ]);
    expect(
      CI_GATE_DEFINITIONS.filter(({ executability, hostedOnlyReason }) =>
        executability === "HOSTED_ONLY"
          ? typeof hostedOnlyReason === "string" && hostedOnlyReason.length > 0
          : hostedOnlyReason === null,
      ),
    ).toHaveLength(22);

    const scope = classifyChanges({ changedFiles: ["README.md"] });
    const plan = createCiGatePlan({ mode: "merge-group", scope });
    expect(() => validateCiGatePlan({ ...plan, gates: plan.gates.slice(1) })).toThrow("UNKNOWN_OR_MISSING_GATE_IDS");
    const hostedIndex = plan.gates.findIndex(({ executability }) => executability === "HOSTED_ONLY");
    const executeHostedOnlyGate = structuredClone(plan);
    executeHostedOnlyGate.gates[hostedIndex].executability = "REPOSITORY_LOCAL";
    expect(() => validateCiGatePlan(executeHostedOnlyGate)).toThrow("GATE_EXECUTABILITY_MISMATCH");
  });

  it("keeps DB and marketplace browser coverage scope-gated without broadening the targeted-heavy lane", () => {
    const scope = classifyChanges({ changedFiles: ["bounded-contexts/checkout/features/cart/api/route.ts"] });
    expect(scope.dbTestsRequired).toBe(true);
    // Checkout's browser coverage is the Corten Marketplace Browser Tests job, not an E2E matrix suite.
    expect(scope.e2eTestsRequired).toBe(false);
    expect(scope.cortenMarketplaceBrowserRequired).toBe(true);
    const arms = [
      { mode: "pull-request", labels: [], provenance: "same-repository" },
      {
        mode: "pull-request",
        labels: [],
        provenance: "same-repository",
        scope: { ...scope, integrationRiskRequired: true },
      },
      ...FULL_BATTERY_LABELS.map((label) => ({ mode: "pull-request", labels: [label], provenance: "same-repository" })),
      { mode: "merge-group", labels: [] },
    ];
    for (const arm of arms) {
      const plan = createCiGatePlan({ ...arm, scope: arm.scope ?? scope });
      expect(plan.gates.find(({ id }) => id === "db-tests")).toMatchObject({ selection: "REQUIRED", reason: "scope" });
    }
    const fast = createCiGatePlan({ mode: "pull-request", labels: [], provenance: "same-repository", scope });
    expect(fast.gates.find(({ id }) => id === "corten-marketplace-browser")).toMatchObject({
      selection: "REQUIRED",
      reason: "scope",
    });
    expect(fast.gates.find(({ id }) => id === "e2e-tests").selection).toBe("NOT_REQUIRED");
    const mergeGroup = createCiGatePlan({ mode: "merge-group", scope });
    expect(mergeGroup.gates.find(({ id }) => id === "corten-marketplace-browser").selection).toBe("REQUIRED");

    const shippedDbSelection = fast.gates.find(({ id }) => id === "db-tests").selection;
    const bypassDbWithHeavyLane = fast.targetedHeavyRequired && scope.dbTestsRequired ? "REQUIRED" : "NOT_REQUIRED";
    expect(bypassDbWithHeavyLane).not.toBe(shippedDbSelection);
    expect(shippedDbSelection).toBe("REQUIRED");
  });

  it("selects Catalog UAT Synthetic Tests from the spec, its support modules, the Playwright config and the Corten admin catalog", () => {
    const triggers = [
      "deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts",
      "deployables/corten-pilot/e2e/admin/support/whole-game-rehearsal.ts",
      "deployables/corten-pilot/e2e/admin/support/whole-game-credential-probe-test-support.ts",
      "deployables/corten-pilot/e2e/admin/support/representative-catalog-evidence.ts",
      "playwright.config.ts",
      "deployables/corten-pilot/admin/src/catalog/sync_batches.rs",
    ];
    const nearMisses = [
      "README.md",
      "deployables/admin-web/e2e/admin-auth.spec.ts",
      "deployables/admin-web/e2e/support/other-support.ts",
      "deployables/corten-pilot/admin/src/app.rs",
      "deployables/corten-pilot/admin/src/catalog.rs",
      ".github/workflows/catalog-staging-provider-uat.yml",
    ];
    for (const [changedFiles, required] of [
      ...triggers.map((file) => [[file], true]),
      ...nearMisses.map((file) => [[file], false]),
    ]) {
      const scope = classifyChanges({ changedFiles, workspaces });
      expect(scope.catalogUatSyntheticRequired, changedFiles[0]).toBe(required);
      for (const scenario of scenarios) {
        const plan = createCiGatePlan({ ...scenario, scope });
        expect(
          plan.gates.find(({ id }) => id === "catalog-uat-synthetic"),
          changedFiles[0],
        ).toEqual(expectedCatalogUatSyntheticGate(scope));
        expect(ciGatePlanOutputMap(plan).catalog_uat_synthetic_required).toBe(String(required));
      }
    }
  });

  it("runs Catalog UAT Synthetic Tests only on its scope output, with no secret and the live journey off", () => {
    const job = workflowJob(headWorkflow, "catalog-uat-synthetic").text;
    expect(job).toContain("    name: Catalog UAT Synthetic Tests\n");
    expect(workflowCondition(headWorkflow, "catalog-uat-synthetic")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.catalog_uat_synthetic_required == 'true'",
    );
    expect(job).not.toMatch(/secrets\./);
    expect(job).not.toMatch(/CATALOG_STAGING_PROVIDER_UAT:/);
    expect(job).toContain("unset CATALOG_STAGING_PROVIDER_UAT CATALOG_STAGING_PROVIDER_UAT_SCOPE");
    expect(job).toContain('PLAYWRIGHT_SKIP_WEB_SERVER: "true"');
    expect(job).toContain(
      "pnpm exec playwright test deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts --project=admin-web-chromium",
    );
    expect(requiredNeeds(headWorkflow)).toContain("catalog-uat-synthetic");
    expect(requiredCalls(headWorkflow)).toContainEqual({
      helper: "require_job",
      name: "Catalog UAT Synthetic Tests",
      result: "${{ needs['catalog-uat-synthetic'].result }}",
      required: "${{ needs['change-scope'].outputs.catalog_uat_synthetic_required }}",
    });
  });

  it("selects Corten Marketplace Browser Tests from the pilot's marketplace and platform, its build inputs, the kept specs and the dev-system target", () => {
    const triggers = [
      "deployables/corten-pilot/marketplace/src/checkout.rs",
      "deployables/corten-pilot/marketplace/static/app.css",
      "deployables/corten-pilot/platform/src/api.rs",
      "deployables/corten-pilot/Cargo.toml",
      "deployables/corten-pilot/Cargo.lock",
      "deployables/corten-pilot/scripts/export.mjs",
      "deployables/corten-pilot/e2e/critical-flows.spec.ts",
      "deployables/corten-pilot/e2e/buyer-purchase-journey.spec.ts",
      "deployables/corten-pilot/e2e/marketplace-navigation.spec.ts",
      "deployables/corten-pilot/e2e/marketplace-shell-header.spec.ts",
      "deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts",
      "deployables/corten-pilot/e2e/search-scroll-restoration.spec.ts",
      "deployables/corten-pilot/e2e/support/auth.ts",
      "deployables/corten-pilot/e2e/support/system.ts",
      "scripts/dev-system.mjs",
      "scripts/dev-system-config.mjs",
      "scripts/platform-compose-ingress.mjs",
      "deployables/platform-worker/native/src/bin/discovery-projections.rs",
      "deployables/platform-worker/native/Cargo.lock",
      "bounded-contexts/discovery/features/categories/read-model/category-projection-runner/src/lib.rs",
      "bounded-contexts/discovery/features/search/read-model/search-projection-runner/src/lib.rs",
      "infrastructure/bounded-context-runtime/native-projection-runner/src/postgres.rs",
      "infrastructure/event-core-postgres/native/src/lib.rs",
      "docker-compose.dev.yml",
      "deployables/platform-worker/src/discovery-category-host.ts",
      "deployables/platform-worker/src/config.ts",
      "deployables/platform-worker/src/main.ts",
      "infrastructure/platform-runtime/projection-dispatch.ts",
      "infrastructure/platform-runtime/worker.ts",
      "bounded-contexts/discovery/features/categories/read-model/category-projection-backend/src/lib.rs",
      "bounded-contexts/discovery/features/search/read-model/search-projection-backend/Cargo.toml",
      "bounded-contexts/identity/features/founders-cohort/read-model/founders-cohort-worker/src/lib.rs",
      "infrastructure/bounded-context-runtime/native/src/lib.rs",
      "infrastructure/platform-runtime/native/src/lib.rs",
      "infrastructure/event-core-postgres/native-read-model/src/lib.rs",
      "bounded-contexts/discovery/support/runtime-support/slug-backend/src/lib.rs",
      "infrastructure/bounded-context-runtime/projection-groups.ts",
    ];
    const nearMisses = [
      "README.md",
      "deployables/corten-pilot/README.md",
      "deployables/corten-pilot/marketplace/NOTES.md",
      "deployables/platform-worker/native/README.md",
      "deployables/platform-worker/src/other.ts",
      "infrastructure/platform-runtime/projection-wake-scheduler.ts",
      "infrastructure/bounded-context-runtime/native-other/src/lib.rs",
      "deployables/corten-pilot/admin/src/app.rs",
      "deployables/corten-pilot/public/src/home.rs",
      "deployables/corten-pilot/scripts/other.mjs",
      "deployables/marketplace/e2e/item-detail.spec.ts",
      "deployables/marketplace/e2e/account-payment-stripe-embed.uat.spec.ts",
      "deployables/marketplace/e2e/support/auth.ts",
      "scripts/dev-system-config.test.mjs",
    ];
    for (const [changedFiles, required] of [
      ...triggers.map((file) => [[file], true]),
      ...nearMisses.map((file) => [[file], false]),
    ]) {
      const scope = classifyChanges({ changedFiles, workspaces });
      expect(scope.cortenMarketplaceBrowserRequired, changedFiles[0]).toBe(required);
      for (const scenario of scenarios) {
        const plan = createCiGatePlan({ ...scenario, scope });
        expect(
          plan.gates.find(({ id }) => id === "corten-marketplace-browser"),
          changedFiles[0],
        ).toEqual(expectedPostBaseGate("corten-marketplace-browser", scope));
        expect(ciGatePlanOutputMap(plan).corten_marketplace_browser_required).toBe(String(required));
      }
    }
  });

  it("runs Corten Marketplace Browser Tests only on its scope output, with no secret, on the pilot check's Rust cache", () => {
    const job = workflowJob(headWorkflow, "corten-marketplace-browser").text;
    expect(job).toContain("    name: Corten Marketplace Browser Tests\n");
    expect(workflowCondition(headWorkflow, "corten-marketplace-browser")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.corten_marketplace_browser_required == 'true'",
    );
    expect(job).not.toMatch(/secrets\./);
    // Playwright has no Chromium build for a newer Ubuntu, and the installer refuses its fallback.
    expect(job).toContain("    runs-on: ubuntu-24.04\n");
    expect(job).toContain(
      "key: corten-pilot-v3-${{ runner.os }}-${{ hashFiles('deployables/corten-pilot/Cargo.lock') }}",
    );
    // The same key and image as the pilot check, which saves the cache from main.
    expect(readFileSync(".github/actions/corten-pilot-check/action.yml", "utf8")).toContain(
      "key: corten-pilot-v3-${{ runner.os }}-${{ hashFiles('deployables/corten-pilot/Cargo.lock') }}",
    );
    expect(readFileSync(".github/workflows/corten-pilot.yml", "utf8")).toContain("    runs-on: ubuntu-24.04\n");
    expect(job).toContain("run: cargo build --locked -p corten-pilot-marketplace");
    expect(job).toContain("CHASE_SETS_BROWSER_E2E_SYSTEM: corten-marketplace");
    // Its worker runs the native Discovery host it builds, from a cache main saves under the same key.
    expect(job).toContain("run: cargo build --locked --features discovery-projections --bin discovery-projections");
    const hostCacheKey =
      "key: native-discovery-host-v1-${{ runner.os }}-${{ steps.rust.outputs.version }}-${{ hashFiles('deployables/platform-worker/native/Cargo.lock') }}";
    expect(job).toContain(hostCacheKey);
    const hostCacheWorkflow = readFileSync(".github/workflows/native-discovery-host-cache.yml", "utf8");
    expect(parseYaml(hostCacheWorkflow).on.push.branches).toEqual(["main"]);
    const hostCacheJob = workflowJob(hostCacheWorkflow, "build").text;
    expect(hostCacheJob).toContain("    runs-on: ubuntu-24.04\n");
    expect(hostCacheJob).toContain(hostCacheKey);
    expect(hostCacheJob).toContain(
      "run: cargo build --locked --features discovery-projections --bin discovery-projections",
    );
    expect(job).not.toContain("PLAYWRIGHT_SKIP_WEB_SERVER");
    expect(job).toContain("--project=marketplace-chromium --project=marketplace-mobile");
    expect(requiredNeeds(headWorkflow)).toContain("corten-marketplace-browser");
    expect(requiredCalls(headWorkflow)).toContainEqual({
      helper: "require_job",
      name: "Corten Marketplace Browser Tests",
      result: "${{ needs['corten-marketplace-browser'].result }}",
      required: "${{ needs['change-scope'].outputs.corten_marketplace_browser_required }}",
    });
  });

  it("selects Corten Admin Browser Tests from the pilot's admin and platform, its build inputs, admin-web's kept specs and the dev-system target", () => {
    const triggers = [
      "deployables/corten-pilot/admin/src/app.rs",
      "deployables/corten-pilot/admin/static/admin.css",
      "deployables/corten-pilot/platform/src/api.rs",
      "deployables/corten-pilot/Cargo.toml",
      "deployables/corten-pilot/Cargo.lock",
      "deployables/corten-pilot/scripts/export.mjs",
      "deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts",
      "deployables/corten-pilot/e2e/admin/auth-shell-rbac.spec.ts",
      "deployables/corten-pilot/e2e/admin/catalog-modeling.spec.ts",
      "deployables/corten-pilot/e2e/admin/support-requests.spec.ts",
      "deployables/corten-pilot/e2e/admin/support/admin-e2e.ts",
      "deployables/corten-pilot/e2e/admin/support/seed-contract-gap.ts",
      "scripts/dev-system.mjs",
      "scripts/dev-system-config.mjs",
      "scripts/platform-compose-ingress.mjs",
      "scripts/browser-e2e-readiness.mjs",
    ];
    const nearMisses = [
      "README.md",
      "deployables/corten-pilot/README.md",
      "deployables/corten-pilot/admin/NOTES.md",
      "deployables/corten-pilot/marketplace/src/checkout.rs",
      "deployables/corten-pilot/public/src/home.rs",
      "deployables/corten-pilot/e2e/critical-flows.spec.ts",
      "deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts",
      "deployables/admin-web/e2e/rendered-copy-sweep.spec.ts",
      "deployables/admin-web/e2e/ink-foil-visual-identity.evidence.spec.ts",
      "deployables/corten-pilot/e2e/admin/support/whole-game-rehearsal.ts",
      "deployables/admin-web/app/root.tsx",
      "scripts/dev-system-config.test.mjs",
    ];
    for (const [changedFiles, required] of [
      ...triggers.map((file) => [[file], true]),
      ...nearMisses.map((file) => [[file], false]),
    ]) {
      const scope = classifyChanges({ changedFiles, workspaces });
      expect(scope.cortenAdminBrowserRequired, changedFiles[0]).toBe(required);
      for (const scenario of scenarios) {
        const plan = createCiGatePlan({ ...scenario, scope });
        expect(
          plan.gates.find(({ id }) => id === "corten-admin-browser"),
          changedFiles[0],
        ).toEqual(expectedPostBaseGate("corten-admin-browser", scope));
        expect(ciGatePlanOutputMap(plan).corten_admin_browser_required).toBe(String(required));
      }
    }
  });

  it("runs Corten Admin Browser Tests only on its scope output, with no secret, on the pilot check's Rust cache", () => {
    const job = workflowJob(headWorkflow, "corten-admin-browser").text;
    expect(job).toContain("    name: Corten Admin Browser Tests\n");
    expect(workflowCondition(headWorkflow, "corten-admin-browser")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.corten_admin_browser_required == 'true'",
    );
    expect(job).not.toMatch(/secrets\./);
    expect(job).toContain("    runs-on: ubuntu-24.04\n");
    expect(job).toContain(
      "key: corten-pilot-v3-${{ runner.os }}-${{ hashFiles('deployables/corten-pilot/Cargo.lock') }}",
    );
    expect(job).toContain("run: cargo build --locked -p corten-pilot-admin");
    expect(job).toContain("CHASE_SETS_BROWSER_E2E_SYSTEM: corten-admin");
    expect(job).not.toContain("PLAYWRIGHT_SKIP_WEB_SERVER");
    expect(job).toContain("--project=admin-web-chromium --project=admin-web-tablet");
    expect(job).not.toContain("--shard=");
    expect(requiredNeeds(headWorkflow)).toContain("corten-admin-browser");
    expect(requiredCalls(headWorkflow)).toContainEqual({
      helper: "require_job",
      name: "Corten Admin Browser Tests",
      result: "${{ needs['corten-admin-browser'].result }}",
      required: "${{ needs['change-scope'].outputs.corten_admin_browser_required }}",
    });
  });

  it("selects Corten Public Browser Tests from the pilot's public and platform, its build inputs, public-web's kept specs and the dev-system target", () => {
    const triggers = [
      "deployables/corten-pilot/public/src/app.rs",
      "deployables/corten-pilot/public/static/style.css",
      "deployables/corten-pilot/platform/src/api.rs",
      "deployables/corten-pilot/Cargo.toml",
      "deployables/corten-pilot/Cargo.lock",
      "deployables/corten-pilot/scripts/export.mjs",
      "deployables/corten-pilot/e2e/public/landing-disclosure.spec.ts",
      "deployables/corten-pilot/e2e/public/privacy-policy.spec.ts",
      "deployables/corten-pilot/e2e/public/public-shell-gutter.spec.ts",
      "scripts/dev-system.mjs",
      "scripts/dev-system-config.mjs",
      "scripts/platform-compose-ingress.mjs",
      "scripts/browser-e2e-readiness.mjs",
      "scripts/playwright-chromium-install.mjs",
    ];
    const nearMisses = [
      "README.md",
      "deployables/corten-pilot/README.md",
      "deployables/corten-pilot/public/NOTES.md",
      "deployables/corten-pilot/admin/src/app.rs",
      "deployables/corten-pilot/marketplace/src/checkout.rs",
      "deployables/corten-pilot/e2e/critical-flows.spec.ts",
      "deployables/public-web/app/root.tsx",
      "deployables/admin-web/e2e/access-api-keys.spec.ts",
      "scripts/dev-system-config.test.mjs",
    ];
    for (const [changedFiles, required] of [
      ...triggers.map((file) => [[file], true]),
      ...nearMisses.map((file) => [[file], false]),
    ]) {
      const scope = classifyChanges({ changedFiles, workspaces });
      expect(scope.cortenPublicBrowserRequired, changedFiles[0]).toBe(required);
      for (const scenario of scenarios) {
        const plan = createCiGatePlan({ ...scenario, scope });
        expect(
          plan.gates.find(({ id }) => id === "corten-public-browser"),
          changedFiles[0],
        ).toEqual(expectedPostBaseGate("corten-public-browser", scope));
        expect(ciGatePlanOutputMap(plan).corten_public_browser_required).toBe(String(required));
      }
    }
  });

  it("runs Corten Public Browser Tests only on its scope output, with no secret, on the pilot check's Rust cache", () => {
    const job = workflowJob(headWorkflow, "corten-public-browser").text;
    expect(job).toContain("    name: Corten Public Browser Tests\n");
    expect(workflowCondition(headWorkflow, "corten-public-browser")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.corten_public_browser_required == 'true'",
    );
    expect(job).not.toMatch(/secrets\./);
    expect(job).toContain("    runs-on: ubuntu-24.04\n");
    expect(job).toContain(
      "key: corten-pilot-v3-${{ runner.os }}-${{ hashFiles('deployables/corten-pilot/Cargo.lock') }}",
    );
    expect(job).toContain("run: cargo build --locked -p corten-pilot-public");
    expect(job).toContain("CHASE_SETS_BROWSER_E2E_SYSTEM: corten-public");
    expect(job).not.toContain("PLAYWRIGHT_SKIP_WEB_SERVER");
    expect(job).toContain("--project=public-web-chromium");
    expect(job).not.toContain("--shard=");
    expect(requiredNeeds(headWorkflow)).toContain("corten-public-browser");
    expect(requiredCalls(headWorkflow)).toContainEqual({
      helper: "require_job",
      name: "Corten Public Browser Tests",
      result: "${{ needs['corten-public-browser'].result }}",
      required: "${{ needs['change-scope'].outputs.corten_public_browser_required }}",
    });
  });

  it("runs every Corten browser sandbox's worker on the native Discovery host it builds from main's cache", () => {
    const hostCacheKey =
      "key: native-discovery-host-v1-${{ runner.os }}-${{ steps.rust.outputs.version }}-${{ hashFiles('deployables/platform-worker/native/Cargo.lock') }}";
    const hostBuild = "run: cargo build --locked --features discovery-projections --bin discovery-projections";
    for (const id of ["corten-marketplace-browser", "corten-admin-browser", "corten-public-browser"]) {
      const job = workflowJob(headWorkflow, id).text;
      expect(job, id).toContain(hostCacheKey);
      expect(job, id).toContain(hostBuild);
      // The host is the development default; no job opts back into the TypeScript projections.
      expect(job, id).not.toContain("CHASE_SETS_DEV_DISCOVERY_HOST");
      // Built before the sandbox starts, so the webServer never waits on a cold compile.
      expect(job.indexOf(hostBuild), id).toBeLessThan(job.indexOf("pnpm exec playwright test"));
    }
  });

  it("selects Corten Pilot Check from the pilot's code, its build and export files, its action and bounded context manifests", () => {
    const triggers = [
      "deployables/corten-pilot/marketplace/src/checkout.rs",
      "deployables/corten-pilot/marketplace/static/app.css",
      "deployables/corten-pilot/platform/src/api.rs",
      "deployables/corten-pilot/admin/src/app.rs",
      "deployables/corten-pilot/admin/static/style.css",
      "deployables/corten-pilot/public/src/home.rs",
      "deployables/corten-pilot/Cargo.toml",
      "deployables/corten-pilot/Cargo.lock",
      "deployables/corten-pilot/scripts/export.mjs",
      ".github/actions/corten-pilot-check/action.yml",
      "bounded-contexts/discovery/context.json",
      "bounded-contexts/new-context/context.json",
    ];
    const nearMisses = [
      "README.md",
      "deployables/corten-pilot/README.md",
      "deployables/corten-pilot/marketplace/NOTES.md",
      "deployables/corten-pilot/admin/NOTES.md",
      "deployables/corten-pilot/public/NOTES.md",
      "deployables/corten-pilot/workarounds/open/chase-sets-10245.md",
      "deployables/corten-pilot/scripts/other.mjs",
      "deployables/corten-pilot/e2e/critical-flows.spec.ts",
      "scripts/dev-system.mjs",
      ".github/actions/setup-pnpm-workspace/action.yml",
    ];
    for (const [changedFiles, required] of [
      ...triggers.map((file) => [[file], true]),
      ...nearMisses.map((file) => [[file], false]),
    ]) {
      const scope = classifyChanges({ changedFiles, workspaces });
      expect(scope.cortenPilotCheckRequired, changedFiles[0]).toBe(required);
      for (const scenario of scenarios) {
        const plan = createCiGatePlan({ ...scenario, scope });
        expect(
          plan.gates.find(({ id }) => id === "corten-pilot-check"),
          changedFiles[0],
        ).toEqual(expectedPostBaseGate("corten-pilot-check", scope));
        expect(ciGatePlanOutputMap(plan).corten_pilot_check_required).toBe(String(required));
      }
    }
  });

  it("runs Corten Pilot Check only on its scope output, through the same action as the advisory pilot check", () => {
    const job = workflowJob(headWorkflow, "corten-pilot-check").text;
    expect(job).toContain("    name: Corten Pilot Check\n");
    expect(workflowCondition(headWorkflow, "corten-pilot-check")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.corten_pilot_check_required == 'true'",
    );
    expect(job).not.toMatch(/secrets\./);
    expect(job).toContain("    runs-on: ubuntu-24.04\n");
    // One sequence for both workflows, so the pin, the cache key and the steps cannot drift apart.
    const pilot = readFileSync(".github/workflows/corten-pilot.yml", "utf8");
    for (const text of [job, pilot]) {
      expect(text).toContain("      - uses: ./.github/actions/corten-pilot-check\n");
      expect(text).not.toContain("corten check");
      expect(text).not.toContain("cargo install");
      expect(text).not.toContain("actions/cache@");
    }
    const action = readFileSync(".github/actions/corten-pilot-check/action.yml", "utf8");
    expect(action).toContain("        corten check 2>&1 | tee corten-check.log\n");
    expect(action).toContain('        ! grep -q "were not type-checked" corten-check.log\n');
    expect(action).toContain('cargo install --locked --git "$git" --rev "$rev" corten-cli');
    expect(action).toContain(
      '        timeout --signal=TERM --kill-after=30s 10m cargo install --locked --git "$git" --rev "$rev" corten-cli\n',
    );
    expect(action).toContain('        CARGO_HTTP_TIMEOUT: "30"\n');
    expect(action).toContain('        CARGO_NET_RETRY: "2"\n');
    expect(action).toContain("run: node --import=tsx deployables/corten-pilot/scripts/export.mjs --check");
    // The advisory check skips pull requests that touch only these pilot-specific inputs.
    for (const ignored of [
      "deployables/corten-pilot/admin/**",
      "deployables/corten-pilot/marketplace/**",
      "deployables/corten-pilot/platform/**",
      "deployables/corten-pilot/public/**",
      "deployables/corten-pilot/Cargo.toml",
      "deployables/corten-pilot/Cargo.lock",
      "deployables/corten-pilot/scripts/export.mjs",
      ".github/actions/corten-pilot-check/**",
    ]) {
      expect(pilot).toContain(`      - "${ignored}"\n`);
    }
    expect(requiredNeeds(headWorkflow)).toContain("corten-pilot-check");
    expect(requiredCalls(headWorkflow)).toContainEqual({
      helper: "require_job",
      name: "Corten Pilot Check",
      result: "${{ needs['corten-pilot-check'].result }}",
      required: "${{ needs['change-scope'].outputs.corten_pilot_check_required }}",
    });
  });

  it("skips the advisory Pilot workflow on CI-only PRs but keeps indirect inputs and main coverage", () => {
    const {
      pull_request: pr,
      push,
      schedule,
      workflow_dispatch: manual,
    } = parseYaml(readFileSync(".github/workflows/corten-pilot.yml", "utf8")).on;
    const ignored = (file) => pr["paths-ignore"].some((pattern) => path.posix.matchesGlob(file, pattern));
    for (const file of [
      "scripts/check-structure/issue-creation-type-contract.test.mjs",
      "scripts/playwright-chromium-install.test.mjs",
      "scripts/playwright-chromium-install.mjs",
      "scripts/provider-browser-install-timeout.mjs",
      ".github/workflows/platform-production.yml",
    ])
      expect(ignored(file), file).toBe(true);
    for (const file of [
      ".github/workflows/corten-pilot.yml",
      ".github/actions/setup-pnpm-workspace/action.yml",
      "scripts/change-scope.mjs",
      "pnpm-lock.yaml",
      "contracts/catalog-seed/fallback-assets.ts",
      "packages/design-system/src/styles/styles.css",
    ])
      expect(ignored(file), file).toBe(false);
    expect(push).toEqual({ branches: ["main", "pilot/corten"], "paths-ignore": ["docs/**", "**/*.md"] });
    expect(schedule).not.toHaveLength(0);
    expect(manual).toEqual({});
  });

  it("skips the advisory Pilot action only after exact PR scope selects the required check", () => {
    const workflow = parseYaml(readFileSync(".github/workflows/corten-pilot.yml", "utf8"));
    const steps = workflow.jobs.check.steps;
    const selector = steps.find(({ id }) => id === "platform-pilot");
    expect(selector.if).toBe("github.event_name == 'pull_request'");
    expect(selector["continue-on-error"]).toBe(true);
    expect(steps.find(({ uses }) => uses === "./.github/actions/corten-pilot-check").if).toBe(
      "steps.platform-pilot.outputs.required != 'true'",
    );
    const script = selector.run.split("\n").slice(1, -2).join("\n");
    const directory = mkdtempSync(path.join(os.tmpdir(), "pilot-advisory-"));
    const shallow = path.join(directory, "shallow");
    const source = path.join(directory, "source");
    const output = path.join(directory, "output");
    mkdirSync(source);
    const git = (cwd, ...args) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      git(source, "init", "-b", "main");
      git(source, "config", "user.email", "pilot-advisory@example.test");
      git(source, "config", "user.name", "Pilot Advisory Test");
      git(source, "commit", "--allow-empty", "-m", "base");
      const base = git(source, "rev-parse", "HEAD");
      const cases = [
        ["mixed", ["deployables/corten-pilot/admin/nav.json", "packages/ui/src/index.ts"], true],
        ["indirect", ["packages/ui/src/index.ts"], false],
      ];
      for (const [name, paths, required] of cases) {
        git(source, "switch", "-c", name, base);
        for (const file of paths) {
          mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
          writeFileSync(path.join(source, file), "fixture");
        }
        git(source, "add", "--all");
        git(source, "commit", "-m", name);
        git(source, "switch", "-c", `merge-${name}`, base);
        git(source, "merge", "--no-ff", "--no-edit", name);
        const checkout = path.join(shallow, name);
        git(directory, "clone", "--depth", "2", "--branch", `merge-${name}`, pathToFileURL(source).href, checkout);
        const head = git(checkout, "rev-parse", "HEAD");
        const env = {
          ...process.env,
          GIT_DIR: path.join(checkout, ".git"),
          GIT_WORK_TREE: checkout,
          GITHUB_OUTPUT: output,
          PR_BASE: base,
          PR_HEAD: head,
        };
        const selected = () => {
          writeFileSync(output, "");
          execFileSync(process.execPath, ["--input-type=module"], { env, input: script, encoding: "utf8" });
          return readFileSync(output, "utf8");
        };
        expect(selected(), name).toBe(required ? "required=true\n" : "");
        env.PR_HEAD = "0".repeat(40);
        expect(selected(), `${name} unavailable diff`).toBe("");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("cleanup-only application preview", () => {
    const sweepSource = "scripts/digitalocean-preview-cleanup-sweep.mjs";
    const sweepTest = "scripts/digitalocean-preview-cleanup-sweep.test.mjs";
    const diagnosticPaths = [sweepSource, sweepTest];
    const pr = { mode: "pull-request", provenance: "same-repository" };
    const previewGate = (plan) => plan.gates.find(({ id }) => id === "preview-deploy-smoke");

    it.each([
      { name: "the diagnostic two-path diff", changedFiles: diagnosticPaths },
      { name: "the sweep source alone", changedFiles: [sweepSource] },
    ])("declines only application preview for $name", ({ changedFiles }) => {
      const scope = classifyChanges({ changedFiles, workspaces });
      expect(scope).toMatchObject({
        clusterPreviewRequired: true,
        deployRequired: true,
        terraformRequired: true,
        localChecksRequired: true,
        unitTestsRequired: true,
      });
      const plan = createCiGatePlan({ ...pr, scope });
      const withoutPathEvidence = createCiGatePlan({ ...pr, scope: { ...scope, changedFiles: [] } });
      expect(previewGate(withoutPathEvidence)).toMatchObject({ selection: "REQUIRED", reason: "scope" });
      expect(plan).toEqual({
        ...withoutPathEvidence,
        gates: withoutPathEvidence.gates.map((gate) =>
          gate.id === "preview-deploy-smoke" ? { ...gate, selection: "NOT_REQUIRED", reason: "cleanup-only" } : gate,
        ),
      });
      expect(ciGatePlanOutputMap(plan).preview_deploy_smoke_required).toBe("false");
    });

    it.each([
      "scripts/platform-kubernetes-deployment.mjs",
      "Dockerfile",
      "README.md",
      "scripts/digitalocean-preview-cleanup-sweep-extra.mjs",
    ])("retains scope-selected preview when the sweep also changes with %s", (path) => {
      const scope = classifyChanges({ changedFiles: [...diagnosticPaths, path], workspaces });
      expect(previewGate(createCiGatePlan({ ...pr, scope }))).toMatchObject({ selection: "REQUIRED", reason: "scope" });
    });

    it.each([
      ["preview", "preview-label"],
      ["full-ci", "scope"],
      ["ci-circuit-repair", "scope"],
    ])("retains preview with the %s label", (label, reason) => {
      const scope = classifyChanges({ changedFiles: diagnosticPaths, workspaces });
      expect(previewGate(createCiGatePlan({ ...pr, scope, labels: [label] }))).toMatchObject({
        selection: "REQUIRED",
        reason,
      });
    });

    it("plans an ordinary tracking label exactly like no labels", () => {
      const scope = classifyChanges({ changedFiles: diagnosticPaths, workspaces });
      expect(createCiGatePlan({ ...pr, scope, labels: ["area:infrastructure"] })).toEqual(
        createCiGatePlan({ ...pr, scope }),
      );
    });

    it.each([
      { inputs: { ...pr, provenance: "fork" }, selection: "NOT_REQUIRED", reason: "fork" },
      { inputs: { mode: "pull-request" }, selection: "UNDECIDABLE", reason: "missing-provenance" },
      { inputs: { ...pr, mode: "merge-group" }, selection: "NOT_REQUIRED", reason: "merge-group" },
    ])("retains the $reason preview decision", ({ inputs, selection, reason }) => {
      const scope = classifyChanges({ changedFiles: diagnosticPaths, workspaces });
      expect(previewGate(createCiGatePlan({ ...inputs, scope }))).toMatchObject({ selection, reason });
    });

    it("keeps preview required when the base is missing", () => {
      const { scope, fallbackReason } = resolveChangeScope("refs/heads/ci-gate-plan-test-missing-base", "HEAD", {
        workspaces,
      });
      expect(fallbackReason).toBe("merge-base-failed");
      expect(scope.changedFiles).toEqual([]);
      expect(previewGate(createCiGatePlan({ ...pr, scope }))).toMatchObject({ selection: "REQUIRED", reason: "scope" });
    });
  });

  it("keeps provenance explicit and affects only the preview complement", () => {
    const scope = { ...classifyChanges({ changedFiles: ["README.md"] }), clusterPreviewRequired: false };
    const same = createCiGatePlan({ mode: "pull-request", labels: ["preview"], provenance: "same-repository", scope });
    const fork = createCiGatePlan({ mode: "pull-request", labels: ["preview"], provenance: "fork", scope });
    const changed = same.gates
      .filter((gate, index) => gate.selection !== fork.gates[index].selection)
      .map(({ id }) => id);
    expect(changed).toEqual(["preview-deploy-smoke"]);
    expect(same.gates.find(({ id }) => id === "preview-deploy-smoke").selection).toBe("REQUIRED");
    expect(fork.gates.find(({ id }) => id === "preview-deploy-smoke").selection).toBe("NOT_REQUIRED");
    expect(same.gates.find(({ id }) => id === "compose-preview-smoke").selection).toBe("NOT_REQUIRED");

    const missing = createCiGatePlan({ mode: "pull-request", labels: ["preview"], scope });
    expect(missing.gates.find(({ id }) => id === "preview-deploy-smoke")).toMatchObject({
      selection: "UNDECIDABLE",
      reason: "missing-provenance",
    });
    const forkInputs = { mode: "pull-request", labels: ["preview"], provenance: "fork", scope };
    const previewExpression = baseComplementExpression(baseWorkflow, "preview_required");
    const omitSameRepositoryInput = previewExpression.replace(
      "github.event.pull_request.head.repo.full_name == github.repository && ",
      "",
    );
    expect(omitSameRepositoryInput).not.toBe(previewExpression);
    expect(evaluateBaseExpression(omitSameRepositoryInput, forkInputs)).toBe(true);
    expect(fork.gates.find(({ id }) => id === "preview-deploy-smoke").selection).toBe("NOT_REQUIRED");
    expect(baseSelection("preview-deploy-smoke", forkInputs)).toBe(false);
    const mergeGroup = createCiGatePlan({
      mode: "merge-group",
      labels: ["preview"],
      provenance: "same-repository",
      scope,
    });
    expect(mergeGroup.provenance).toBeNull();
    expect(
      mergeGroup.gates
        .filter(({ category }) => category === "pr-complement")
        .every(({ selection }) => selection === "NOT_REQUIRED"),
    ).toBe(true);
  });

  it("rejects unknown gates and every token outside the closed plan enums", () => {
    const plan = createCiGatePlan({
      mode: "merge-group",
      scope: classifyChanges({ changedFiles: ["README.md"] }),
    });
    const unknown = structuredClone(plan);
    unknown.gates[0].id = "unknown-gate";
    expect(() => validateCiGatePlan(unknown)).toThrow("UNKNOWN_OR_MISSING_GATE_IDS");
    for (const [field, token, message] of [
      ["selection", "INDETERMINATE", "UNKNOWN_GATE_SELECTION"],
      ["selection", "NOT_REQUIRED", "GATE_MODE_MISMATCH"],
      ["executability", "MAYBE_LOCAL", "GATE_EXECUTABILITY_MISMATCH"],
      ["category", "misc", "GATE_CATEGORY_MISMATCH"],
    ]) {
      const mutant = structuredClone(plan);
      mutant.gates[0][field] = token;
      expect(() => validateCiGatePlan(mutant)).toThrow(message);
    }
    expect(CI_GATE_SELECTIONS).toEqual(["REQUIRED", "NOT_REQUIRED", "UNDECIDABLE"]);
  });

  it("proves the head workflow consumes the shared plan without selection copies", () => {
    expect(headWorkflow).toContain("node ./scripts/ci-gate-plan.mjs github-output");
    expect(headWorkflow).not.toContain("Resolve full battery lane");
    expect(headWorkflow).not.toContain("require_heavy_job()");
    expect(headWorkflow).not.toContain("require_targeted_heavy_job()");
    for (const definition of CI_GATE_DEFINITIONS.filter(({ id }) => id !== "pr-required")) {
      expect(headWorkflow).toContain(`outputs.${definition.id.replaceAll("-", "_")}_required`);
    }
  });

  it("labels local static evidence after the source job, not the installed browser boundary", () => {
    const scope = classifyChanges({ changedFiles: ["scripts/ci-gate-plan.mjs"] });
    const plan = createCiGatePlan({ mode: "merge-group", scope });
    expect(plan.gates.find(({ id }) => id === "static")).toMatchObject({
      name: "Static Source Checks",
      selection: "REQUIRED",
      executability: "REPOSITORY_LOCAL",
    });
    expect(ciGatePlanOutputMap(plan).static_required).toBe("true");
    expect(workflowJob(headWorkflow, "static-source").text).toContain(
      "- phase: checks\n            name: Static Source Checks",
    );
    expect(workflowJob(headWorkflow, "static").text).toContain("name: Static Checks");
  });

  it("runs the TCGplayer boundary guard in static checks before preview deployment", () => {
    const staticSource = workflowJob(headWorkflow, "static-source").text;
    const preview = workflowJob(headWorkflow, "preview-deploy-smoke").text;
    const required = workflowJob(headWorkflow, "pr-required").text;
    const rootPackage = JSON.parse(readFileSync("package.json", "utf8"));
    const structureEntrypoint = readFileSync("scripts/check-structure.mjs", "utf8");
    const structureRun = readFileSync("scripts/check-structure/run.mjs", "utf8");
    expect(staticSource).toContain("run: pnpm run check:static -- --checks-only\n");
    expect(staticSource).toContain("Run static checks");
    // Compose boots a disposable stack on the runner beside this guard, as the DB and
    // browser jobs do. A preview deployment waits for it, and so does every merge.
    for (const consumer of [preview, required]) {
      expect(consumer).toContain("      - static-source\n      - static\n");
    }
    expect(preview).toContain("needs['static-source'].result == 'success' && needs.static.result == 'success'");
    for (const [name, job] of [
      ["Static Source Checks", "needs['static-source']"],
      ["Static Checks", "needs.static"],
    ]) {
      expect(required).toContain(
        `require_job "${name}" "\${{ ${job}.result }}" "\${{ needs['change-scope'].outputs.static_required }}"`,
      );
    }
    expect(headWorkflow.indexOf("  static-source:")).toBeLessThan(headWorkflow.indexOf("  preview-deploy-smoke:"));
    expect(rootPackage.scripts["verify:static"]).toContain("pnpm run check:structure");
    expect(rootPackage.scripts["check:structure"]).toMatch(/^node \.\/scripts\/check-structure\.mjs/);
    expect(structureEntrypoint).toContain("runStructureCheck");
    expect(structureRun).toContain("await scanTcgplayerHostCredentialPolicy({ repoRoot })");
    expect(structureRun).toContain("violations.push(...tcgplayerHostCredentialGuard.violations)");
    const runStart = structureRun.indexOf("export async function runStructureCheck(");
    const reset = structureRun.indexOf("violations.length = 0;", runStart);
    expect(runStart).toBeGreaterThan(-1);
    expect(reset).toBeGreaterThan(runStart);
    expect(structureRun.indexOf("await scanTcgplayerHostCredentialPolicy({ repoRoot })")).toBeGreaterThan(reset);
    expect(VERIFY_STATIC_SURFACES["check:structure"].scopedSteps).toContainEqual(
      expect.objectContaining({ name: "aggregate", classification: ALWAYS_RUN }),
    );
  });
});
