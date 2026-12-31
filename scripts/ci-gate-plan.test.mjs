import { execFileSync, spawnSync } from "node:child_process";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { classifyChanges, listChangedFiles, resolveChangeScope, toOutputMap } from "./change-scope.mjs";
import {
  CI_GATE_DEFINITIONS,
  CI_GATE_SELECTIONS,
  FULL_BATTERY_LABELS,
  ciGatePlanOutputMap,
  createCiGatePlan,
  validateCiGatePlan,
} from "./ci-gate-plan.mjs";
import { batchE2eSuiteIds, e2eSuiteIdsForChangedFile, e2eSuites } from "./e2e-suites.mjs";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { prepareHostedResponsiveEvidenceArtifact } from "./validate-responsive-evidence-artifacts.mjs";

const REPOSITORY_SCAN_TEST_TIMEOUT_MS = 120_000;
const workspaces = listWorkspacePackages();

// One example of each kind of file that runs a suite in the E2E matrix.
const matrixSelectionFiles = {
  agent_apps: [
    "deployables/agent-apps/tests/product-cards.chromium.spec.ts",
    "bounded-contexts/discovery/features/search/ui/agent-product-cards-view.tsx",
    "infrastructure/platform-runtime/mcp-widget-resources.ts",
    "contracts/localization/locales/en/checkout.ts",
    ".github/workflows/platform-pr.yml",
    "scripts/playwright-chromium-install.mjs",
  ],
  platform_mcp_sdk: ["deployables/platform-api/__tests__/mcp-sdk-agent-journey.e2e.test.ts"],
  tcgplayer_connector_extension: [
    "deployables/tcgplayer-connector-extension/package.json",
    "bounded-contexts/channels/features/connector-client/api/client.ts",
  ],
  tcgplayer_operator_extension: [
    "deployables/tcgplayer-operator-extension/package.json",
    "bounded-contexts/catalog/client.ts",
    "bounded-contexts/catalog/features/operator-session/domain/extension/background.ts",
    "bounded-contexts/catalog/features/operator-session/tests/extension/fixture.ts",
    "bounded-contexts/catalog/features/operator-session/ui/extension-popup/client.ts",
    "bounded-contexts/catalog/features/operator-session/ui/extension-popup/localization/locales/en.ts",
  ],
};
// Changes that run no matrix suite. The Corten browser jobs cover the application files among them.
const outsideTheMatrix = [
  "README.md",
  "scripts/ci-gate-plan.mjs",
  "bounded-contexts/catalog/features/operator-session/api/route.ts",
  "bounded-contexts/checkout/features/cart/api/cart-readiness-observability.ts",
  "deployables/platform-api/src/index.ts",
  "packages/design-system/src/components/actions/navigation.tsx",
  "deployables/corten-pilot/e2e/critical-flows.spec.ts",
  "deployables/corten-pilot/e2e/admin/access-account-badges.spec.ts",
  "infrastructure/digitalocean/platform/main.tf",
];
const e2eSelectionCases = [
  ...Object.entries(matrixSelectionFiles).flatMap(([suite, files]) =>
    files.map((file) => ({ changedFiles: [file], suites: [suite] })),
  ),
  ...outsideTheMatrix.map((file) => ({ changedFiles: [file], suites: [] })),
  {
    changedFiles: Object.values(matrixSelectionFiles).map(([file]) => file),
    suites: Object.keys(matrixSelectionFiles),
  },
  {
    changedFiles: [...outsideTheMatrix, "deployables/tcgplayer-connector-extension/package.json"],
    suites: ["tcgplayer_connector_extension"],
  },
].map((entry) => ({ ...entry, scope: classifyChanges({ changedFiles: entry.changedFiles, workspaces }) }));

const connectorBatches = ["tcgplayer_connector_extension_authority", "tcgplayer_connector_extension_restart_probe"];

// Browser dispatch runs each connector extension Playwright project in its own batch.
function expectedExecutedSuites(suites) {
  return suites.flatMap((id) => (id === "tcgplayer_connector_extension" ? connectorBatches : [id])).sort();
}

function executedSuiteIds(plan) {
  const gate = plan.gates.find(({ id }) => id === "e2e-tests");
  return ciGatePlanOutputMap(plan).e2e_tests_required === "true"
    ? gate.e2eBatches.flatMap((batch) => batch.split(",")).sort()
    : [];
}

function assertExecutableParity(planner = createCiGatePlan) {
  for (const entry of e2eSelectionCases) {
    const group = executedSuiteIds(planner({ mode: "merge-group", scope: entry.scope }));
    for (const scenario of scenarios.filter(({ mode }) => mode === "pull-request")) {
      expect(
        executedSuiteIds(planner({ ...scenario, scope: entry.scope })),
        JSON.stringify(entry.changedFiles),
      ).toEqual(group);
    }
  }
}

function assertMatrixSelection(planner = createCiGatePlan) {
  for (const { changedFiles, suites, scope } of e2eSelectionCases) {
    const label = JSON.stringify(changedFiles);
    expect([...scope.e2eSuiteIds].sort(), label).toEqual([...suites].sort());
    for (const scenario of scenarios) {
      const plan = planner({ ...scenario, scope });
      expect(
        plan.gates.find(({ id }) => id === "e2e-tests"),
        label,
      ).toMatchObject(
        suites.length > 0
          ? { selection: "REQUIRED", reason: "scope" }
          : { selection: "NOT_REQUIRED", reason: "not-affected", e2eBatches: [] },
      );
      expect(executedSuiteIds(plan), label).toEqual(expectedExecutedSuites(suites));
    }
  }
}

// Gates that follow one Change Scope flag alone, with the name PR Required reports them by: the Catalog UAT
// spec's synthetic tests, the kept browser specs against each Corten app, and the Corten pilot check.
const singleFlagGates = [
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

function expectedSingleFlagGate(id, scope) {
  const { name, capability } = singleFlagGates.find((gate) => gate.id === id);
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

// Every gate follows its own Change Scope flag unless it is listed here, so a new gate that follows its flag
// needs no line, and one that runs by another rule has to say which.
const gatesWithAnotherRule = {
  "change-scope": "always-required",
  typecheck: "always-required",
  build: "full-battery-only",
  "docker-image": "full-battery-only",
  "terraform-preview-plan": "full-battery-only",
  "terraform-staging-plan": "full-battery-only",
  "terraform-production-plan": "full-battery-only",
  "preview-deploy-smoke": "pr-complement",
  "compose-preview-smoke": "pr-complement",
  "pr-required": "aggregation",
};
const sharedScopeFlags = {
  static: "localChecksRequired",
  "terraform-preview-plan": "terraformRequired",
  "terraform-staging-plan": "terraformRequired",
  "terraform-production-plan": "terraformRequired",
  "terraform-observability-plan": "terraformRequired",
};

function scopeFlag(id) {
  return sharedScopeFlags[id] ?? `${id.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase())}Required`;
}

function expectedDecision(id, { mode, labels, scope }) {
  const rule = gatesWithAnotherRule[id] ?? "scope-gated";
  if (rule === "always-required" || rule === "aggregation") return ["REQUIRED", "always"];
  if (!scope[scopeFlag(id)]) return ["NOT_REQUIRED", "not-affected"];
  if (rule === "scope-gated") return ["REQUIRED", "scope"];
  if (mode === "merge-group") return ["REQUIRED", "merge-group"];
  return labels.length > 0 ? ["REQUIRED", "label"] : ["NOT_REQUIRED", "pr-fast-lane"];
}

function decision(id, inputs) {
  const { selection, reason } = createCiGatePlan(inputs).gates.find((gate) => gate.id === id);
  return [selection, reason];
}

// A scope with every gate flag set to one value.
function uniformScope(value) {
  const scope = classifyChanges({ changedFiles: ["README.md"], workspaces });
  return Object.fromEntries(
    Object.entries(scope).map(([key, entry]) => [key, typeof entry === "boolean" ? value : entry]),
  );
}

// What keeps a gate from being enforced: PR Required has to wait for its job, check the job's result against the
// gate's plan output, and the job has to run on that same output. A job outside PR Required must be advisory.
function gateWiringProblems(source, definitions = CI_GATE_DEFINITIONS) {
  const { jobs } = parseYaml(source);
  const needs = [jobs["pr-required"].needs].flat();
  const checks = JSON.stringify(jobs["pr-required"].steps);
  const reads = (text, id) => new RegExp(`needs(?:\\['${id}'\\]|\\.${id})\\.result\\b`).test(text);
  const problems = needs.filter((id) => !reads(checks, id)).map((id) => `PR Required never checks the result of ${id}`);
  if (jobs["pr-required"]["continue-on-error"] !== undefined) problems.push("PR Required ignores its own failure");
  for (const { id, name } of definitions.filter((definition) => definition.id !== "pr-required")) {
    const output = `${id.replaceAll("-", "_")}_required`;
    const fromPlan = `needs['change-scope'].outputs.${output}`;
    const calls = requiredCalls(source).filter(({ required }) => required === `\${{ ${fromPlan} }}`);
    if (!needs.includes(id)) problems.push(`PR Required does not wait for ${id}`);
    if (!calls.some(({ result }) => reads(result, id))) problems.push(`PR Required does not require ${id}`);
    if (!calls.some((call) => call.name === name)) problems.push(`PR Required does not report ${id} as ${name}`);
    if (jobs["change-scope"].outputs[output] !== `\${{ steps.gate-plan.outputs.${output} }}`) {
      problems.push(`Change Scope does not publish the plan output of ${id}`);
    }
    // Change Scope decides the plan, so it cannot wait for it.
    if (id === "change-scope") continue;
    if (!jobs[id]?.if?.includes(`${fromPlan} == 'true'`)) problems.push(`${id} does not run on its plan output`);
  }
  for (const [id, job] of Object.entries(jobs)) {
    if (id === "pr-required" || needs.includes(id) || job["continue-on-error"] === true) continue;
    problems.push(`${id} is neither required nor advisory`);
  }
  return problems;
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
  const workflowPath = ".github/workflows/platform-pr.yml";
  const helperPath = "scripts/playwright-chromium-install.mjs";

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
        ["typecheck", "failure"],
        ["typecheck", "skipped"],
        ["typecheck", "cancelled"],
      ]) {
        const run = gate.run.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => {
          if ([`needs['${id}'].result`, `needs.${id}.result`].includes(expression)) return result;
          if (expression.endsWith(".result")) return id === "change-scope" ? "skipped" : "success";
          const key = expression.match(/^needs\['change-scope'\]\.outputs\.(\w+)$/)?.[1];
          if (key && key in outputs) return missingPlan ? "" : outputs[key];
          throw new Error(`Unexpected Required expression: ${expression}`);
        });
        const execution = spawnSync(bash, ["-c", run], {
          encoding: "utf8",
        });
        if (execution.error) throw execution.error;
        if (missingPlan) {
          // Scope resolution can fail before the plan exists.
          expect(execution.status).toBe(1);
          expect(execution.stderr).toContain("unknown or missing gate-plan requirement");
          continue;
        }
        const required = id !== "e2e-tests" || selected;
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
  it("runs Catalog's browser coverage on the pull request instead of first in the merge queue", () => {
    const scope = classifyChanges({
      changedFiles: [
        "bounded-contexts/catalog/features/operator-session/api/runtime.ts",
        "bounded-contexts/catalog/features/source-observations/api/providers/tcgplayer/adapter.ts",
      ],
      workspaces,
    });
    expect(scope.integrationRiskRequired).toBe(false);
    for (const mode of ["pull-request", "merge-group"]) {
      const plan = createCiGatePlan({ mode, provenance: "same-repository", labels: [], scope });
      for (const id of ["corten-marketplace-browser", "corten-admin-browser"]) {
        expect(plan.gates.find((gate) => gate.id === id).selection, `${id} ${mode}`).toBe("REQUIRED");
      }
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

  it("reaches every registered E2E suite from a tracked file, and names no file or folder that is gone", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: GIT_LISTING_MAX_BUFFER })
      .split("\0")
      .filter(Boolean);
    const registered = e2eSuites.map(({ id }) => id);
    const selected = new Set(tracked.flatMap(e2eSuiteIdsForChangedFile));
    expect(
      registered.filter((id) => !selected.has(id)),
      "registered suites that no tracked file selects",
    ).toEqual([]);
    expect(
      [...selected].filter((id) => !registered.includes(id)),
      "selected suites that are not registered",
    ).toEqual([]);

    // The selector compares some paths as plain text. When such a file or folder moves, its suite stops running.
    const source = readFileSync("scripts/e2e-suites.mjs", "utf8");
    const files = [...source.matchAll(/normalized === "([^"]+)"/g)].map((match) => match[1]);
    const folders = [...source.matchAll(/normalized\.startsWith\("([^"]+)"\)/g)].map((match) => match[1]);
    expect(files).not.toEqual([]);
    expect(folders).not.toEqual([]);
    expect(
      [
        ...files.filter((file) => !tracked.includes(file)),
        ...folders.filter((folder) => !tracked.some((file) => file.startsWith(folder))),
      ],
      "paths in scripts/e2e-suites.mjs that no longer exist",
    ).toEqual([]);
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
      const suitesByFile = new Map(
        e2eSelectionCases
          .filter(({ changedFiles }) => changedFiles.length === 1)
          .map(({ changedFiles, suites }) => [changedFiles[0], suites]),
      );
      const paths = [...suitesByFile.keys()];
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
          const suites = [...new Set(files.flatMap((file) => suitesByFile.get(file)))];
          expect(executedSuiteIds(group), JSON.stringify(files)).toEqual(expectedExecutedSuites(suites));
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
        // A rename runs the suites of both its old and its new path.
        const rename = [
          "deployables/tcgplayer-operator-extension/package.json",
          "deployables/tcgplayer-connector-extension/moved-package.json",
        ];
        suitesByFile.set(rename[1], ["tcgplayer_connector_extension"]);
        mkdirSync(path.dirname(path.join(temporary, rename[1])), { recursive: true });
        git(["mv", rename[0], rename[1]]);
        head = commit();
        check(base, head, rename);
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    },
  );

  it("runs each E2E matrix suite for its own files, and none for any other change", () => {
    assertMatrixSelection();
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
      expect(() => assertMatrixSelection(blanketAllSuites)).toThrow();
      const removeGroupShard = mutate((plan, inputs) => {
        if (inputs.mode === "merge-group") plan.gates.find(({ id }) => id === "e2e-tests").e2eBatches.pop();
      });
      expect(() => assertMatrixSelection(removeGroupShard)).toThrow();
      assertExecutableParity();
      assertMatrixSelection();
    },
  );

  it("binds real PR github-output CLI admission to hosted E2E condition and scope batch wiring", () => {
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

  it("gives a secret, a write permission or an environment to two jobs only, and only after Change Scope", () => {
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
    const privileged = Object.entries(workflow.jobs)
      .filter(([, job]) => [job, ...called(job)].some(canChangeSomething))
      .map(([id]) => id);
    expect(privileged).toEqual(["docker-image", "preview-deploy-smoke"]);

    const outputs = new Proxy({}, { get: () => "true" });
    for (const id of privileged) {
      const job = workflow.jobs[id];
      const needs = [job.needs].flat();
      const admits = (result, cancelled = false) =>
        runInNewContext(job.if, {
          needs: {
            ...Object.fromEntries(needs.map((need) => [need, { result: "success", outputs }])),
            "change-scope": { result, outputs },
          },
          always: () => true,
          cancelled: () => cancelled,
        });
      expect(admits("success"), id).toBe(true);
      for (const result of ["failure", "cancelled", "skipped"]) expect(admits(result), id).toBe(false);
      if (id === "docker-image") expect(admits("success", true)).toBe(false);
    }
  });

  it("runs each consumer of Change Scope only after it succeeded and never in a cancelled run", () => {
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

  it.each(CI_GATE_DEFINITIONS.filter(({ category }) => category !== "pr-complement"))(
    "selects $id by its own rule, whatever else a change affects",
    ({ id }) => {
      const flag = scopeFlag(id);
      const scopes = [
        uniformScope(false),
        uniformScope(true),
        { ...uniformScope(false), [flag]: true },
        { ...uniformScope(true), [flag]: false },
        ...corpus.map(({ changedFiles }) => classifyChanges({ changedFiles, workspaces })),
      ];
      for (const scope of scopes) {
        for (const scenario of scenarios) {
          const inputs = { ...scenario, scope };
          expect(decision(id, inputs), JSON.stringify({ ...scenario, files: scope.changedFiles })).toEqual(
            expectedDecision(id, inputs),
          );
        }
      }
    },
  );

  it.each([
    { name: "a preview surface", on: ["clusterPreviewRequired"], preview: ["REQUIRED", "scope"] },
    { name: "a Compose surface", on: ["composeSmokeRequired"], compose: ["REQUIRED", "scope"] },
    { name: "neither surface", on: [] },
    {
      name: "both surfaces from a fork",
      on: ["clusterPreviewRequired", "composeSmokeRequired"],
      inputs: { provenance: "fork" },
      preview: ["NOT_REQUIRED", "fork"],
      compose: ["REQUIRED", "scope"],
    },
    {
      name: "neither surface with the preview label",
      on: [],
      inputs: { labels: ["preview"] },
      preview: ["REQUIRED", "preview-label"],
      compose: ["NOT_REQUIRED", "preview-label"],
    },
    {
      name: "a Compose surface with the preview label, which replaces it",
      on: ["composeSmokeRequired"],
      inputs: { labels: ["preview"] },
      preview: ["REQUIRED", "preview-label"],
      compose: ["NOT_REQUIRED", "preview-label"],
    },
    {
      name: "both surfaces with the full-ci label",
      on: ["clusterPreviewRequired", "composeSmokeRequired"],
      inputs: { labels: ["full-ci"] },
      preview: ["REQUIRED", "scope"],
      compose: ["REQUIRED", "scope"],
    },
    { name: "neither surface with the full-ci label", on: [], inputs: { labels: ["full-ci"] } },
    {
      name: "the preview label from a fork",
      on: ["clusterPreviewRequired"],
      inputs: { labels: ["preview"], provenance: "fork" },
      preview: ["NOT_REQUIRED", "fork"],
      compose: ["NOT_REQUIRED", "preview-label"],
    },
    {
      name: "both surfaces in a merge group",
      on: ["clusterPreviewRequired", "composeSmokeRequired"],
      inputs: { mode: "merge-group" },
      preview: ["NOT_REQUIRED", "merge-group"],
      compose: ["NOT_REQUIRED", "merge-group"],
    },
  ])(
    "boots a preview or Compose for $name as stated",
    ({ on, inputs, preview = ["NOT_REQUIRED", "not-affected"], compose = ["NOT_REQUIRED", "not-affected"] }) => {
      const scope = { ...uniformScope(false), ...Object.fromEntries(on.map((flag) => [flag, true])) };
      const plan = { mode: "pull-request", labels: [], provenance: "same-repository", ...inputs, scope };
      expect(decision("preview-deploy-smoke", plan)).toEqual(preview);
      expect(decision("compose-preview-smoke", plan)).toEqual(compose);
    },
  );

  it("runs the full battery for merge groups and its labels, and names integration risk without widening it", () => {
    const lanes = (inputs, scope = uniformScope(false)) => {
      const plan = createCiGatePlan({ mode: "pull-request", provenance: "same-repository", ...inputs, scope });
      return [plan.fullBatteryRequired, plan.fullBatteryReason, plan.targetedHeavyRequired, plan.targetedHeavyReason];
    };
    expect(lanes({})).toEqual([false, "pr-fast-lane", false, "pr-fast-lane"]);
    expect(lanes({ mode: "merge-group" })).toEqual([true, "merge-group", true, "merge-group"]);
    expect(FULL_BATTERY_LABELS).not.toEqual([]);
    for (const label of FULL_BATTERY_LABELS) expect(lanes({ labels: [label] })).toEqual([true, "label", true, "label"]);
    const risk = { ...uniformScope(false), integrationRiskRequired: true, integrationRiskReason: "Synthetic risk" };
    expect(lanes({}, risk)).toEqual([false, "pr-fast-lane", true, "integration-risk: Synthetic risk"]);
  });

  it("tells every gate the affected workspaces, and only E2E Tests its batches", () => {
    for (const { name, changedFiles } of corpus) {
      const scope = classifyChanges({ changedFiles, workspaces });
      for (const scenario of scenarios) {
        for (const gate of createCiGatePlan({ ...scenario, scope }).gates) {
          expect(gate.affectedWorkspaces, `${name} ${gate.id}`).toEqual(scope.affectedWorkspaces);
          if (gate.id !== "e2e-tests") expect(gate.e2eBatches, `${name} ${gate.id}`).toEqual([]);
        }
      }
    }
  });

  it("waits for, runs and checks every gate through PR Required", () => {
    expect(gateWiringProblems(headWorkflow)).toEqual([]);
  });

  const dbCondition =
    "    if: needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.db_tests_required == 'true'\n";
  const dbRequiredCall =
    '          require_job "DB Profile Tests" "${{ needs[\'db-tests\'].result }}" "${{ needs[\'change-scope\'].outputs.db_tests_required }}"\n';
  it.each([
    {
      name: "a gate PR Required does not wait for",
      text: "      - native-crate-tests\n      - db-tests\n",
      replacement: "      - native-crate-tests\n",
      problem: "PR Required does not wait for db-tests",
    },
    {
      name: "a gate whose result is never required",
      text: dbRequiredCall,
      replacement: "",
      problem: "PR Required does not require db-tests",
    },
    {
      name: "a gate reported under another name",
      text: dbRequiredCall,
      replacement: dbRequiredCall.replace("DB Profile Tests", "Database"),
      problem: "PR Required does not report db-tests as DB Profile Tests",
    },
    {
      name: "a gate that ignores its plan output",
      text: dbCondition,
      replacement: "    if: needs['change-scope'].result == 'success' && !cancelled()\n",
      problem: "db-tests does not run on its plan output",
    },
    {
      name: "a plan output Change Scope does not publish",
      text: "      db_tests_required: ${{ steps.gate-plan.outputs.db_tests_required }}\n",
      replacement: "",
      problem: "Change Scope does not publish the plan output of db-tests",
    },
    {
      name: "a needed job outside the plan whose result is never checked",
      text: "          NATIVE_CRATE_TESTS_RESULT: ${{ needs['native-crate-tests'].result }}\n",
      replacement: "",
      problem: "PR Required never checks the result of native-crate-tests",
    },
    {
      name: "a job that is neither required nor advisory",
      text: "  pr-required:\n",
      replacement:
        "  forgotten-check:\n    name: Forgotten Check\n    runs-on: ubuntu-latest\n    steps: []\n\n  pr-required:\n",
      problem: "forgotten-check is neither required nor advisory",
    },
    {
      name: "a PR Required that passes when it fails",
      text: "    name: PR Required\n",
      replacement: "    name: PR Required\n    continue-on-error: true\n",
      problem: "PR Required ignores its own failure",
    },
  ])("reports $name", ({ text, replacement, problem }) => {
    expect(headWorkflow.split(text)).toHaveLength(2);
    expect(gateWiringProblems(headWorkflow.replace(text, () => replacement))).toContain(problem);
  });

  it("accepts a new gate that is wired like the others", () => {
    const definition = {
      ...CI_GATE_DEFINITIONS.find(({ id }) => id === "db-tests"),
      id: "new-check",
      name: "New Check",
    };
    const wired = [
      [
        "  pr-required:\n",
        `  new-check:\n    name: New Check\n${dbCondition.replace("db_tests", "new_check")}\n  pr-required:\n`,
      ],
      [
        "      - native-crate-tests\n      - db-tests\n",
        "      - native-crate-tests\n      - new-check\n      - db-tests\n",
      ],
      [
        "      db_tests_required: ${{ steps.gate-plan.outputs.db_tests_required }}\n",
        "      db_tests_required: ${{ steps.gate-plan.outputs.db_tests_required }}\n      new_check_required: ${{ steps.gate-plan.outputs.new_check_required }}\n",
      ],
      [
        dbRequiredCall,
        dbRequiredCall +
          dbRequiredCall
            .replace("DB Profile Tests", "New Check")
            .replace("needs['db-tests']", "needs['new-check']")
            .replace("db_tests_required", "new_check_required"),
      ],
    ].reduce((source, [text, replacement]) => source.replace(text, () => replacement), headWorkflow);
    expect(gateWiringProblems(wired, [...CI_GATE_DEFINITIONS, definition])).toEqual([]);
    expect(gateWiringProblems(headWorkflow, [...CI_GATE_DEFINITIONS, definition])).toContain(
      "PR Required does not wait for new-check",
    );
  });

  it("states why each hosted-only gate cannot run locally, and no reason for a local one", () => {
    expect(
      CI_GATE_DEFINITIONS.filter(({ executability, hostedOnlyReason }) =>
        executability === "HOSTED_ONLY" ? !hostedOnlyReason : hostedOnlyReason !== null,
      ).map(({ id }) => id),
    ).toEqual([]);
  });

  it("refuses a plan with a changed category, a missing gate or a changed executability", () => {
    const scope = classifyChanges({ changedFiles: ["README.md"] });
    const inputs = { mode: "pull-request", provenance: "same-repository", scope };
    const previewByScopeAlone = CI_GATE_DEFINITIONS.map((definition) =>
      definition.id === "preview-deploy-smoke"
        ? { ...definition, category: "scope-gated", capability: "clusterPreviewRequired" }
        : definition,
    );
    expect(() => createCiGatePlan({ ...inputs, definitions: previewByScopeAlone })).toThrow(
      "GATE_CATEGORY_MISMATCH: preview-deploy-smoke",
    );
    const withoutCompose = CI_GATE_DEFINITIONS.filter(({ id }) => id !== "compose-preview-smoke");
    expect(() => createCiGatePlan({ ...inputs, definitions: withoutCompose })).toThrow("UNKNOWN_OR_MISSING_GATE_IDS");
    const plan = createCiGatePlan({ mode: "merge-group", scope });
    expect(() => validateCiGatePlan({ ...plan, gates: plan.gates.slice(1) })).toThrow("UNKNOWN_OR_MISSING_GATE_IDS");
    const localPreview = structuredClone(plan);
    localPreview.gates.find(({ id }) => id === "preview-deploy-smoke").executability = "REPOSITORY_LOCAL";
    expect(() => validateCiGatePlan(localPreview)).toThrow("GATE_EXECUTABILITY_MISMATCH");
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
        ).toEqual(expectedSingleFlagGate("catalog-uat-synthetic", scope));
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
        ).toEqual(expectedSingleFlagGate("corten-marketplace-browser", scope));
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
    expect(job).toContain("cargo build --locked -p corten-pilot-marketplace");
    expect(job).toContain("CHASE_SETS_BROWSER_E2E_SYSTEM: corten-marketplace");
    // Its worker runs the native Discovery host it builds, from a cache main saves under the same key.
    expect(job).toContain("cargo build --locked --features discovery-projections --bin discovery-projections");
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
        ).toEqual(expectedSingleFlagGate("corten-admin-browser", scope));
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
        ).toEqual(expectedSingleFlagGate("corten-public-browser", scope));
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
    const hostBuild = "cargo build --locked --features discovery-projections --bin discovery-projections";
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

  it("lets only main save the native Discovery host cache, which other runs restore", () => {
    const cacheSteps = (file) =>
      Object.values(parseYaml(readFileSync(`.github/workflows/${file}`, "utf8")).jobs)
        .flatMap((job) => job.steps ?? [])
        .filter((step) => /^native-discovery-host-v1-/.test(step.with?.key ?? ""));
    const saved = cacheSteps("native-discovery-host-cache.yml");
    expect(saved).toHaveLength(1);
    expect(saved[0].uses).toMatch(/^actions\/cache@/);
    const restored = cacheSteps("platform-pr.yml");
    expect(restored).toHaveLength(3);
    for (const step of restored) {
      expect(step.uses).toMatch(/^actions\/cache\/restore@/);
      const { path, key } = saved[0].with;
      // The newest copy from main still saves most of the work after a lockfile change.
      expect(step.with).toEqual({ path, key, "restore-keys": key.slice(0, key.lastIndexOf("${{ hashFiles")) });
    }
  });

  it("makes the checked-out files newer than every restored Cargo target before Cargo runs", () => {
    const files = execFileSync("git", ["ls-files", "-z", ".github/workflows", ".github/actions"], {
      encoding: "utf8",
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    })
      .split("\0")
      .filter((file) => /\.ya?ml$/.test(file));
    const restores = [];
    for (const file of files) {
      const { jobs = {}, runs } = parseYaml(readFileSync(file, "utf8"));
      for (const { steps = [] } of [...Object.values(jobs), ...(runs ? [runs] : [])]) {
        steps.forEach((step, index) => {
          if (!/^actions\/cache(\/restore)?@/.test(step.uses ?? "") || !/\/target$/m.test(step.with.path)) return;
          restores.push(file);
          // Only main's own cache build skips it: it saves nothing after a hit, and a miss restores nothing.
          if (file === ".github/workflows/native-discovery-host-cache.yml") {
            expect(step.with["restore-keys"]).toBeUndefined();
            return;
          }
          const after = steps.slice(index + 1);
          const touched = after.findIndex(({ run }) => run === "git ls-files -z | xargs -0 touch -c -h");
          expect(touched, `${file} ${step.with.path}`).toBeGreaterThan(-1);
          expect(after[touched].if).toBeUndefined();
          expect(after.slice(0, touched).filter(({ run }) => /\b(cargo|corten check)\b/.test(run ?? ""))).toEqual([]);
        });
      }
    }
    expect(restores.sort()).toEqual([
      ".github/actions/corten-pilot-check/action.yml",
      ".github/workflows/native-discovery-host-cache.yml",
      ...Array(6).fill(".github/workflows/platform-pr.yml"),
      ".github/workflows/release-route-pictures.yml",
    ]);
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
        ).toEqual(expectedSingleFlagGate("corten-pilot-check", scope));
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

  it("labels local static evidence after the source job, not the separate Static Checks job", () => {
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
    expect(rootPackage.scripts["check:structure"]).toBe("node ./scripts/check-structure.mjs");
    expect(structureEntrypoint).toContain("runStructureCheck");
    expect(structureRun).toContain("await scanTcgplayerHostCredentialPolicy({ repoRoot })");
    expect(structureRun).toContain("violations.push(...tcgplayerHostCredentialGuard.violations)");
    const runStart = structureRun.indexOf("export async function runStructureCheck(");
    const reset = structureRun.indexOf("violations.length = 0;", runStart);
    expect(runStart).toBeGreaterThan(-1);
    expect(reset).toBeGreaterThan(runStart);
    expect(structureRun.indexOf("await scanTcgplayerHostCredentialPolicy({ repoRoot })")).toBeGreaterThan(reset);
  });
});
