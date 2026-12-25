import { createServer } from "node:http";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { standbyContexts } from "./postgres-convergence-preflight.mjs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ADMIN_WEB_API_DEPENDENCIES } from "./admin-shell-smoke-matrix.mjs";
import { classifyChanges } from "./change-scope.mjs";
import { parseReleaseDeploymentScopeArgs, resolveReleaseDeploymentScope } from "./release-deployment-scope.mjs";
import { listContextManifests } from "./lib/repo.mjs";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import { classifyPlatformDeployRun, parsePlatformDeployIncidentOptions } from "./platform-deploy-incident.mjs";
import { platformDeployRunScope, stagingRecoveryEvidence } from "./release-dispatch-contract.mjs";
import { DEFAULT_MIN_AGE_HOURS } from "./production-db-restore-point-cleanup.mjs";
import { DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS } from "./production-db-restore-point.mjs";
import {
  assertNoDestructiveChanges,
  destructiveChangeApprovalFromText,
  terraformPlanSummary,
} from "./terraform-plan-inspection.mjs";

const platformMain = readFileSync(resolve("infrastructure/digitalocean/platform/main.tf"), "utf8");
const skippedTimestampJobsFixture = JSON.parse(
  readFileSync(
    resolve("scripts/fixtures/platform-staging-advisory-evidence/platform-production-40605810706-jobs.json"),
    "utf8",
  ),
);
const skippedTimestampJobFixture = skippedTimestampJobsFixture.jobs.find(
  (job) => job.name === "Reconcile Managed Postgres CA (staging)",
);
const skippedTimestampRunFixture = JSON.parse(
  readFileSync(
    resolve("scripts/fixtures/platform-staging-advisory-evidence/platform-production-40605810706-run.json"),
    "utf8",
  ),
);
// The deploy run whose skipped Deploy Staging job failed advisory run 49051118603 as an overlap.
const skippedOverlapJobsFixture = JSON.parse(
  readFileSync(
    resolve("scripts/fixtures/platform-staging-advisory-evidence/platform-production-49050475652-jobs.json"),
    "utf8",
  ),
);
const skippedOverlapRunFixture = JSON.parse(
  readFileSync(
    resolve("scripts/fixtures/platform-staging-advisory-evidence/platform-production-49050475652-run.json"),
    "utf8",
  ),
);

// These are the finite input contracts in #8993, executed by Bash's own ERE
// implementation, not a second regex classifier or a provider integration.
const operatorSha = "a".repeat(40);
const operatorBlocks = [
  {
    file: "platform-compose-boot-smoke.yml",
    step: "Validate immutable target provenance",
    bindings: [
      ["target_sha", "TARGET_SHA", operatorSha, "target_sha must be a lowercase 40-character"],
      ["expected_base_sha", "EXPECTED_BASE_SHA", operatorSha, "expected_base_sha must be a lowercase 40-character"],
    ],
  },
  {
    file: "platform-staging-advisory-evidence.yml",
    step: "Check out applied staging release",
    bindings: [
      ["release_commit", "RELEASE_COMMIT", operatorSha, "Advisory evidence requires a full release commit SHA."],
    ],
  },
  ...["Summarize staging advisory evidence", "Create, update, or resolve advisory evidence incident"].map((step) => ({
    file: "platform-staging-advisory-evidence.yml",
    step,
    bindings: [
      ["release_commit", "RELEASE_COMMIT", operatorSha, "Advisory evidence requires a full release commit SHA."],
    ],
  })),
  {
    file: "platform-rollback-readiness.yml",
    step: "Validate rollback target evidence",
    bindings: [
      ["target_commit", "target_commit", operatorSha, "Target commit must be a lowercase 40-character"],
      ["release_tag", "release_tag", "release-20261007071150-aaaaaaaa-123", "Release tag must start with release-"],
      [
        "image_ref",
        "image_ref",
        "registry.digitalocean.com/example/chase-sets-platform:release-20261007071150-aaaaaaaa-123",
        "Image reference must start with registry.digitalocean.com/",
      ],
    ],
  },
  {
    file: "platform-staging-mixed-version-wake-drills.yml",
    step: "Confirm mixed-version evidence evaluation",
    bindings: [
      [
        "platform_deploy_run_id",
        "PLATFORM_DEPLOY_RUN_ID",
        "123",
        "Platform deploy run id must contain only decimal digits",
      ],
    ],
  },
  {
    file: "platform-staging-mixed-version-wake-drills.yml",
    step: "Download source evidence",
    bindings: [
      [
        "platform_deploy_run_id",
        "PLATFORM_DEPLOY_RUN_ID",
        "123",
        "Platform deploy run id must contain only decimal digits",
      ],
      ["wake_drill_run_id", "WAKE_DRILL_RUN_ID", "456", "Wake drill run id must contain only decimal digits"],
      [
        "secondary_wake_drill_run_id",
        "SECONDARY_WAKE_DRILL_RUN_ID",
        "789",
        "Secondary wake drill run id must be empty or contain only decimal digits",
      ],
    ],
  },
].map((block) => {
  const workflow = parse(readFileSync(resolve(".github/workflows", block.file), "utf8"));
  const step = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.name === block.step);
  if (!step?.run) throw new Error(`Missing operator block: ${block.file}::${block.step}`);
  return { ...block, workflow, source: step };
});

const operatorCases = operatorBlocks.flatMap((block) =>
  block.bindings.map(([input, name, valid, message]) => ({ block, input, name, valid, message })),
);
const operatorBash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

// The extracted steps run in an empty directory, so give them the script the repository checkout provides.
function copyIncidentScript(root) {
  mkdirSync(join(root, "scripts"));
  writeFileSync(
    join(root, "scripts/file-incident.sh"),
    readFileSync(resolve("scripts/file-incident.sh"), "utf8").replaceAll("\r\n", "\n"),
  );
}

function executeOperatorBlock(block, overrides = {}, run = block.source.run) {
  const root = mkdtempSync(join(tmpdir(), "operator-input-control-"));
  const env = {
    ...process.env,
    ...Object.fromEntries(block.bindings.map(([, name, value]) => [name, value])),
    REPOSITORY_URL: "https://example.invalid/synthetic.git",
    GITHUB_REPOSITORY: "synthetic/operator-input-control",
    GITHUB_OUTPUT: "output",
    GITHUB_STEP_SUMMARY: "summary",
    EVIDENCE_DIR: "evidence",
    TRIGGER_EVENT: "workflow_dispatch",
    TRIGGER_REF: "refs/heads/main",
    TRIGGER_SHA: operatorSha,
    PLATFORM_IMAGE: `registry.digitalocean.com/example/chase-sets-platform:${operatorSha}`,
    PLATFORM_IMAGE_DIGEST: `sha256:${"b".repeat(64)}`,
    CONTROL_SHA: operatorSha,
    CONTROL_FAILURE: "",
    CONTROL_NAME: "",
    SCENARIO_SEED_OUTCOME: "success",
    MARKETPLACE_E2E_OUTCOME: "success",
    ADVISORY_RESULT: "failure",
    SCENARIO_SEED_ERROR: "",
    WINDOW_CENSUS: "{}",
    POST_WINDOW_OUTCOME: "skipped",
    POST_WINDOW_ERROR: "none captured",
    POST_WINDOW_PUBLICATION_AT: "",
    OBSERVED_RELEASE_COMMIT: "",
    OBSERVED_PLATFORM_IMAGE: "",
    OBSERVED_PLATFORM_IMAGE_DIGEST: "",
    OBSERVED_SUPERSEDING_IDENTITY: "",
    ADMISSION_OUTCOME: "unknown",
    FRESHNESS_STATUS: "unknown",
    FRESHNESS_REASON: "post-window did not complete",
    RUN_URL: "https://example.invalid/synthetic-run",
    ARTIFACTS_URL: "https://example.invalid/synthetic-artifacts",
    ...overrides,
  };
  // Functions intercept every provider-facing command in these extracted
  // blocks. Trace goes to a file so the real block's redirections cannot hide it.
  const stubs = `
    trace() { printf '%s' "$1" >> trace; shift; printf ' <%s>' "$@" >> trace; printf '\\n' >> trace; }
    git() {
      trace git "$@"
      case "$1" in
        fetch) [[ "$CONTROL_FAILURE" != fetch ]] ;;
        cat-file) [[ "$CONTROL_FAILURE" != object ]] ;;
        merge-base) [[ "$CONTROL_FAILURE" != ancestry ]] ;;
        rev-list) printf '%s\\n' "$CONTROL_SHA" ;;
        rev-parse) [[ "$CONTROL_FAILURE" != tag ]] || return 1; printf '%s\\n' "$CONTROL_SHA" ;;
      esac
    }
    gh() {
      trace gh "$@"
      if [[ "$1" == api && "$2" == --method && "$3" == POST ]]; then
        printf '%s' "\${CONTROL_CREATED_TYPE-Bug}"
      fi
    }
    doctl() { trace doctl "$@"; }
    docker() { trace docker "$@"; [[ "$CONTROL_FAILURE" != image ]]; }
    jq() { trace jq "$@"; if [[ "$1" == -cn ]]; then printf '[]'; else printf '{}'; fi; }
    date() { printf '2026-10-07T00:00:00Z'; }
    export -f trace gh
    control_use() {
      [[ "$1" == *'=~'* || "$1" == '[ -z '* || "$1" == 'fail '* || "$1" == "$CONTROL_NAME="* ]] && return 0
      if [[ "$1" == *"\\$$CONTROL_NAME"* || "$1" == *"\\\${$CONTROL_NAME}"* ]]; then
        trace consume "\${!CONTROL_NAME}"
      fi
    }
    if [[ -n "$CONTROL_NAME" ]]; then trap 'control_use "$BASH_COMMAND"' DEBUG; fi
  `;
  try {
    copyIncidentScript(root);
    run = run
      .replaceAll("\${{ inputs.platform_image }}", env.PLATFORM_IMAGE)
      .replaceAll("\${{ inputs.platform_image_digest }}", env.PLATFORM_IMAGE_DIGEST);
    const result = spawnSync(operatorBash, ["-c", `${stubs}\n${run}`], { cwd: root, env, encoding: "utf8" });
    if (result.error) throw result.error;
    const read = (name) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "");
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      trace: read("trace"),
      injected: existsSync(join(root, "marker")),
      evidence: read("output"),
      summary: read("summary"),
    };
  } finally {
    if (!root.startsWith(join(tmpdir(), "operator-input-control-"))) throw new Error("Unexpected control cleanup root");
    rmSync(root, { recursive: true, force: true });
  }
}

function operatorGuard(run, name) {
  const start = run.indexOf(`[[ "$${name}" =~ `);
  if (start < 0) throw new Error(`Missing guard for ${name}`);
  const end = run.indexOf("\n}", start);
  if (end < 0) throw new Error(`Missing refusal block for ${name}`);
  return run.slice(start, end + 2);
}

function extractAdvisoryEvaluator() {
  const block = workflowStep(platformStagingAdvisoryEvidenceWorkflow, "Configure staging Kubernetes context");
  const match = String(block).match(/node --input-type=module - wait-admit <<'NODE'\n([\s\S]*?)\n\s*NODE/);
  if (!match) throw new Error("Missing advisory evaluator heredoc");
  return match[1]
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
}

// The staging advisory's kept-spec step from its repo-root cd onward: everything after the Terraform reads.
function keptSpecsStepRun() {
  const step = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"].steps.find(
    (candidate) => candidate.id === "marketplace_e2e",
  );
  return step.run.slice(step.run.indexOf("cd ../../.."));
}

// The invocation each Corten browser gate in platform-pr.yml makes, as the advisory must repeat it: the
// gate's system flag, its ordered spec list and its desktop project, reported as JSON. The advisory adds
// its progress reporter, so a list stopped by its budget still shows what ran, and an output directory of
// its own, because a Playwright run empties the directory the previous list wrote its evidence to.
function keptSpecGateInvocations() {
  const gates = [
    ["corten-marketplace", "marketplace-chromium", "Run the kept marketplace specs against the Corten marketplace"],
    ["corten-admin", "admin-web-chromium", "Run the kept admin specs against the Corten admin"],
    ["corten-public", "public-web-chromium", "Run the kept public specs against the Corten public app"],
  ];
  const steps = Object.values(parse(platformPrWorkflow).jobs).flatMap((job) => job.steps ?? []);
  return gates.map(([system, project, name]) => {
    const matches = steps.filter((step) => step.name === name);
    expect(matches, name).toHaveLength(1);
    const [gate] = matches;
    expect(gate.env?.CHASE_SETS_BROWSER_E2E_SYSTEM, name).toBe(system);
    expect(gate.run, name).toContain(`--project=${project}`);
    const specs = [...gate.run.matchAll(/^\s+(deployables\/\S+\.spec\.ts)(?:\s+\\)?$/gmu)].map(([, path]) => path);
    return [
      system,
      ...specs,
      `--project=${project}`,
      `--output=artifacts/playwright/test-results/${system}`,
      "--reporter=json,./scripts/lib/playwright-progress-reporter.ts",
    ];
  });
}

// Runs the step with a stub pnpm that records each Playwright invocation and, per system, passes,
// fails one test with page text in its error and page snapshot, or exits before writing a report.
function executeKeptSpecsStep(run, { modes = {}, marker = "SYNTHETIC_MARKER" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-kept-specs-"));
  try {
    const bin = join(root, "bin");
    const cwd = join(root, "infrastructure", "digitalocean", "platform");
    mkdirSync(bin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(
      join(root, "scripts", "validate-responsive-evidence-artifacts.mjs"),
      'console.log(process.argv.filter((arg) => arg.startsWith("--artifact-root=")).join("\\n"));\n',
    );
    const calls = join(root, "calls.jsonl");
    writeFileSync(
      join(bin, "stub-playwright.mjs"),
      String.raw`import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const system = process.env.CHASE_SETS_BROWSER_E2E_SYSTEM;
appendFileSync(process.env.STUB_CALLS, JSON.stringify([system, ...args.slice(3)]) + "\n");
const marker = process.env.STUB_MARKER;
// Playwright's own console reporter (added automatically under CI) prints failure details on both streams.
process.stdout.write("Received: " + marker + "\n  getByText('" + marker + "')\n");
process.stderr.write("Error: " + marker + "\n");
const mode = JSON.parse(process.env.STUB_MODES)[system] ?? "pass";
if (mode === "early") process.exit(42);
// A list that never finishes, as a hung browser run does: only its budget's timeout ends it. Its
// progress file shows one passed test, one that failed on every attempt and one still running.
if (mode === "hang") {
  const progress = (entry) => appendFileSync(process.env.PLAYWRIGHT_PROGRESS_FILE, JSON.stringify(entry) + "\n");
  const keys = "deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts";
  const sessions = "deployables/corten-pilot/e2e/admin/access-sessions.spec.ts";
  const at = (id, file, line, title) => ({ id, file, line, title });
  progress({ event: "begin", ...at("a1-lists", keys, 20, "API keys > lists keys"), retry: 0 });
  progress({ event: "end", ...at("a1-lists", keys, 20, "API keys > lists keys"), retry: 0, status: "passed", durationMs: 2400 });
  for (const retry of [0, 1, 2]) {
    progress({ event: "begin", ...at("a1-revokes", keys, 30, "API keys > revokes a key"), retry });
    progress({ event: "end", ...at("a1-revokes", keys, 30, "API keys > revokes a key"), retry, status: "timedOut", durationMs: 30000 });
  }
  progress({ event: "begin", ...at("a1-unlisted", marker + ".ts", 1, marker), retry: 0 });
  // A title is never printed, even for a listed spec: it could carry workflow commands or page text.
  progress({ event: "begin", ...at("a1-hostile", keys, 40, "\n::error::" + marker), retry: 0 });
  progress({ event: "end", ...at("a1-hostile", keys, 40, "\n::error::" + marker), retry: 0, status: "failed", durationMs: 1000 });
  // Two tests generated at one source line stay apart by id: one finished, one still running.
  progress({ event: "begin", ...at("a1-loop-a", keys, 50, "API keys > variant a"), retry: 0 });
  progress({ event: "end", ...at("a1-loop-a", keys, 50, "API keys > variant a"), retry: 0, status: "passed", durationMs: 500 });
  progress({ event: "begin", ...at("a1-loop-b", keys, 50, "API keys > variant b"), retry: 0 });
  // An entry without a usable id is ignored.
  progress({ event: "end", ...at("bad id\n" + marker, keys, 50, "x"), retry: 0, status: "failed", durationMs: 1 });
  appendFileSync(process.env.PLAYWRIGHT_PROGRESS_FILE, "{not json " + marker + "\n");
  progress({ event: "begin", ...at("a1-sessions", sessions, 12, "Sessions > signs out other devices"), retry: 0 });
}
if (mode === "hang") setInterval(() => {}, 1000);
if (mode === "hang") await new Promise(() => {});
const project = (args.find((arg) => arg.startsWith("--project=")) ?? "").slice("--project=".length);
const spec = "deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts";
mkdirSync("artifacts/playwright/test-results/api-keys", { recursive: true });
writeFileSync("artifacts/playwright/test-results/api-keys/error-context.md", "# Page snapshot\n- text: " + marker + "\n");
if (mode === "truncated") {
  writeFileSync(
    process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
    '{"stats":{"expected":0},"suites":[{"title":"' + spec + '","specs":[{"tests":[{"results":[{"errors":[{"message":"Received: ' + marker,
  );
  process.exit(1);
}
const failure = (message, file = join(process.cwd(), spec), line = 39) => {
  const error = {
    message,
    stack: "Error: " + marker,
    snippet: "  39 | await expect(page).toHaveText('" + marker + "')",
    location: { file, line, column: 5 },
  };
  const attempt = { status: "failed", errors: [error], error, stdout: [{ text: marker }] };
  return [attempt, attempt, attempt];
};
const failures = {
  fail: [failure("Error: expect(locator).toHaveText(expected) failed " + marker + "\n\nExpected: anything\nReceived: " + marker)],
  probes: [
    failure("Error: page.goto: net::ERR_" + marker),
    failure("Error: page." + marker + ": Timeout 10ms exceeded"),
    failure("Error: expect(locator)." + marker + "(expected)"),
    failure("Error: " + marker, join(process.cwd(), marker + ".ts"), 7),
  ],
}[mode] ?? [];
writeFileSync(
  process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
  JSON.stringify({
    stats: { expected: failures.length ? 0 : 1, unexpected: failures.length, flaky: 0, skipped: 0, duration: 4000 },
    errors: failures.length ? [{ message: marker, location: { file: join(process.cwd(), marker + ".ts"), line: 1 } }] : [],
    suites: [
      {
        title: spec,
        file: spec,
        suites: [
          {
            title: "API keys",
            file: spec,
            specs: (failures.length ? failures : [null]).map((results, index) => ({
              title: "shows a created key once " + index,
              file: spec,
              line: 20 + index,
              tests: [
                {
                  projectName: project,
                  status: results ? "unexpected" : "expected",
                  results: results ?? [{ status: "passed", errors: [] }],
                },
              ],
            })),
          },
        ],
      },
    ],
  }),
);
process.exit(failures.length ? 1 : 0);
`,
    );
    writeFileSync(join(bin, "pnpm"), '#!/usr/bin/env bash\nexec node "$(dirname "$0")/stub-playwright.mjs" "$@"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, "git"),
      '#!/usr/bin/env bash\ncase "$1 $2" in\n  "rev-parse --verify") printf "synthetic-tree\\n" ;;\n  "show -s") printf "synthetic-base\\n" ;;\n  *) exit 1 ;;\nesac\n',
      { mode: 0o755 },
    );
    const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
    const env = { ...process.env };
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = [bin, process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin" : "", env[pathKey]]
      .filter(Boolean)
      .join(process.platform === "win32" ? ";" : ":");
    const script = join(root, "advisory-kept-specs.sh");
    writeFileSync(
      script,
      "set -euo pipefail\nadmin_domain=a.example marketplace_domain=m.example landing_domain=l.example\n" + run,
    );
    const result = spawnSync(bash, [script], {
      cwd,
      encoding: "utf8",
      env: {
        ...env,
        RUNNER_TEMP: root.replaceAll("\\", "/"),
        RELEASE_COMMIT: "a".repeat(40),
        GITHUB_RUN_ID: "synthetic-run",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "chase-sets/chase-sets",
        STUB_CALLS: calls,
        STUB_MODES: JSON.stringify(modes),
        STUB_MARKER: marker,
      },
    });
    return {
      status: result.status,
      output: String(result.stdout) + String(result.stderr),
      calls: existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function extractAdvisoryPostWindowEvaluator() {
  const block = workflowStep(platformStagingAdvisoryEvidenceWorkflow, "Run post-window evaluator");
  const match = String(block).match(/node --input-type=module - post-window <<'NODE'\n([\s\S]*?)\n\s*NODE/u);
  if (!match) throw new Error("Missing post-window evaluator heredoc");
  return match[1]
    .split("\n")
    .map((line) => line.replace(/^ {10}/u, ""))
    .join("\n");
}

function extractWorkflowRun(stepName) {
  const block = workflowStep(platformStagingAdvisoryEvidenceWorkflow, stepName);
  const match = String(block).match(/run: \|\n([\s\S]*?)(?=\n\s+- name:|$)/u);
  if (!match) throw new Error(`Missing run block for ${stepName}`);
  return match[1]
    .split("\n")
    .map((line) => line.replace(/^ {10}/u, ""))
    .join("\n");
}

function resolveAdvisoryEnvValue(value, { inputs, steps, needs = {}, token }) {
  if (typeof value !== "string") return value;
  return value.replace(/\$\{\{\s*(.*?)\s*\}\}/gu, (_whole, expression) => {
    const normalized = expression.trim();
    const fallback = normalized.split("||").map((part) => part.trim());
    for (const candidate of fallback) {
      const match = candidate.match(/^github\.token$/u);
      if (match) return token;
      const input = candidate.match(/^inputs\.([\w-]+)$/u);
      if (input && inputs[input[1]] !== undefined && inputs[input[1]] !== "") return inputs[input[1]];
      const output = candidate.match(/^steps\.([\w-]+)\.outputs\.([\w-]+)$/u);
      if (
        output &&
        steps[output[1]]?.outputs?.[output[2]] !== undefined &&
        steps[output[1]]?.outputs?.[output[2]] !== ""
      ) {
        return steps[output[1]].outputs[output[2]];
      }
      const outcome = candidate.match(/^steps\.([\w-]+)\.outcome$/u);
      if (outcome && steps[outcome[1]]?.outcome !== undefined) return steps[outcome[1]].outcome;
      const needOutput = candidate.match(/^needs\.([\w-]+)\.outputs\.([\w-]+)$/u);
      if (
        needOutput &&
        needs[needOutput[1]]?.outputs?.[needOutput[2]] !== undefined &&
        needs[needOutput[1]].outputs[needOutput[2]] !== ""
      ) {
        return needs[needOutput[1]].outputs[needOutput[2]];
      }
      const needResult = candidate.match(/^needs\.([\w-]+)\.result$/u);
      if (needResult && needs[needResult[1]]?.result !== undefined) return needs[needResult[1]].result;
      if (/^'[^']*'$/u.test(candidate)) return candidate.slice(1, -1);
    }
    return "";
  });
}

const caReconcileStep = (name, conclusion = "success") => ({ name, status: "completed", conclusion });
// The day-after staging CA job's state-reading, write and confirmation steps, as GitHub's job census reports them.
function caReconcileJob({ podTemplates = "skipped", confirmed = "success", conclusion = "success", steps } = {}) {
  return {
    name: "Reconcile Managed Postgres CA (staging)",
    status: "completed",
    conclusion,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    completed_at: new Date(Date.now() - 1_000).toISOString(),
    steps: steps ?? [
      caReconcileStep("Read staging CA state before reconciliation"),
      caReconcileStep("Reconcile day-after managed Postgres CA trust"),
      caReconcileStep("Reconcile day-after staging KEDA managed Postgres CA"),
      caReconcileStep("Evaluate managed Postgres CA pod-template reconciliation"),
      caReconcileStep("Reconcile managed Postgres CA pod templates", podTemplates),
      caReconcileStep("Read staging CA state after reconciliation"),
      caReconcileStep("Confirm the staging CA reconciliation changed nothing", confirmed),
    ],
  };
}

async function executeAdvisoryPostWindow({
  caJob,
  attemptJobs,
  token = true,
  overlap = false,
  superseded = false,
  capped = false,
  deployRuns = 0,
  wholeWindowTotal,
  cancelled = false,
  preempted = false,
  seedFailure = false,
  driftOnly = false,
  unreadable = false,
  unsafeTimestamp = false,
  executedReversedTimestamp = false,
  skippedTimestampFixture = false,
  skippedOverlapFixture = false,
  cancelledReversedTimestamp = false,
  skippedNoncompletedTimestamp = false,
  admissionAt,
  rerun = false,
  active = false,
  activeCompleted = false,
  paginated = false,
  duplicateIds = false,
  shortNonfinalPage = false,
  completedOverlap = false,
  mutator = false,
  shortJobReads = 0,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-post-window-"));
  const script = join(root, "advisory-post-window.mjs");
  const output = join(root, "output");
  const helm = join(root, "helm.mjs");
  const image = {
    global: {
      image: {
        registry: "registry.digitalocean.com",
        registryName: "chase-sets",
        repository: "chase-sets-platform",
        tag: superseded ? "c".repeat(40) : "a".repeat(40),
        digest: `sha256:${(superseded ? "d" : "b").repeat(64)}`,
      },
    },
  };
  if (unreadable) image.global.image = { registry: "registry.digitalocean.com", tag: "not-a-release" };
  const evaluator = extractAdvisoryPostWindowEvaluator().replace(
    'execFileAsync("helm", [',
    "execFileAsync(process.execPath, [process.env.HELM_STUB, ",
  );
  writeFileSync(script, evaluator);
  writeFileSync(helm, `process.stdout.write(${JSON.stringify(JSON.stringify(image))});\n`);
  const members = [
    "platform-preview-wildcard-tls.yml",
    "platform-production.yml",
    "platform-staging-admin-qa-actor-fixtures.yml",
    "platform-staging-bootstrap-hook-drill.yml",
    "platform-staging-cluster-addons.yml",
    "platform-staging-evidence-window.yml",
    "platform-staging-helm-recovery.yml",
    "platform-staging-representative-commerce-state.yml",
    "platform-staging-reset.yml",
    "platform-staging-rollback-drill.yml",
  ];
  // Deploy runs spread evenly over the census window, created on whole seconds as GitHub records them. Only the
  // oldest one touches the evidence window, so a census that stops early cannot find it.
  const newestDeployRun = Math.floor(Date.now() / 1000) - 3 * 60 * 60;
  const deployRunSpacing = Math.floor((29 * 24 * 60 * 60) / Math.max(deployRuns, 1));
  const listedDeployRuns = Array.from({ length: deployRuns }, (_, index) => {
    const oldest = index === deployRuns - 1;
    const createdAt = new Date((newestDeployRun - index * deployRunSpacing) * 1000).toISOString();
    return {
      id: oldest ? 5200 : 10_000 + index,
      path: ".github/workflows/platform-production.yml",
      run_attempt: 1,
      status: "completed",
      created_at: createdAt,
      updated_at: oldest ? new Date().toISOString() : createdAt,
      run_started_at: oldest ? new Date(Date.now() - 60_000).toISOString() : createdAt,
    };
  });
  let deployCensusRequests = 0;
  let jobReads = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = `${url.pathname}${url.search}`.replace("/repos/synthetic/chase-sets/", "");
    const send = (body, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== "Bearer synthetic-token") return send({ message: "Bad credentials" }, 401);
    const workflow = route.match(/^actions\/workflows\/([^/]+)\/runs\?/u);
    if (workflow && url.searchParams.has("status")) {
      const file = activeCompleted ? "platform-production.yml" : "platform-staging-reset.yml";
      if (workflow[1] !== file || url.searchParams.get("status") !== "in_progress" || !(active || activeCompleted))
        return send({ total_count: 0, workflow_runs: [] });
      return send({
        total_count: 1,
        workflow_runs: [
          {
            id: 3001,
            name: activeCompleted ? "Platform Deploy" : "Platform Staging Reset",
            path: `.github/workflows/${file}`,
            workflow_id: 2,
            run_attempt: 1,
            status: "in_progress",
            event: "workflow_dispatch",
            head_sha: "a".repeat(40),
            head_branch: "main",
            created_at: new Date(Date.now() - 120_000).toISOString(),
            run_started_at: new Date(Date.now() - 120_000).toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      });
    }
    if (workflow) {
      const [requestedAt, requestedTo = Number.POSITIVE_INFINITY] = (url.searchParams.get("created") ?? "")
        .replace(/^>=/u, "")
        .split("..")
        .map((instant) => Date.parse(instant));
      if (rerun && Number.isFinite(requestedAt) && requestedAt > Date.now() - 3 * 24 * 60 * 60 * 1000) {
        return send({ total_count: 0, workflow_runs: [] });
      }
      if (deployRuns > 0) {
        if (workflow[1] !== "platform-production.yml") return send({ total_count: 0, workflow_runs: [] });
        deployCensusRequests += 1;
        const matching = listedDeployRuns.filter(({ created_at: createdAt }) => {
          const created = Date.parse(createdAt);
          return created >= requestedAt && created <= requestedTo;
        });
        // GitHub serves 1,000 results of a filtered run listing, then an empty page that reports a total of 0. Its
        // totals stop at 2,500.
        const offset = (Number(url.searchParams.get("page") ?? "1") - 1) * 100;
        if (offset >= 1_000) return send({ total_count: 0, workflow_runs: [] });
        const total =
          matching.length === deployRuns && wholeWindowTotal !== undefined
            ? wholeWindowTotal
            : Math.min(matching.length, 2_500);
        return send({ total_count: total, workflow_runs: matching.slice(offset, offset + 100) });
      }
      if (paginated || duplicateIds || shortNonfinalPage) {
        if (workflow[1] !== "platform-production.yml") return send({ total_count: 0, workflow_runs: [] });
        const page = Number(new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("page") ?? "1");
        const total = 201;
        const pageLength = page === 3 ? 1 : page <= 2 ? (shortNonfinalPage && page === 1 ? 1 : 100) : 0;
        const runs = Array.from({ length: pageLength }, (_, index) => ({
          id: 5000 + (page - 1) * 100 + index,
          path: `.github/workflows/${workflow[1]}`,
          run_attempt: 1,
          status: "completed",
          created_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
          updated_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
          run_started_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        }));
        if (duplicateIds && page === 2 && runs[0]) runs[0].id = 5000;
        if (page === 3) {
          runs[0].id = 5200;
          runs[0].updated_at = new Date().toISOString();
          runs[0].run_started_at = new Date(Date.now() - 180_000).toISOString();
        }
        return send({ total_count: total, workflow_runs: runs });
      }
      if (capped) {
        return send({
          total_count: 2001,
          workflow_runs: Array.from({ length: 100 }, (_, index) => ({
            id: 3000 + index,
            path: `.github/workflows/${workflow[1]}`,
            run_attempt: 1,
            created_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
            updated_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
            run_started_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
          })),
        });
      }
      if (driftOnly && workflow[1] !== "platform-production.yml") return send({ total_count: 0, workflow_runs: [] });
      if (completedOverlap && workflow[1] !== "platform-production.yml")
        return send({ total_count: 0, workflow_runs: [] });
      if ((skippedTimestampFixture || skippedOverlapFixture) && workflow[1] !== "platform-production.yml")
        return send({ total_count: 0, workflow_runs: [] });
      if ((caJob || attemptJobs) && workflow[1] !== "platform-production.yml")
        return send({ total_count: 0, workflow_runs: [] });
      if (
        !caJob &&
        !attemptJobs &&
        !overlap &&
        !cancelled &&
        !unsafeTimestamp &&
        !executedReversedTimestamp &&
        !rerun &&
        !driftOnly &&
        !mutator &&
        !completedOverlap &&
        !skippedTimestampFixture &&
        !skippedOverlapFixture &&
        !cancelledReversedTimestamp &&
        !skippedNoncompletedTimestamp
      )
        return send({ total_count: 0, workflow_runs: [] });
      const workflowRun = rerun
        ? {
            id: 2002,
            path: `.github/workflows/${workflow[1]}`,
            run_attempt: 2,
            status: "completed",
            created_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
            updated_at: new Date().toISOString(),
            run_started_at: new Date(Date.now() - 180_000).toISOString(),
          }
        : skippedTimestampFixture
          ? skippedTimestampRunFixture
          : skippedOverlapFixture
            ? skippedOverlapRunFixture
            : {
                id: 2001,
                path: `.github/workflows/${workflow[1]}`,
                run_attempt: attemptJobs ? attemptJobs.length : 1,
                status: "completed",
                created_at: new Date(Date.now() - 60_000).toISOString(),
                updated_at: new Date().toISOString(),
                run_started_at: new Date(Date.now() - 60_000).toISOString(),
              };
      return send({
        total_count: 1,
        workflow_runs: [workflowRun],
      });
    }
    const jobs = route.match(
      /^actions\/runs\/(2001|2002|3001|3\d{3}|5200|40605810706|49050475652)\/attempts\/(1|2)\/jobs\?/u,
    );
    if (jobs) {
      if (activeCompleted && jobs[1] === "3001") {
        return send({
          total_count: 2,
          jobs: [
            {
              name: "Deploy Staging",
              status: "completed",
              conclusion: "success",
              started_at: new Date(Date.now() - 180_000).toISOString(),
              completed_at: new Date(Date.now() - 150_000).toISOString(),
            },
            {
              name: "Deploy Production",
              status: "in_progress",
              conclusion: null,
              started_at: new Date(Date.now() - 60_000).toISOString(),
              completed_at: null,
            },
          ],
        });
      }
      if (skippedTimestampFixture && jobs[1] === "40605810706") {
        return send(skippedTimestampJobsFixture);
      }
      if (skippedOverlapFixture && jobs[1] === "49050475652") {
        return send(skippedOverlapJobsFixture);
      }
      jobReads += 1;
      if (caJob) return send({ total_count: 1, jobs: jobReads > shortJobReads ? [caJob] : [] });
      if (attemptJobs) {
        const attemptJobList = attemptJobs[Number(jobs[2]) - 1] ?? [];
        return send({ total_count: attemptJobList.length, jobs: attemptJobList });
      }
      return send({
        total_count: 1,
        jobs: [
          {
            name: driftOnly ? "Deploy Preview" : mutator ? "Reset staging" : "Deploy Staging",
            status: skippedNoncompletedTimestamp || active ? "in_progress" : "completed",
            conclusion: active
              ? null
              : cancelled || cancelledReversedTimestamp
                ? "cancelled"
                : skippedNoncompletedTimestamp
                  ? "skipped"
                  : "success",
            started_at: unsafeTimestamp
              ? "not-a-time"
              : new Date(
                  Date.now() -
                    (executedReversedTimestamp || cancelledReversedTimestamp || skippedNoncompletedTimestamp
                      ? 1_000
                      : 60_000),
                ).toISOString(),
            completed_at: active
              ? null
              : new Date(
                  Date.now() -
                    (executedReversedTimestamp || cancelledReversedTimestamp || skippedNoncompletedTimestamp
                      ? 2_000
                      : 1_000),
                ).toISOString(),
          },
        ],
      });
    }
    return send({ total_count: 0, workflow_runs: [] });
  });
  await new Promise((resolveServer) => server.listen(0, "127.0.0.1", resolveServer));
  try {
    const declaredWorkflow = parse(platformStagingAdvisoryEvidenceWorkflow);
    const postWindowStep = declaredWorkflow.jobs["staging-advisory-evidence"].steps.find(
      (step) => step.id === "post_window",
    );
    const declaredJobEnv = declaredWorkflow.jobs["staging-advisory-evidence"].env ?? {};
    const declaredStepEnv = postWindowStep.env ?? {};
    const inputs = {
      release_commit: "a".repeat(40),
      platform_image: `registry.digitalocean.com/chase-sets/chase-sets-platform:${"a".repeat(40)}`,
      platform_image_digest: `sha256:${"b".repeat(64)}`,
    };
    const steps = {
      advisory_preflight: {
        outcome: "success",
        outputs: { admission_at: admissionAt ?? new Date(Date.now() - 120_000).toISOString() },
      },
      scenario_seed: { outcome: seedFailure ? "failure" : "success" },
      await_scenario_seed: { outcome: "success", outputs: { cleanup_outcome: preempted ? "stale" : "" } },
    };
    const resolvedEnv = Object.fromEntries(
      Object.entries({ ...declaredJobEnv, ...declaredStepEnv }).map(([name, value]) => [
        name,
        resolveAdvisoryEnvValue(value, { inputs, steps, token: token ? "synthetic-token" : "" }),
      ]),
    );
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !new Set([...Object.keys(declaredJobEnv), ...Object.keys(declaredStepEnv)]).has(name),
        ),
      ),
      PATH: `${root}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
      ...(process.platform === "win32"
        ? {
            Path: `${root};${process.env.Path ?? process.env.PATH ?? ""}`,
            PATHEXT: process.env.PATHEXT,
            SystemRoot: process.env.SystemRoot,
          }
        : {}),
      ...resolvedEnv,
      GITHUB_WORKSPACE: resolve("."),
      GITHUB_REPOSITORY: "synthetic/chase-sets",
      GITHUB_RUN_ID: "999",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_WORKFLOW: "Platform Staging Advisory Evidence",
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_OUTPUT: output,
      HELM_STUB: helm,
      ADVISORY_JOB_REREAD_MS: "1",
    };
    const result = await new Promise((resolveChild, rejectChild) => {
      const child = spawn(process.execPath, [script, "post-window"], { cwd: resolve("."), env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", rejectChild);
      child.on("close", (status) => resolveChild({ status, stdout, stderr }));
    });
    const evidence = existsSync(output) ? readFileSync(output, "utf8") : "";
    const outputs = Object.fromEntries(
      evidence
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    return { ...result, evidence, outputs, deployCensusRequests, jobReads };
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function executeAdvisorySummary({
  postWindow = "success",
  freshness = "fresh",
  census = '{"admissionAt":"2026-10-27T00:00:00.000Z","publicationAt":"2026-10-27T01:00:00.000Z","overlaps":[]}',
  postWindowOutputs,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-summary-"));
  const output = join(root, "output");
  const summary = join(root, "summary");
  const artifact = join(root, "artifacts", "staging-advisory-evidence");
  mkdirSync(artifact, { recursive: true });
  const run = extractWorkflowRun("Summarize staging advisory evidence")
    .replaceAll(
      "${{ inputs.platform_image }}",
      `registry.digitalocean.com/chase-sets/chase-sets-platform:${"a".repeat(40)}`,
    )
    .replaceAll("${{ inputs.platform_image_digest }}", `sha256:${"b".repeat(64)}`);
  const workflow = parse(platformStagingAdvisoryEvidenceWorkflow);
  const job = workflow.jobs["staging-advisory-evidence"];
  const summarizeStep = job.steps.find((step) => step.id === "summarize");
  const defaultPostWindowOutputs = {
    observed_release_commit: postWindow === "success" ? "a".repeat(40) : "",
    observed_platform_image:
      postWindow === "success" ? `registry.digitalocean.com/chase-sets/chase-sets-platform:${"a".repeat(40)}` : "",
    observed_platform_image_digest: postWindow === "success" ? `sha256:${"b".repeat(64)}` : "",
    observed_superseding_identity: postWindow === "success" ? "false" : "",
    publication_at: postWindow === "success" ? "2026-10-27T01:00:00.000Z" : "",
    window_census: census,
    freshness_status: freshness,
    freshness_reason:
      freshness === "fresh"
        ? "complete staging evidence window contained no staging mutation"
        : "synthetic non-fresh case",
    error: postWindow === "success" ? "" : "synthetic post-window error",
  };
  const steps = {
    advisory_preflight: {
      outcome: "success",
      outputs: {
        observed_release_commit: "c".repeat(40),
        observed_platform_image: "admission-image",
        observed_platform_image_digest: `sha256:${"d".repeat(64)}`,
      },
    },
    scenario_seed: { outcome: "success" },
    marketplace_e2e: { outcome: "success" },
    post_window: { outcome: postWindow, outputs: postWindowOutputs ?? defaultPostWindowOutputs },
  };
  const inputs = {
    release_commit: "a".repeat(40),
    platform_image: `registry.digitalocean.com/chase-sets/chase-sets-platform:${"a".repeat(40)}`,
    platform_image_digest: `sha256:${"b".repeat(64)}`,
  };
  const declaredEnv = { ...(job.env ?? {}), ...(summarizeStep.env ?? {}) };
  const resolvedEnv = Object.fromEntries(
    Object.entries(declaredEnv).map(([name, value]) => [
      name,
      resolveAdvisoryEnvValue(value, { inputs, steps, token: "synthetic-token" }),
    ]),
  );
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !Object.hasOwn(declaredEnv, name))),
    ...resolvedEnv,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
  };
  try {
    const result = spawnSync(operatorBash, ["-c", run], { cwd: root, env, encoding: "utf8" });
    const artifactPath = join(artifact, "summary.json");
    const artifactText = existsSync(artifactPath) ? readFileSync(artifactPath, "utf8") : "";
    let parsedArtifact = null;
    if (artifactText) {
      try {
        parsedArtifact = JSON.parse(artifactText);
      } catch {
        parsedArtifact = { parseError: true, raw: artifactText };
      }
    }
    return {
      ...result,
      output: `${result.stdout}${result.stderr}`,
      artifact: parsedArtifact,
      evidence: existsSync(output) ? readFileSync(output, "utf8") : "",
      summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function executeAdvisoryNotify({
  result = "failure",
  postWindowOutputs,
  advisoryPreflightOutputs,
  postWindowError = "synthetic post-window error",
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-notify-"));
  const trace = join(root, "trace");
  const run = extractWorkflowRun("Create, update, or resolve advisory evidence incident");
  const stubs = `
    gh() {
      printf '%s\n' "$*" >> "$TRACE_FILE"
      case "$1 $2" in
        "issue list") printf '123\n' ;;
      esac
    }
    export -f gh
  `;
  const workflow = parse(platformStagingAdvisoryEvidenceWorkflow);
  const notifyStep = workflow.jobs["notify-staging-advisory-evidence"].steps.find(
    (step) => step.name === "Create, update, or resolve advisory evidence incident",
  );
  const steps = {
    advisory_preflight: {
      outcome: "success",
      outputs: {
        error: "synthetic advisory preflight error",
        observed_release_commit: "c".repeat(40),
        observed_platform_image: "admission-image",
        observed_platform_image_digest: `sha256:${"d".repeat(64)}`,
        ...advisoryPreflightOutputs,
      },
    },
    post_window: {
      outcome: result === "success" ? "success" : "failure",
      outputs: postWindowOutputs ?? {
        error: postWindowError,
        freshness_status: result === "success" ? "fresh" : "unknown",
        freshness_reason: result === "success" ? "complete" : "synthetic failure",
        observed_release_commit: "",
        observed_platform_image: "",
        observed_platform_image_digest: "",
        publication_at: "2026-10-27T01:00:00.000Z",
      },
    },
    summarize: { outcome: "success", outputs: { scenario_seed_error: "none captured" } },
  };
  const job = workflow.jobs["staging-advisory-evidence"];
  const inputs = { release_commit: "a".repeat(40) };
  const outputs = Object.fromEntries(
    Object.entries(job.outputs ?? {}).map(([name, value]) => [
      name,
      resolveAdvisoryEnvValue(value, { inputs, steps, token: "synthetic-token" }),
    ]),
  );
  const needs = {
    "staging-advisory-evidence": {
      result,
      outputs,
    },
  };
  const declaredEnv = notifyStep.env ?? {};
  const resolvedEnv = Object.fromEntries(
    Object.entries(declaredEnv).map(([name, value]) => [
      name,
      resolveAdvisoryEnvValue(value, { inputs, steps: {}, needs, token: "synthetic-token" }),
    ]),
  );
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !Object.hasOwn(declaredEnv, name))),
    ...resolvedEnv,
    TRACE_FILE: trace,
    GITHUB_REPOSITORY: "synthetic/chase-sets",
    RUN_URL: "https://example.invalid/run",
    ARTIFACTS_URL: "https://example.invalid/artifacts",
  };
  try {
    const command = `${stubs}\n${run}`;
    copyIncidentScript(root);
    const resultProcess = spawnSync(operatorBash, ["-c", command], { cwd: root, env, encoding: "utf8" });
    return {
      ...resultProcess,
      output: `${resultProcess.stdout}${resultProcess.stderr}`,
      trace: existsSync(trace) ? readFileSync(trace, "utf8") : "",
      jobOutputs: outputs,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function executeAdvisoryWait({
  token = true,
  dispatcherDoneAfter = 0,
  memberActive = false,
  anchorMinutesAgo = 36.8,
  anchor = true,
  invalidAnchor = false,
  helmHook = false,
  identityMismatch = false,
  oversizedCensus = false,
  shortJobReads = 0,
  uncountableJobs = false,
  source = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-wait-"));
  const script = join(root, "advisory-window.mjs");
  const output = join(root, "output");
  let workflowSource = source ?? extractAdvisoryEvaluator();
  workflowSource = workflowSource
    .replace(
      '(await execFileAsync("helm", ["get", "values", "chase-sets-platform", "--namespace", "chase-sets-platform", "--output", "json"])).stdout',
      "process.env.HELM_STUB_JSON",
    )
    .replace("import { execFile }", "import { execFile, spawn }")
    .replace(
      "readHelmOperationCensus({ release:",
      "readHelmOperationCensus({ kubectlPath: process.execPath, spawn: (command, args, options) => spawn(command, [process.env.KUBECTL_STUB, ...args], options), release:",
    );
  writeFileSync(script, workflowSource);
  const kubectl = join(root, "kubectl.mjs");
  const image = JSON.stringify({
    global: {
      image: {
        registry: "registry.digitalocean.com",
        registryName: "chase-sets",
        repository: "chase-sets-platform",
        tag: "a".repeat(40),
        digest: `sha256:${"b".repeat(64)}`,
      },
    },
  });
  const hookItems = helmHook
    ? [
        {
          kind: "Job",
          metadata: { name: "hook", annotations: { "helm.sh/hook": "pre-upgrade" } },
          status: { active: 1 },
        },
      ]
    : [];
  writeFileSync(kubectl, `process.stdout.write(${JSON.stringify(JSON.stringify({ items: hookItems }))});`);
  let jobReads = 0;
  let memberCensusPasses = 0;
  const activeRun = (
    id,
    path,
    name,
    status = "in_progress",
    createdAt = new Date(Date.now() - 60_000).toISOString(),
  ) => ({
    id,
    name,
    path: `.github/workflows/${path}`,
    status,
    run_attempt: 1,
    created_at: createdAt,
    updated_at: new Date().toISOString(),
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const route = `${url.pathname}${url.search}`.replace("/repos/synthetic/chase-sets/", "");
    const send = (body, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== "Bearer synthetic-token") return send({ message: "Bad credentials" }, 401);
    const runs = route.match(/^actions\/workflows\/([^/]+)\/runs\?status=([^&]+)/u);
    if (runs) {
      if (runs[1] === "platform-preview-wildcard-tls.yml" && runs[2] === "requested") memberCensusPasses += 1;
      if (runs[1] !== "platform-production.yml" || runs[2] !== "in_progress")
        return send({ total_count: 0, workflow_runs: [] });
      return send({
        total_count: 1,
        workflow_runs: [activeRun(1001, "platform-production.yml", "Platform Deploy")],
      });
    }
    const jobs = route.match(/^actions\/runs\/(\d+)\/attempts\/\d+\/jobs/u);
    if (jobs) {
      if (jobs[1] === "1001") {
        jobReads += 1;
        const done = jobReads > dispatcherDoneAfter;
        if (uncountableJobs) return send({ total_count: 101, jobs: [] });
        // The listing GitHub gave while a running deploy was adding its next job: a job counted but not listed.
        if (jobReads <= shortJobReads) return send({ total_count: 2, jobs: [] });
        return send({
          total_count: 2,
          jobs: [
            {
              name: "Deploy Staging",
              status: done ? "completed" : "in_progress",
              conclusion: done ? "success" : null,
              started_at: new Date(Date.now() - 20_000).toISOString(),
              completed_at: done ? new Date(Date.now() - 1_000).toISOString() : null,
            },
            {
              name: "Deploy Production",
              status: "in_progress",
              conclusion: null,
              started_at: new Date(Date.now() - 10_000).toISOString(),
              completed_at: null,
            },
          ],
        });
      }
      if (memberActive && jobs[1] === "2001") {
        return send({
          total_count: 1,
          jobs: [
            {
              name: "evidence",
              status: "in_progress",
              conclusion: null,
              started_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        });
      }
      return send({ total_count: 0, jobs: [] });
    }
    if (route.startsWith("actions/workflows/") && route.includes("/runs?")) {
      const created = new URL(`http://127.0.0.1${route}`).searchParams.get("created") ?? "";
      if (!created) return send({ total_count: 101, workflow_runs: [] });
      if (oversizedCensus) {
        return send({
          total_count: 101,
          workflow_runs: Array.from({ length: 101 }, (_, index) =>
            activeRun(3000 + index, "platform-staging-evidence-window.yml", "Synthetic member", "completed"),
          ),
        });
      }
      if (!memberActive) return send({ total_count: 0, workflow_runs: [] });
      const createdAt = Date.now() - 60 * 60_000;
      const requestedAt = Date.parse(created.replace(/^>=/u, ""));
      if (Number.isFinite(requestedAt) && requestedAt > createdAt) return send({ total_count: 0, workflow_runs: [] });
      return send({
        total_count: 1,
        workflow_runs: [
          activeRun(
            2001,
            "platform-staging-evidence-window.yml",
            "Staging Evidence Window",
            "in_progress",
            new Date(createdAt).toISOString(),
          ),
        ],
      });
    }
    return send({ total_count: 0, workflow_runs: [] });
  });
  await new Promise((resolveServer) => server.listen(0, "127.0.0.1", resolveServer));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const job = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"];
  const preflightIndex = job.steps.findIndex((step) => step.id === "advisory_preflight");
  const inputs = {
    release_commit: "a".repeat(40),
    platform_image: "registry.digitalocean.com/chase-sets/chase-sets-platform:" + "a".repeat(40),
    platform_image_digest: "sha256:" + "b".repeat(64),
  };
  const declared = Object.fromEntries(
    Object.entries({ ...job.env, ...job.steps[preflightIndex].env }).map(([key, value]) => [
      key,
      String(value).replace(/\$\{\{\s*([^}]+?)\s*\}\}/gu, (_, expression) => {
        if (expression === "github.token") return "synthetic-token";
        if (expression.startsWith("inputs.")) return inputs[expression.slice(7)];
        if (expression.startsWith("secrets.")) return "synthetic-secret";
        throw new Error(`Unsupported advisory env expression: ${expression}`);
      }),
    ]),
  );
  const env = {
    PATH: `${root}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
    ...(process.platform === "win32" ? { Path: `${root};${process.env.Path ?? process.env.PATH ?? ""}` } : {}),
    ...(process.platform === "win32" ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    GITHUB_WORKSPACE: resolve("."),
    GITHUB_REPOSITORY: "synthetic/chase-sets",
    GITHUB_RUN_ID: "999",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_WORKFLOW: "Platform Staging Advisory Evidence",
    GITHUB_OUTPUT: output,
    ...declared,
    GITHUB_API_URL: apiUrl,
    ADVISORY_WAIT_POLL_MS: "1",
    ADVISORY_JOB_REREAD_MS: "1",
    HELM_STUB_JSON: image,
    KUBECTL_STUB: kubectl,
    ...(identityMismatch ? { PLATFORM_IMAGE_DIGEST: "sha256:" + "c".repeat(64) } : {}),
  };
  const envFile = join(root, "github-env");
  writeFileSync(envFile, "");
  const syntheticStartedAt = new Date(Date.now() - anchorMinutesAgo * 60_000).toISOString();
  for (const step of job.steps.slice(0, preflightIndex)) {
    const writers = (step.run ?? "").split("\n").filter((line) => line.includes('>> "$GITHUB_ENV"'));
    for (const line of writers) {
      const result = spawnSync(operatorBash, ["-c", `date() { printf '%s' "$SYNTHETIC_STARTED_AT"; }\n${line}`], {
        env: { ...env, GITHUB_ENV: envFile, SYNTHETIC_STARTED_AT: syntheticStartedAt },
        encoding: "utf8",
      });
      if (result.status !== 0) throw new Error(`Advisory GITHUB_ENV writer failed: ${result.stderr}`);
    }
  }
  for (const line of readFileSync(envFile, "utf8").trim().split("\n").filter(Boolean)) {
    const separator = line.indexOf("=");
    env[line.slice(0, separator)] = line.slice(separator + 1);
  }
  if (!token) delete env.GITHUB_TOKEN;
  if (!anchor) delete env.ADVISORY_JOB_STARTED_AT;
  if (invalidAnchor) env.ADVISORY_JOB_STARTED_AT = "invalid";
  try {
    const result = await new Promise((resolveChild, rejectChild) => {
      const child = spawn(process.execPath, [script, "wait-admit"], { cwd: resolve("."), env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", rejectChild);
      child.on("close", (status) => resolveChild({ status, stdout, stderr }));
    });
    const evidence = existsSync(output) ? readFileSync(output, "utf8") : "";
    const outputs = Object.fromEntries(
      evidence
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    return { ...result, evidence, outputs, jobReads, memberCensusPasses };
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function executeAdvisoryAwait({
  mode = "complete",
  cancelled = false,
  releaseExit = 0,
  deadlineSeconds = null,
  source = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-await-"));
  const output = join(root, "output");
  const trace = join(root, "trace");
  const kubectl = join(root, "kubectl");
  const node = join(root, "node");
  const step = workflowStep(platformStagingAdvisoryEvidenceWorkflow, "Await staging scenario-seed Job termination");
  const run = (source ?? step).match(/\n\s+run: \|\n([\s\S]*)$/u)?.[1];
  if (!run) throw new Error("Missing Await staging scenario-seed run block");
  const script = run
    .split("\n")
    .map((line) => line.replace(/^\s{10}/u, ""))
    .join("\n");
  const executableScript =
    deadlineSeconds === null
      ? script
      : script.replace(
          /deadline=\$\(\( \$\(date \+%s\) \+ \d+ \)\)/u,
          `deadline=$(( $(date +%s) + ${deadlineSeconds} ))`,
        );
  writeFileSync(
    kubectl,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$TRACE"\nif [ "$1" = get ] && [ "$2" = job ]; then\n  case "$MODE" in deleted|owned-deleted) exit 0;; active) printf '%s\\n' '{"status":{}}';; *) printf '%s\\n' '{"status":{"succeeded":1}}';; esac\n  exit 0\nfi\nif [ "$1" = get ] && [ "$2" = pods ]; then\n  if [ "$MODE" = active ]; then printf '%s\\n' 'pod/scenario-seed'; fi\n  exit 0\nfi\nif [ "$1" = get ] && [ "$2" = scaledobject ]; then\n  case "$MODE" in owned|owned-deleted|active) printf '%s\\n' 'scenario-seed:chase-sets-platform-scenario-seed-123-1';; helm-hook) printf '%s\\n' 'helm-hook:pod-x';; esac\n  exit 0\nfi\nif [ "$1" = delete ]; then exit 0; fi\nexit 1\n`,
  );
  writeFileSync(node, `#!/bin/sh\nprintf 'node %s\\n' "$*" >> "$TRACE"\nexit "$RELEASE_EXIT"\n`);
  chmodSync(kubectl, 0o755);
  chmodSync(node, 0o755);
  try {
    const result = spawnSync(operatorBash, ["-c", executableScript], {
      cwd: resolve("."),
      env: {
        PATH: `${root}:${process.env.PATH ?? ""}`,
        TRACE: trace,
        MODE: mode,
        GITHUB_OUTPUT: output,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        CHASE_SETS_HELM_RELEASE: "chase-sets-platform",
        CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform",
        ADVISORY_CANCELLED: cancelled ? "true" : "false",
        RELEASE_EXIT: String(releaseExit),
      },
      encoding: "utf8",
    });
    return {
      ...result,
      trace: existsSync(trace) ? readFileSync(trace, "utf8") : "",
      evidence: existsSync(output) ? readFileSync(output, "utf8") : "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function advisoryCondition(expression, steps) {
  return String(expression)
    .split(/\s*&&\s*/u)
    .every((clause) => {
      if (clause === "always()") return true;
      const match = clause.match(/^steps\.([\w-]+)\.(outcome|outputs\.[\w-]+)\s*(==|!=)\s*'([^']*)'$/u);
      if (!match) throw new Error(`Unsupported advisory condition: ${clause}`);
      const [, id, field, operator, expected] = match;
      const actual = field === "outcome" ? steps[id]?.outcome : steps[id]?.outputs?.[field.slice(8)];
      return operator === "==" ? actual === expected : actual !== expected;
    });
}

function executeAdvisoryMarker(protocol = "legacy", exit = 0) {
  const root = mkdtempSync(join(tmpdir(), "advisory-marker-"));
  const output = join(root, "output");
  const job = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"];
  const run = job.steps.find((step) => step.id === "advisory_preflight").run;
  const marker = run.slice(run.indexOf('protocol="'), run.indexOf("export ADVISORY_WAIT_POLL_MS"));
  try {
    const result = spawnSync(
      operatorBash,
      ["-c", `set -euo pipefail\nnode() { printf '%s' "$PROTOCOL"; return "$NODE_EXIT"; }\n${marker}`],
      {
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, PROTOCOL: protocol, NODE_EXIT: String(exit) },
        encoding: "utf8",
      },
    );
    return { ...result, evidence: existsSync(output) ? readFileSync(output, "utf8") : "" };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("operator inputs before shell parsing (#8993)", () => {
  it("reproduces the frozen Compose line-oriented guard bypass without provider effects", () => {
    const block = operatorBlocks.find((entry) => entry.file === "platform-compose-boot-smoke.yml");
    const old = parse(
      execFileSync("git", ["show", `595ea3a666b4a9c92a66cd1b5136230e132277f3:.github/workflows/${block.file}`], {
        encoding: "utf8",
      }),
    );
    const run = old.jobs.verify.steps.find((step) => step.name === block.step).run;
    const overrides = { TARGET_SHA: `${operatorSha}\n-e` };
    const baseline = executeOperatorBlock(block, overrides, run);
    expect(baseline.status, baseline.output).toBe(0);
    expect(baseline.trace).toContain(`${operatorSha}\n-e`);
    const candidate = executeOperatorBlock(block, overrides);
    expect(candidate.status).toBe(1);
    expect(candidate.output).toContain("target_sha must be a lowercase 40-character");
    expect(candidate.trace).toBe("");
  });

  it("inventories every named run/env occurrence, including the earlier echo and optional condition", () => {
    for (const block of operatorBlocks) {
      for (const [input, name] of block.bindings) {
        expect(block.source.env[name]).toBe(`\${{ inputs.${input} }}`);
        expect(block.source.run).toContain(`$${name}`);
      }
      const inputs = new Set(
        operatorCases.filter((entry) => entry.block.file === block.file).map((entry) => entry.input),
      );
      for (const job of Object.values(block.workflow.jobs)) {
        for (const step of job.steps ?? []) {
          for (const input of inputs) {
            expect(step.run ?? "").not.toMatch(new RegExp(`\\$\\{\\{\\s*inputs\\.${input}\\b`, "u"));
          }
        }
      }
    }
  });

  it.each(operatorBlocks)("preserves the valid effect trace: $step", (block) => {
    const result = executeOperatorBlock(block);
    expect(result.status, result.output).toBe(0);
    if (block.step.startsWith("Confirm")) {
      expect(result.output).toBe("Evaluating mixed-version wake evidence for deploy run 123.\n");
    } else if (block.file === "platform-compose-boot-smoke.yml") {
      expect(result.trace).toBe(
        [
          "git <init> <--quiet>",
          "git <remote> <add> <origin> <https://example.invalid/synthetic.git>",
          `git <fetch> <--quiet> <--no-tags> <--no-recurse-submodules> <origin> <${operatorSha}>`,
          `git <cat-file> <-e> <${operatorSha}^{commit}>`,
          `git <fetch> <--quiet> <--no-tags> <--no-recurse-submodules> <origin> <${operatorSha}>`,
          `git <cat-file> <-e> <${operatorSha}^{commit}>`,
          `git <merge-base> <--is-ancestor> <${operatorSha}> <${operatorSha}>`,
          "",
        ].join("\n"),
      );
    } else if (block.step === "Check out applied staging release") {
      expect(result.trace).toBe(
        `git <fetch> <origin> <main>\ngit <merge-base> <--is-ancestor> <${operatorSha}> <origin/main>\ngit <checkout> <--detach> <${operatorSha}>\n`,
      );
    } else if (block.file === "platform-rollback-readiness.yml") {
      const [, , tag] = block.bindings[1];
      const [, , image] = block.bindings[2];
      expect(result.trace).toBe(
        [
          "git <fetch> <origin> <production> <--tags>",
          `git <cat-file> <-e> <${operatorSha}^{commit}>`,
          `git <merge-base> <--is-ancestor> <${operatorSha}> <origin/production>`,
          `git <rev-parse> <--verify> <--quiet> <refs/tags/${tag}^{commit}>`,
          `git <rev-list> <-n> <1> <${tag}>`,
          "doctl <registry> <login> <--expiry-seconds> <3600>",
          `docker <buildx> <imagetools> <inspect> <${image}>`,
          "git <rev-parse> <origin/production>",
          "",
        ].join("\n"),
      );
      expect(result.evidence).toContain(`last_known_good_commit=${operatorSha}`);
    } else if (block.step === "Summarize staging advisory evidence") {
      expect(result.trace).toContain(
        `jq <-n> <--arg> <checkedAt> <2026-10-07T00:00:00Z> <--arg> <releaseCommit> <${operatorSha}>`,
      );
      expect(result.summary).toContain(`Release: ${operatorSha}@sha256:${"b".repeat(64)}`);
      expect(result.evidence).toBe("scenario_seed_error<<SCENARIO_SEED_ERROR_EOF\n\nSCENARIO_SEED_ERROR_EOF\n");
    } else if (block.step === "Create, update, or resolve advisory evidence incident") {
      expect(result.trace).toContain("gh <issue> <list>");
      expect(result.trace).toContain("gh <api> <--method> <POST>");
      expect(result.trace).toContain("<-f> <type=Bug>");
      expect(result.trace).toContain(`- Release commit: ${operatorSha}`);
    } else {
      expect(result.trace).toBe(
        "gh <run> <view> <123> <--repo> <synthetic/operator-input-control> <--json> <databaseId,status,conclusion,url,headSha,createdAt,updatedAt,jobs>\ngh <run> <download> <456> <--repo> <synthetic/operator-input-control> <--dir> <evidence/wake-primary>\ngh <run> <download> <789> <--repo> <synthetic/operator-input-control> <--dir> <evidence/wake-secondary>\n",
      );
    }
    if (block.file === "platform-rollback-readiness.yml") expect(result.evidence).toContain("image_exists=true");
  });

  it.each(["", "Slice", "disabled"])("rejects advisory creation with invalid native type %s", (type) => {
    const block = operatorBlocks.find(
      (entry) => entry.step === "Create, update, or resolve advisory evidence incident",
    );
    const result = executeOperatorBlock(block, { CONTROL_CREATED_TYPE: type });
    expect(result.status).toBe(1);
    expect(result.output).toContain("ISSUE_CREATION_TYPE_MISMATCH");
  });

  it.each(operatorCases)(
    "rejects malformed/option inputs before effects: $input in $block.step",
    ({ block, input, name, valid, message }) => {
      const invalid = ["--help", "-e", "-- x", "\n--help", "malformed"];
      if (input !== "secondary_wake_drill_run_id") invalid.push("");
      if (valid === operatorSha || /run_id$/u.test(input)) invalid.push(`${valid}\n-e`, `${valid} `, `${valid}\r`);
      for (const value of invalid) {
        const result = executeOperatorBlock(block, { [name]: value });
        expect(result.status, `${input}=${JSON.stringify(value)}: ${result.output}`).toBe(1);
        expect(result.trace).toBe("");
        expect(result.output).toContain(
          value === "" && block.file === "platform-compose-boot-smoke.yml"
            ? `${input} is required and cannot be empty.`
            : message,
        );
      }
    },
  );

  it.each(operatorCases)(
    "keeps shell syntax inert in env and detects interpolation-before-guard: $input in $block.step",
    ({ block, name, input }) => {
      for (const value of [
        "$(printf injected > marker)",
        "`printf injected > marker`",
        '\"; printf injected > marker; #',
        '\"\nprintf injected > marker\n#',
      ]) {
        const candidate = executeOperatorBlock(block, { [name]: value });
        expect(candidate.status).toBe(1);
        expect(candidate.injected).toBe(false);
        expect(candidate.trace).toBe("");
        const raw = block.source.run.replace(
          "set -euo pipefail",
          `set -euo pipefail\n${name}="\${{ inputs.${input} }}"`,
        );
        const bypass = executeOperatorBlock(block, { [name]: value }, raw.replace(`\${{ inputs.${input} }}`, value));
        expect(bypass.injected, `${input}: ${JSON.stringify(value)}: ${bypass.output}`).toBe(true);
      }
    },
  );

  it.each(operatorCases)(
    "discriminates deleted, rebound, nullable and alternation guards: $input in $block.step",
    ({ block, name }) => {
      const guard = operatorGuard(block.source.run, name);
      const candidate = executeOperatorBlock(block, { [name]: "-e", CONTROL_NAME: name });
      expect(candidate.status).toBe(1);
      expect(candidate.trace).toBe("");
      const mutants = [
        block.source.run.replace(guard, ""),
        block.source.run.replace(guard, `${guard}\n${name}="-e"`),
        block.source.run.replace(guard, guard.replace(/=~ .* \]\]/u, "=~ ^[0-9]*-e$ ]]")),
        block.source.run.replace(guard, guard.replace(/=~ .* \]\]/u, "=~ ^a|-e$ ]]")),
      ];
      for (const [index, run] of mutants.entries()) {
        const result = executeOperatorBlock(
          block,
          { ...(index === 1 ? {} : { [name]: "-e" }), CONTROL_NAME: name },
          run,
        );
        expect(result.trace, result.output).toContain("consume <-e>");
        if (block.step === "Check out applied staging release") {
          expect(result.status).toBe(1);
          expect(result.output).toContain("release commit's SHA-tagged platform image");
          expect(result.trace).not.toContain("git <checkout>");
        } else if (name === "target_commit") {
          expect(result.status).toBe(1);
          expect(result.output).toContain("expected -e");
          expect(result.trace).not.toContain("docker");
        } else {
          expect(result.status, result.output).toBe(0);
        }
      }
    },
  );

  it("retains the optional secondary nonempty-use condition and decimal argv", () => {
    const block = operatorBlocks.find((entry) => entry.step === "Download source evidence");
    const result = executeOperatorBlock(block, { SECONDARY_WAKE_DRILL_RUN_ID: "" });
    expect(result.status).toBe(0);
    expect(result.trace).toBe(
      "gh <run> <view> <123> <--repo> <synthetic/operator-input-control> <--json> <databaseId,status,conclusion,url,headSha,createdAt,updatedAt,jobs>\ngh <run> <download> <456> <--repo> <synthetic/operator-input-control> <--dir> <evidence/wake-primary>\n",
    );
    const bypass = executeOperatorBlock(
      block,
      { SECONDARY_WAKE_DRILL_RUN_ID: "" },
      block.source.run.replace('[ -n "$SECONDARY_WAKE_DRILL_RUN_ID" ]', "true"),
    );
    expect(bypass.trace).toContain("gh <run> <download> <>");
    for (const value of ["0", "000123", "9".repeat(32)]) {
      const result = executeOperatorBlock(block, {
        PLATFORM_DEPLOY_RUN_ID: value,
        WAKE_DRILL_RUN_ID: value,
        SECONDARY_WAKE_DRILL_RUN_ID: value,
      });
      expect(result.status).toBe(0);
      expect(result.trace).toContain(`gh <run> <view> <${value}>`);
      expect(result.trace.match(new RegExp(`<${value}>`, "gu"))).toHaveLength(3);
    }
  });

  it("accepts producer prefixes without claiming suffix identity or evaluating suffix shell text", () => {
    const block = operatorBlocks.find((entry) => entry.file === "platform-rollback-readiness.yml");
    const suffix = "$(printf injected > marker)";
    const result = executeOperatorBlock(block, {
      release_tag: `release-${suffix}`,
      image_ref: `registry.digitalocean.com/${suffix}`,
    });
    expect(result.status).toBe(0);
    expect(result.injected).toBe(false);
    expect(result.trace).toContain(`git <rev-list> <-n> <1> <release-${suffix}>`);
    expect(result.trace).toContain(`docker <buildx> <imagetools> <inspect> <registry.digitalocean.com/${suffix}>`);
    for (const [name, value] of [
      ["release_tag", "release-"],
      ["image_ref", "registry.digitalocean.com/"],
      ["image_ref", "registryXdigitaloceanXcom/example"],
    ]) {
      const refused = executeOperatorBlock(block, { [name]: value });
      expect(refused.status).toBe(1);
      expect(refused.trace).toBe("");
    }
  });

  it("preserves advisory digest, image and ancestry refusals", () => {
    const block = operatorBlocks.find((entry) => entry.file === "platform-staging-advisory-evidence.yml");
    for (const [overrides, message, reachedFetch] of [
      [{ PLATFORM_IMAGE_DIGEST: "sha256:bad" }, "immutable platform image digest", false],
      [
        { PLATFORM_IMAGE: `registry.digitalocean.com/example/chase-sets-platform:${"c".repeat(40)}` },
        "release commit's SHA-tagged platform image",
        false,
      ],
      [{ CONTROL_FAILURE: "ancestry" }, "release commit must be contained in origin/main", true],
    ]) {
      const result = executeOperatorBlock(block, overrides);
      expect(result.status).toBe(1);
      expect(result.output).toContain(message);
      expect(result.trace.includes("git <fetch>")).toBe(reachedFetch);
      expect(result.trace).not.toContain("git <checkout>");
    }
  });

  it("preserves rollback object, production ancestry, tag association and image-existence behavior", () => {
    const block = operatorBlocks.find((entry) => entry.file === "platform-rollback-readiness.yml");
    for (const [overrides, message] of [
      [{ CONTROL_FAILURE: "object" }, "does not exist in repository history"],
      [{ CONTROL_FAILURE: "ancestry" }, "not reachable from the smoke-verified production marker"],
      [{ CONTROL_FAILURE: "tag" }, "does not exist locally after fetching tags"],
      [{ CONTROL_SHA: "c".repeat(40) }, `expected ${operatorSha}`],
    ]) {
      const result = executeOperatorBlock(block, overrides);
      expect(result.status).toBe(1);
      expect(result.output).toContain(message);
      expect(result.trace).not.toContain("doctl");
      expect(result.trace).not.toContain("docker");
    }
    const missingImage = executeOperatorBlock(block, { CONTROL_FAILURE: "image" });
    expect(missingImage.status).toBe(0);
    expect(missingImage.evidence).toContain("image_exists=false");
  });
});

it("maps the optional wallet funding smoke and fail-closed production runtime gates", () => {
  for (const workflow of ["platform-production.yml", "platform-staging-representative-commerce-state.yml"]) {
    const source = readFileSync(resolve(".github/workflows", workflow), "utf8");
    expect(source).toContain(
      "STAGING_SMOKE_WALLET_FUNDING_AMOUNT: ${{ vars.STAGING_SMOKE_WALLET_FUNDING_AMOUNT || '' }}",
    );
  }
  const production = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
  const deployProduction = production.slice(
    production.indexOf("  deploy-production:"),
    production.indexOf("  dispatch-ephemeral-verification:"),
  );
  for (const name of [
    "PRODUCTION_WALLET_FUNDING_APPROVED",
    "PRODUCTION_WALLET_FUNDING_REFERENCE",
    "PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST",
  ]) {
    expect(deployProduction).toContain(`vars.${name}`);
    expect(deployProduction).toContain(`add_optional_runtime_env "${name}"`);
  }
});

describe("production Catalog integration deploy preflight (#8072)", () => {
  const productionWorkflow = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
  const deployProduction = productionWorkflow.jobs["deploy-production"];
  const jobStep = (name) => {
    const step = deployProduction.steps.find((candidate) => candidate.name === name);
    if (!step?.run) throw new Error(`Missing deploy-production step: ${name}`);
    return step;
  };
  const shippedRuntimeValues = readFileSync(resolve("infrastructure/helm/platform/runtime-values.json"), "utf8");
  const providerCredentials = [
    ["SCRYDEX_API_KEY", "TF_VAR_scrydex_api_key"],
    ["SCRYDEX_TEAM_ID", "TF_VAR_scrydex_team_id"],
  ];
  const enforcedSignoffReferences = [
    "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
  ];
  const optionalSignoffReferences = [
    "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
  ];
  const recordedSignoffReferences = [...enforcedSignoffReferences, ...optionalSignoffReferences];
  // [GitHub secret or variable name the message names, deploy-production env name the step reads]
  const catalogInputs = [...providerCredentials, ...enforcedSignoffReferences.map((name) => [name, name])];
  const syntheticValue = (name) => `SYNTHETIC-${name}-VALUE`;
  const cortenPilots = ["admin", "marketplace", "public"];

  // Executes the real step body in a scratch root holding a copy of the shipped runtime values,
  // with every other production requirement satisfied by synthetic values. The git stand-in serves
  // the working tree's checker, and only for the workflow commit the step must name.
  function runCatalogPreflight(overrides = {}, controlPlaneMode, optionalVariables = {}) {
    const root = mkdtempSync(join(tmpdir(), "catalog-integration-preflight-"));
    try {
      const runtimeValues = JSON.parse(shippedRuntimeValues);
      if (controlPlaneMode === null) delete runtimeValues.productionEnvOverrides.CATALOG_INTEGRATION_CONTROL_PLANE_MODE;
      else if (controlPlaneMode !== undefined)
        runtimeValues.productionEnvOverrides.CATALOG_INTEGRATION_CONTROL_PLANE_MODE = controlPlaneMode;
      mkdirSync(join(root, "infrastructure/helm/platform"), { recursive: true });
      writeFileSync(join(root, "infrastructure/helm/platform/runtime-values.json"), JSON.stringify(runtimeValues));
      const env = {
        ...process.env,
        GITHUB_SHA: "c".repeat(40),
        GITHUB_WORKSPACE: root.replaceAll("\\", "/"),
        RUNNER_TEMP: "runner-temp",
        CHECKER_SOURCE: resolve(".").replaceAll("\\", "/"),
        ...Object.fromEntries(
          [
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "DIGITALOCEAN_ACCESS_TOKEN",
            "TF_VAR_platform_internal_auth_secret",
            "TF_VAR_platform_admin_email",
            "TF_VAR_platform_admin_password",
            "TF_VAR_discord_invite_url",
          ].map((name) => [name, syntheticValue(name)]),
        ),
        TF_VAR_observability_enabled: "false",
        TF_VAR_admin_google_workspace_hosted_domains: "",
        TF_VAR_production_runtime_profile: "landing",
        TF_VAR_production_marketplace_public_enabled: "false",
        TF_VAR_notification_email_provider: "noop",
        ...Object.fromEntries(
          cortenPilots.map((pilot) => [
            `CORTEN_${pilot.toUpperCase()}_IMAGE`,
            `registry.digitalocean.com/chase-sets/chase-sets-corten-${pilot}:${"a".repeat(40)}@sha256:${"b".repeat(64)}`,
          ]),
        ),
        ...Object.fromEntries(catalogInputs.map(([name, envName]) => [envName, syntheticValue(name)])),
        ...Object.fromEntries(
          optionalSignoffReferences.map((name) => [`${name}_PRESENT`, String(Object.hasOwn(optionalVariables, name))]),
        ),
        ...Object.fromEntries(optionalSignoffReferences.map((name) => [name, optionalVariables[name] ?? ""])),
        ...overrides,
      };
      const result = spawnSync(operatorBash, ["-s"], {
        input: [
          "git() {",
          '  [ "$1" = archive ] && [ "$2" = "$GITHUB_SHA" ] || return 97',
          "  shift 2",
          '  (cd "$CHECKER_SOURCE" && tar -cf - "$@")',
          "}",
          jobStep("Validate production configuration").run,
        ].join("\n"),
        cwd: root,
        env,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    } finally {
      if (!root.startsWith(join(tmpdir(), "catalog-integration-preflight-"))) {
        throw new Error("Unexpected preflight cleanup root");
      }
      rmSync(root, { recursive: true, force: true });
    }
  }

  function expectNoInputValue(output) {
    for (const [name] of catalogInputs) expect(output).not.toContain(syntheticValue(name));
  }

  it("admits the shipped open control plane when every credential and enforced signoff reference is present", () => {
    expect(JSON.parse(shippedRuntimeValues).productionEnvOverrides.CATALOG_INTEGRATION_CONTROL_PLANE_MODE).toBe("open");
    const result = runCatalogPreflight();
    expect(result.status, result.output).toBe(0);
    expectNoInputValue(result.output);
  });

  it.each(cortenPilots)("refuses production mutation without the staged %s image reference", (pilot) => {
    const variable = `CORTEN_${pilot.toUpperCase()}_IMAGE`;
    expect(jobStep("Validate production configuration").env[variable]).toBe(
      `\${{ needs.deploy-staging.outputs.corten_${pilot}_image }}`,
    );
    const refused = runCatalogPreflight({ [variable]: "" });
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(`no immutable ${variable} reference`);
  });

  it("admits absent optional game signoffs without activating those games", () => {
    const result = runCatalogPreflight();
    expect(result.status, result.output).toBe(0);
    expect(result.output).toBe("");
  });

  it.each(optionalSignoffReferences)("rejects a present-but-blank %s by name without exposing values", (name) => {
    for (const mode of [undefined, "dry-run-only", "read-only", null]) {
      for (const value of ["", "   ", "false", " None ", "OPEN"]) {
        const result = runCatalogPreflight({}, mode, { [name]: value });
        expect(result.status).toBe(1);
        expect(result.output).toBe(`Invalid production Catalog integration signoff reference: ${name}\n`);
        expectNoInputValue(result.output);
      }
      const result = runCatalogPreflight({}, mode, { [name]: syntheticValue(name) });
      expect(result.status, result.output).toBe(0);
      expect(result.output).not.toContain(syntheticValue(name));
    }
  });

  it("passes only targeted presence booleans, never the aggregate variable map", () => {
    const step = jobStep("Validate production configuration");
    expect(step.env).not.toHaveProperty("CATALOG_INTEGRATION_PRODUCTION_SIGNOFF_VARIABLES");
    for (const name of optionalSignoffReferences) {
      expect(step.env[`${name}_PRESENT`]).toBe(`\${{ contains(toJSON(vars), '"${name}":') }}`);
    }
    expect(Object.values(step.env)).not.toContain("${{ toJSON(vars) }}");
  });

  it("uses presence booleans rather than fallback values to distinguish absent references", () => {
    for (const name of optionalSignoffReferences) {
      expect(runCatalogPreflight({ [name]: "", [`${name}_PRESENT`]: "false" }).status).toBe(0);
      const result = runCatalogPreflight({ [name]: "", [`${name}_PRESENT`]: "true" });
      expect(result.status).toBe(1);
      expect(result.output).toBe(`Invalid production Catalog integration signoff reference: ${name}\n`);
    }
  });

  it("rejects configured blank optional references even when the control plane is closed", () => {
    for (const mode of ["dry-run-only", "read-only", null]) {
      const result = runCatalogPreflight(
        {},
        mode,
        Object.fromEntries(optionalSignoffReferences.map((name) => [name, ""])),
      );
      expect(result.status).toBe(1);
      expect(result.output).toBe(
        `Invalid production Catalog integration signoff reference: ${optionalSignoffReferences.join(" ")}\n`,
      );
    }
  });

  it.each(catalogInputs)("fails the open-plane preflight by name when %s is withheld", (name, envName) => {
    const result = runCatalogPreflight({ [envName]: "" });
    expect(result.status).toBe(1);
    expect(result.output).toBe(`Missing required production Catalog integration configuration: ${name}\n`);
    expectNoInputValue(result.output);
  });

  it("treats blank credentials and open-alias signoff references as withheld, the way the runtime does", () => {
    for (const [overrides, name] of [
      [{ TF_VAR_scrydex_team_id: "   " }, "SCRYDEX_TEAM_ID"],
      [{ CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE: " None " }, enforcedSignoffReferences[0]],
      [{ CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE: "false" }, enforcedSignoffReferences[1]],
    ]) {
      const result = runCatalogPreflight(overrides);
      expect(result.status).toBe(1);
      expect(result.output).toBe(`Missing required production Catalog integration configuration: ${name}\n`);
    }
    const allWithheld = runCatalogPreflight(Object.fromEntries(catalogInputs.map(([, envName]) => [envName, ""])));
    expect(allWithheld.status).toBe(1);
    expect(allWithheld.output).toBe(
      `Missing required production Catalog integration configuration: ${catalogInputs.map(([name]) => name).join(" ")}\n`,
    );
  });

  it("applies whenever the shipped plane admits writes and never to a closed plane", () => {
    const withheld = Object.fromEntries(catalogInputs.map(([, envName]) => [envName, ""]));
    for (const mode of ["rollback-ready", "OPEN", "none"]) {
      expect(runCatalogPreflight(withheld, mode).status, mode).toBe(1);
    }
    for (const mode of ["dry-run-only", "read-only", null]) {
      const result = runCatalogPreflight(withheld, mode);
      expect(result.status, `${mode}: ${result.output}`).toBe(0);
      expect(result.output).toBe("");
    }
  });

  it("threads the signoff references from production variables beside the preserved provider secret path", () => {
    for (const name of recordedSignoffReferences) {
      expect(deployProduction.env[name]).toBe(`\${{ vars.${name} || '' }}`);
      expect(jobStep("Deploy production Kubernetes release").run).toContain(
        `add_optional_runtime_env "${name}" "\${${name}:-}"`,
      );
    }
    // Preserved, not rebuilt: the production environment's provider secrets reach the API and worker
    // runtime Secret through the same step as Stripe and EasyPost.
    const secretStep = jobStep("Apply production Kubernetes runtime secrets").run;
    expect(readFileSync(resolve("scripts/deployment-configuration.mjs"), "utf8")).not.toContain(
      "TCGPLAYER_AUTOMATION_TCG_AUTH_COOKIE",
    );
    expect(secretStep).not.toContain("TCGPLAYER_AUTOMATION_TCG_AUTH_COOKIE");
    for (const [name, envName] of [
      ...providerCredentials,
      ["STRIPE_SECRET_KEY", "TF_VAR_stripe_secret_key"],
      ["EASYPOST_API_KEY", "TF_VAR_easypost_api_key"],
    ]) {
      expect(secretStep).toContain(`export ${name}="\${${envName}:-}"`);
    }
    expect(secretStep).toContain("--deployment-environment production");
    const runtimeComponents = JSON.parse(shippedRuntimeValues).components;
    for (const consumer of ["platform-api", "platform-worker"]) {
      expect(runtimeComponents[consumer].env).not.toEqual(
        expect.arrayContaining([{ name: "TCGPLAYER_AUTOMATION_TCG_AUTH_COOKIE" }]),
      );
    }
    for (const [name, envName] of providerCredentials) {
      expect(deployProduction.env[envName]).toBe(`\${{ secrets.${name} || '' }}`);
      for (const consumer of ["platform-api", "platform-worker"]) {
        expect(runtimeComponents[consumer].env).toContainEqual({ name, secret: true, secretKey: name });
      }
    }
  });
});
const platformVersions = readFileSync(resolve("infrastructure/digitalocean/platform/versions.tf"), "utf8");
const platformLocals = readFileSync(resolve("infrastructure/digitalocean/platform/locals.tf"), "utf8");
const platformOutputs = readFileSync(resolve("infrastructure/digitalocean/platform/outputs.tf"), "utf8");
const platformVariables = readFileSync(resolve("infrastructure/digitalocean/platform/variables.tf"), "utf8");
const platformProjects = readFileSync(resolve("infrastructure/digitalocean/platform/projects.tf"), "utf8");
const doksMain = readFileSync(resolve("infrastructure/digitalocean/doks/main.tf"), "utf8");
const observabilityMain = readFileSync(resolve("infrastructure/digitalocean/observability/main.tf"), "utf8");
const observabilityLocals = readFileSync(resolve("infrastructure/digitalocean/observability/locals.tf"), "utf8");
const observabilityOutputs = readFileSync(resolve("infrastructure/digitalocean/observability/outputs.tf"), "utf8");
const observabilityVariables = readFileSync(resolve("infrastructure/digitalocean/observability/variables.tf"), "utf8");
const observabilityCaddyfile = readFileSync(
  resolve("infrastructure/digitalocean/observability/templates/Caddyfile.tftpl"),
  "utf8",
);
const observabilityCloudInit = readFileSync(
  resolve("infrastructure/digitalocean/observability/templates/cloud-init.yml.tftpl"),
  "utf8",
);
const observabilityDockerCompose = readFileSync(
  resolve("infrastructure/digitalocean/observability/templates/docker-compose.yml.tftpl"),
  "utf8",
);
const observabilityCollectorTemplate = readFileSync(
  resolve("infrastructure/digitalocean/observability/templates/collector-config.yml.tftpl"),
  "utf8",
);
const observabilityPrometheusTemplate = readFileSync(
  resolve("infrastructure/digitalocean/observability/templates/prometheus.yml.tftpl"),
  "utf8",
);
const observabilityContactPointsTemplate = readFileSync(
  resolve("infrastructure/digitalocean/observability/templates/contact-points.yml.tftpl"),
  "utf8",
);
const catalogAssetsMain = readFileSync(resolve("infrastructure/digitalocean/catalog-assets/main.tf"), "utf8");
const catalogAssetsLocals = readFileSync(resolve("infrastructure/digitalocean/catalog-assets/locals.tf"), "utf8");
const objectStorageMain = readFileSync(resolve("infrastructure/object-storage/index.ts"), "utf8");
const stateBootstrapMain = readFileSync(resolve("infrastructure/digitalocean/state-bootstrap/main.tf"), "utf8");
const environmentDnsMain = readFileSync(resolve("infrastructure/digitalocean/environment-dns/main.tf"), "utf8");
const environmentDnsLocals = readFileSync(resolve("infrastructure/digitalocean/environment-dns/locals.tf"), "utf8");
const environmentDnsOutputs = readFileSync(resolve("infrastructure/digitalocean/environment-dns/outputs.tf"), "utf8");
const environmentDnsVariables = readFileSync(
  resolve("infrastructure/digitalocean/environment-dns/variables.tf"),
  "utf8",
);
const environmentDnsProjects = readFileSync(resolve("infrastructure/digitalocean/environment-dns/projects.tf"), "utf8");
const platformProductionWorkflow = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");

describe("Platform Deploy staging recovery", () => {
  const workflow = parse(platformProductionWorkflow);
  const jobs = workflow.jobs;
  const inputs = Object.fromEntries(
    Object.entries(workflow.on.workflow_dispatch.inputs).map(([name, input]) => [name, input.default]),
  );
  const digests = ["b", "c", "d", "e"].map((hex) => `sha256:${hex.repeat(64)}`);
  const recovery = {
    ...inputs,
    staging_recovery_only: true,
    dispatch_source: "recovery",
    force_deploy: true,
    release_ref: "a".repeat(40),
    reason: "synthetic staging recovery",
    staging_recovery_image_digests: digests.join(","),
  };
  const jobResult = (result, outputs = {}) => ({ result, outputs });
  const cortenReceipts = Object.fromEntries(
    ["admin", "marketplace", "public"].map((pilot, index) => [
      `corten_${pilot}_image`,
      `synthetic.invalid/corten-${pilot}@${digests[index + 1]}`,
    ]),
  );
  const needs = {
    "resolve-release": jobResult("success", { deployment_required: "true" }),
    "deployment-contract-preflight": jobResult("success"),
    "build-image": jobResult("success"),
    "build-corten-pilot-images": jobResult("success", cortenReceipts),
    "deploy-staging": jobResult("success", { ...cortenReceipts, deployed: "true", applied: "true" }),
    "check-corten-image-receipts": jobResult("skipped"),
    "deploy-production": jobResult("skipped"),
    "record-staging-release-health": jobResult("skipped"),
    "reconcile-managed-postgres-ca-staging": jobResult("success"),
  };
  const evalExpression = (expression, selectedInputs, results = needs, steps = {}, env = {}) =>
    Function(
      "inputs",
      "github",
      "needs",
      "vars",
      "steps",
      "fromJSON",
      "contains",
      "always",
      "cancelled",
      "env",
      `"use strict"; return (${expression
        .trim()
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .replaceAll(/needs\.([\w-]+)/g, "needs['$1']")});`,
    )(
      selectedInputs,
      { event_name: "workflow_dispatch" },
      // GitHub resolves absent output properties to the empty string.
      Object.fromEntries(
        Object.entries(results).map(([id, job]) => [
          id,
          { ...job, outputs: new Proxy(job.outputs, { get: (outputs, key) => outputs[key] ?? "" }) },
        ]),
      ),
      { PLATFORM_EPHEMERAL_VERIFICATION_ENABLED: "true" },
      steps,
      JSON.parse,
      (values, value) => values.includes(value),
      () => true,
      () => false,
      env,
    );
  const admitted = (name, selectedInputs, results = needs) => {
    const job = jobs[name];
    const dependencies = [job.needs ?? []].flat();
    return (
      (/\b(?:always|cancelled)\(\)/.test(job.if) || dependencies.every((id) => results[id].result === "success")) &&
      evalExpression(job.if, selectedInputs, results)
    );
  };
  const matrixEnvironments = (selectedInputs) =>
    evalExpression(jobs["deployment-contract-preflight"].strategy.matrix.environment, selectedInputs);
  const stagingOutputs = (selected, rawOutputs) =>
    Object.fromEntries(
      Object.entries(jobs["deploy-staging"].outputs)
        .filter(([key]) => ["applied", "deployed"].includes(key))
        .map(([key, expression]) => [
          key,
          evalExpression(expression, selected, needs, { staging_applied: { outputs: rawOutputs } }),
        ]),
    );
  // Plays a whole run and lists the jobs GitHub starts. Without a status function in its condition, a job
  // also needs every job before it in the chain to have succeeded, not only the ones it names.
  const startedJobs = (selected, { deploymentRequired = "true", forced = {} } = {}) => {
    const outputs = {
      "resolve-release": { deployment_required: deploymentRequired },
      "build-corten-pilot-images": cortenReceipts,
      "deploy-staging": { ...cortenReceipts, ...stagingOutputs(selected, { deployed: "true", applied: "true" }) },
    };
    const results = {};
    const started = [];
    const direct = (name) => [jobs[name].needs ?? []].flat();
    const chain = (name) => direct(name).flatMap((id) => [id, ...chain(id)]);
    const settle = (name) => {
      if (results[name]) return;
      direct(name).forEach(settle);
      const starts =
        forced[name] !== "skipped" &&
        admitted(name, selected, results) &&
        (/\b(?:always|cancelled)\(\)/.test(jobs[name].if) ||
          chain(name).every((id) => results[id].result === "success"));
      if (starts) started.push(name);
      const result = starts ? (forced[name] ?? "success") : "skipped";
      results[name] = jobResult(result, result === "success" ? outputs[name] : {});
    };
    Object.keys(jobs).forEach(settle);
    return started;
  };
  const resolve = jobs["resolve-release"];
  const validation = resolve.steps.find((step) => step.name === "Validate staging-only recovery request");

  function runRecoveryStep(job, name, shell, extraEnv = {}) {
    const { steps } = typeof job === "string" ? jobs[job] : job;
    const step = steps.find((candidate) => candidate.name === name);
    const root = mkdtempSync(join(tmpdir(), "staging-recovery-"));
    try {
      const result = spawnSync(
        operatorBash,
        [
          "-c",
          `${shell}\n${step.run.replaceAll("${{ needs.resolve-release.outputs.release_commit }}", recovery.release_ref)}`,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_WORKSPACE: ".",
            GITHUB_OUTPUT: "output",
            STAGING_RECOVERY_ONLY: "true",
            ...extraEnv,
          },
        },
      );
      expect(result.error).toBeUndefined();
      return {
        status: result.status,
        output: existsSync(join(root, "output")) ? readFileSync(join(root, "output"), "utf8") : "",
        stderr: result.stderr,
        calls: existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "",
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("defaults off and emits workflow-bound identity before any runner or artifact", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflow.on.workflow_dispatch.inputs.staging_recovery_only).toMatchObject({
      type: "boolean",
      default: false,
    });
    const metadata = {
      id: 100,
      name: workflow.name,
      path: ".github/workflows/platform-production.yml",
      event: "workflow_dispatch",
      head_branch: "main",
      run_attempt: 1,
    };
    const selectedRun = { ...metadata, display_title: evalExpression(workflow["run-name"], recovery) };
    expect(platformDeployRunScope(selectedRun, [])).toBe("staging-only");
    expect(
      platformDeployRunScope({ ...metadata, display_title: evalExpression(workflow["run-name"], inputs) }, []),
    ).toBe("full");
    const stage = jobs["deploy-staging"];
    expect(
      stagingRecoveryEvidence(selectedRun, [
        {
          name: resolve.name,
          conclusion: "success",
          run_id: 100,
          run_attempt: 1,
          steps: [{ name: validation.name, conclusion: "success" }],
        },
        {
          name: stage.name,
          conclusion: "success",
          run_id: 100,
          run_attempt: 1,
          steps: [{ name: stage.steps.find((step) => step.id === "staging_applied").name, conclusion: "success" }],
        },
      ])?.job.name,
    ).toBe("Deploy Staging");
  });

  it.each([
    { label: "audited exact recovery", exit: 0 },
    { label: "missing reason", reason: "", exit: 1, error: "reason is required" },
    { label: "automatic provenance on recovery", dispatchRunId: "123", exit: 1, error: "only valid for automatic" },
    {
      label: "SHA resolves to another commit",
      commit: "b".repeat(40),
      exit: 1,
      error: "must resolve to the requested commit SHA",
    },
  ])("applies the real release dispatch audit: $label", ({ reason, dispatchRunId, commit, exit, error }) => {
    const step = resolve.steps.find((step) => step.id === "dispatch_contract");
    const selected = { ...recovery, reason: reason ?? recovery.reason, dispatch_run_id: dispatchRunId ?? "" };
    const result = spawnSync(operatorBash, ["-c", step.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_OUTPUT: "/dev/null",
        ...Object.fromEntries(
          Object.entries(step.env)
            .filter(([name]) => name !== "GH_TOKEN" && name !== "RELEASE_COMMIT")
            .map(([name, expression]) => [name, String(evalExpression(expression, selected))]),
        ),
        RELEASE_COMMIT: commit ?? recovery.release_ref,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(exit);
    if (error) expect(result.stderr).toContain(error);
  });

  it.each([
    { label: "valid", pass: true },
    { label: "non-main branch", ref: "refs/heads/other" },
    { label: "main tag", ref: "refs/tags/main" },
    { label: "non-dispatch event", event: "push" },
    ...["automatic", "manual", "emergency"].map((dispatch_source) => ({
      label: dispatch_source,
      override: { dispatch_source },
    })),
    { label: "no force", override: { force_deploy: false } },
    { label: "branch instead of SHA", override: { release_ref: "main" } },
    { label: "invalid SHA", override: { release_ref: "z".repeat(40) } },
    { label: "argument cannot execute as shell", override: { release_ref: "$(exit 42)" } },
    { label: "no image receipts", override: { staging_recovery_image_digests: "" } },
    { label: "incomplete image receipts", override: { staging_recovery_image_digests: digests.slice(1).join(",") } },
    { label: "malformed image receipt", override: { staging_recovery_image_digests: `${digests.join(",")}\nextra=x` } },
    { label: "receipt without staging-only mode", override: { staging_recovery_only: false } },
    ...Object.entries({
      force_restore_point: true,
      recovery_reason: "restore",
      emergency_release: true,
      emergency_reference: "incident",
      reconcile_marker_only: true,
      marker_source_run_id: "123",
      marker_source_attempt: "1",
      decommission_plan_only: true,
      catalog_provider_send_window_enabled: true,
      agent_grant_revocation_activation: "staging",
    }).map(([name, value]) => ({ label: name, override: { [name]: value } })),
    { label: "production grant", override: { agent_grant_revocation_activation: "production" } },
  ])("validates recovery input before any protected admission: $label", ({ override, ref, event, pass = false }) => {
    const selected = { ...recovery, ...override };
    expect(evalExpression(validation.if, selected)).toBe(true);
    const result = spawnSync(operatorBash, ["-c", validation.run], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event ?? "workflow_dispatch",
        GITHUB_REF: ref ?? "refs/heads/main",
        GITHUB_OUTPUT: "/dev/null",
        ...Object.fromEntries(
          Object.entries(validation.env).map(([name, expr]) => [name, String(evalExpression(expr, selected))]),
        ),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(pass ? 0 : 1);
    expect(admitted("reconcile-production-marker", selected)).toBe(false);
    expect(admitted("decommission-live-plan", selected)).toBe(false);
    if (!pass) {
      const failed = { ...needs, "resolve-release": jobResult("failure"), "build-image": jobResult("skipped") };
      for (const job of [
        "deployment-contract-preflight",
        "build-image",
        "build-corten-pilot-images",
        "deploy-staging",
        "reconcile-managed-postgres-ca-staging",
        "record-staging-release-health",
      ]) {
        expect(admitted(job, selected, failed), job).toBe(false);
      }
    }
  });

  it("requires existing registry tags and exact receipt matches without giving recovery a writer path", () => {
    const stubs = [
      'doctl() { printf "doctl %s\\n" "$*" >> calls; case "$1 $2" in "registry get") printf "%s" "$REGISTRY";; "registry login") [[ "$*" == *"--read-only=true" ]];; *) return 90;; esac; }',
      'docker() { printf "docker %s %s %s\\n" "$1" "$2" "$3" >> calls; [[ "$1 $2 $3" == "buildx imagetools inspect" ]] || return 90; [[ "$PRESENT" == yes ]] || return 1; printf "%s" "$ACTUAL_DIGEST"; }',
      'node() { printf "unexpected writer gate\\n" >> calls; return 90; }',
    ].join("\n");
    const env = {
      REGISTRY: "chase-sets",
      DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK: "chase-sets",
      PLATFORM_IMAGE_REPOSITORY: "chase-sets-platform",
      RELEASE_IMAGE: "synthetic-platform",
      RELEASE_COMMIT: recovery.release_ref,
      PILOT: "admin",
      IMAGE: "synthetic-admin",
      IMAGE_EXISTS: "true",
      PRESENT: "yes",
      ACTUAL_DIGEST: digests[0],
      EXPECTED_RECOVERY_DIGEST: digests[0],
    };
    for (const [job, name, output] of [
      ["build-image", "Build release image", "built=false"],
      ["build-corten-pilot-images", "Admit the Corten pilot image write", "exists=true"],
    ]) {
      const matched = runRecoveryStep(job, name, stubs, env);
      expect(matched.status).toBe(0);
      expect(matched.output).toContain(output);
      expect(matched.calls).toContain("--read-only=true");
      for (const override of [{ REGISTRY: "" }, { REGISTRY: "other" }, { PRESENT: "no" }]) {
        const refused = runRecoveryStep(job, name, stubs, { ...env, ...override });
        expect(refused.status).toBe(1);
        expect(refused.calls).not.toMatch(/create|buildx build|docker push|writer gate/);
      }
    }
    for (const [job, name] of [
      ["build-image", "Pin release image identity"],
      ["build-corten-pilot-images", "Build and push Corten pilot image"],
    ]) {
      expect(runRecoveryStep(job, name, stubs, env).status).toBe(0);
      const refused = runRecoveryStep(job, name, stubs, { ...env, EXPECTED_RECOVERY_DIGEST: digests[1] });
      expect(refused.status).toBe(1);
      expect(refused.output).toBe("");
      expect(refused.calls).toBe("docker buildx imagetools inspect\n");
    }
    const push = runRecoveryStep("build-corten-pilot-images", "Build and push Corten pilot image", stubs, {
      ...env,
      IMAGE_EXISTS: "false",
    });
    expect(push.status).toBe(1);
    expect(push.calls).toBe("");
  });

  it.each([
    { label: "the nearest earlier release's image", present: "c" },
    { label: "nothing when no earlier image exists", present: "" },
  ])("builds the release image from $label as cache", ({ present }) => {
    const repository = "registry.digitalocean.com/chase-sets/chase-sets-platform";
    const [first, second, third] = ["b", "c", "d"].map((digit) => `${repository}:${digit.repeat(40)}`);
    const stubs = [
      'doctl() { [ "$1 $2" = "registry get" ] && printf "chase-sets"; return 0; }',
      'git() { case "$1" in rev-parse) echo tree;; rev-list) printf "git %s\\n" "$*" >> calls; printf "%s\\n" $EARLIER_COMMITS;; esac; }',
      'docker() { printf "docker %s\\n" "$*" >> calls; [ "$2" = build ] || { [ -n "$EARLIER_IMAGE" ] && [ "$4" = "$EARLIER_IMAGE" ]; }; }',
    ].join("\n");
    const { status, stderr, output, calls } = runRecoveryStep("build-image", "Build release image", stubs, {
      DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK: "chase-sets",
      PLATFORM_IMAGE_REPOSITORY: "chase-sets-platform",
      STAGING_RECOVERY_ONLY: "false",
      EARLIER_COMMITS: ["b", "c", "d"].map((digit) => digit.repeat(40)).join(" "),
      EARLIER_IMAGE: present ? second : "",
    });
    expect(status, stderr).toBe(0);
    expect(output).toContain("built=true");
    expect(calls).toContain("git rev-list --first-parent --skip=1 --max-count=12 HEAD");
    expect(calls).toContain(`inspect ${first}`);
    const cache = present ? `--cache-from type=registry,ref=${second} ` : "";
    expect(calls).toContain(`docker buildx build --pull ${cache}--cache-to type=inline --load `);
    expect(calls.includes(`inspect ${third}`)).toBe(!present);
  });

  it.each([
    { label: "the nearest main release's image", present: true, fetchStatus: 0 },
    { label: "nothing when no release image exists", present: false, fetchStatus: 0 },
    { label: "nothing when the earlier commits cannot be fetched", present: false, fetchStatus: 1 },
  ])("builds a preview image from $label as cache", ({ present, fetchStatus }) => {
    const repository = "registry.digitalocean.com/chase-sets/chase-sets-platform";
    const [first, second, third] = ["b", "c", "d"].map((digit) => `${repository}:${digit.repeat(40)}`);
    const stubs = [
      'doctl() { [ "$1 $2" = "registry get" ] && printf "chase-sets"; return 0; }',
      "node() { return 0; }",
      'git() { printf "git %s\\n" "$*" >> calls; case "$1" in fetch) return "$FETCH_STATUS";; rev-list) printf "%s\\n" $EARLIER_COMMITS;; esac; }',
      'docker() { printf "docker %s\\n" "$*" >> calls; [ "$2" = build ] || [ "${5:-}" = "--format" ] || { [ -n "$EARLIER_IMAGE" ] && [ "$4" = "$EARLIER_IMAGE" ]; }; }',
    ].join("\n");
    const preview = parse(platformPrWorkflow).jobs["preview-deploy-smoke"];
    const { status, stderr, output, calls } = runRecoveryStep(preview, "Build and push platform image", stubs, {
      DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK: "chase-sets",
      PLATFORM_IMAGE_REPOSITORY: "chase-sets-platform",
      TF_VAR_platform_image_tag: "pr-1-head",
      RUNNER_TEMP: ".",
      GITHUB_SHA: "e".repeat(40),
      FETCH_STATUS: String(fetchStatus),
      EARLIER_COMMITS: fetchStatus === 0 ? ["b", "c", "d"].map((digit) => digit.repeat(40)).join(" ") : "",
      EARLIER_IMAGE: present ? second : "",
    });
    expect(status, stderr).toBe(0);
    expect(output).toContain(`image=${repository}:pr-1-head`);
    expect(calls).toContain(`git fetch --quiet --no-tags --depth=13 origin ${"e".repeat(40)}`);
    expect(calls).toContain("git rev-list --first-parent --skip=1 --max-count=12 HEAD");
    const cache = present ? second : `${repository}:none`;
    expect(calls).toContain(
      `docker buildx build --pull --cache-from type=registry,ref=${cache} --push --tag ${repository}:pr-1-head .`,
    );
    expect(calls.includes(`inspect ${first}`)).toBe(fetchStatus === 0);
    expect(calls.includes(`inspect ${third}`)).toBe(fetchStatus === 0 && !present);
  });

  it("ends the image builds without installing the workspace or removing the builder", () => {
    for (const id of ["build-image", "build-corten-pilot-images"]) {
      const steps = jobs[id].steps;
      // The boot smoke starts the image, and the registry and incident scripts need only Node.
      expect(
        steps.some((step) => step.uses === "./.github/actions/setup-pnpm-workspace"),
        id,
      ).toBe(false);
      const builders = steps.filter((step) => step.uses?.startsWith("docker/setup-buildx-action@"));
      expect(builders, id).toHaveLength(2);
      for (const builder of builders) expect(builder.with.cleanup, id).toBe(false);
      expect(jobs[id]["runs-on"], id).toBe("ubuntu-latest");
    }
  });

  it("lets a release take the native host and the Corten apps from an earlier image", () => {
    // Without --link, a copy's cache key includes every source layer below it, so nothing is reused.
    const copies = ["Dockerfile", "Dockerfile.corten-app"].flatMap((file) =>
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((line) => /^COPY .*--from=(?:category-host|build-(?:admin|marketplace|public)) /.test(line)),
    );
    expect(copies).toHaveLength(5);
    for (const copy of copies) expect(copy).toMatch(/^COPY --link /);
    // The deepest lookup needs its commits in the checkout.
    for (const job of ["build-image", "build-corten-pilot-images"]) {
      expect(jobs[job].steps[0].with["fetch-depth"], job).toBe(13);
    }
  });

  it.each([
    ["deploy-staging", "Verify immutable active release image"],
    ["deploy-production", "Verify promoted platform runtime image"],
  ])("pins %s to one successful registry read matching the staged digest", (job, name) => {
    const image = "registry.digitalocean.com/synthetic/platform:release";
    const stubs = [
      'doctl() { case "$1 $2" in "registry get") echo synthetic;; "registry login") :;; *) return 90;; esac; }',
      'docker() { echo "$*" >> calls; printf "%s" "$ACTUAL_DIGEST"; return "$INSPECT_STATUS"; }',
    ].join("\n");
    const run = (actual, status) =>
      runRecoveryStep(job, name, stubs, {
        GITHUB_ENV: "env",
        ACTIVE_RELEASE_IMAGE: image,
        ACTIVE_RELEASE_IMAGE_DIGEST: digests[0],
        PLATFORM_IMAGE_REPOSITORY: "platform",
        TF_VAR_platform_image_tag: "release",
        TF_VAR_platform_image_digest: digests[0],
        STAGING_RECOVERY_ONLY: "false",
        ACTUAL_DIGEST: actual,
        INSPECT_STATUS: String(status),
      });
    const matched = run(digests[0], 0);
    expect(matched.status).toBe(0);
    expect(matched.calls).toBe(`buildx imagetools inspect ${image} --format {{.Manifest.Digest}}\n`);
    expect(matched.output).toBe(`image=${image}\ndigest=${digests[0]}\n`);
    for (const refused of [run("", 0), run(digests[1], 0), run(digests[0], 1)]) {
      expect(refused.status).toBe(1);
      expect(refused.output).toBe("");
    }
  });

  it("checks actual platform and pilot references before allowing any staging mutation", () => {
    const prefix = "registry.digitalocean.com/chase-sets/chase-sets-corten";
    const env = {
      RELEASE_COMMIT: recovery.release_ref,
      AUTOMATIC_RELEASE: "false",
      RELEASE_IMAGE_DIGEST: digests[0],
      RECOVERY_PLATFORM_DIGEST: digests[0],
      RECOVERY_ADMIN_DIGEST: digests[1],
      RECOVERY_MARKETPLACE_DIGEST: digests[2],
      RECOVERY_PUBLIC_DIGEST: digests[3],
      CORTEN_ADMIN_IMAGE: `${prefix}-admin:${recovery.release_ref}@${digests[1]}`,
      CORTEN_MARKETPLACE_IMAGE: `${prefix}-marketplace:${recovery.release_ref}@${digests[2]}`,
      CORTEN_PUBLIC_IMAGE: `${prefix}-public:${recovery.release_ref}@${digests[3]}`,
    };
    const run = (selected) =>
      runRecoveryStep("deploy-staging", "Activate immutable release before staging mutation", "", selected);
    expect(run(env).output).toContain(`active_image_digest=${digests[0]}`);
    for (const override of [
      { RELEASE_IMAGE_DIGEST: digests[1] },
      { CORTEN_ADMIN_IMAGE: "" },
      { CORTEN_MARKETPLACE_IMAGE: env.CORTEN_PUBLIC_IMAGE },
      { CORTEN_PUBLIC_IMAGE: env.CORTEN_PUBLIC_IMAGE.replace(recovery.release_ref, "f".repeat(40)) },
    ]) {
      const refused = run({ ...env, ...override });
      expect(refused.status).toBe(1);
      expect(refused.output).toBe("");
    }
    const ordinary = { ...env, STAGING_RECOVERY_ONLY: "false" };
    expect(run(ordinary).output).toContain(`active_image_digest=${digests[0]}`);
    for (const name of ["CORTEN_ADMIN_IMAGE", "CORTEN_MARKETPLACE_IMAGE", "CORTEN_PUBLIC_IMAGE"]) {
      const refused = run({ ...ordinary, [name]: "" });
      expect(refused.status).toBe(1);
      expect(refused.output).toBe("");
      expect(refused.stderr).toContain(`no immutable ${name} reference`);
    }
  });

  it.each(["failure", "cancelled"])("blocks deploy on a Corten %s and still admits the incident job", (result) => {
    const failed = {
      ...needs,
      "build-corten-pilot-images": jobResult(result),
      "deploy-staging": jobResult("skipped"),
    };
    expect(admitted("deploy-staging", inputs)).toBe(true);
    expect(admitted("deploy-staging", inputs, failed)).toBe(false);
    expect(admitted("deploy-production", inputs, failed)).toBe(false);
    expect(admitted("notify-production-deploy-incident", inputs, failed)).toBe(true);
    expect(admitted("notify-production-deploy-incident", recovery, failed)).toBe(false);
  });

  const classifyDeploy = (results) => {
    const classify = jobs["notify-production-deploy-incident"].steps.find(({ id }) => id === "classify_deploy_outcome");
    const names = [
      "CORTEN_IMAGE_RECEIPTS_RESULT",
      "CORTEN_IMAGE_RESULT",
      "CORTEN_GC_REFUSAL",
      "DEPLOY_STAGING_RESULT",
      "DEPLOY_PRODUCTION_RESULT",
      "BUILD_IMAGE_RESULT",
      "RESOLVE_RELEASE_RESULT",
      "RECORD_STAGING_HEALTH_RESULT",
      "STAGING_APPLIED",
      "STAGING_DEPLOYED",
      "STAGING_SUPERSEDED",
    ];
    const env = Object.fromEntries(names.map((name) => [name, evalExpression(classify.env[name], inputs, results)]));
    return classifyPlatformDeployRun(parsePlatformDeployIncidentOptions([], env));
  };

  it.each(["staging", "production"].flatMap((boundary) => Object.keys(cortenReceipts).map((key) => [boundary, key])))(
    "rejects absent %s receipt %s at job admission and fails visibly",
    (boundary, key) => {
      const producer = boundary === "staging" ? "build-corten-pilot-images" : "deploy-staging";
      const outputs = { ...needs[producer].outputs };
      delete outputs[key];
      const results = {
        ...needs,
        "deploy-staging": boundary === "staging" ? jobResult("skipped") : needs["deploy-staging"],
        [producer]: jobResult("success", outputs),
      };
      const deploy = `deploy-${boundary}`;
      expect(admitted(deploy, inputs)).toBe(true);
      expect(admitted(deploy, inputs, results)).toBe(false);
      if (boundary === "staging") expect(admitted("deploy-production", inputs, results)).toBe(false);
      else expect(admitted("deploy-staging", inputs, results)).toBe(true);

      const guard = "check-corten-image-receipts";
      expect(admitted(guard, inputs, results)).toBe(true);
      const [step] = jobs[guard].steps;
      const failed = spawnSync(operatorBash, ["-e", "-c", step.run], {
        encoding: "utf8",
        env: {
          ...process.env,
          ...Object.fromEntries(
            Object.entries(step.env).map(([name, expr]) => [name, evalExpression(expr, inputs, results)]),
          ),
        },
      });
      expect(failed.error).toBeUndefined();
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain(`::error::${boundary}`);
      expect(admitted("notify-production-deploy-incident", inputs, results)).toBe(false);
      const reported = { ...results, [guard]: jobResult("failure") };
      expect(admitted("notify-production-deploy-incident", inputs, reported)).toBe(true);
      expect(admitted("notify-production-deploy-incident", recovery, reported)).toBe(false);
      expect(classifyDeploy(reported)).toMatchObject({
        action: "create-or-update",
        noOp: false,
        rootCauseCode: "unknown",
        affectedComponent: "corten-images",
        phase: "corten-image-receipts",
        providerReason: "No provider reason was captured.",
      });
    },
  );

  it("keeps healthy, no-deploy, recovery and deferred receipt checks neutral", () => {
    const guard = "check-corten-image-receipts";
    expect(admitted("deploy-staging", inputs)).toBe(true);
    expect(admitted("deploy-production", inputs)).toBe(true);
    const noDeploy = {
      ...needs,
      "resolve-release": jobResult("success", { deployment_required: "false" }),
      "build-image": jobResult("skipped"),
      "build-corten-pilot-images": jobResult("skipped"),
      "deploy-staging": jobResult("skipped"),
    };
    const deferred = {
      ...needs,
      "deploy-staging": jobResult("success", { deployed: "false", applied: "false", superseded: "true" }),
      "record-staging-release-health": jobResult("success"),
    };
    const recovered = {
      ...needs,
      "deploy-staging": jobResult("success", stagingOutputs(recovery, { deployed: "true", applied: "true" })),
    };
    const retainedStaging = { ...needs, "build-corten-pilot-images": jobResult("success") };
    expect(admitted("deploy-staging", inputs, noDeploy)).toBe(false);
    expect(admitted("deploy-production", inputs, noDeploy)).toBe(false);
    expect(admitted("deploy-production", inputs, deferred)).toBe(false);
    expect(admitted("deploy-staging", recovery, recovered)).toBe(true);
    expect(admitted("deploy-production", recovery, recovered)).toBe(false);
    expect(admitted("deploy-production", inputs, retainedStaging)).toBe(true);
    for (const results of [needs, noDeploy, retainedStaging]) {
      expect(admitted(guard, inputs, results)).toBe(false);
      expect(admitted("notify-production-deploy-incident", inputs, results)).toBe(false);
    }
    expect(admitted(guard, recovery, recovered)).toBe(false);
    expect(admitted(guard, inputs, deferred)).toBe(false);
    expect(admitted("notify-production-deploy-incident", inputs, deferred)).toBe(true);
    expect(classifyDeploy(deferred)).toMatchObject({
      action: "close",
      noOp: true,
      rootCauseCode: "superseded-pre-mutation",
    });
  });

  it("passes admission evidence from any failed Corten leg to the incident classifier", () => {
    const classify = jobs["notify-production-deploy-incident"].steps.find(
      (step) => step.id === "classify_deploy_outcome",
    );
    for (const pilot of ["admin", "marketplace", "public"]) {
      const key = `corten_${pilot}_gc_refusal`;
      expect(jobs["build-corten-pilot-images"].outputs[key]).toBe(`\${{ steps.corten_gc_refusal.outputs.${key} }}`);
      const failed = { ...needs, "build-corten-pilot-images": jobResult("failure", { [key]: "running" }) };
      expect(evalExpression(classify.env.CORTEN_IMAGE_RESULT, inputs, failed)).toBe("failure");
      expect(evalExpression(classify.env.CORTEN_GC_REFUSAL, inputs, failed)).toBe("running");
    }
    expect(evalExpression(classify.env.CORTEN_GC_REFUSAL, inputs)).toBe("");
  });

  it("runs only no-op plans in staging recovery and keeps normal infrastructure steps", () => {
    const terraform = 'terraform() { printf "%s\\n" "$*" >> calls; return "$PLAN_EXIT"; }';
    for (const name of ["Terraform apply staging environment DNS", "Terraform plan"]) {
      for (const [code, expected] of [
        ["0", 0],
        ["1", 1],
        ["2", 1],
      ]) {
        const result = runRecoveryStep("deploy-staging", name, terraform, { PLAN_EXIT: code });
        expect(result.status).toBe(expected);
        expect(result.calls).toBe("plan -input=false -lock=false -detailed-exitcode\n");
      }
    }
    const steps = jobs["deploy-staging"].steps;
    for (const name of [
      "Terraform apply",
      "Apply staging ingress-nginx forwarded-header policy",
      "Converge staging preview DNS-01 token and renewal",
      "Install Argo Rollouts controller and CRDs for staging",
      "Deploy staging Kubernetes release",
      "Smoke check",
    ]) {
      const step = steps.find((candidate) => candidate.name === name);
      const env = { SHOULD_DEPLOY: "true", ARGO_ROLLOUTS_ENABLED: "true" };
      expect(evalExpression(step.if, inputs, needs, {}, env)).toBe(true);
      expect(evalExpression(step.if, recovery, needs, {}, env)).toBe(
        name === "Deploy staging Kubernetes release" || name === "Smoke check",
      );
    }
  });

  it("refuses recovery digests outside staging mode without notifying production", () => {
    const failedResolve = {
      ...Object.fromEntries(Object.keys(needs).map((job) => [job, jobResult("skipped")])),
      "resolve-release": jobResult("failure"),
    };
    expect(admitted("notify-production-deploy-incident", inputs, failedResolve)).toBe(true);
    for (const [input, job] of [
      ["reconcile_marker_only", "reconcile-production-marker"],
      ["decommission_plan_only", "decommission-live-plan"],
    ]) {
      const mistaken = { ...inputs, [input]: true, staging_recovery_image_digests: digests.join(",") };
      expect(admitted("resolve-release", mistaken)).toBe(true);
      expect(evalExpression(validation.if, mistaken)).toBe(true);
      expect(admitted(job, mistaken)).toBe(false);
      expect(admitted("notify-production-deploy-incident", mistaken, failedResolve), input).toBe(false);
    }
  });

  it("deploys and diagnoses staging but never admits production, on success or failure", () => {
    expect(matrixEnvironments(recovery)).toEqual(["staging"]);
    for (const job of [
      "resolve-release",
      "deployment-contract-preflight",
      "build-image",
      "build-corten-pilot-images",
      "deploy-staging",
    ]) {
      expect(admitted(job, recovery), job).toBe(true);
    }
    const ready = {
      ...needs,
      "deploy-staging": jobResult("success", stagingOutputs(recovery, { deployed: "true", applied: "true" })),
    };
    expect(ready["deploy-staging"].outputs).toEqual({ deployed: "false", applied: "true" });
    const failed = {
      ...ready,
      "deploy-staging": jobResult("failure", stagingOutputs(recovery, {})),
      "deploy-production": jobResult("failure", { rollback_result: "failure" }),
    };
    expect(admitted("record-staging-release-health", recovery, ready)).toBe(false);
    expect(admitted("record-staging-release-health", recovery, failed)).toBe(true);
    for (const state of [
      ready,
      failed,
      { ...ready, "deploy-production": jobResult("success") },
      { ...ready, "resolve-release": jobResult("success", { deployment_required: "false" }) },
    ]) {
      for (const job of [
        "deploy-production",
        "reconcile-managed-postgres-ca-production",
        "dispatch-ephemeral-verification",
        "notify-production-deploy-incident",
        "notify-production-rollback-incident",
        "close-resolved-deploy-incidents",
      ]) {
        expect(admitted(job, recovery, state), job).toBe(false);
      }
    }
    expect(resolve.steps.find((step) => step.id === "dispatch_contract").run).toContain(
      "node ./scripts/release-dispatch-contract.mjs",
    );
    expect(resolve.steps.find((step) => step.name === "Validate release checks").run).toContain(
      'required_check="PR Required"',
    );
    expect(resolve.steps.find((step) => step.name === "Known Failure Guard").run).toContain(
      '--circuit-reason "$DELIVERY_CIRCUIT_REASON"',
    );
    expect(evalExpression(resolve.steps.find((step) => step.id === "recovery_mode").if, recovery)).toBe(false);
    expect(
      Object.entries(jobs)
        .filter(([, job]) => job.steps?.some((step) => step.with?.name === "promoted-release"))
        .map(([name]) => name),
    ).toEqual(["deploy-production"]);
  });

  it("keeps blocking staging smoke without dispatching advisory evidence in recovery mode", () => {
    const steps = jobs["deploy-staging"].steps;
    const dispatch = steps.find((step) => step.name === "Dispatch advisory staging evidence");
    const smoke = steps.find((step) => step.name === "Smoke check");
    const enabled = (step, selected, shouldDeploy) =>
      evalExpression(step.if, selected, needs, {}, { SHOULD_DEPLOY: shouldDeploy });

    expect(smoke["continue-on-error"] ?? false).toBe(false);
    expect(enabled(smoke, recovery, "true")).toBe(true);
    expect(enabled(dispatch, recovery, "true")).toBe(false);
    for (const selected of [
      { ...inputs, dispatch_source: "automatic" },
      { ...inputs, dispatch_source: "manual" },
      { ...inputs, staging_recovery_only: undefined },
    ]) {
      expect(enabled(dispatch, selected, "true")).toBe(true);
      expect(enabled(smoke, selected, "true")).toBe(true);
      expect(enabled(dispatch, selected, "false")).toBe(false);
      expect(enabled(smoke, selected, "false")).toBe(false);
    }
  });

  it("reports a production rollback that stopped before writing its result as a failed rollback", () => {
    const production = jobs["deploy-production"];
    const rollbackStep = production.steps.find((step) => step.id === "production_rollback");
    // The revocation check runs before the step writes any output, so its refusal leaves no result behind.
    expect(rollbackStep.run.indexOf("agent-grant-revocation-release.mjs check-rollback")).toBeGreaterThan(-1);
    expect(rollbackStep.run.indexOf("agent-grant-revocation-release.mjs check-rollback")).toBeLessThan(
      rollbackStep.run.indexOf("GITHUB_OUTPUT"),
    );
    const target = "b".repeat(40);
    const reported = (outcome, written = {}) => {
      const steps = {
        production_rollback: { outcome, outputs: new Proxy(written, { get: (outputs, key) => outputs[key] ?? "" }) },
        rollback_target: { outputs: { last_known_good_commit: target } },
      };
      return Object.fromEntries(
        ["rollback_result", "rollback_target_commit"].map((name) => [
          name,
          evalExpression(production.outputs[name], inputs, needs, steps),
        ]),
      );
    };
    const written = { result: "success", rollback_target_commit: target };
    const cases = [
      ["", {}, { rollback_result: "not-attempted", rollback_target_commit: "" }],
      ["skipped", {}, { rollback_result: "not-attempted", rollback_target_commit: "" }],
      ["failure", {}, { rollback_result: "failure", rollback_target_commit: target }],
      ["cancelled", {}, { rollback_result: "failure", rollback_target_commit: target }],
      ["success", written, { rollback_result: "success", rollback_target_commit: target }],
      ["success", { ...written, result: "failure" }, { rollback_result: "failure", rollback_target_commit: target }],
      ["failure", { ...written, result: "unknown" }, { rollback_result: "unknown", rollback_target_commit: target }],
    ];
    for (const [outcome, outputs, expected] of cases) {
      const observed = reported(outcome, outputs);
      expect(observed, `${outcome || "not reached"} ${JSON.stringify(outputs)}`).toEqual(expected);
      const state = { ...needs, "deploy-production": jobResult("failure", observed) };
      expect(admitted("notify-production-rollback-incident", inputs, state), outcome).toBe(
        expected.rollback_result === "failure",
      );
      expect(admitted("notify-production-rollback-incident", recovery, state), outcome).toBe(false);
    }
  });

  it("preserves the default-off deploy, emergency, marker, decommission and CA branches", () => {
    expect(matrixEnvironments(inputs)).toEqual(["staging", "production"]);
    const omitted = { ...inputs, staging_recovery_only: undefined };
    expect(matrixEnvironments(omitted)).toEqual(["staging", "production"]);
    expect(admitted("deploy-production", omitted)).toBe(true);
    for (const dispatch_source of ["automatic", "manual", "recovery", "emergency"]) {
      const selected = { ...inputs, dispatch_source, emergency_release: dispatch_source === "emergency" };
      expect(admitted("resolve-release", selected)).toBe(true);
      expect(evalExpression(validation.if, selected)).toBe(false);
      expect(admitted("deploy-staging", selected)).toBe(true);
      expect(stagingOutputs(selected, { applied: "true", deployed: "true" })).toEqual({
        applied: "true",
        deployed: "true",
      });
      expect(admitted("deploy-production", selected)).toBe(true);
      expect(evalExpression(resolve.steps.find((step) => step.id === "recovery_mode").if, selected)).toBe(true);
    }
    for (const [input, job] of [
      ["reconcile_marker_only", "reconcile-production-marker"],
      ["decommission_plan_only", "decommission-live-plan"],
    ]) {
      const selected = { ...inputs, [input]: true };
      expect(admitted(job, selected)).toBe(true);
      expect(admitted("resolve-release", selected)).toBe(false);
    }
    const noDeploy = { ...needs, "resolve-release": jobResult("success", { deployment_required: "false" }) };
    expect(admitted("reconcile-managed-postgres-ca-staging", inputs, noDeploy)).toBe(true);
    expect(admitted("reconcile-managed-postgres-ca-production", inputs, noDeploy)).toBe(true);
    expect(admitted("reconcile-managed-postgres-ca-staging", recovery, noDeploy)).toBe(false);
    const promoted = { ...needs, "deploy-production": jobResult("success") };
    expect(admitted("dispatch-ephemeral-verification", inputs, promoted)).toBe(true);
    expect(admitted("close-resolved-deploy-incidents", inputs, promoted)).toBe(true);
  });

  const buildJobs = ["build-image", "build-corten-pilot-images"];
  it.each([
    {
      label: "a normal release",
      jobs: [
        "resolve-release",
        "deployment-contract-preflight",
        ...buildJobs,
        "deploy-staging",
        "deploy-production",
        "dispatch-ephemeral-verification",
        "close-resolved-deploy-incidents",
      ],
    },
    {
      label: "a staging recovery",
      selected: recovery,
      jobs: ["resolve-release", "deployment-contract-preflight", ...buildJobs, "deploy-staging"],
    },
    {
      label: "a release with nothing to deploy",
      deploymentRequired: "false",
      jobs: ["resolve-release", "reconcile-managed-postgres-ca-staging", "reconcile-managed-postgres-ca-production"],
    },
    {
      label: "a marker-only recovery",
      selected: { ...inputs, reconcile_marker_only: true },
      jobs: ["reconcile-production-marker"],
    },
    // From here on the preflight has not passed: images may build, but nothing may reach an environment.
    ...["failure", "cancelled"].flatMap((preflight) => [
      {
        label: `release, preflight ${preflight}`,
        preflight,
        jobs: [
          "resolve-release",
          "deployment-contract-preflight",
          ...buildJobs,
          "record-staging-release-health",
          "notify-production-deploy-incident",
        ],
      },
      {
        label: `recovery, preflight ${preflight}`,
        selected: recovery,
        preflight,
        jobs: ["resolve-release", "deployment-contract-preflight", ...buildJobs, "record-staging-release-health"],
      },
    ]),
    {
      label: "release, preflight skipped",
      preflight: "skipped",
      jobs: ["resolve-release", ...buildJobs, "record-staging-release-health"],
    },
  ])("starts exactly the expected jobs: $label", ({ selected = inputs, preflight, deploymentRequired, jobs }) => {
    const forced = preflight ? { "deployment-contract-preflight": preflight } : {};
    expect(startedJobs(selected, { deploymentRequired, forced }).sort()).toEqual([...jobs].sort());
  });
});

const productionMarkerRecoveryAction = readFileSync(
  resolve(".github/actions/production-marker-recovery-context/action.yml"),
  "utf8",
);
const platformProductionStaleHelmRecoveryWorkflow = readFileSync(
  resolve(".github/workflows/platform-production-stale-helm-recovery.yml"),
  "utf8",
);
const exportManagedPostgresAuthorityAction = readFileSync(
  resolve(".github/actions/export-managed-postgres-authority/action.yml"),
  "utf8",
);
const platformReleaseCandidateWorkflow = readFileSync(
  resolve(".github/workflows/platform-release-candidate.yml"),
  "utf8",
);
const platformStagingAdvisoryEvidenceWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-advisory-evidence.yml"),
  "utf8",
);
const platformPrWorkflow = readFileSync(resolve(".github/workflows/platform-pr.yml"), "utf8");
const playwrightConfig = readFileSync(resolve("playwright.config.ts"), "utf8");
const platformCoverageWorkflow = readFileSync(resolve(".github/workflows/platform-coverage.yml"), "utf8");
const platformDoksFoundationWorkflow = readFileSync(resolve(".github/workflows/platform-doks-foundation.yml"), "utf8");
const doksFoundationMain = readFileSync(resolve("infrastructure/digitalocean/doks/main.tf"), "utf8");
const doksFoundationLocals = readFileSync(resolve("infrastructure/digitalocean/doks/locals.tf"), "utf8");
const doksFoundationVariables = readFileSync(resolve("infrastructure/digitalocean/doks/variables.tf"), "utf8");
const doksFoundationReadme = readFileSync(resolve("infrastructure/digitalocean/doks/README.md"), "utf8");
const doksFoundationAuthority = readFileSync(resolve(".github/authority/platform-doks-foundation/apply.json"), "utf8");
const platformKubernetesDeploymentScript = readFileSync(resolve("scripts/platform-kubernetes-deployment.mjs"), "utf8");
const renderPlatformHelmValuesScript = readFileSync(resolve("scripts/render-platform-helm-values.mjs"), "utf8");
const platformRuntimeValues = readFileSync(resolve("infrastructure/helm/platform/runtime-values.json"), "utf8");
const previewPostgresTemplate = readFileSync(
  resolve("infrastructure/helm/platform/templates/preview-postgres.yaml"),
  "utf8",
);
const platformPreviewCleanupWorkflow = readFileSync(resolve(".github/workflows/platform-preview-cleanup.yml"), "utf8");
const platformPreviewCleanupWorker = readFileSync(
  resolve(".github/workflows/platform-preview-cleanup-worker.yml"),
  "utf8",
);
const platformStagingResetWorkflow = readFileSync(resolve(".github/workflows/platform-staging-reset.yml"), "utf8");
const platformDigitalOceanDriftDigestWorkflow = readFileSync(
  resolve(".github/workflows/platform-digitalocean-drift-digest.yml"),
  "utf8",
);
const platformCatalogAssetsStateRepairWorkflow = readFileSync(
  resolve(".github/workflows/platform-catalog-assets-state-repair.yml"),
  "utf8",
);
const platformEmergencyRecoveryWorkflow = readFileSync(
  resolve(".github/workflows/platform-emergency-recovery.yml"),
  "utf8",
);
const platformProductionRestorePointCleanupWorkflow = readFileSync(
  resolve(".github/workflows/platform-production-restore-point-cleanup.yml"),
  "utf8",
);
const platformRegistryCleanupWorkflow = readFileSync(
  resolve(".github/workflows/platform-registry-cleanup.yml"),
  "utf8",
);
const platformRollbackReadinessWorkflow = readFileSync(
  resolve(".github/workflows/platform-rollback-readiness.yml"),
  "utf8",
);
const platformTerraformStateSnapshotWorkflow = readFileSync(
  resolve(".github/workflows/platform-terraform-state-snapshot.yml"),
  "utf8",
);
const platformDatabaseRestoreDrillWorkflow = readFileSync(
  resolve(".github/workflows/platform-database-restore-drill.yml"),
  "utf8",
);
const platformPostgresGrowthEvidenceWorkflow = readFileSync(
  resolve(".github/workflows/platform-postgres-growth-evidence.yml"),
  "utf8",
);
const platformStagingRollbackDrillWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-rollback-drill.yml"),
  "utf8",
);
const platformStagingHelmRecoveryWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-helm-recovery.yml"),
  "utf8",
);
const platformPreviewWildcardTlsWorkflow = readFileSync(
  resolve(".github/workflows/platform-preview-wildcard-tls.yml"),
  "utf8",
);
const platformStagingBootstrapHookDrillWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-bootstrap-hook-drill.yml"),
  "utf8",
);
const platformHelmStagingValues = readFileSync(resolve("infrastructure/helm/platform/values.staging.yaml"), "utf8");
const digitaloceanPlatformRunbook = readFileSync(resolve("docs/runbooks/digitalocean-platform-deployment.md"), "utf8");
const doksPlatformOperationsRunbook = readFileSync(resolve("docs/runbooks/doks-platform-operations.md"), "utf8");
const productionPgBouncerSessionSafety = readFileSync(
  resolve("docs/architecture/production-pgbouncer-session-safety.md"),
  "utf8",
);
const deployableProfileDatabaseCompanion = readFileSync(
  resolve("docs/architecture/deployable-profile-database-companion.md"),
  "utf8",
);
const marketplaceProviderProofStatusWorkflow = readFileSync(
  resolve(".github/workflows/marketplace-provider-proof-status.yml"),
  "utf8",
);
const platformStagingWakeDrillsWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-wake-drills.yml"),
  "utf8",
);
const platformStagingRouteMatrixEvidenceWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-route-matrix-evidence.yml"),
  "utf8",
);
const platformRepresentativeWorkflow = readFileSync(
  resolve(".github/workflows/platform-staging-representative-commerce-state.yml"),
  "utf8",
);

function occurrenceCount(source, needle) {
  return source.split(needle).length - 1;
}

function hasSpacesBackendCredentials(source) {
  return (
    source.includes("AWS_ACCESS_KEY_ID: ${{ secrets.SPACES_ACCESS_ID }}") &&
    source.includes("AWS_SECRET_ACCESS_KEY: ${{ secrets.SPACES_SECRET_KEY }}")
  );
}

function expectGuardedTerraformResource(source, resourceType, resourceName) {
  const declaration = `resource "${resourceType}" "${resourceName}" {`;
  const start = source.indexOf(declaration);
  expect(start).toBeGreaterThanOrEqual(0);

  const nextBlockStart =
    [
      source.indexOf("\nresource ", start + declaration.length),
      source.indexOf("\ncheck ", start + declaration.length),
      source.indexOf("\nmoved ", start + declaration.length),
    ]
      .filter((index) => index >= 0)
      .sort((left, right) => left - right)[0] ?? source.length;
  const resource = source.slice(start, nextBlockStart);

  expect(resource).toContain("lifecycle {");
  expect(resource).toContain("prevent_destroy = true");
}

function listFilesRecursively(rootDir, prefix = "") {
  return readdirSync(rootDir, { withFileTypes: true })
    .flatMap((entry) => {
      const entryPath = join(rootDir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFilesRecursively(entryPath, relativePath) : [relativePath];
    })
    .sort((left, right) => left.localeCompare(right));
}

function expectTerraformAssignment(source, localName, expression) {
  expect(source).toMatch(new RegExp(`${localName}\\s+=\\s+${expression.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
}

describe("DigitalOcean platform runbook", () => {
  it("requires scheduled and operator refresh exclusion before arming the Catalog send window", () => {
    const sendWindow = digitaloceanPlatformRunbook
      .split(/### Supervised Catalog Provider-Send Window\r?\n/)[1]
      ?.split(/\r?\n### /)[0];
    expect(sendWindow).toBeDefined();
    expect(sendWindow).not.toMatch(/scheduled Provider Scope Refresh is inactive/i);
    expect(sendWindow).toContain(
      "scheduled Provider Scope Refresh remains enabled at its 900,000 ms (15-minute) default",
    );
    expect(sendWindow).toContain("Before arm, the host must exclude both scheduled and operator-dispatched refresh");
    expect(sendWindow).toContain("POST /provider-scope-discovery/refresh-schedule/:providerKey/pause");
    expect(sendWindow).toContain(
      "read back and verify their paused state via `GET /provider-scope-discovery/refresh-schedule`",
    );
    expect(sendWindow).toContain("reconcile already-claimed and in-flight refresh work");
    expect(sendWindow).toContain("A pause or absent interval variable alone is not drain proof");
    expect(sendWindow).toContain("Hold this exclusion through the protected interval");
    expect(sendWindow).toContain("resume only under the existing reconciled-cleanup authority");
    expect(sendWindow).toContain("Unknown refresh exclusion means STOP");
    expect(sendWindow).toContain("Platform Staging Bootstrap Hook Drill");
  });

  it("documents the database companion sequence for deployable profiles", () => {
    expect(digitaloceanPlatformRunbook).toContain(
      "Database lifecycle is a companion track to runtime profile migration, not a side effect of it.",
    );
    expect(digitaloceanPlatformRunbook).toContain("`provisioned_context_names`, `active_runtime_context_names`");
    expect(digitaloceanPlatformRunbook).toContain(
      "Topology/release-health evidence for profile migration must include",
    );
    expect(digitaloceanPlatformRunbook).toContain("projection rebuild for derived read models");

    expect(deployableProfileDatabaseCompanion).toContain(
      "Deployable profiles control which runtime slices are mounted",
    );
    expect(deployableProfileDatabaseCompanion).toContain(
      "Separate provisioned, active, and exposed context sets (#3223)",
    );
    expect(deployableProfileDatabaseCompanion).toContain("Publish profile-aware connection budget output (#3225)");
    expect(deployableProfileDatabaseCompanion).toContain(
      "Converge production query traffic onto managed transaction pools",
    );
    expect(deployableProfileDatabaseCompanion).toContain("projection rebuild, PITR/backups, or precreated fork");
  });
});

describe("Production PgBouncer session-safety audit", () => {
  it("distinguishes provisioned transaction pools from deployed routing and direct-only exceptions", () => {
    expect(productionPgBouncerSessionSafety).toContain("DigitalOcean transaction-mode PgBouncer pools");
    expect(productionPgBouncerSessionSafety).toContain("Staging uses pooled query URLs");
    expect(productionPgBouncerSessionSafety).toContain("--query-connection-mode");
    expect(productionPgBouncerSessionSafety).toContain("production follows the deployed exporter's query mode");
    expect(productionPgBouncerSessionSafety).toContain("SET LOCAL statement_timeout");
    expect(productionPgBouncerSessionSafety).toContain("idle_in_transaction_session_timeout");
    expect(productionPgBouncerSessionSafety).toContain("Context-owned durable/realtime waiters");
    expect(productionPgBouncerSessionSafety).toContain("DATABASE_URL_<CONTEXT>_WAITER");
    expect(productionPgBouncerSessionSafety).toContain("Projection wake relay source listeners");
    expect(productionPgBouncerSessionSafety).toContain("Direct-only and least-privilege; never transaction-pooled.");
    expect(productionPgBouncerSessionSafety).toContain(
      "Add Terraform-managed production transaction pools only for query-safe traffic.",
    );
    // The event-append lock is transaction-scoped and schema bootstrap stays direct.
    expect(productionPgBouncerSessionSafety).toContain("pg_advisory_xact_lock");
    expect(productionPgBouncerSessionSafety).toContain("schema bootstrap");
  });
});

function workflowStep(source, stepName) {
  const start = source.indexOf(`- name: ${stepName}`);
  expect(start).not.toBe(-1);

  const next = source.indexOf("\n      - name:", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

function resolveDoksTestJqPath() {
  const configured = process.env.DOKS_TEST_JQ_PATH?.trim();
  const jqPath = configured || execFileSync(operatorBash, ["-lc", "command -v jq"], { encoding: "utf8" }).trim();
  if (!jqPath) throw new Error("A real jq executable is required for the DOKS preflight control.");
  const version = spawnSync(operatorBash, ["-lc", `"${jqPath}" --version`], { encoding: "utf8" });
  if (version.status !== 0) throw new Error("The configured DOKS jq executable could not be run.");
  return jqPath;
}

function executeDoksPreflight({
  providerResponse,
  providerResponseText,
  providerReadFails = false,
  versionChange = "none",
  requestedVersion = "1.36.5-do.1",
  upgradesResponse = [],
  upgradesReadFails = false,
}) {
  const root = mkdtempSync(join(tmpdir(), "doks-preflight-control-"));
  const jqPath = resolveDoksTestJqPath();
  const preflightStep = workflowStep(platformDoksFoundationWorkflow, "Preflight DOKS version change");
  const runStart = preflightStep.indexOf("run: |\n");
  expect(runStart).not.toBe(-1);
  const run = preflightStep.slice(runStart + "run: |\n".length);
  const providerJson = (providerResponseText ?? JSON.stringify(providerResponse)).replaceAll("'", "'\\''");
  const doctlResponse = providerReadFails ? "return 1" : `printf '%s' '${providerJson}'`;
  const upgradesJson = JSON.stringify(upgradesResponse).replaceAll("'", "'\\''");
  const doctlUpgradesResponse = upgradesReadFails ? "return 1" : `printf '%s' '${upgradesJson}'`;
  const stubs = `
    date() { printf '2026-10-25T00:00:00Z'; }
    jq() {
      case "$1" in
        -n)
          JQ_CAPTURED_AT="$4" JQ_FILTER="$5" node -e 'const state = process.env.JQ_FILTER.includes("read-error") ? "read-error" : "absent"; console.log(JSON.stringify({ state, captured_at: process.env.JQ_CAPTURED_AT }));'
          ;;
        -r)
          JQ_FILTER="$2" node -e 'const fs = require("node:fs"); const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(process.env.JQ_FILTER === ".version" ? value.version : Array.isArray(value) ? value.length : 1);' "$3"
          ;;
        -ce|-e|.)
          "$DOKS_TEST_JQ_PATH" "$@"
          ;;
        --arg)
          JQ_CAPTURED_AT="$3" node -e 'const fs = require("node:fs"); const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const candidate = Array.isArray(value) ? value[0] : value; console.log(JSON.stringify({ state: "present", id: candidate.id, version: candidate.version, captured_at: process.env.JQ_CAPTURED_AT }));' "$5"
          ;;
      esac
    }
    terraform() {
      case "$1 $2" in
        'state list') printf 'digitalocean_kubernetes_cluster.platform\\n' ;;
        'output -raw') printf 'synthetic-cluster-id\\n' ;;
      esac
    }
    doctl() {
      if [[ "$1" == kubernetes && "$2" == cluster && "$3" == get ]]; then
        ${doctlResponse}
      elif [[ "$1" == kubernetes && "$2" == cluster && "$3" == get-upgrades ]]; then
        ${doctlUpgradesResponse}
      else
        return 1
      fi
    }
  `;
  try {
    const result = spawnSync(operatorBash, ["-c", `${stubs}\n${run}`], {
      cwd: root,
      env: {
        ...process.env,
        DOKS_TEST_JQ_PATH: jqPath,
        VERSION_CHANGE: versionChange,
        TF_VAR_kubernetes_version: requestedVersion,
        TF_VAR_environment: "staging",
      },
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    const artifactPath = join(root, "artifacts/doks-foundation/pre-apply-cluster.json");
    const upgradesArtifactPath = join(root, "artifacts/doks-foundation/get-upgrades.json");
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      artifact: existsSync(artifactPath) ? JSON.parse(readFileSync(artifactPath, "utf8")) : null,
      upgradesArtifact: existsSync(upgradesArtifactPath)
        ? JSON.parse(readFileSync(upgradesArtifactPath, "utf8"))
        : null,
    };
  } finally {
    if (!root.startsWith(join(tmpdir(), "doks-preflight-control-"))) throw new Error("Unexpected control cleanup root");
    rmSync(root, { recursive: true, force: true });
  }
}

function workflowEnvironmentExpression(step, variableName) {
  const match = step.match(new RegExp(`^\\s+${variableName}:\\s+(.+)$`, "m"));
  expect(match).not.toBeNull();
  return match[1];
}

function servedMarketplaceSmokeUploadViolations(step) {
  const expectedGate =
    "if: always() && env.SHOULD_DEPLOY != 'false' && env.TF_VAR_production_marketplace_served == 'true' && env.TF_VAR_production_marketplace_public_enabled != 'true'";
  const expectedPath = "artifacts/release-health/served-marketplace-smoke.json";
  const paths = [...step.matchAll(/^\s+path:\s*(\S+)\s*$/gm)].map((match) => match[1]);
  const violations = [];

  if (!step.includes(expectedGate)) violations.push("exact served-private posture gate");
  if (paths.length !== 1 || paths[0] !== expectedPath) violations.push("sole served smoke evidence path");
  if (!step.includes("if-no-files-found: error")) violations.push("fail-closed missing-file policy");

  return violations;
}

function evaluateRestorePointWorkflowExpression(expression, { eventName, emergencyRelease, restorePointRequired }) {
  const match = expression.match(/^\$\{\{\s*(.+?)\s*\}\}$/);
  expect(match).not.toBeNull();

  const javascriptExpression = match[1]
    .replaceAll("github.event_name", JSON.stringify(eventName))
    .replaceAll("inputs.emergency_release", JSON.stringify(emergencyRelease))
    .replaceAll(
      "needs.resolve-release.outputs.production_restore_point_required",
      JSON.stringify(restorePointRequired),
    );

  return Function(`"use strict"; return (${javascriptExpression});`)();
}

function workflowSteps(source, stepName) {
  const steps = [];
  const stepPattern = new RegExp(`- name: ${stepName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "gm");
  let match = stepPattern.exec(source);
  while (match) {
    const start = match.index;
    const next = source.indexOf("\n      - name:", start + 1);
    steps.push(next === -1 ? source.slice(start) : source.slice(start, next));
    match = stepPattern.exec(source);
  }
  expect(steps.length).toBeGreaterThan(0);
  return steps;
}

function terraformResourceBlock(source, type, name) {
  const marker = `resource "${type}" "${name}" {`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Terraform resource ${type}.${name} was not found.`);
  const nextResource = source.indexOf('\nresource "', start + marker.length);
  return source.slice(start, nextResource < 0 ? source.length : nextResource);
}

function carriesExactProviderCredentials(step) {
  return [
    "TF_VAR_digitalocean_token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}",
    "TF_VAR_spaces_access_id: ${{ secrets.SPACES_ACCESS_ID }}",
    "TF_VAR_spaces_secret_key: ${{ secrets.SPACES_SECRET_KEY }}",
  ].every((binding) => step.includes(binding));
}

function isExactManagedPostgresGrantTrustPlan(plan) {
  const changed = (plan.resource_changes ?? []).filter((resource) =>
    (resource.change?.actions ?? []).some((action) => !["no-op", "read"].includes(action)),
  );
  return (
    JSON.stringify(
      changed.map(({ address, type, provider_name: providerName, change }) => ({
        address,
        type,
        providerName,
        actions: change.actions,
      })),
    ) ===
    JSON.stringify([
      {
        address: "terraform_data.context_database_grants[0]",
        type: "terraform_data",
        providerName: "terraform.io/builtin/terraform",
        actions: ["delete", "create"],
      },
      {
        address: "terraform_data.wake_listener_database_grants[0]",
        type: "terraform_data",
        providerName: "terraform.io/builtin/terraform",
        actions: ["delete", "create"],
      },
    ])
  );
}

function productionMarketplacePlanFixture({ runtimeProfile, served, publicEnabled }) {
  const valid = !served || (runtimeProfile === "proof" && publicEnabled === false);
  const marketplaceServed = publicEnabled || (runtimeProfile === "proof" && served);
  return {
    valid,
    changedResources: marketplaceServed ? ['digitalocean_record.app_serving["marketplace"]'] : [],
    launchApprovalChecksRead: publicEnabled,
  };
}

function classifyProductionDecommissionState(state, publicEnabled) {
  const instances = (type, name) =>
    state.resources
      .filter((resource) => resource.type === type && resource.name === name)
      .flatMap((resource) => resource.instances ?? []);
  const marketplaceRecordPresent = instances("digitalocean_record", "app_serving").some(
    (instance) => instance.index_key === "marketplace",
  );
  const hasCheckoutPool = instances("digitalocean_database_connection_pool", "contexts").some(
    (instance) => instance.index_key === "checkout",
  );
  return {
    marketplaceServed: marketplaceRecordPresent && !publicEnabled,
    marketplacePublic: publicEnabled,
    runtimeProfile: publicEnabled ? "public" : hasCheckoutPool ? "proof" : "landing",
  };
}

function workflowJob(source, jobName) {
  const match = new RegExp(`(^|\\n)  ${jobName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`).exec(source);
  expect(match).not.toBeNull();

  const start = match.index + match[1].length;
  const rest = source.slice(start + 1);
  const next = rest.search(/\n  [A-Za-z0-9_-]+:/);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
}

function workflowJobCondition(source, jobName) {
  const lines = workflowJob(source, jobName).replaceAll("\r\n", "\n").split("\n");
  const ifIndex = lines.findIndex((line) => line.startsWith("    if: "));
  expect(ifIndex).not.toBe(-1);

  if (lines[ifIndex] !== "    if: >") {
    return lines[ifIndex].slice("    if: ".length).trim();
  }

  const expressionLines = [];
  for (const line of lines.slice(ifIndex + 1)) {
    if (/^    \S/.test(line)) {
      break;
    }
    if (line.trim()) {
      expressionLines.push(line.trim());
    }
  }
  return expressionLines.join(" ");
}

function productionReconciliationNeedsSuccessfulStaging(source) {
  const job = workflowJob(source, "reconcile-managed-postgres-ca-production").replaceAll("\r\n", "\n");
  return (
    job.includes("    needs:\n      - resolve-release\n      - reconcile-managed-postgres-ca-staging\n") &&
    workflowJobCondition(source, "reconcile-managed-postgres-ca-production").includes(
      "needs['reconcile-managed-postgres-ca-staging'].result == 'success'",
    ) &&
    !job.includes("always()")
  );
}

function dayAfterManagedPostgresCaJobsAreEligible(source, scope) {
  const stagingCondition = workflowJobCondition(source, "reconcile-managed-postgres-ca-staging");
  const productionCondition = workflowJobCondition(source, "reconcile-managed-postgres-ca-production");
  return (
    scope.deployRequired === false &&
    evaluateWorkflowBooleanExpression(stagingCondition, {
      "inputs.staging_recovery_only": false,
      "needs.resolve-release.outputs.deployment_required": "false",
    }) &&
    productionCondition.includes("needs.resolve-release.outputs.deployment_required != 'true'") &&
    productionCondition.includes("needs['reconcile-managed-postgres-ca-staging'].result == 'success'")
  );
}

function workflowPrerequisite(condition, outputName, jobName) {
  const outputToken = `needs['change-scope'].outputs.${outputName}`;
  const jobToken = `needs['${jobName}'].result == 'success'`;
  const outputIndex = condition.indexOf(outputToken);
  expect(outputIndex).not.toBe(-1);
  const start = condition.lastIndexOf("(", outputIndex);
  const end = condition.indexOf(")", condition.indexOf(jobToken, outputIndex));
  expect(start).not.toBe(-1);
  expect(end).not.toBe(-1);
  return condition.slice(start, end + 1);
}

function evaluateWorkflowBooleanExpression(expression, values) {
  let javascriptExpression = expression;
  for (const [token, value] of Object.entries(values).sort(([left], [right]) => right.length - left.length)) {
    javascriptExpression = javascriptExpression.replaceAll(token, JSON.stringify(value));
  }
  expect(javascriptExpression).not.toMatch(/\b(?:needs|github|contains)\b/);
  expect(javascriptExpression).toMatch(/^[\s()!&|='"a-z]+$/);
  return Function(`"use strict"; return (${javascriptExpression});`)();
}

function workflowShellFunction(source, functionName) {
  const normalized = source.replaceAll("\r\n", "\n");
  const marker = `          ${functionName}() {`;
  const start = normalized.indexOf(marker);
  expect(start).not.toBe(-1);
  const end = normalized.indexOf("\n          }", start);
  expect(end).not.toBe(-1);
  return normalized.slice(start, end + "\n          }".length);
}

function workflowRequiredCall(source, jobName) {
  const escapedName = jobName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(
    new RegExp(`^\\s+(require(?:_targeted_heavy|_heavy)?_job) "${escapedName}" "([^"]+)" "([^"]+)"$`, "m"),
  );
  expect(match).not.toBeNull();
  return { helper: match[1], resultArgument: match[2], requiredArgument: match[3], line: match[0].trim() };
}

function evaluateRequiredWorkflowCall(call, { templateValues, targetedHeavyRequired = false }) {
  const resolveArgument = (argument) => {
    const match = argument.match(/^\$\{\{\s*(.+?)\s*\}\}$/);
    expect(match).not.toBeNull();
    expect(templateValues).toHaveProperty(match[1]);
    return templateValues[match[1]];
  };
  const result = resolveArgument(call.resultArgument);
  const affected = resolveArgument(call.requiredArgument) === "true";
  const required = call.helper === "require_targeted_heavy_job" ? targetedHeavyRequired && affected : affected;
  return required ? result === "success" : result === "skipped" || result === "success";
}

function terraformServiceBlock(source, serviceName) {
  const start = source.indexOf(`name               = "${serviceName}"`);
  expect(start).not.toBe(-1);

  const nextService = source.indexOf("\n    service", start + 1);
  const nextDynamicService = source.indexOf('\n    dynamic "service"', start + 1);
  const nextWorker = source.indexOf("\n    worker", start + 1);
  const nextDynamicWorker = source.indexOf('\n    dynamic "worker"', start + 1);
  const nextJob = source.indexOf("\n    job", start + 1);
  const nextDynamicJob = source.indexOf('\n    dynamic "job"', start + 1);
  const nextIngress = source.indexOf("\n    ingress", start + 1);
  const candidates = [
    nextService,
    nextDynamicService,
    nextWorker,
    nextDynamicWorker,
    nextJob,
    nextDynamicJob,
    nextIngress,
  ].filter((index) => index !== -1);
  const end = candidates.length > 0 ? Math.min(...candidates) : source.length;
  return source.slice(start, end);
}

function terraformWorkerBlock(source, workerName) {
  const start = source.indexOf(`name               = "${workerName}"`);
  expect(start).not.toBe(-1);

  const nextWorker = source.indexOf("\n    worker", start + 1);
  const nextDynamicWorker = source.indexOf('\n    dynamic "worker"', start + 1);
  const nextJob = source.indexOf("\n    job", start + 1);
  const nextDynamicJob = source.indexOf('\n    dynamic "job"', start + 1);
  const nextIngress = source.indexOf("\n    ingress", start + 1);
  const candidates = [nextWorker, nextDynamicWorker, nextJob, nextDynamicJob, nextIngress].filter(
    (index) => index !== -1,
  );
  const end = candidates.length > 0 ? Math.min(...candidates) : source.length;
  return source.slice(start, end);
}

function terraformJobBlock(source, jobName) {
  const start = source.indexOf(`name               = "${jobName}"`);
  expect(start).not.toBe(-1);

  const nextJob = source.indexOf("\n    job", start + 1);
  const nextDynamicJob = source.indexOf('\n    dynamic "job"', start + 1);
  const nextIngress = source.indexOf("\n    ingress", start + 1);
  const candidates = [nextJob, nextDynamicJob, nextIngress].filter((index) => index !== -1);
  const end = candidates.length > 0 ? Math.min(...candidates) : source.length;
  return source.slice(start, end);
}

function terraformStringList(source, localName) {
  const match = new RegExp(`${localName}\\s+=\\s+\\[([\\s\\S]*?)\\]`).exec(source);
  expect(match).not.toBeNull();
  return [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
}

function hotRelaySourceContextsFromRegistry(source) {
  return [...source.matchAll(/registryEntry\(\{([\s\S]*?)\n  \}\),/g)]
    .flatMap((entry) => {
      const sourceContextName = /sourceContextName:\s*"([^"]+)"/.exec(entry[1])?.[1];
      const hotLane = /priorityLane:\s*"hot"/.test(entry[1]);
      const relayFanOut = /relayFanOut:\s*true/.test(entry[1]);
      return sourceContextName && hotLane && relayFanOut ? [sourceContextName] : [];
    })
    .sort((left, right) => left.localeCompare(right));
}

function directListenerSourceContextsFromRegistry(source) {
  return [...new Set([...hotRelaySourceContextsFromRegistry(source), "identity", "public-presence"])].sort(
    (left, right) => left.localeCompare(right),
  );
}

function terraformStringMap(source, localName) {
  const match = new RegExp(`${localName} = \\{([\\s\\S]*?)\\n  \\}`).exec(source);
  expect(match).not.toBeNull();
  return Object.fromEntries([...match[1].matchAll(/"([^"]+)"\s+=\s+"([^"]+)"/g)].map((entry) => [entry[1], entry[2]]));
}

function pathCoveredByPrefix(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function platformApiContextNames() {
  return listContextManifests()
    .filter(({ manifest }) => manifest.apiDeployables?.includes("platform-api"))
    .map(({ dirName }) => dirName);
}

function platformApiRuntimeContextNames(runtimeProfile) {
  return listContextManifests()
    .filter(
      ({ manifest }) =>
        (manifest.apiDeployables?.includes("platform-api") && manifest.apiRuntimeProfiles?.includes(runtimeProfile)) ||
        (manifest.sourceRuntimeDeployables?.includes("platform-api") &&
          manifest.sourceRuntimeProfiles?.includes(runtimeProfile)),
    )
    .map(({ manifest }) => manifest.contextName)
    .sort((left, right) => left.localeCompare(right, "en"));
}

function platformApiExposedContextNames(runtimeProfile) {
  return listContextManifests()
    .filter(
      ({ manifest }) =>
        manifest.apiDeployables?.includes("platform-api") && manifest.apiRuntimeProfiles?.includes(runtimeProfile),
    )
    .map(({ manifest }) => manifest.contextName)
    .sort((left, right) => left.localeCompare(right, "en"));
}

const productionWorkflowFile = ".github/workflows/platform-production.yml";
const markerAppTokenAction = "actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1";
const markerAppMint = {
  "app-id": "${{ vars.PRODUCTION_MARKER_APP_ID }}",
  "private-key": "${{ secrets.PRODUCTION_MARKER_APP_PRIVATE_KEY }}",
  owner: "${{ github.repository_owner }}",
  repositories: "${{ github.event.repository.name }}",
  "permission-contents": "write",
  "permission-workflows": "write",
};
// Each step that can publish, the mint step immediately before it, and their skip predicates.
const markerPublishers = [
  {
    jobId: "deploy-production",
    mintId: "retry_marker_push_token",
    consumer: "Capture production rollback target",
    mintIf: "env.SHOULD_DEPLOY != 'false' && env.PRODUCTION_MARKER_RETRY_ATTEMPT == 'true'",
    consumerIf: "env.SHOULD_DEPLOY != 'false'",
    command: "node ./scripts/production-release-marker.mjs reconcile",
    // Capture's later git, doctl and docker commands share the step, so the token is unset right after reconcile.
    sharesStep: true,
  },
  {
    jobId: "deploy-production",
    mintId: "production_marker_push_token",
    consumer: "Mark production release",
    mintIf: "env.SHOULD_DEPLOY != 'false'",
    consumerIf: "env.SHOULD_DEPLOY != 'false'",
    command: "node ./scripts/production-release-marker.mjs publish",
  },
  {
    jobId: "reconcile-production-marker",
    mintId: "recovery_marker_push_token",
    consumer: "Reconcile retained production marker",
    mintIf: undefined,
    consumerIf: undefined,
    command: "node ./scripts/production-release-marker.mjs marker-only",
  },
];
const markerAuthorityReference = /PRODUCTION_MARKER_APP_|PRODUCTION_MARKER_PUSH_TOKEN|_marker_push_token\b/;

function markerAppAuthorityViolations(workflows) {
  const violations = [];
  const production = workflows[productionWorkflowFile];
  for (const publisher of markerPublishers) {
    const job = production.jobs[publisher.jobId];
    const steps = job?.steps ?? [];
    const index = steps.findIndex((step) => step.name === publisher.consumer);
    const [mint, consumer] = index > 0 ? [steps[index - 1], steps[index]] : [];
    if (job?.environment !== "production") violations.push(`${publisher.jobId}: key environment is not production`);
    if (mint?.id !== publisher.mintId || mint.uses !== markerAppTokenAction) {
      violations.push(`${publisher.consumer}: no adjacent App token mint`);
    } else {
      if (!isDeepStrictEqual(mint.with, markerAppMint)) violations.push(`${publisher.consumer}: widened App token`);
      if (mint.if !== publisher.mintIf) violations.push(`${publisher.consumer}: changed mint skip`);
      if (mint["continue-on-error"] !== true) violations.push(`${publisher.consumer}: mint failure escapes the marker`);
      if (mint.env !== undefined) violations.push(`${publisher.consumer}: mint receives step env`);
    }
    if (consumer?.if !== publisher.consumerIf) violations.push(`${publisher.consumer}: changed consumer skip`);
    if (consumer?.env?.PRODUCTION_MARKER_PUSH_TOKEN !== `\${{ steps.${publisher.mintId}.outputs.token }}`)
      violations.push(`${publisher.consumer}: missing token binding`);
    if (consumer?.env?.GITHUB_TOKEN !== "${{ github.token }}")
      violations.push(`${publisher.consumer}: reads lost the default token`);
    const commands = (consumer?.run ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line !== "set -euo pipefail");
    const confined = publisher.sharesStep
      ? commands[0] === publisher.command && commands[1] === "unset PRODUCTION_MARKER_PUSH_TOKEN"
      : commands.at(-1) === publisher.command &&
        commands.slice(0, -1).every((line) => line === "mkdir -p artifacts/release-health");
    if (!confined) violations.push(`${publisher.consumer}: token reaches another command`);
  }
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (markerAuthorityReference.test(JSON.stringify({ ...job, steps: [] })))
        violations.push(`${file} ${jobId}: job-wide marker App authority`);
      for (const step of job.steps ?? []) {
        const owned = markerPublishers.some(
          ({ jobId: owner, mintId, consumer }) =>
            file === productionWorkflowFile && jobId === owner && (step.id === mintId || step.name === consumer),
        );
        if (!owned && markerAuthorityReference.test(JSON.stringify(step)))
          violations.push(`${file} ${jobId} ${step.name ?? step.uses}: unscoped marker App authority`);
      }
    }
    // An App-token push starts workflows, unlike a github.token push, so nothing may run on production or release-* pushes.
    const on = workflow.on;
    const events =
      typeof on === "string"
        ? { [on]: null }
        : Array.isArray(on)
          ? Object.fromEntries(on.map((event) => [event, null]))
          : (on ?? {});
    if (Object.hasOwn(events, "create")) violations.push(`${file}: triggers on ref creation`);
    if (Object.hasOwn(events, "push")) {
      const push = events.push ?? {};
      if (
        !Array.isArray(push.branches) ||
        ["branches-ignore", "tags", "tags-ignore"].some((filter) => Object.hasOwn(push, filter)) ||
        push.branches.some((branch) => branch === "production" || /[*?[\]!+]/.test(branch))
      )
        violations.push(`${file}: push trigger can match production or release-* pushes`);
    }
  }
  return violations;
}

// https://github.com/chase-sets/chase-sets/issues/11174
function providerCacheWiringErrors(
  workflow,
  loadAction = (path) => parse(readFileSync(resolve(path, "action.yml"), "utf8")),
) {
  const errors = [];
  let scanned = 0;
  let total = 0;
  const cacheAction = "actions/cache@caa296126883cff596d87d8935842f9db880ef25";
  const key =
    "terraform-providers-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ hashFiles('infrastructure/digitalocean/*/.terraform.lock.hcl') }}";
  function initCount(step, seen = new Set()) {
    const run = (step.run ?? "").replace(/^\s*#.*$/gm, "");
    const direct = [
      ...run.matchAll(
        /\bterraform(?:\s+-chdir=(?:"[^"]*"|'[^']*'|[^\s;]+))?\s+init\b|(?:[\w./-]+\/)?terraform-init-with-retry\.sh\b/g,
      ),
    ].length;
    if (direct && step.env?.TF_PLUGIN_CACHE_DIR) errors.push("init overrides inherited cache directory");
    if (!step.uses?.startsWith("./")) return direct;
    if (seen.has(step.uses)) throw new Error(`Composite cycle: ${step.uses}`);
    const action = loadAction(step.uses);
    if (action.runs?.using !== "composite") return direct;
    return (
      direct + (action.runs.steps ?? []).reduce((n, child) => n + initCount(child, new Set([...seen, step.uses])), 0)
    );
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps ?? [];
    const inits = steps.map((step, index) => ({ step, index, count: initCount(step) })).filter(({ count }) => count);
    total += inits.reduce((n, item) => n + item.count, 0);
    if (!inits.length) continue;
    const caches = steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => step.with?.key?.startsWith("terraform-providers-"));
    const setup = steps.findIndex((step) => step.uses?.startsWith("hashicorp/setup-terraform@"));
    if (caches.length !== 1) {
      errors.push(`${id}: expected one provider cache step`);
      continue;
    }
    const { step: cache, index } = caches[0];
    const prepare = steps.findIndex(
      (step) =>
        step.run?.includes('mkdir -p "$RUNNER_TEMP/terraform-providers"') &&
        step.run?.includes('echo "TF_PLUGIN_CACHE_DIR=$RUNNER_TEMP/terraform-providers" >> "$GITHUB_ENV"'),
    );
    if (
      cache.uses !== cacheAction ||
      cache.with.key !== key ||
      cache.with.path !== "${{ runner.temp }}/terraform-providers" ||
      cache.with["restore-keys"] !== "terraform-providers-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-\n"
    )
      errors.push(`${id}: cache identity`);
    if (
      setup < 0 ||
      index <= setup ||
      prepare <= setup ||
      prepare >= index ||
      cache.if !== steps[setup].if ||
      steps[prepare]?.if !== steps[setup].if
    )
      errors.push(`${id}: setup ordering/condition`);
    if (
      cache.env ||
      JSON.stringify(cache).includes("secrets.") ||
      JSON.stringify(cache).includes("TF_VAR_") ||
      JSON.stringify(job.env ?? {}).includes("runner.")
    )
      errors.push(`${id}: cache credential/context boundary`);
    for (const init of inits) {
      scanned += init.count;
      if (
        index >= init.index ||
        prepare >= init.index ||
        init.step.env?.TF_PLUGIN_CACHE_DIR ||
        job.env?.TF_PLUGIN_CACHE_DIR
      )
        errors.push(`${id}: init at ${init.index + 1} lacks existing inherited cache`);
    }
  }
  return { errors, scanned, total };
}

describe("DigitalOcean platform configuration", () => {
  it("sets managed Postgres major versions independently without allowing cluster replacement", () => {
    const cluster = platformMain.split('resource "digitalocean_database_cluster" "postgres" {')[1].split("\n}")[0];
    expect(cluster).toMatch(/version\s*=\s*local\.is_staging \? var\.staging_postgres_version : var\.postgres_version/);
    expect(cluster).toMatch(/prevent_destroy\s*=\s*true/);
    expect(platformVariables).toMatch(
      /variable "staging_postgres_version" \{\s*type\s*=\s*string\s*default\s*=\s*"18"/,
    );
    expect(platformVariables).toMatch(/variable "postgres_version" \{\s*type\s*=\s*string\s*default\s*=\s*"16"/);
  });

  it("restores the lock-verified Terraform provider cache before every Platform Deploy init", () => {
    const result = providerCacheWiringErrors(parse(platformProductionWorkflow));
    process.stdout.write(`Platform Deploy provider cache: scanned=${result.scanned}/total=${result.total}\n`);
    expect(result.total).toBeGreaterThan(0);
    expect(result.scanned).toBe(result.total);
    expect(result.errors).toEqual([]);
  });

  it.each([
    [
      "removed",
      (steps) =>
        steps.splice(
          steps.findIndex((step) => step.name === "Restore locked Terraform providers"),
          1,
        ),
    ],
    [
      "late",
      (steps) =>
        steps.push(
          ...steps.splice(
            steps.findIndex((step) => step.name === "Restore locked Terraform providers"),
            1,
          ),
        ),
    ],
    [
      "shared-key",
      (steps) => {
        const cache = steps.find((step) => step.name === "Restore locked Terraform providers");
        cache.with.key = cache.with.key.replace("-${{ github.job }}", "");
      },
    ],
    [
      "secret",
      (steps) => {
        steps.find((step) => step.name === "Restore locked Terraform providers").env = {
          TOKEN: "${{ secrets.SYNTHETIC }}",
        };
      },
    ],
  ])("rejects provider cache wiring mutant %s through real init discovery", (_, mutate) => {
    const workflow = parse(platformProductionWorkflow);
    mutate(workflow.jobs["deploy-staging"].steps);
    expect(providerCacheWiringErrors(workflow).errors.some((error) => error.startsWith("deploy-staging:"))).toBe(true);
  });

  it.each(["terraform init -backend=false", 'terraform -chdir="synthetic" init -backend=false', "composite"])(
    "discovers an uncached new sibling init: %s",
    (shape) => {
      const workflow = parse(platformProductionWorkflow);
      workflow.jobs.synthetic = {
        steps: [shape === "composite" ? { uses: "./synthetic-new-composite" } : { run: shape }],
      };
      const loadAction = (path) =>
        path === "./synthetic-new-composite"
          ? { runs: { using: "composite", steps: [{ run: "terraform init -backend=false" }] } }
          : parse(readFileSync(resolve(path, "action.yml"), "utf8"));
      const result = providerCacheWiringErrors(workflow, loadAction);
      expect(result.errors).toContain("synthetic: expected one provider cache step");
      expect(result.total).toBeGreaterThan(result.scanned);
    },
  );

  it("never relaxes Terraform provider lock verification", () => {
    const retry = readFileSync(resolve("scripts/terraform-init-with-retry.sh"), "utf8");
    const proof = readFileSync(resolve("scripts/digitalocean-terraform-provider-cache-proof.sh"), "utf8");
    for (const source of [platformProductionWorkflow, retry, proof]) {
      expect(source).not.toMatch(/TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE|-plugin-dir|providers\s+lock/);
    }
    expect(retry).toContain('mkdir -p "$TF_PLUGIN_CACHE_DIR"');
    expect(retry).toContain('terraform init "$@"');
    const fixture = readFileSync(resolve("scripts/fixtures/terraform-provider-cache/registry.py"), "utf8");
    for (const control of [
      "tampered-denied",
      "tampered-trusted",
      "empty-trusted",
      "bad-package",
      "bad-signature",
      "removed-h1",
      "stale-key",
      "evicted",
      "absent",
    ])
      expect(fixture).toContain(`"${control}"`);
    expect(proof).toContain("sudo unshare --net");
    expect(proof).toContain('exec setpriv --reuid="$8" --regid="$9" --clear-groups env -i');
    const preview = parse(platformPrWorkflow).jobs["terraform-preview-plan"].steps;
    expect(preview.some((step) => step.run?.includes("provider-cache-proof.sh acquire"))).toBe(true);
    expect(preview.some((step) => step.run?.includes("provider-cache-proof.sh prove"))).toBe(true);
  });

  it("keeps marker recovery admitted only on immutable main and shares initialized DOKS context", () => {
    const recoveryJob = workflowJob(platformProductionWorkflow, "reconcile-production-marker");
    const admission = workflowStep(recoveryJob, "Validate marker-only admission");
    expect(admission).toContain('[ "$GITHUB_REF" = refs/heads/main ]');
    expect(admission).toContain("marker-only recovery rejects circuit inputs");
    expect(recoveryJob).toContain("ref: ${{ github.sha }}");
    expect(recoveryJob).not.toContain("ref: main");
    expect(recoveryJob).not.toContain("Initialize read-only production Kubernetes state");
    expect(productionMarkerRecoveryAction).toContain("key=doks/production.tfstate");
    expect(productionMarkerRecoveryAction.indexOf("terraform-init-with-retry.sh")).toBeLessThan(
      productionMarkerRecoveryAction.indexOf("terraform output -raw kubeconfig"),
    );
    expect(workflowJob(platformProductionWorkflow, "deploy-production")).toContain(
      "uses: ./.github/actions/production-marker-recovery-context",
    );
    expect(recoveryJob).toContain("uses: ./.github/actions/production-marker-recovery-context");
  });

  it("rejects every ordinary input in marker-only admission without weakening the recovery mode", () => {
    const admission = workflowStep(
      workflowJob(platformProductionWorkflow, "reconcile-production-marker"),
      "Validate marker-only admission",
    );
    for (const fragment of [
      'DISPATCH_SOURCE" = recovery',
      'RELEASE_REF" = main',
      'DISPATCH_RUN_ID" ] && [ -z "$DISPATCH_ATTEMPT"',
      'FORCE_DEPLOY" = false',
      'FORCE_RESTORE_POINT" = false',
      'CIRCUIT_ISSUE_NUMBER" ] && [ -z "$CIRCUIT_REASON"',
      '-n "$MARKER_RECOVERY_REASON"',
    ]) {
      expect(admission).toContain(fragment);
    }
  });

  it("installs dependencies before every production marker invocation", () => {
    const parsedWorkflow = parse(platformProductionWorkflow);
    const markerJobs = Object.entries(parsedWorkflow.jobs)
      .filter(([, job]) => (job.steps ?? []).some((step) => step.run?.includes("production-release-marker.mjs")))
      .map(([jobName]) => jobName)
      .sort();
    expect(markerJobs).toEqual(["deploy-production", "reconcile-production-marker"]);

    for (const jobName of markerJobs) {
      const steps = parsedWorkflow.jobs[jobName].steps ?? [];
      const firstMarkerIndex = steps.findIndex((step) => step.run?.includes("production-release-marker.mjs"));
      const installsDependencies = (step) =>
        (step.uses === "./.github/actions/setup-pnpm-workspace" &&
          (step.with?.install === true || step.with?.install === "true")) ||
        (typeof step.run === "string" && step.run.includes("pnpm install --frozen-lockfile"));

      expect(steps.slice(0, firstMarkerIndex).some(installsDependencies)).toBe(true);
      if (jobName === "reconcile-production-marker") {
        expect(parsedWorkflow.jobs[jobName].env?.GITHUB_TOKEN).toBeUndefined();
        const markerStep = steps[firstMarkerIndex];
        expect(markerStep.env?.GITHUB_TOKEN).toBe("${{ github.token }}");
      }
    }
  });

  it("all marker publishers receive scoped App authority", () => {
    const workflows = Object.fromEntries(
      readdirSync(resolve(".github/workflows"))
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => [`.github/workflows/${name}`, parse(readFileSync(resolve(".github/workflows", name), "utf8"))]),
    );
    expect(markerAppAuthorityViolations(workflows)).toEqual([]);
    const retryAttempt =
      parse(platformProductionWorkflow).jobs["deploy-production"].env.PRODUCTION_MARKER_RETRY_ATTEMPT;
    expect(retryAttempt).toBe("${{ github.run_attempt != '1' && 'true' || 'false' }}");

    const stepNamed = (workflow, jobId, name) => workflow.jobs[jobId].steps.find((step) => step.name === name);
    const mutants = {
      "missing binding": (workflow) =>
        delete stepNamed(workflow, "deploy-production", "Mark production release").env.PRODUCTION_MARKER_PUSH_TOKEN,
      "missing reconcile mint": (workflow) => {
        const steps = workflow.jobs["deploy-production"].steps;
        steps.splice(
          steps.findIndex((step) => step.id === "retry_marker_push_token"),
          1,
        );
      },
      "widened selection": (workflow) =>
        delete stepNamed(workflow, "reconcile-production-marker", "Mint recovery marker push token").with.repositories,
      "widened permission": (workflow) => {
        stepNamed(workflow, "deploy-production", "Mint production marker push token").with["permission-actions"] =
          "write";
      },
      "unrevoked token": (workflow) => {
        stepNamed(workflow, "deploy-production", "Mint production marker push token").with["skip-token-revoke"] = true;
      },
      "attempt-1 reconcile mint": (workflow) => {
        stepNamed(workflow, "deploy-production", "Mint retry marker push token").if = "env.SHOULD_DEPLOY != 'false'";
      },
      "changed consumer skip": (workflow) => {
        stepNamed(workflow, "deploy-production", "Mark production release").if = "always()";
      },
      "job-failing mint": (workflow) =>
        delete stepNamed(workflow, "deploy-production", "Mint production marker push token")["continue-on-error"],
      "retain-identity authority": (workflow) => {
        stepNamed(
          workflow,
          "deploy-production",
          "Verify production Kubernetes deployment transition",
        ).env.PRODUCTION_MARKER_PUSH_TOKEN = "${{ steps.production_marker_push_token.outputs.token }}";
      },
      "token reaches capture commands": (workflow) => {
        const capture = stepNamed(workflow, "deploy-production", "Capture production rollback target");
        capture.run = capture.run.replace("unset PRODUCTION_MARKER_PUSH_TOKEN\n", "");
      },
      "job-wide token": (workflow) => {
        workflow.jobs["deploy-production"].env.PRODUCTION_MARKER_PUSH_TOKEN = "${{ github.token }}";
      },
      "other job": (workflow) => {
        workflow.jobs["deploy-staging"].steps.push({ uses: markerAppTokenAction, with: { ...markerAppMint } });
      },
      "production push trigger": (_workflow, all) => {
        all[".github/workflows/platform-release-candidate.yml"].on.push.branches.push("production");
      },
      "release tag trigger": (_workflow, all) => {
        all[".github/workflows/corten-pilot.yml"].on.push.tags = ["release-*"];
      },
      "ref creation trigger": (_workflow, all) => {
        all[".github/workflows/corten-pilot.yml"].on.create = null;
      },
    };
    for (const [name, mutate] of Object.entries(mutants)) {
      const copy = structuredClone(workflows);
      mutate(copy[productionWorkflowFile], copy);
      expect(markerAppAuthorityViolations(copy), name).not.toEqual([]);
    }
  });

  it("enrolls the Catalog send-window composition controls in the required DB proof profile", () => {
    const compositionTest =
      "bounded-contexts/catalog/features/source-observations/api/providers/provider-send-admission.test.ts";
    expect(classifyChanges({ changedFiles: [compositionTest] })).toMatchObject({ dbTestsRequired: true });
  });

  it("opts only staging into the supervised Catalog send window and requires a forced setup", () => {
    expect(platformProductionWorkflow).toMatch(
      /catalog_provider_send_window_enabled:\n\s+description:[^\n]+\n\s+required: false\n\s+default: false\n\s+type: boolean/,
    );
    const staging = workflowStep(platformProductionWorkflow, "Deploy staging Kubernetes release");
    expect(staging).toContain(
      "--runtime-env \"CATALOG_PROVIDER_SEND_WINDOW_ENABLED=${{ inputs.catalog_provider_send_window_enabled == true && 'true' || 'false' }}\"",
    );
    expect(workflowJob(platformProductionWorkflow, "deploy-production")).not.toContain(
      "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
    );
    expect(platformReleaseCandidateWorkflow).not.toContain("catalog_provider_send_window_enabled");
    const validation = workflowStep(
      workflowJob(platformProductionWorkflow, "resolve-release"),
      "Validate Catalog provider-send window opt-in",
    );
    expect(validation).toContain(
      'if [ "$CATALOG_PROVIDER_SEND_WINDOW_ENABLED" = "true" ] && [ "$FORCE_DEPLOY" != "true" ]; then',
    );
    expect(validation).toContain("exit 1");
    expect(validation).toContain("inputs.force_deploy == true");
    const scope = workflowStep(platformProductionWorkflow, "Resolve deployment scope");
    expect(scope).toContain(
      "--force-deploy \"${{ github.event_name == 'workflow_dispatch' && inputs.force_deploy == true && 'true' || 'false' }}\"",
    );
    // Only a staging-only recovery, which never reaches production, is exempt from the marker rule.
    expect(scope).toContain("--production-bound \"${{ inputs.staging_recovery_only == true && 'false' || 'true' }}\"");
    const sameSha = "c".repeat(40);
    const parsed = parseReleaseDeploymentScopeArgs(
      ["--event-name", "workflow_dispatch", "--release-commit", sameSha, "--force-deploy", "true"],
      {},
    );
    expect(parsed.productionBound).toBe(true);
    // The served commit is the marker: the release diff is empty and the forced setup still deploys.
    expect(
      resolveReleaseDeploymentScope(parsed, {
        execFileSync: (_command, args) => (args[0] === "rev-parse" ? `${sameSha}\n` : ""),
        appendFileSync: () => undefined,
        log: () => undefined,
        listChangedFiles: () => [],
        workspaces: [],
      }),
    ).toMatchObject({ deploy: true, reason: "manual-force", baseCommit: sameSha });
  });

  it("threads the exact graph-owned authority and v2 trust trigger to both database-grant provisioners", () => {
    const contextGrants = terraformResourceBlock(platformMain, "terraform_data", "context_database_grants");
    const wakeListenerGrants = terraformResourceBlock(platformMain, "terraform_data", "wake_listener_database_grants");
    const expectedBindings = [
      "DIGITALOCEAN_ACCESS_TOKEN        = var.digitalocean_token",
      "DIGITALOCEAN_DATABASE_CLUSTER_ID = digitalocean_database_cluster.postgres[0].id",
      "PGHOST                           = digitalocean_database_cluster.postgres[0].host",
      "PGPASSWORD                       = digitalocean_database_cluster.postgres[0].password",
      "PGPORT                           = tostring(digitalocean_database_cluster.postgres[0].port)",
      "PGUSER                           = digitalocean_database_cluster.postgres[0].user",
    ];

    for (const resource of [contextGrants, wakeListenerGrants]) {
      expect(occurrenceCount(resource, '"managed-postgres-grant-trust-v2"')).toBe(1);
      expect(resource).toContain('command     = "node scripts/apply-digitalocean-database-grant.mjs"');
      for (const binding of expectedBindings) expect(resource).toContain(binding);
      expect(resource).not.toMatch(/\bPGDATABASE\s*=/);
      expect(resource).not.toMatch(/\bPGSSLMODE\s*=/);
      const command = /^\s*command\s*=\s*(.+)$/m.exec(resource)?.[1] ?? "";
      expect(command).not.toMatch(
        /DIGITALOCEAN_(?:ACCESS_TOKEN|DATABASE_CLUSTER_ID)|PGPASSWORD|DATABASE_GRANTS_JSON|--(?:cluster|token)/i,
      );
    }

    const providerSource = /digitalocean\s*=\s*\{[\s\S]*?source\s*=\s*"([^"]+)"/.exec(platformVersions)?.[1];
    expect(providerSource).toBe("digitalocean/digitalocean");
    expect(platformVariables).toMatch(
      /variable "digitalocean_token" \{\s*type\s*=\s*string\s*sensitive\s*=\s*true\s*\}/,
    );
  });

  it("models exactly the two v2 grant replacements and rejects one-variable plan/provider drift", () => {
    const plan = {
      resource_changes: [
        {
          address: "terraform_data.context_database_grants[0]",
          type: "terraform_data",
          name: "context_database_grants",
          provider_name: "terraform.io/builtin/terraform",
          change: { actions: ["delete", "create"] },
        },
        {
          address: "terraform_data.wake_listener_database_grants[0]",
          type: "terraform_data",
          name: "wake_listener_database_grants",
          provider_name: "terraform.io/builtin/terraform",
          change: { actions: ["delete", "create"] },
        },
        {
          address: "digitalocean_database_cluster.postgres[0]",
          type: "digitalocean_database_cluster",
          name: "postgres",
          provider_name: "registry.terraform.io/digitalocean/digitalocean",
          change: { actions: ["no-op"] },
        },
        {
          address: 'digitalocean_database_db.contexts["checkout"]',
          type: "digitalocean_database_db",
          name: "contexts",
          provider_name: "registry.terraform.io/digitalocean/digitalocean",
          change: { actions: ["no-op"] },
        },
        {
          address: 'digitalocean_database_user.contexts["checkout"]',
          type: "digitalocean_database_user",
          name: "contexts",
          provider_name: "registry.terraform.io/digitalocean/digitalocean",
          change: { actions: ["no-op"] },
        },
      ],
    };

    expect(isExactManagedPostgresGrantTrustPlan(plan)).toBe(true);
    expect(terraformPlanSummary(plan)).toMatchObject({ add: 2, change: 0, destroy: 2, omittedResources: 0 });
    for (const resource of plan.resource_changes.slice(2)) {
      expect(resource.provider_name).toBe("registry.terraform.io/digitalocean/digitalocean");
      expect(resource.change.actions).toEqual(["no-op"]);
    }

    const wrongProvider = structuredClone(plan);
    wrongProvider.resource_changes[0].provider_name = "registry.terraform.io/hashicorp/null";
    expect(isExactManagedPostgresGrantTrustPlan(wrongProvider)).toBe(false);
    const clusterReplacement = structuredClone(plan);
    clusterReplacement.resource_changes[2].change.actions = ["delete", "create"];
    expect(isExactManagedPostgresGrantTrustPlan(clusterReplacement)).toBe(false);
    const missingSibling = structuredClone(plan);
    missingSibling.resource_changes[1].change.actions = ["no-op"];
    expect(isExactManagedPostgresGrantTrustPlan(missingSibling)).toBe(false);
  });

  it("models pending-v2 execution, inert day-after state, and a later graph-owned replacement", () => {
    const replacementRequired = (before, after) => JSON.stringify(before) !== JSON.stringify(after);
    const v1 = { clusterId: "cluster-a", grantIds: ["db-a:user-a"], trustVersion: "v1" };
    const v2 = {
      clusterId: "cluster-a",
      grantIds: ["db-a:user-a"],
      trustVersion: "managed-postgres-grant-trust-v2",
    };
    expect(replacementRequired(v1, v2)).toBe(true);
    expect(replacementRequired(v2, structuredClone(v2))).toBe(false);
    expect(replacementRequired(v2, { ...v2, grantIds: ["db-a:user-b"] })).toBe(true);
    expect(JSON.stringify(v2)).not.toMatch(/certificate|BEGIN CERTIFICATE|sha256|fingerprint/i);

    const literalRemovalMutant = platformMain.replaceAll('"managed-postgres-grant-trust-v2",', "");
    for (const name of ["context_database_grants", "wake_listener_database_grants"]) {
      expect(terraformResourceBlock(literalRemovalMutant, "terraform_data", name)).not.toContain(
        "managed-postgres-grant-trust-v2",
      );
    }
  });

  it("keeps environment approval followed by one same-job tfplan and applies those exact bytes", () => {
    for (const jobName of ["deploy-staging", "deploy-production"]) {
      const job = workflowJob(platformProductionWorkflow, jobName);
      const planStep = workflowStep(job, "Terraform plan");
      const applyStep = workflowSteps(job, "Terraform apply").at(-1);
      expect(job).toContain(`environment: ${jobName === "deploy-staging" ? "staging" : "production"}`);
      expect(planStep).toContain("working-directory: infrastructure/digitalocean/platform");
      expect(planStep).toContain("terraform plan -out=tfplan");
      expect(applyStep).toContain("working-directory: infrastructure/digitalocean/platform");
      expect(applyStep).toContain("terraform apply -auto-approve tfplan");
      expect(applyStep).not.toMatch(/terraform\s+plan/);
      expect(job.indexOf(planStep)).toBeLessThan(job.indexOf(applyStep));
    }
  });

  it("serves the proof marketplace without reading public-launch approvals", () => {
    expect(platformVariables).toContain('variable "production_marketplace_served"');
    expect(platformVariables).toMatch(
      /variable "production_marketplace_served" \{[\s\S]*?default\s+= false[\s\S]*?var\.environment == "production" \|\| var\.production_marketplace_served == false/,
    );
    expect(platformLocals).toContain(
      'local.is_non_production || local.marketplace_public_enabled || (local.runtime_profile == "proof" && var.production_marketplace_served)',
    );
    expect(platformLocals).toContain("marketplace_domains = local.marketplace_served ? [");
    expect(platformLocals).toContain("for domain in local.all_marketplace_domains :");
    expect(platformLocals).toContain("production_retained_marketplace_uptime_check_targets");
    expect(platformLocals).toMatch(
      /marketplace_uptime_check_targets = merge\(\{[\s\S]*?\}, local\.production_retained_marketplace_uptime_check_targets\)/,
    );
    expect(platformLocals).toContain('local.marketplace_served ? ["marketplace"] : []');
    expect(occurrenceCount(platformLocals, "local.marketplace_served")).toBe(2);

    const servedCheck = /check "production_marketplace_served" \{[\s\S]*?\n\}/.exec(platformMain)?.[0] ?? "";
    expect(servedCheck).toContain("!var.production_marketplace_served || (");
    expect(servedCheck).toContain('var.production_runtime_profile == "proof"');
    expect(servedCheck).toContain("var.production_marketplace_public_enabled == false");
    expect(servedCheck).not.toMatch(/_approved|_reference/);

    const invitedPlan = productionMarketplacePlanFixture({
      runtimeProfile: "proof",
      served: true,
      publicEnabled: false,
    });
    expect(invitedPlan).toEqual({
      valid: true,
      changedResources: ['digitalocean_record.app_serving["marketplace"]'],
      launchApprovalChecksRead: false,
    });
    expect(productionMarketplacePlanFixture({ runtimeProfile: "proof", served: true, publicEnabled: true }).valid).toBe(
      false,
    );
    expect(
      productionMarketplacePlanFixture({ runtimeProfile: "landing", served: true, publicEnabled: false }).valid,
    ).toBe(false);
    expect(productionMarketplacePlanFixture({ runtimeProfile: "proof", served: false, publicEnabled: false })).toEqual({
      valid: true,
      changedResources: [],
      launchApprovalChecksRead: false,
    });
  });

  it("threads served-marketplace configuration and provider credentials through plan and apply", () => {
    const stagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const decommissionPlan = workflowStep(
      platformProductionWorkflow,
      "Plan retired staging and production applications",
    );
    const productionHelmDeploy = workflowStep(platformProductionWorkflow, "Deploy production Kubernetes release");

    const platformPlanApplySteps = [
      workflowStep(stagingJob, "Terraform plan"),
      workflowSteps(stagingJob, "Terraform apply").at(-1),
      workflowStep(productionJob, "Terraform plan"),
      workflowSteps(productionJob, "Terraform apply").at(-1),
    ];
    for (const step of platformPlanApplySteps) {
      expect(carriesExactProviderCredentials(step)).toBe(true);
      expect(step).toContain("TF_VAR_production_marketplace_served:");
    }

    for (const step of [...platformPlanApplySteps, decommissionPlan, productionHelmDeploy]) {
      expect(carriesExactProviderCredentials(step)).toBe(true);
      for (const binding of [
        "TF_VAR_digitalocean_token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}",
        "TF_VAR_spaces_access_id: ${{ secrets.SPACES_ACCESS_ID }}",
        "TF_VAR_spaces_secret_key: ${{ secrets.SPACES_SECRET_KEY }}",
      ]) {
        expect(carriesExactProviderCredentials(step.replaceAll(binding, ""))).toBe(false);
      }
    }

    expect(decommissionPlan).toContain('TF_VAR_production_marketplace_served="$marketplace_served"');
    expect(productionJob).toContain(
      "PRODUCTION_MARKETPLACE_SERVED: ${{ vars.PRODUCTION_MARKETPLACE_SERVED || 'false' }}",
    );
    expect(productionJob).toContain(
      "TF_VAR_production_marketplace_served: ${{ vars.PRODUCTION_MARKETPLACE_SERVED || 'false' }}",
    );
    expect(productionJob).toContain(
      "vars.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED == 'true' && 'public' || vars.PRODUCTION_MARKETPLACE_SERVED == 'true' && 'proof' || 'landing'",
    );
    expect(productionJob).toContain(
      "vars.PRODUCTION_MARKETPLACE_SERVED == 'true' || vars.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED == 'true') && secrets.STRIPE_SECRET_KEY",
    );

    const deploymentContractPreflight = workflowStep(platformProductionWorkflow, "Preflight deployment contract");
    expect(deploymentContractPreflight).toContain(
      "PRODUCTION_MARKETPLACE_SERVED: ${{ vars.PRODUCTION_MARKETPLACE_SERVED || 'false' }}",
    );
    expect(deploymentContractPreflight).toContain('elif [ "$PRODUCTION_MARKETPLACE_SERVED" = "true" ]; then');
    expect(deploymentContractPreflight).toContain("runtime_profile=proof");
    expect(deploymentContractPreflight).toContain('--production-runtime-profile-override "$runtime_profile"');

    for (const stepName of [
      "Verify production DOKS live hosts and certificate",
      "Wait for production domains",
      "Smoke check",
      "Stage 1 production canary",
    ]) {
      const step = workflowStep(platformProductionWorkflow, stepName);
      expect(step).toContain("marketplace_domains");
      expect(step).not.toContain("TF_VAR_production_marketplace_served");
      expect(step).not.toContain("TF_VAR_production_marketplace_public_enabled");
      if (stepName === "Verify production DOKS live hosts and certificate") {
        expect(step).toContain("AWS_ACCESS_KEY_ID: ${{ secrets.SPACES_ACCESS_ID }}");
        expect(step).toContain("AWS_SECRET_ACCESS_KEY: ${{ secrets.SPACES_SECRET_KEY }}");
      }
    }
  });

  it("pins doctl in every automatic release job to keep provider JSON compatible", () => {
    const workflow = parse(platformProductionWorkflow);
    const doctlSteps = Object.values(workflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => String(step.uses ?? "").startsWith("digitalocean/action-doctl@"));
    expect(doctlSteps.length).toBe(6);
    for (const step of doctlSteps) expect(step.with?.version).toBe("2.19.0");
  });

  it("pins doctl in PR jobs that inspect DigitalOcean state", () => {
    const workflow = parse(platformPrWorkflow);
    const doctlSteps = Object.values(workflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => String(step.uses ?? "").startsWith("digitalocean/action-doctl@"));
    expect(doctlSteps.length).toBe(2);
    for (const step of doctlSteps) expect(step.with?.version).toBe("2.19.0");
  });

  it("classifies invited marketplace state independently from public launch", () => {
    const invitedState = {
      resources: [
        { type: "digitalocean_record", name: "app_serving", instances: [{ index_key: "marketplace" }] },
        {
          type: "digitalocean_database_connection_pool",
          name: "contexts",
          instances: [{ index_key: "checkout" }],
        },
      ],
    };
    expect(classifyProductionDecommissionState(invitedState, false)).toEqual({
      marketplaceServed: true,
      marketplacePublic: false,
      runtimeProfile: "proof",
    });
    expect(classifyProductionDecommissionState(invitedState, true)).toEqual({
      marketplaceServed: false,
      marketplacePublic: true,
      runtimeProfile: "public",
    });

    const decommissionPlan = workflowStep(
      platformProductionWorkflow,
      "Plan retired staging and production applications",
    );
    expect(decommissionPlan).toContain('marketplace_record_present="$(jq -r');
    expect(decommissionPlan).toContain('marketplace_public="${PRODUCTION_MARKETPLACE_PUBLIC_ENABLED:-false}"');
    expect(decommissionPlan).toContain('if [ "$marketplace_public" = "true" ]; then');
    expect(decommissionPlan).toContain('elif [ "$has_checkout_pool" = "true" ]; then');
    expect(decommissionPlan).toContain(
      'if [ "$marketplace_record_present" = "true" ] && [ "$marketplace_public" = "false" ]; then',
    );
    expect(decommissionPlan).not.toContain('marketplace_public="$(jq -r');
    expect(decommissionPlan).not.toMatch(
      /PRODUCTION_MARKETPLACE_(?:PROMOTION|CHECKOUT|LAUNCH|SUPPORT|FULFILLMENT|TRANSACTIONAL|TAX)/,
    );
  });

  it("captures served-not-public route and invitation-gate smoke evidence", () => {
    const evidenceInit = workflowStep(
      platformProductionWorkflow,
      "Install production DOKS ingress and certificate add-ons",
    );
    const smoke = workflowStep(platformProductionWorkflow, "Smoke served marketplace invitation gate");
    const productionDeploy = workflowJob(platformProductionWorkflow, "deploy-production");
    const smokeUpload = workflowStep(productionDeploy, "Upload served marketplace smoke evidence");
    const releaseHealthUpload = workflowStep(platformProductionWorkflow, "Upload release health summary");
    const postureGate =
      "if: always() && env.SHOULD_DEPLOY != 'false' && env.TF_VAR_production_marketplace_served == 'true' && env.TF_VAR_production_marketplace_public_enabled != 'true'";
    const evidencePath = "artifacts/release-health/served-marketplace-smoke.json";
    expect(smoke).toContain('base_url="https://marketplace.chasesets.com"');
    expect(evidenceInit).toContain('result:"incomplete"');
    expect(evidenceInit).toContain('> "$evidence_path"');
    expect(smoke).toContain('root_status="$(curl');
    expect(smoke).toContain('name="robots"');
    expect(smoke).toContain("noindex,nofollow");
    expect(smoke).toContain('"$base_url/api/auth/register"');
    expect(smoke).toContain('registration_code="$(jq -r');
    expect(smoke).toContain("registration_admission_required");
    expect(smoke).toContain('"$base_url/invite/ivt_malformed?token=malformed"');
    expect(smoke).toContain(evidencePath);
    expect(smoke).not.toMatch(/PROMOTION_APPROVED|_APPROVAL|_REFERENCE/);
    expect(servedMarketplaceSmokeUploadViolations(smokeUpload)).toEqual([]);
    expect(smokeUpload).toContain("uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(releaseHealthUpload).not.toContain(evidencePath);

    const removalMutants = [
      ["exact served-private posture gate", smokeUpload.replace(postureGate, "")],
      ["sole served smoke evidence path", smokeUpload.replace(evidencePath, "")],
      ["fail-closed missing-file policy", smokeUpload.replace("if-no-files-found: error", "")],
    ];
    for (const [violation, mutant] of removalMutants) {
      expect(mutant).not.toBe(smokeUpload);
      expect(servedMarketplaceSmokeUploadViolations(mutant)).toContain(violation);
    }
  });

  it("retires application compute while preserving live DOKS DNS addresses", () => {
    expect(platformMain).not.toMatch(/resource\s+"digitalocean_app"/);
    expect(platformProjects).not.toContain("digitalocean_app.platform.urn");
    expect(platformMain).toContain('resource "digitalocean_record" "app_serving"');
    expect(platformMain).toContain('resource "digitalocean_record" "doks_apex"');
    expect(platformMain).toContain("value  = var.doks_ingress_target");
    expect(platformLocals).toContain('production_retained_connection_pool_context_names = ["marketplace"]');
    expect(platformMain).toContain('comparison = "less_than"');
    expect(platformMain).toContain("threshold  = 1");
    expect(environmentDnsVariables).not.toMatch(/app_serving/);
    expect(environmentDnsMain).not.toMatch(/staging_app_alias/);
  });

  it("keeps decommission planning read-only with the exact owner approval", () => {
    const decommissionJob = workflowJob(platformProductionWorkflow, "decommission-live-plan");
    expect(decommissionJob).toContain("landing/staging.tfstate");
    expect(decommissionJob).toContain("landing/production.tfstate");
    expect(decommissionJob).toContain("digitalocean_app.platform");
    expect(decommissionJob).toContain("terraform_data.production_app_platform_parking_preparation[0]");
    expect(decommissionJob).toContain("terraform_data.production_serving_dns_ttl_preparation[0]");
    expect(decommissionJob).toContain("sha256:6eefaf301867bc08a35bbca0e5b9a68874eaabd2c0970239f2b30e15212cdf29");
    expect(decommissionJob).not.toMatch(/terraform\s+apply/);
    expect(decommissionJob.match(/show -json .*> "\$plan_json"/g)).toHaveLength(2);
    expect(decommissionJob.match(/plan_json="\$\{RUNNER_TEMP\}\//g)).toHaveLength(2);
    expect(decommissionJob).toContain("path: artifacts/decommission-live-plans/*.txt");
    expect(existsSync(resolve(".github/deployment/production-destructive-change-approved.md"))).toBe(true);
  });

  it("requires the active matching approval for the staging delete gate", () => {
    const stagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const stagingPlanStep = workflowStep(stagingJob, "Terraform plan");
    const stagingPlan = {
      resource_changes: [
        {
          address: "digitalocean_app.platform",
          type: "digitalocean_app",
          name: "platform",
          change: { actions: ["delete"] },
        },
      ],
    };

    expect(stagingJob).toContain(
      "DESTRUCTIVE_CHANGE_ALLOW_FILE: .github/deployment/production-destructive-change-approved.md",
    );
    expect(stagingPlanStep).toContain(
      'assert-no-destructive-changes tfplan --allow-file="../../../${DESTRUCTIVE_CHANGE_ALLOW_FILE}"',
    );
    expect(() => assertNoDestructiveChanges(stagingPlan)).toThrow(
      "Terraform plan contains destructive changes and no reviewed override marker was found",
    );
    const approval = destructiveChangeApprovalFromText(
      readFileSync(resolve(".github/deployment/production-destructive-change-approved.md"), "utf8"),
    );
    expect(approval).toEqual({
      state: "active",
      planFingerprint: "sha256:6eefaf301867bc08a35bbca0e5b9a68874eaabd2c0970239f2b30e15212cdf29",
      addresses: ["digitalocean_app.platform"],
    });
    expect(assertNoDestructiveChanges(stagingPlan, { destructiveChangeApproval: approval })).toEqual([
      {
        address: "digitalocean_app.platform",
        type: "digitalocean_app",
        name: "platform",
        actions: ["delete"],
      },
    ]);
  });

  it("renders DOKS from the checked-in runtime contract", () => {
    expect(JSON.parse(platformRuntimeValues).schemaVersion).toBe("platform-runtime-values/v1");
    expect(renderPlatformHelmValuesScript).toContain("runtime-values.json");
    expect(renderPlatformHelmValuesScript).not.toContain("digitalocean_app");
  });

  it("keeps staging landing under the environment namespace with the legacy dash host retired (#5568)", () => {
    expect(platformLocals).toContain('local.is_staging ? "www.${var.environment}.${var.root_domain}"');
    expect(platformLocals).not.toContain('local.is_staging ? "${var.environment}.${var.root_domain}"');
    expect(platformLocals).not.toContain("legacy_domain_redirects");
    expect(platformLocals).not.toContain("legacy_public_redirect_domains");
    expect(platformMain).not.toContain("legacy_domain_redirects");
    expect(platformOutputs).not.toContain("legacy_public_redirect_domains");
  });

  it("uploads support-safe representative commerce selector evidence", () => {
    const refreshStep = workflowStep(platformRepresentativeWorkflow, "Run representative commerce state refresh");
    const uploadStep = workflowStep(platformRepresentativeWorkflow, "Upload representative commerce selector evidence");

    expect(platformRepresentativeWorkflow).toContain(
      "REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT: ${{ github.workspace }}/artifacts/representative-commerce-state/representative-commerce-state-evidence.json",
    );
    expect(refreshStep).toContain("mkdir -p artifacts/representative-commerce-state");
    expect(refreshStep).toContain(
      "pnpm --filter @chase-sets/app-platform-api run representative-commerce-state:production",
    );
    expect(uploadStep).toContain("actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(uploadStep).toContain("name: representative-commerce-state-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(uploadStep).toContain("path: artifacts/representative-commerce-state");
    expect(uploadStep).toContain("if-no-files-found: error");
  });

  it("parses the production Postgres cluster id from indented Terraform state fallback output", () => {
    const restorePointStep = workflowStep(platformProductionWorkflow, "Create production database restore point");

    expect(restorePointStep).toContain("terraform output -raw postgres_cluster_id");
    expect(restorePointStep).toContain("terraform state list");
    expect(restorePointStep).toContain(`awk '/(^|\\.)digitalocean_database_cluster\\./ { print; exit }'`);
    expect(restorePointStep).toContain("Using production database cluster Terraform state address");
    expect(restorePointStep).toContain(`terraform state show -no-color "$database_cluster_address"`);
    expect(restorePointStep).toContain(`awk -F '='`);
    expect(restorePointStep).toContain(`gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)`);
    expect(restorePointStep).toContain(`key == "id"`);
    expect(restorePointStep).toContain(`gsub(/^[[:space:]"]+|[[:space:]"]+$/, "", value)`);
    expect(restorePointStep).toContain("[ -f tfplan ]");
    expect(restorePointStep).toContain(
      "node ../../../scripts/terraform-plan-inspection.mjs postgres-cluster-id tfplan",
    );
    expect(restorePointStep).toContain("Using production database cluster id from Terraform plan.");
    expect(restorePointStep).toContain("git fetch origin production");
    expect(restorePointStep).toContain('--pre-migrate-state-key "$pre_migrate_state_key"');
  });

  it("keys the restore point to the live Helm revision, not the production marker alone", () => {
    const steps = parse(platformProductionWorkflow).jobs["deploy-production"].steps;
    const position = (name) => {
      const index = steps.findIndex((step) => step.name === name);
      expect(index, name).toBeGreaterThan(-1);
      return index;
    };
    const restorePoint = position("Create production database restore point");
    // Reading Helm needs the production Kubernetes context. The fork must still come before the add-ons, the marker
    // recovery, Terraform apply and the Helm upgrade that migrates.
    expect(position("Configure production marker recovery context")).toBeLessThan(restorePoint);
    expect(restorePoint).toBeLessThan(position("Install production DOKS ingress and certificate add-ons"));
    expect(restorePoint).toBeLessThan(position("Capture production rollback target"));
    expect(restorePoint).toBeLessThan(position("Terraform apply"));
    expect(restorePoint).toBeLessThan(position("Deploy production Kubernetes release"));

    const { run } = steps[restorePoint];
    expect(run).toContain('--production-marker-commit "$production_marker_commit"');
    expect(run).toContain('--helm-release "$CHASE_SETS_HELM_RELEASE"');
    expect(run).toContain('--helm-namespace "$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(run).not.toContain('"production-marker:');
  });

  it("takes the restore point with the workflow commit's script, so an older release can still be deployed", () => {
    const { run } = parse(platformProductionWorkflow).jobs["deploy-production"].steps.find(
      (step) => step.name === "Create production database restore point",
    );
    const root = mkdtempSync(join(tmpdir(), "restore-point-release-"));
    try {
      // The release checkout holds an older script that must not run.
      mkdirSync(join(root, "scripts"));
      writeFileSync(join(root, "scripts/production-db-restore-point.mjs"), "process.exit(96);\n");
      const stepDirectory = join(root, "infrastructure/digitalocean/platform");
      mkdirSync(stepDirectory, { recursive: true });
      mkdirSync(join(root, "runner-temp"));
      const result = spawnSync(operatorBash, ["-s"], {
        // The git stand-in serves the working tree's files, and only for the workflow commit the step must name.
        input: [
          "terraform() { printf 'db-prod-1'; }",
          "git() {",
          '  [ "$1" = archive ] && [ "$2" = "$GITHUB_SHA" ] || return 97',
          "  shift 2",
          '  (cd "$TOOL_SOURCE" && tar -cf - "$@")',
          "}",
          run,
        ].join("\n"),
        cwd: stepDirectory,
        env: {
          ...process.env,
          TOOL_SOURCE: resolve(".").replaceAll("\\", "/"),
          GITHUB_SHA: "c".repeat(40),
          GITHUB_RUN_ID: "100",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: join(root, "github-output"),
          GITHUB_WORKSPACE: root.replaceAll("\\", "/"),
          RUNNER_TEMP: join(root, "runner-temp").replaceAll("\\", "/"),
          RELEASE_COMMIT: "a".repeat(40),
          RELEASE_MODE: "normal",
          CHASE_SETS_HELM_RELEASE: "chase-sets-platform",
          CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform",
          // Without a key or a marker, a PITR release keeps the real script away from Helm and DigitalOcean.
          PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY: "",
          PRODUCTION_DB_RESTORE_POINT_BYPASS: "false",
          PRODUCTION_DB_RESTORE_POINT_SKIP: "true",
          PRODUCTION_DB_RESTORE_POINT_SKIP_REASON: "synthetic",
        },
        encoding: "utf8",
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      const record = JSON.parse(
        readFileSync(join(root, "artifacts/release-health/production-db-restore-point.json"), "utf8"),
      );
      expect(record).toMatchObject({
        result: "skipped",
        releaseCommit: "a".repeat(40),
        preMigrateState: { key: null },
      });
      expect(readFileSync(join(root, "github-output"), "utf8")).toContain("restore_point_result=skipped\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("renews the registry login between a long restore-point wait and a retry's marker reconcile", () => {
    const steps = parse(platformProductionWorkflow).jobs["deploy-production"].steps;
    const position = (name) => steps.findIndex((step) => step.name === name);
    const renewal = position("Renew registry login for retry marker reconcile");
    expect(renewal).toBeGreaterThan(position("Create production database restore point"));
    expect(renewal).toBeLessThan(position("Capture production rollback target"));
    // A failed renewal must not become a second failed step: retry admission allows only the capture step's failure.
    expect(steps[renewal]).toEqual({
      name: "Renew registry login for retry marker reconcile",
      if: "env.SHOULD_DEPLOY != 'false' && env.PRODUCTION_MARKER_RETRY_ATTEMPT == 'true'",
      "continue-on-error": true,
      run: "doctl registry login --expiry-seconds 3600",
    });
  });

  it("gives an audited emergency restore-point bypass precedence over the routine PITR skip (#6270)", () => {
    const restorePointStep = workflowStep(platformProductionWorkflow, "Create production database restore point");
    const incidentContext = {
      eventName: "workflow_dispatch",
      emergencyRelease: true,
      restorePointRequired: "false",
    };
    const bypassExpression = workflowEnvironmentExpression(restorePointStep, "PRODUCTION_DB_RESTORE_POINT_BYPASS");
    const skipExpression = workflowEnvironmentExpression(restorePointStep, "PRODUCTION_DB_RESTORE_POINT_SKIP");

    expect({
      bypass: evaluateRestorePointWorkflowExpression(bypassExpression, incidentContext),
      skip: evaluateRestorePointWorkflowExpression(skipExpression, incidentContext),
    }).toEqual({
      bypass: "true",
      skip: "false",
    });

    const predecessorSkipExpression =
      "${{ needs.resolve-release.outputs.production_restore_point_required == 'true' && 'false' || 'true' }}";
    expect(evaluateRestorePointWorkflowExpression(predecessorSkipExpression, incidentContext)).toBe("true");
  });

  it("reaps production restore-point forks on a six-hour cleanup window", () => {
    expect(platformProductionRestorePointCleanupWorkflow).toContain('cron: "17 3,9,15,21 * * *"');
    expect(platformProductionRestorePointCleanupWorkflow).toContain('default: "6"');
    expect(platformProductionRestorePointCleanupWorkflow).toContain(
      `MIN_AGE_HOURS: \${{ github.event.inputs.min_age_hours || '6' }}`,
    );
    expect(platformProductionRestorePointCleanupWorkflow).toContain('--min-age-hours "$MIN_AGE_HOURS"');
    expect(platformProductionRestorePointCleanupWorkflow).toContain("PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES");
  });

  it("never reaps a reused restore point before its deploy job must have ended, plus an hour to hold it", () => {
    const deploy = parse(platformProductionWorkflow).jobs["deploy-production"];
    const sweep = deploy.steps.find((step) => step.name === "Clean up expired restore-point forks");
    const cleanup = parse(platformProductionRestorePointCleanupWorkflow);
    const scheduled = Object.values(cleanup.jobs)
      .flatMap((job) => job.steps)
      .find((step) => step.env?.MIN_AGE_HOURS);
    const cleanupAges = [
      DEFAULT_MIN_AGE_HOURS,
      Number(/--min-age-hours (\d+) /.exec(sweep.run)[1]),
      Number(cleanup.on.workflow_dispatch.inputs.min_age_hours.default),
      Number(/\|\| '(\d+)' }}$/.exec(scheduled.env.MIN_AGE_HOURS)[1]),
    ];
    const latestNeed =
      DEFAULT_PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS * 60 + Number(deploy["timeout-minutes"]) + 60;
    expect(latestNeed).toBeGreaterThan(60);
    for (const hours of cleanupAges) {
      expect(hours * 60).toBeGreaterThanOrEqual(latestNeed);
    }
  });

  it("resets context data without disabling protection or replacing the managed staging cluster", () => {
    const steps = parse(platformStagingResetWorkflow).jobs["reset-staging"].steps;
    const destroy = steps.find((step) => step.name === "Terraform destroy staging platform");
    expect(destroy["working-directory"]).toBe("infrastructure/digitalocean/platform");
    expect(destroy.run).not.toContain("disable-terraform-prevent-destroy");
    expect(destroy.run).not.toContain("digitalocean_database_cluster");
    expect(destroy.run).not.toContain("digitalocean_monitor_alert");
    expect(destroy.run).toContain("-target=digitalocean_database_db.contexts");
    expect(destroy.run).toContain("-target=digitalocean_database_connection_pool.contexts");
    expect(destroy.run).toContain("terraform plan -destroy -out=reset.tfplan");
    expect(destroy.run).toContain("terraform apply -auto-approve reset.tfplan");
    expect(terraformResourceBlock(platformMain, "digitalocean_database_cluster", "postgres")).toContain(
      "prevent_destroy = true",
    );
  });

  it("gates a destructive staging reset on the support-safe staging-refresh preflight", () => {
    const preflightStep = workflowStep(
      platformStagingResetWorkflow,
      "Gate staging refresh provider and set-matrix preflight",
    );

    expect(platformStagingResetWorkflow).toContain("allow_scrydex_usage_check:");
    expect(platformStagingResetWorkflow).toContain("confirm_no_staging_evidence_overlap:");
    expect(platformStagingResetWorkflow).toContain("actions: read");
    expect(preflightStep).not.toMatch(/^\s*if:/m);
    expect(preflightStep).toContain("node ./scripts/staging-refresh-preflight.mjs");
    expect(preflightStep).toContain("--skip-github-metadata");
    expect(preflightStep).toContain("--skip-deployed-secret-check");
    expect(preflightStep).toContain("STAGING_REFRESH_ALLOW_CREDITED_PROVIDER_READS");
    expect(preflightStep).toContain("STAGING_REFRESH_NO_SCHEDULED_OVERLAP_CONFIRMED");
    expect(preflightStep).not.toContain("TCGPLAYER_AUTOMATION_TCG_AUTH_COOKIE");
    expect(preflightStep).toContain("SCRYDEX_API_KEY");
    expect(preflightStep).toContain("STRIPE_SECRET_KEY");
    expect(preflightStep).toContain("EASYPOST_API_KEY");
    expect(platformStagingResetWorkflow.indexOf("Gate staging refresh provider and set-matrix preflight")).toBeLessThan(
      platformStagingResetWorkflow.indexOf("Terraform init staging environment DNS"),
    );
    expect(platformStagingResetWorkflow).toContain("staging-refresh-preflight-${{ github.run_id }}");

    const overlapRecheckStep = workflowStep(
      platformStagingResetWorkflow,
      "Re-check staging refresh overlap before destroy",
    );
    expect(overlapRecheckStep).not.toMatch(/^\s*if:/m);
    expect(overlapRecheckStep).toContain("node ./scripts/staging-refresh-preflight.mjs --overlap-only");
    const overlapRecheckIndex = platformStagingResetWorkflow.indexOf(
      "- name: Re-check staging refresh overlap before destroy",
    );
    const destroyIndex = platformStagingResetWorkflow.indexOf("- name: Terraform destroy staging platform");
    expect(overlapRecheckIndex).toBeLessThan(destroyIndex);
    expect(platformStagingResetWorkflow.slice(overlapRecheckIndex, destroyIndex).match(/^\s*- name:/gm)).toHaveLength(
      1,
    );
  });

  it("checks the original staging cluster before any mutation and applies only the inspected plans", () => {
    const workflow = parse(platformStagingResetWorkflow);
    const steps = workflow.jobs["reset-staging"].steps;
    const step = (name) => steps.find((item) => item.name === name);
    expect(workflow.on.workflow_dispatch.inputs).not.toHaveProperty("mode");
    expect(step("Resolve release commit").run).toContain('--release-ref "$GITHUB_SHA"');
    expect(step("Upload staging refresh preflight evidence").if).toBe("${{ always() }}");
    const verify = step("Verify staging database identity before reset");
    const destroy = step("Terraform destroy staging platform");
    const recreate = step("Terraform plan staging recreate");
    const apply = step("Terraform apply staging recreate");
    for (const item of [verify, destroy, recreate, apply]) {
      expect(item["working-directory"]).toBe("infrastructure/digitalocean/platform");
      expect(item.if).toBeUndefined();
      expect(item["continue-on-error"]).toBeUndefined();
    }
    expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(step("Terraform apply staging environment DNS")));
    expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(destroy));
    expect(verify.run).toContain("terraform plan -detailed-exitcode");
    expect(verify.run).not.toContain("-target");
    expect(steps.indexOf(recreate)).toBeLessThan(steps.indexOf(apply));
    expect(apply.run).toBe("terraform apply -auto-approve tfplan");
    const id = "12345678-1234-1234-1234-123456789012";
    const cluster = { id, name: "chase-sets-staging-postgres", region: "nyc3", status: "online", engine: "pg" };
    const jq = resolveDoksTestJqPath();
    const run = (item, data, planStatus = 0) =>
      spawnSync(
        operatorBash,
        [
          "-c",
          `
        jq() { "$TEST_JQ" "$@"; }
        doctl() { [[ "$*" == "databases get $RESET_CLUSTER_ID --output json" ]] && echo "$FIXTURE"; }
        terraform() {
          case "$1" in
            output) [[ "$*" == "output -raw postgres_cluster_id" ]] && echo "$RESET_CLUSTER_ID" ;;
            plan) return "$PLAN_STATUS" ;;
            show) echo "$FIXTURE" ;;
            apply) echo "applied $3" ;;
            *) return 1 ;;
          esac
        }
        ${item.run}
      `,
        ],
        {
          encoding: "utf8",
          cwd: resolve("infrastructure/digitalocean/platform"),
          env: {
            PATH: process.env.PATH,
            TEST_JQ: jq,
            RESET_CLUSTER_ID: id,
            GITHUB_ENV: "/dev/null",
            FIXTURE: JSON.stringify(data),
            PLAN_STATUS: String(planStatus),
          },
        },
      );
    expect(run(verify, [cluster]).status).toBe(0);
    for (const data of [
      [],
      [cluster, cluster],
      [{ ...cluster, id: "other" }],
      [{ ...cluster, status: "offline" }],
      [{ ...cluster, name: "chase-sets-production-postgres" }],
      [{ ...cluster, region: "other" }],
      [{ ...cluster, engine: "other" }],
    ]) {
      expect(run(verify, data).status).toBe(1);
    }
    expect(run(verify, [cluster], 2).status).toBe(1);
    const db = {
      type: "digitalocean_database_db",
      name: "contexts",
      mode: "managed",
      change: { actions: ["delete"], before: { cluster_id: id } },
    };
    const plan = (...resource_changes) => ({ complete: true, errored: false, resource_changes });
    const resources = [
      db,
      { ...db, type: "digitalocean_database_connection_pool" },
      { ...db, type: "digitalocean_database_user" },
      { ...db, type: "digitalocean_database_user", name: "wake_listeners" },
      { ...db, type: "terraform_data", name: "context_database_grants" },
      { ...db, type: "terraform_data", name: "wake_listener_database_grants" },
    ];
    expect(run(destroy, plan(...resources)).stdout.trim()).toBe("applied reset.tfplan");
    for (const data of [
      plan(),
      { ...plan(db), errored: true },
      plan(db, { ...db, mode: "data" }),
      plan(db, { ...db, type: "terraform_data", name: "other" }),
      plan(db, { ...db, type: "digitalocean_record" }),
      plan(db, { ...db, type: "digitalocean_monitor_alert" }),
      plan(db, { ...db, change: { ...db.change, actions: ["update"] } }),
      plan(db, { ...db, change: { ...db.change, actions: ["forget"] } }),
      plan(db, { ...db, type: "digitalocean_database_cluster" }),
      plan(db, { ...db, change: { ...db.change, before: { cluster_id: "other" } } }),
      plan(db, { ...db, change: { ...db.change, actions: ["delete", "create"] } }),
    ]) {
      const result = run(destroy, data);
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("applied");
    }
    const pg = {
      mode: "managed",
      type: "digitalocean_database_cluster",
      address: "digitalocean_database_cluster.postgres[0]",
      change: { actions: ["no-op"], before: { id }, after: { id } },
    };
    const creates = resources.map((row) => ({
      ...row,
      change: { actions: ["create"], after: { cluster_id: id } },
    }));
    expect(run(recreate, plan(pg, ...creates)).status).toBe(0);
    for (const data of [
      plan(...creates),
      plan(pg),
      plan(pg, pg, ...creates),
      plan(pg, db, ...creates),
      plan(pg, ...creates, { ...creates[0], type: "digitalocean_record" }),
      plan(pg, ...creates, { ...creates[0], change: { actions: ["create"], after: { cluster_id: "other" } } }),
      plan({ ...pg, change: { ...pg.change, after: { id: "other" } } }, ...creates),
      plan({ ...pg, change: { ...pg.change, actions: ["update"] } }, ...creates),
      { ...plan(pg, ...creates), complete: false },
    ]) {
      expect(run(recreate, data).status).toBe(1);
    }
  }, 30000);

  it("keeps shared Catalog asset buckets and CDN domains in their own stable root", () => {
    expect(catalogAssetsMain).toContain('resource "digitalocean_spaces_bucket" "catalog_assets"');
    expect(catalogAssetsMain).toContain('acl           = "private"');
    expect(catalogAssetsMain).toContain("prevent_destroy = true");
    expect(catalogAssetsMain).toContain('resource "digitalocean_cdn" "catalog_assets"');
    expect(catalogAssetsMain).toContain('resource "digitalocean_certificate" "catalog_assets_cdn"');
    expect(catalogAssetsMain).not.toContain("digitalocean_record");
    expect(catalogAssetsLocals).toContain('preview    = "chase-sets-preview-catalog-assets"');
    expect(catalogAssetsLocals).toContain('staging    = "assets.staging.${var.root_domain}"');
    expect(catalogAssetsLocals).toContain('production = "assets.${var.root_domain}"');
    expect(platformStagingResetWorkflow).toContain("Verify staging catalog asset CDN");
    expect(platformStagingResetWorkflow).toContain("disable-terraform-prevent-destroy.mjs main.tf");
    expect(platformStagingResetWorkflow).toContain("terraform import digitalocean_cdn.catalog_assets");
    expect(platformStagingResetWorkflow).toContain("doctl compute cdn list --output json");
    expect(platformStagingResetWorkflow).toContain('record_name="${custom_domain%.staging.chasesets.com}"');
    expect(platformStagingResetWorkflow).toContain(
      "doctl compute domain records list staging.chasesets.com --output json",
    );
    expect(platformStagingResetWorkflow).toContain("Catalog asset CDN root must stay protected; expected 403");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("repair catalog-assets cdn state");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("doctl compute cdn list --output json");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("terraform state rm digitalocean_cdn.catalog_assets");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("terraform import digitalocean_cdn.catalog_assets");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("Terraform state points at an existing CDN");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("recreate-missing");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain(
      "Recreate plan must contain only creation of digitalocean_cdn.catalog_assets.",
    );
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("terraform apply -auto-approve tfplan");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("timeout-minutes: 60");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("deadline=$((SECONDS + 2700))");
    expect(platformCatalogAssetsStateRepairWorkflow).toContain("protected HTTPS 403 within 45 minutes");
    expect(platformProductionWorkflow).toContain("catalog_asset_public_base_url");
    expect(platformProductionWorkflow).toContain("Catalog asset CDN root returned expected protected status 403.");
    expect(platformProductionWorkflow).not.toContain('"${catalog_asset_public_base_url}/" >/dev/null');
  });

  it("pins destroy guards on every durable DigitalOcean state root and preserves object delivery", () => {
    expectGuardedTerraformResource(platformMain, "digitalocean_database_cluster", "postgres");
    expectGuardedTerraformResource(observabilityMain, "digitalocean_volume", "observability_data");
    expectGuardedTerraformResource(catalogAssetsMain, "digitalocean_spaces_bucket", "catalog_assets");
    expectGuardedTerraformResource(stateBootstrapMain, "digitalocean_spaces_bucket", "terraform_state");
    expectGuardedTerraformResource(doksMain, "digitalocean_kubernetes_cluster", "platform");
    expectGuardedTerraformResource(environmentDnsMain, "digitalocean_domain", "environment");

    expect(objectStorageMain).toContain('ACL: "public-read"');
    expect(digitaloceanPlatformRunbook).toContain("Stateful Destroy Guard Override");
    expect(digitaloceanPlatformRunbook).toContain("temporary source edit locally");
  });

  it("waits for post-deploy projection readiness before production smoke asserts", () => {
    const exportStep = workflowStep(platformProductionWorkflow, "Export production readiness database URLs");
    const readinessStep = workflowStep(platformProductionWorkflow, "Production post-deploy readiness gate");
    const cleanupStep = workflowStep(platformProductionWorkflow, "Remove managed Postgres CA");

    // Ordering: before the smoke check and Stage 1 canary, so projection-
    // dependent production smoke assertions measure steady state (#4012).
    const smokeIndex = platformProductionWorkflow.lastIndexOf("- name: Smoke check");
    const exportIndex = platformProductionWorkflow.indexOf("- name: Export production readiness database URLs");
    const readinessIndex = platformProductionWorkflow.indexOf("- name: Production post-deploy readiness gate");
    const cleanupIndex = platformProductionWorkflow.indexOf("- name: Remove managed Postgres CA", readinessIndex);
    const stage1Index = platformProductionWorkflow.indexOf("- name: Stage 1 production canary");
    expect(exportIndex).toBeLessThan(readinessIndex);
    expect(readinessIndex).toBeLessThan(cleanupIndex);
    expect(cleanupIndex).toBeLessThan(smokeIndex);
    expect(readinessIndex).toBeLessThan(smokeIndex);
    expect(readinessIndex).toBeLessThan(stage1Index);

    // The export step delegates the canonical trust-bearing Terraform-state path.
    expect(exportStep).toContain("uses: ./.github/actions/export-managed-postgres-authority");
    expect(exportStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(exportStep).toContain("environment: production");
    expect(exportStep).toContain(
      "contexts: ${{ format('{0},checkout,public-presence,control', vars.PRODUCTION_READINESS_GATE_SOURCE_CONTEXTS || 'checkout,public-presence') }}",
    );
    expect(exportStep).not.toContain("sslmode=require");
    expect(exportManagedPostgresAuthorityAction).toContain("terraform state pull");
    expect(exportManagedPostgresAuthorityAction).toContain("node ../../../scripts/terraform-state-database-urls.mjs");
    expect(exportManagedPostgresAuthorityAction).toContain('--ca-path "$MANAGED_POSTGRES_CA_PATH"');
    expect(exportStep).toContain("if: env.SHOULD_DEPLOY != 'false'");
    expect(exportStep).not.toContain("vars.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED == 'true'");
    expect(exportStep).toContain("continue-on-error: true");
    expect(cleanupStep).toContain("if: always() && env.SHOULD_DEPLOY != 'false'");
    expect(cleanupStep).toContain('rm -f -- "$MANAGED_POSTGRES_CA_PATH"');

    // The gate records the bounded outcome and fails closed before
    // projection-dependent smoke assertions when the budget expires.
    expect(readinessStep).toContain("node ./scripts/production-readiness-gate.mjs");
    expect(readinessStep).toContain(
      "READINESS_GATE_SOURCE_CONTEXTS: ${{ vars.PRODUCTION_READINESS_GATE_SOURCE_CONTEXTS || 'checkout,public-presence' }}",
    );
    expect(readinessStep).toContain(
      "READINESS_GATE_BUDGET_MS: ${{ vars.PRODUCTION_READINESS_GATE_BUDGET_MS || '300000' }}",
    );
    expect(readinessStep).toContain("set +e");
    expect(readinessStep).toContain('echo "outcome=${outcome}" >> "$GITHUB_OUTPUT"');
    expect(readinessStep).toContain("failing closed before projection-dependent smoke assertions");
    expect(readinessStep).not.toContain("exit 1");
    expect(readinessStep).toContain('exit "$gate_exit"');
    expect(readinessStep).toContain("artifacts/release-health/production-readiness-gate.json");
    expect(platformProductionWorkflow).toContain("artifacts/release-health/production-readiness-gate.json");
  });

  it("reconciles managed Postgres CA trust exactly once per staging and production deploy before Helm selection", () => {
    const credentialNames = [
      "TF_VAR_digitalocean_token",
      "TF_VAR_spaces_access_id",
      "TF_VAR_spaces_secret_key",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "DIGITALOCEAN_ACCESS_TOKEN",
    ];
    const stagingTrust = workflowStep(platformProductionWorkflow, "Reconcile staging managed Postgres CA trust");
    const productionTrust = workflowStep(platformProductionWorkflow, "Reconcile production managed Postgres CA trust");
    const stagingUrlExport = workflowStep(platformProductionWorkflow, "Export staging Kubernetes database URLs");
    const productionUrlExport = workflowStep(platformProductionWorkflow, "Export production Kubernetes database URLs");
    const stagingWritablePreflight = workflowStep(
      platformProductionWorkflow,
      "Reconcile staging KEDA managed Postgres CA",
    );

    for (const [environment, step] of [
      ["staging", stagingTrust],
      ["production", productionTrust],
    ]) {
      expect(step).toContain("uses: ./.github/actions/export-managed-postgres-authority");
      expect(step).toContain("mode: trust-only-kubernetes-secret");
      expect(step).toContain(`environment: ${environment}`);
      expect(step).toContain("namespace: ${{ env.CHASE_SETS_KUBERNETES_NAMESPACE }}");
      for (const credential of credentialNames) expect(step).toContain(`${credential}:`);
      expect(step).not.toContain("contexts:");
      expect(step).not.toContain("connection-mode:");
    }
    expect(workflowSteps(platformProductionWorkflow, "Reconcile staging managed Postgres CA trust")).toHaveLength(1);
    expect(workflowSteps(platformProductionWorkflow, "Reconcile production managed Postgres CA trust")).toHaveLength(1);
    expect(stagingUrlExport).not.toContain("DIGITALOCEAN_ACCESS_TOKEN:");
    expect(productionUrlExport).not.toContain("DIGITALOCEAN_ACCESS_TOKEN:");
    // Runtime query URLs ride the managed transaction pools in both environments (#4775 staging, #12534 production);
    // bootstrap, waiter and listener URLs stay direct inside the exporter regardless of this mode.
    expect(stagingUrlExport).toContain("--database-environment staging");
    expect(stagingWritablePreflight).toContain("node ./scripts/postgres-writable-preflight.mjs");
    expect(stagingWritablePreflight).toContain("if: env.SHOULD_DEPLOY != 'false'");
    expect(stagingWritablePreflight).not.toContain("DIGITALOCEAN_ACCESS_TOKEN");
    expect(stagingUrlExport).toContain("--query-connection-mode pooled");
    expect(productionUrlExport).toContain("--database-environment production");
    // Production pools every context only in the proof and public profiles; landing provisions pools for its
    // active contexts alone, so it must keep direct query URLs and every other profile must export pooled.
    const landingBranch = productionUrlExport.indexOf(
      'if [ "${TF_VAR_production_runtime_profile:-landing}" = "landing" ]; then',
    );
    const otherBranch = productionUrlExport.search(/^\s*else\s*$/mu);
    const branchEnd = productionUrlExport.search(/^\s*fi\s*$/mu);
    expect(landingBranch).toBeGreaterThan(-1);
    expect(otherBranch).toBeGreaterThan(landingBranch);
    expect(branchEnd).toBeGreaterThan(otherBranch);
    const landingExport = productionUrlExport.slice(landingBranch, otherBranch);
    const pooledExport = productionUrlExport.slice(otherBranch, branchEnd);
    expect(landingExport).toContain("--query-connection-mode direct");
    expect(landingExport).not.toContain("--query-connection-mode pooled");
    expect(pooledExport).toContain("--query-connection-mode pooled");
    expect(pooledExport).not.toContain("--query-connection-mode direct");
    expect(productionUrlExport.match(/--query-connection-mode /gu)).toHaveLength(2);

    const stagingSecret = platformProductionWorkflow.indexOf("- name: Apply staging Kubernetes runtime secrets");
    const stagingUrlIndex = platformProductionWorkflow.indexOf("- name: Export staging Kubernetes database URLs");
    const stagingTrustIndex = platformProductionWorkflow.indexOf("- name: Reconcile staging managed Postgres CA trust");
    const stagingHelm = platformProductionWorkflow.indexOf("- name: Deploy staging Kubernetes release");
    expect(stagingSecret).toBeLessThan(stagingTrustIndex);
    expect(stagingUrlIndex).toBeLessThan(stagingSecret);
    expect(stagingSecret).toBeLessThan(stagingTrustIndex);
    expect(stagingTrustIndex).toBeLessThan(stagingHelm);

    const productionSecret = platformProductionWorkflow.indexOf("- name: Apply production Kubernetes runtime secrets");
    const productionTrustIndex = platformProductionWorkflow.indexOf(
      "- name: Reconcile production managed Postgres CA trust",
    );
    const productionRollbackTarget = platformProductionWorkflow.indexOf("- name: Capture production rollback target");
    const productionTerraformApply = platformProductionWorkflow.indexOf(
      "- name: Terraform apply",
      productionRollbackTarget,
    );
    const productionRollbackReadiness = platformProductionWorkflow.indexOf(
      "- name: Evaluate production rollback readiness",
    );
    const productionHelm = platformProductionWorkflow.indexOf("- name: Deploy production Kubernetes release");
    expect(productionRollbackTarget).toBeLessThan(productionTerraformApply);
    expect(productionSecret).toBeLessThan(productionTrustIndex);
    expect(productionTrustIndex).toBeLessThan(productionRollbackReadiness);
    expect(productionRollbackReadiness).toBeLessThan(productionHelm);
  });

  it("rolls day-after managed Postgres CA changes through staging before production", () => {
    const stagingJob = workflowJob(platformProductionWorkflow, "reconcile-managed-postgres-ca-staging");
    const productionJob = workflowJob(platformProductionWorkflow, "reconcile-managed-postgres-ca-production");
    const stagingGate = workflowStep(productionJob, "Require successful staging managed Postgres CA reconciliation");
    const stagingReceipt = workflowStep(stagingJob, "Record successful staging managed Postgres CA reconciliation");
    const stagingPublish = workflowStep(stagingJob, "Publish successful staging managed Postgres CA reconciliation");

    expect(stagingJob).toContain("environment: staging");
    expect(stagingJob).toContain("group: platform-deploy-staging");
    expect(productionJob).toContain("environment: production");
    expect(productionJob).toContain("group: platform-deploy-production");
    expect(stagingJob).not.toContain("matrix:");
    expect(productionJob).not.toContain("matrix:");
    expect(productionReconciliationNeedsSuccessfulStaging(platformProductionWorkflow)).toBe(true);

    const dependencyLine = "      - reconcile-managed-postgres-ca-staging\n";
    expect(occurrenceCount(platformProductionWorkflow.replaceAll("\r\n", "\n"), dependencyLine)).toBe(1);
    const dependencyRemovalMutant = platformProductionWorkflow.replaceAll("\r\n", "\n").replace(dependencyLine, "");
    expect(productionReconciliationNeedsSuccessfulStaging(dependencyRemovalMutant)).toBe(false);

    expect(stagingGate).toContain("uses: actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131");
    expect(stagingGate).toContain("name: managed-postgres-ca-staging-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(productionJob.indexOf(stagingGate)).toBeLessThan(productionJob.indexOf("digitalocean/action-doctl"));
    expect(productionJob.indexOf(stagingGate)).toBeLessThan(
      productionJob.indexOf(workflowStep(productionJob, "Reconcile day-after managed Postgres CA trust")),
    );

    for (const [environment, job] of [
      ["staging", stagingJob],
      ["production", productionJob],
    ]) {
      const trustStep = workflowStep(job, "Reconcile day-after managed Postgres CA trust");
      const rolloutEvaluation = workflowStep(job, "Evaluate managed Postgres CA pod-template reconciliation");
      const rolloutStep = workflowStep(job, "Reconcile managed Postgres CA pod templates");
      expect(trustStep).toContain("uses: ./.github/actions/export-managed-postgres-authority");
      expect(trustStep).toContain("mode: trust-only-kubernetes-secret");
      expect(trustStep).toContain(`environment: ${environment}`);
      expect(rolloutEvaluation).toContain('helm get values "$CHASE_SETS_HELM_RELEASE"');
      expect(rolloutEvaluation).toContain(".global.managedPostgresCaSha256 // empty");
      expect(rolloutEvaluation).toContain(
        'desired="${{ steps.managed_postgres_ca.outputs.managed-postgres-ca-sha256 }}"',
      );
      expect(rolloutEvaluation).toContain('if [ "$deployed" = "$desired" ]; then');
      expect(rolloutEvaluation).toContain('echo "changed=false"');
      expect(rolloutEvaluation).toContain('echo "changed=true"');
      expect(rolloutStep).toContain("if: steps.managed_postgres_ca_rollout.outputs.changed == 'true'");
      expect(rolloutStep).toContain(`--runtime-env "DEPLOYMENT_ENVIRONMENT=${environment}"`);
    }

    expect(stagingPublish).toContain("uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(stagingPublish).toContain(
      "name: managed-postgres-ca-staging-${{ github.run_id }}-${{ github.run_attempt }}",
    );
    expect(stagingPublish).toContain("if-no-files-found: error");
    expect(stagingJob.indexOf(stagingReceipt)).toBeLessThan(stagingJob.indexOf(stagingPublish));

    const helmOnlyScope = classifyChanges({
      changedFiles: ["infrastructure/helm/platform/templates/deployment.yaml"],
      workspaces: [],
    });
    const docsOnlyScope = classifyChanges({
      changedFiles: ["docs/runbooks/digitalocean-platform-deployment.md"],
      workspaces: [],
    });
    expect(dayAfterManagedPostgresCaJobsAreEligible(platformProductionWorkflow, helmOnlyScope)).toBe(false);
    expect(dayAfterManagedPostgresCaJobsAreEligible(platformProductionWorkflow, docsOnlyScope)).toBe(true);
    expect(platformKubernetesDeploymentScript).toContain('"--reuse-values"');
    expect(platformKubernetesDeploymentScript).toContain('"--no-hooks"');
  });

  it("captures staging wake drill worker status through the internal DOKS worker endpoint", () => {
    const wakeDrillJob = workflowJob(platformStagingWakeDrillsWorkflow, "staging-wake-drill");
    const kubeconfigStep = workflowStep(wakeDrillJob, "Configure staging Kubernetes context");
    const portForwardStep = workflowStep(wakeDrillJob, "Start staging worker-status port-forward");
    const runDrillStep = workflowStep(wakeDrillJob, "Run staging wake drill");

    expect(wakeDrillJob).toContain("CHASE_SETS_KUBERNETES_NAMESPACE: chase-sets-platform");
    expect(wakeDrillJob).toContain("digitalocean/action-doctl@3cb3953159719656269e044e0e24ca16dd2a690f");
    expect(wakeDrillJob).toContain("token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");

    expect(kubeconfigStep).toContain("infrastructure/digitalocean/doks");
    expect(kubeconfigStep).toContain("-backend-config=key=doks/staging.tfstate");
    expect(kubeconfigStep).toContain("terraform output -raw kubeconfig");
    expect(kubeconfigStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(kubeconfigStep).toContain("Terraform DOKS kubeconfig output did not contain a usable current-context");
    expect(kubeconfigStep).toContain('doctl kubernetes cluster kubeconfig show "$cluster_id"');
    expect(kubeconfigStep).toContain('doctl kubernetes cluster kubeconfig show "$cluster_name"');
    expect(kubeconfigStep).toContain("KUBECONFIG=");

    expect(portForwardStep).toContain("app.kubernetes.io/component=platform-worker");
    expect(portForwardStep).toContain("app.kubernetes.io/instance=chase-sets-platform");
    expect(portForwardStep).toContain("kubectl port-forward");
    expect(portForwardStep).toContain('"deployment/${worker_deployment}"');
    expect(portForwardStep).toContain(
      '--output jsonpath=\'{.spec.template.spec.containers[?(@.name=="platform-worker")].ports[?(@.name=="http")].containerPort}\'',
    );
    expect(portForwardStep).toContain(
      "Could not resolve staging platform-worker http container port from deployment/${worker_deployment}.",
    );
    expect(portForwardStep).toContain('"${worker_status_port}:${worker_target_port}"');
    expect(portForwardStep).not.toContain("worker_target_port=6183");
    expect(portForwardStep).toContain(
      "WAKE_DRILL_WORKER_STATUS_URL=http://127.0.0.1:${worker_status_port}/internal/workers/status",
    );
    expect(portForwardStep).toContain("Staging worker-status port-forward is ready.");

    expect(runDrillStep).not.toContain("STAGING_PLATFORM_WORKER_STATUS_URL");
    expect(runDrillStep).not.toContain("WAKE_DRILL_WORKER_STATUS_URL:");
  });

  it("provisions databases for every platform-api bounded context", () => {
    const managedContexts = terraformStringList(platformLocals, "platform_context_names");
    expect(managedContexts).toEqual(expect.arrayContaining(platformApiContextNames()));
  });

  it("separates provisioned database contexts from active runtime and route exposure", () => {
    const landingContexts = terraformStringList(platformLocals, "landing_context_names");
    const landingExposedRouteContexts = terraformStringList(platformLocals, "landing_exposed_route_context_names");
    const platformContexts = terraformStringList(platformLocals, "platform_context_names");

    expect(landingContexts.filter((contextName) => contextName !== "control").sort()).toEqual(
      platformApiRuntimeContextNames("landing"),
    );
    expect(landingExposedRouteContexts.sort()).toEqual(platformApiExposedContextNames("landing"));
    expect(landingContexts).not.toContain("checkout");
    expect(landingContexts).not.toContain("payments");
    expect(landingContexts).toEqual(expect.arrayContaining(["commercial-terms", "settlement"]));
    expect(landingExposedRouteContexts).not.toContain("commercial-terms");
    expect(landingExposedRouteContexts).not.toContain("settlement");
    expect(platformContexts).toEqual(expect.arrayContaining(["checkout", "payments", "settlement"]));
    expect(platformLocals).toContain(
      "active_runtime_context_names = local.platform_enabled ? local.platform_context_names : local.landing_context_names",
    );
    expect(platformLocals).toContain(
      "exposed_route_context_names  = local.platform_enabled ? local.platform_context_names : local.landing_exposed_route_context_names",
    );
    expect(platformLocals).toContain("context_names = local.active_runtime_context_names");
    expect(platformLocals).toContain(
      "provisioned_context_names = local.is_production ? local.production_provisioned_context_names : local.active_runtime_context_names",
    );
    expect(platformLocals).toContain("context_database_names = local.provisioned_context_names");
  });

  it("pre-provisions production context databases even when public marketplace exposure is gated", () => {
    const activeContexts = terraformStringList(platformLocals, "platform_context_names");
    const additionalProvisionedContexts = terraformStringList(
      platformLocals,
      "production_additional_provisioned_context_names",
    );

    expect(activeContexts).not.toContain("reputation");
    expect(additionalProvisionedContexts).toEqual(["reputation"]);
    expect(platformLocals).toContain("production_provisioned_context_names = distinct(concat(");
    expect(platformLocals).toContain("local.platform_context_names");
    expect(platformLocals).toContain("local.production_additional_provisioned_context_names");
    // Provisioning locals (name tokens, databases, users) iterate the full
    // provisioned set. #4655 moved context_database_urls to iterate the active
    // local.context_names (only active contexts get a query pool), and the
    // per-preview in-cluster Postgres change (#4656) adds one provisioned-set
    // comprehension for the synthesized preview URLs, so the provisioned-set
    // iteration count is 4. Production provisioning semantics are unchanged.
    expect(occurrenceCount(platformLocals, "for context_name in local.context_database_names :")).toBe(4);
  });

  it("keeps production context database names within DigitalOcean limits", () => {
    const managedContexts = [
      ...terraformStringList(platformLocals, "platform_context_names"),
      ...terraformStringList(platformLocals, "production_additional_provisioned_context_names"),
    ];
    expect(standbyContexts).toEqual(managedContexts);
    const databaseNameOverrides = terraformStringMap(platformLocals, "context_database_name_token_overrides");
    const databaseNames = managedContexts.map((contextName) => {
      const token = databaseNameOverrides[contextName] ?? contextName.replaceAll("-", "_");
      return `chase_sets_production_${token}`;
    });

    expect(platformMain).toContain('check "context_database_name_lengths"');
    expect(databaseNames.filter((databaseName) => databaseName.length > 40)).toEqual([]);
    expect(databaseNames).toContain("chase_sets_production_platform_ops");
  });

  it("guards scheduled registry cleanup against queued or active platform release work", () => {
    const deployLaneStep = workflowStep(platformRegistryCleanupWorkflow, "Check deploy lane");
    const cleanupStep = workflowStep(platformRegistryCleanupWorkflow, "Cleanup registry tags");
    const validateStep = workflowStep(platformRegistryCleanupWorkflow, "Validate canonical registry cleanup record");
    const uploadStep = workflowStep(platformRegistryCleanupWorkflow, "Upload registry cleanup artifact");

    expect(platformRegistryCleanupWorkflow).toContain("actions: read");
    expect(platformRegistryCleanupWorkflow).toContain("group: platform-registry-mutation");
    expect(platformProductionWorkflow).toContain("|| 'platform-registry-mutation' }}");
    expect(platformStagingResetWorkflow).toContain("group: platform-registry-mutation");
    expect(platformStagingResetWorkflow).toContain("group: platform-deploy-staging");
    expect(platformRegistryCleanupWorkflow).toContain("DOCR garbage collection makes the registry read-only");
    expect(
      workflowStep(workflowJob(platformProductionWorkflow, "deploy-production"), "Mark production release"),
    ).toContain("node ./scripts/production-release-marker.mjs publish");
    expect(readFileSync(resolve("scripts/production-release-marker.mjs"), "utf8")).toMatch(
      /"docker",\s*\["buildx",\s*"imagetools",\s*"create",\s*"--tag",\s*image,/,
    );
    const resetJob = workflowJob(platformStagingResetWorkflow, "reset-staging");
    expect(resetJob).not.toContain("docker/setup-buildx-action");
    expect(resetJob).not.toContain("gh workflow run");
    expect(workflowStep(resetJob, "Report staging recovery required")).toContain("staging-only recovery");
    expect(deployLaneStep).toContain('{ workflow: "platform-production.yml" }');
    expect(deployLaneStep).toContain('{ workflow: "platform-staging-reset.yml" }');
    expect(deployLaneStep).toContain('{ workflow: "platform-release-candidate.yml", event: "push" }');
    expect(deployLaneStep).toContain('{ workflow: "platform-pr.yml", event: "merge_group" }');
    expect(deployLaneStep).toContain('const statuses = ["queued", "in_progress", "waiting", "requested", "pending"];');
    expect(deployLaneStep).toContain('reason: "deploy-lane-active"');
    expect(deployLaneStep).toContain('result: "deferred"');
    expect(cleanupStep).toContain("if: steps.deploy_lane.outputs.deferred != 'true'");
    expect(cleanupStep).toContain("--retain-recent-sha-tree-tags=25");
    expect(platformRegistryCleanupWorkflow).toContain(
      "DIGITALOCEAN_REGISTRY_CLEANUP_REQUESTED_DRY_RUN: ${{ github.event_name == 'schedule' && 'false' || github.event.inputs.dry_run }}",
    );
    expect(cleanupStep).toContain('--dry-run="${DIGITALOCEAN_REGISTRY_CLEANUP_RESOLVED_DRY_RUN}"');
    expect(cleanupStep).toContain("--out artifacts/release-health/digitalocean-registry-cleanup.json");
    expect(cleanupStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_REGISTRY_TOKEN }}");
    expect(validateStep).toContain("if: ${{ always() }}");
    expect(validateStep).toContain(
      "digitalocean-registry-cleanup-record.mjs --record=artifacts/release-health/digitalocean-registry-cleanup.json",
    );
    expect(uploadStep).toContain("path: artifacts/release-health/digitalocean-registry-cleanup.json");
    expect(uploadStep).toContain("if-no-files-found: error");
    expect(uploadStep).not.toContain("if-no-files-found: ignore");
    expect(cleanupStep).not.toContain("dry_run_arg");
    expect(cleanupStep).not.toContain("--retention-days=7");
    expect(digitaloceanPlatformRunbook).toContain(
      "Platform Deploy, Platform Staging Reset, and Platform Registry Cleanup share the `platform-registry-mutation` GitHub Actions concurrency group",
    );
  });

  it("keeps every current DOCR writer behind the fail-closed registry GC gate", () => {
    expect(platformRegistryCleanupWorkflow).toContain("timeout-minutes: 135");
    expect(platformRegistryCleanupWorkflow).toContain("node ./scripts/digitalocean-registry-cleanup.mjs cleanup");
    expect(platformProductionWorkflow).toContain("digitalocean-registry-gc-gate.mjs assert-writable");
    expect(platformProductionWorkflow).toContain('docker buildx imagetools create --tag "$image" "$tree_image"');
    expect(platformProductionWorkflow).toContain('docker push "$RELEASE_IMAGE"');
    expect(platformProductionWorkflow).toContain("REGISTRY_GC_GATE_OUT");
    expect(platformProductionWorkflow).toContain(
      "root_cause_code: ${{ steps.build_image_failure_classification.outputs.root_cause_code",
    );
    expect(platformProductionWorkflow).toContain(
      "BUILD_ROOT_CAUSE_CODE: ${{ needs.build-image.outputs.root_cause_code",
    );
    expect(platformProductionWorkflow).toContain("--phase build-image");
    expect(platformPrWorkflow).toContain("digitalocean-registry-gc-gate.mjs assert-writable");
    expect(platformPrWorkflow).toContain('docker push "$image" | tee "$push_output"');
    expect(platformPrWorkflow).toContain("docker buildx build \\\n            --pull");
    const markerSource = readFileSync(resolve("scripts/production-release-marker.mjs"), "utf8");
    expect(markerSource).toContain("if (io.assertRegistryWritable) await io.assertRegistryWritable();");
    expect(markerSource).toMatch(/if \(\s*error\?\.code === "registry-gc-read-only"/);
    expect(readFileSync(resolve("scripts/digitalocean-registry-gc-gate.mjs"), "utf8")).toContain(
      'ACTIVE_GC_NOT_FOUND_PHRASE = "did not find an active garbage collection"',
    );
    expect(platformProductionWorkflow).toContain('--registry="$registry_name"');
  });

  it("stores Terraform errored state privately when platform apply fails", () => {
    const stagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const stagingDnsApplyStep = workflowStep(stagingJob, "Terraform apply staging environment DNS");
    const stagingPlanStep = workflowStep(stagingJob, "Terraform plan");
    const stagingApplyStep = workflowSteps(stagingJob, "Terraform apply").at(-1);
    const productionPlanStep = workflowStep(productionJob, "Terraform plan");
    const productionApplyStep = workflowSteps(productionJob, "Terraform apply").at(-1);
    const stagingClassificationStep = workflowStep(stagingJob, "Classify staging deployment failure");
    const stagingWritabilityStep = workflowStep(stagingJob, "Reconcile staging KEDA managed Postgres CA");
    const productionClassificationStep = workflowStep(productionJob, "Classify production deployment failure");
    expect(stagingDnsApplyStep).toContain(
      '2> >(tee "${GITHUB_WORKSPACE}/artifacts/release-health/staging-terraform-diagnostics.txt" >&2)',
    );
    expect(stagingPlanStep).toContain(
      '2> >(tee "${GITHUB_WORKSPACE}/artifacts/release-health/staging-terraform-diagnostics.txt" >&2)',
    );
    expect(stagingApplyStep).toContain(
      '2> >(tee "${GITHUB_WORKSPACE}/artifacts/release-health/staging-terraform-diagnostics.txt" >&2)',
    );
    expect(stagingClassificationStep).toContain("artifacts/release-health/staging-terraform-diagnostics.txt");
    expect(stagingWritabilityStep).toContain("id: staging_postgres_writability");
    expect(stagingWritabilityStep).toContain('if [ ! -s "$ca_path" ]; then');
    expect(stagingWritabilityStep).toContain(
      "Staging PostgreSQL CA reconciliation did not produce a non-empty certificate.",
    );
    expect(stagingWritabilityStep).toContain(
      "Staging PostgreSQL writability preflight failed; see staging-postgres-writability.txt.",
    );
    expect(stagingClassificationStep).toContain(
      "DEPLOY_ROOT_CAUSE_PHASE: ${{ steps.agent_grant_revocation_activation.outcome == 'failure' && 'agent-grant-revocation-activation' || steps.staging_postgres_writability.outcome == 'failure' && 'staging-database-writability' || 'staging-deploy' }}",
    );
    expect(productionPlanStep).toContain(
      '2> >(tee "${GITHUB_WORKSPACE}/artifacts/release-health/production-terraform-diagnostics.txt" >&2)',
    );
    expect(productionApplyStep).toContain(
      '2> >(tee "${GITHUB_WORKSPACE}/artifacts/release-health/production-terraform-diagnostics.txt" >&2)',
    );
    expect(productionClassificationStep).toContain("artifacts/release-health/production-terraform-diagnostics.txt");
    // Only an Agent Grant revocation activation failure changes the default production-deploy phase.
    expect(productionClassificationStep).toContain('--phase "$DEPLOY_ROOT_CAUSE_PHASE"');
    expect(productionClassificationStep).toContain(
      "DEPLOY_ROOT_CAUSE_PHASE: ${{ steps.agent_grant_revocation_activation.outcome == 'failure' && 'agent-grant-revocation-activation' || 'production-deploy' }}",
    );
    expect(productionClassificationStep).not.toContain("production-verification");

    for (const [environment, job] of [
      ["staging", stagingJob],
      ["production", productionJob],
    ]) {
      const steps = parse(platformProductionWorkflow).jobs[`deploy-${environment}`].steps;
      const names = steps.map((step) => step.name);
      const storeIndex = names.indexOf(`Store ${environment} Terraform errored state`);
      expect(names[storeIndex - 1]).toBe("Terraform apply");
      expect(names[storeIndex + 1]).toBe(`Remove local ${environment} Terraform errored state`);
      const [store, remove] = steps.slice(storeIndex, storeIndex + 2);
      expect(store.if).toBe("(failure() || cancelled()) && env.SHOULD_DEPLOY != 'false'");
      expect(store["continue-on-error"]).toBeUndefined();
      expect(store.env).toEqual({
        AWS_ACCESS_KEY_ID: "${{ secrets.SPACES_ACCESS_ID }}",
        AWS_SECRET_ACCESS_KEY: "${{ secrets.SPACES_SECRET_KEY }}",
      });
      expect(store.run.replace(/\s*\\\n\s*/g, " ").trim()).toBe(
        `node ./scripts/store-terraform-errored-state.mjs --environment=${environment} --state-path=infrastructure/digitalocean/platform/errored.tfstate`,
      );
      expect(remove.if).toBe("always()");
      expect(remove.run).toBe("rm -f -- infrastructure/digitalocean/platform/errored.tfstate");
      expect(workflowStep(job, "Terraform apply")).not.toContain("continue-on-error");
    }
  });

  it("fails closed when Terraform state snapshot evidence artifact is missing", () => {
    const snapshotStep = workflowStep(platformTerraformStateSnapshotWorkflow, "Snapshot Terraform state");
    const uploadStep = workflowStep(platformTerraformStateSnapshotWorkflow, "Upload Terraform state snapshot artifact");

    expect(snapshotStep).toContain("--out=artifacts/release-health/digitalocean-terraform-state-snapshot.json");
    expect(snapshotStep).not.toContain("--out artifacts/release-health/digitalocean-terraform-state-snapshot.json");
    expect(uploadStep).toContain("path: artifacts/release-health/digitalocean-terraform-state-snapshot.json");
    expect(uploadStep).toContain("if-no-files-found: error");
    expect(uploadStep).not.toContain("if-no-files-found: ignore");
  });

  it("keeps the admin API dependency inventory tied to its callers and API prefixes", () => {
    expect(ADMIN_WEB_API_DEPENDENCIES.map((dependency) => dependency.callerType)).toEqual(
      expect.arrayContaining(["server-loader/action", "direct-download", "event-source", "durable-job-event-source"]),
    );

    const missingIds = ADMIN_WEB_API_DEPENDENCIES.filter(
      (dependency) => !dependency.id || !dependency.smokeCoverageId,
    ).map((dependency) => dependency.surface);
    expect(missingIds).toEqual([]);

    const missingTopologyModes = ADMIN_WEB_API_DEPENDENCIES.filter((dependency) =>
      ["staging", "public-marketplace", "production-platform-disabled"].some(
        (mode) => !dependency.topologyExpectations?.[mode],
      ),
    ).map((dependency) => dependency.id);
    expect(missingTopologyModes).toEqual([]);

    const missingSourceFiles = ADMIN_WEB_API_DEPENDENCIES.filter(
      (dependency) => !existsSync(resolve(dependency.sourceFile)),
    ).map((dependency) => `${dependency.surface}: ${dependency.sourceFile}`);
    expect(missingSourceFiles).toEqual([]);

    const missingSourceEvidence = ADMIN_WEB_API_DEPENDENCIES.filter((dependency) => {
      const source = readFileSync(resolve(dependency.sourceFile), "utf8");
      return dependency.sourceEvidence.some((needle) => !source.includes(needle));
    }).map(
      (dependency) =>
        `${dependency.surface} (${dependency.callerType}) is missing source evidence for ${dependency.apiPath}`,
    );
    expect(missingSourceEvidence).toEqual([]);

    const missingProxy = ADMIN_WEB_API_DEPENDENCIES.filter(
      (dependency) => !pathCoveredByPrefix(dependency.apiPath, dependency.localProxyPrefix),
    ).map(
      (dependency) => `${dependency.surface}: ${dependency.apiPath} is not covered by ${dependency.localProxyPrefix}`,
    );
    expect(missingProxy).toEqual([]);

    expect(ADMIN_WEB_API_DEPENDENCIES.filter((dependency) => dependency.proofAdminIngressPrefix)).toEqual([]);
  });

  it("reports release status after the required checks without a separate runner or PR write access", () => {
    const { jobs, permissions } = parse(platformPrWorkflow);
    expect(jobs).not.toHaveProperty("release-status");
    expect(permissions["pull-requests"]).toBe("read");
    for (const job of Object.values(jobs)) {
      expect(job.permissions?.["pull-requests"]).not.toBe("write");
    }
    const steps = jobs["pr-required"].steps;
    expect(steps.at(-2).name).toBe("Verify canonical proof sets");
    expect(steps.at(-1)).toMatchObject({
      if: "${{ !cancelled() && github.event_name == 'pull_request' }}",
      "continue-on-error": true,
      env: {
        PR_REQUIRED_RESULT: "${{ job.status }}",
        DEPLOYMENT_REQUIRED: "${{ needs['change-scope'].outputs.deploy }}",
        PREVIEW_RESULT: "${{ needs['preview-deploy-smoke'].result }}",
        EXPOSURE_POSTURE_CHANGED: "${{ needs['change-scope'].outputs.exposure_posture_changed }}",
        EXPOSURE_POSTURE_CATEGORIES: "${{ needs['change-scope'].outputs.exposure_posture_categories }}",
      },
      run: 'node ./scripts/pr-release-status.mjs --out "$GITHUB_STEP_SUMMARY"',
    });
    expect(steps.slice(0, -1).some((step) => step["continue-on-error"])).toBe(false);
  });

  it("passes changed files into static checks for PR-scoped structure guards", () => {
    const staticStep = workflowStep(platformPrWorkflow, "Run static checks");

    expect(platformPrWorkflow).toContain("changed_files_json: ${{ steps.scope.outputs.changed_files_json }}");
    expect(staticStep).toContain("CHANGED_FILES_JSON: ${{ needs.change-scope.outputs.changed_files_json }}");
    expect(staticStep).toContain("FORMAT_CHECK_SCOPE: full");
    expect(staticStep).toContain("pnpm run check:static -- --checks-only");
  });

  it("checks PR ancestry in Change Scope before dispatching required static work", () => {
    const scope = parse(platformPrWorkflow).jobs["change-scope"];
    const plan = scope.steps.findIndex((step) => step.id === "gate-plan");
    expect(plan).toBeGreaterThanOrEqual(0);
    expect(scope.steps.slice(plan + 1)).toContainEqual({
      name: expect.any(String),
      if: "github.event_name == 'pull_request' && steps.gate-plan.outputs.static_required == 'true'",
      run: "node ./scripts/check-structure/guard-candidate-provenance.mjs",
    });
  });

  it("keeps PR fast-lane checks separate from merge-group full battery", () => {
    const gatePlanStep = workflowStep(platformPrWorkflow, "Resolve shared gate plan");
    const dbProfileJob = workflowJob(platformPrWorkflow, "db-tests");
    const e2eJob = workflowJob(platformPrWorkflow, "e2e-tests");
    const buildJob = workflowJob(platformPrWorkflow, "build");
    const dockerJob = workflowJob(platformPrWorkflow, "docker-image");
    const terraformPreviewJob = workflowJob(platformPrWorkflow, "terraform-preview-plan");
    const terraformStagingJob = workflowJob(platformPrWorkflow, "terraform-staging-plan");
    const terraformProductionJob = workflowJob(platformPrWorkflow, "terraform-production-plan");
    const terraformObservabilityJob = workflowJob(platformPrWorkflow, "terraform-observability-plan");
    const requiredJob = workflowJob(platformPrWorkflow, "pr-required");

    expect(platformPrWorkflow).toContain("gate_plan_json: ${{ steps.gate-plan.outputs.plan_json }}");
    expect(platformPrWorkflow).toContain("full_battery_required: ${{ steps.gate-plan.outputs.full_battery_required }}");
    expect(platformPrWorkflow).toContain(
      "integration_risk_required: ${{ steps.scope.outputs.integration_risk_required }}",
    );
    expect(platformPrWorkflow).toContain("integration_risk_reason: ${{ steps.scope.outputs.integration_risk_reason }}");
    expect(platformPrWorkflow).toContain(
      "targeted_heavy_required: ${{ steps.gate-plan.outputs.targeted_heavy_required }}",
    );
    expect(gatePlanStep).toContain("CI_GATE_PLAN_MODE:");
    expect(gatePlanStep).toContain("CI_GATE_PLAN_LABELS_JSON:");
    expect(gatePlanStep).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(gatePlanStep).toContain("CI_GATE_PLAN_SCOPE_JSON: ${{ steps.scope.outputs.scope_json }}");
    expect(gatePlanStep).toContain("node ./scripts/ci-gate-plan.mjs github-output");

    for (const [job, output] of [
      [buildJob, "build_required"],
      [dockerJob, "docker_image_required"],
      [terraformPreviewJob, "terraform_preview_plan_required"],
      [terraformStagingJob, "terraform_staging_plan_required"],
      [terraformProductionJob, "terraform_production_plan_required"],
    ]) {
      expect(job).toContain(`needs['change-scope'].outputs.${output} == 'true'`);
      expect(job).not.toContain("needs['change-scope'].outputs.full_battery_required == 'true'");
    }

    expect(workflowJobCondition(platformPrWorkflow, "db-tests")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.db_tests_required == 'true'",
    );
    expect(dbProfileJob).not.toContain("needs['change-scope'].outputs.full_battery_required == 'true'");
    expect(dbProfileJob).not.toContain("needs['change-scope'].outputs.integration_risk_required == 'true'");
    expect(workflowJobCondition(platformPrWorkflow, "e2e-tests")).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.e2e_tests_required == 'true'",
    );

    expect(terraformObservabilityJob).toContain(
      "if: needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.terraform_observability_plan_required == 'true'",
    );
    expect(terraformObservabilityJob).not.toContain("needs['change-scope'].outputs.full_battery_required == 'true'");
    expect(terraformObservabilityJob).toContain("Terraform plan shared observability");
    expect(terraformObservabilityJob).toContain('plan_root="${RUNNER_TEMP}/chase-sets-observability-plan"');
    expect(terraformObservabilityJob).toContain("backend_block = '\\n  backend \"s3\" {}\\n'");
    expect(terraformObservabilityJob).toContain("Expected observability backend block was not found.");
    expect(terraformObservabilityJob).toContain("versions.replace(backend_block, '\\n')");
    expect(terraformObservabilityJob).toContain(
      'terraform -chdir="${plan_root}/infrastructure/digitalocean/observability" init -backend=false',
    );
    expect(terraformObservabilityJob).toContain(
      'plan_artifact="infrastructure/digitalocean/observability/artifacts/terraform-plans/observability-shared-tfplan.txt"',
    );
    expect(terraformObservabilityJob).toContain("observability-shared-tfplan.txt");
    expect(terraformObservabilityJob).toContain("name: observability-shared-terraform-plan");
    expect(terraformProductionJob).toContain('cd "$tmp"');
    expect(terraformProductionJob).toContain(
      'node "$GITHUB_WORKSPACE/scripts/terraform-plan-inspection.mjs" assert-no-destructive-changes tfplan',
    );

    expect(requiredJob).toContain("has unknown or missing gate-plan requirement");
    expect(requiredJob).toContain('require_job "DB Profile Tests"');
    expect(requiredJob).not.toContain('require_targeted_heavy_job "DB Profile Tests"');
    expect(requiredJob).toContain('require_job "E2E Tests"');
    expect(requiredJob).toContain('require_job "Build"');
    expect(requiredJob).toContain('require_job "Docker Image Build"');
    expect(requiredJob).toContain('require_job "Terraform Preview Plan"');
    expect(requiredJob).toContain('require_job "Terraform Staging Plan"');
    expect(requiredJob).toContain('require_job "Terraform Production Plan"');
    expect(requiredJob).toContain('require_job "Terraform Observability Plan"');
    expect(requiredJob).toContain('require_job "Workflow Lint"');
  });

  it("derives isolated DB admission and unchanged E2E admission from the workflow text", () => {
    const dbCondition = workflowJobCondition(platformPrWorkflow, "db-tests");
    const e2eCondition = workflowJobCondition(platformPrWorkflow, "e2e-tests");
    const overlapValues = {
      "needs['change-scope'].result": "success",
      "cancelled()": false,
      "needs['change-scope'].outputs.db_tests_required": "true",
      "needs['change-scope'].outputs.e2e_tests_required": "false",
    };

    expect(evaluateWorkflowBooleanExpression(dbCondition, overlapValues)).toBe(true);
    expect(evaluateWorkflowBooleanExpression(e2eCondition, overlapValues)).toBe(false);
    expect(dbCondition).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.db_tests_required == 'true'",
    );
    expect(e2eCondition).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.e2e_tests_required == 'true'",
    );

    const dbProfileJob = workflowJob(platformPrWorkflow, "db-tests");
    expect(dbProfileJob).toContain("timeout-minutes: ${{ matrix.db-workspace-group == 'api' && 30 || 45 }}");
    expect(dbProfileJob).toContain(
      "image: ghcr.io/chase-sets/ci-mirror-pgvector-18:pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782",
    );
    expect(dbProfileJob).toContain("TEST_DATABASE_URL: postgresql://postgres:postgres@localhost:5432/postgres");
    // The database is created with these settings, and the job stops unless the server reports the same ones.
    const settings = parse(platformPrWorkflow).jobs["db-tests"].services.postgres.env.POSTGRES_INITDB_ARGS;
    expect(
      settings
        .split("-c ")
        .slice(1)
        .map((entry) => entry.trim())
        .sort(),
    ).toEqual([
      "fsync=off",
      "full_page_writes=off",
      "max_connections=300",
      "max_locks_per_transaction=512",
      "max_wal_size=4GB",
    ]);
    expect(dbProfileJob).toContain(
      'expected="fsync=off full_page_writes=off max_connections=300 max_locks_per_transaction=512 max_wal_size=4GB"',
    );
    const confirmStep = parse(platformPrWorkflow).jobs["db-tests"].steps.find(
      ({ name }) => name === "Confirm PostgreSQL settings for DB Profile",
    );
    expect(confirmStep.run).toContain("psql -h 127.0.0.1 ");
    expect(confirmStep.run).toMatch(/if \[ "\$effective" != "\$expected" \]; then\n(?:  .*\n)*  exit 1\nfi/);
    const settingsCheck = dbProfileJob.indexOf('if [ "$effective" != "$expected" ]; then');
    expect(settingsCheck).toBeGreaterThan(-1);
    expect(settingsCheck).toBeLessThan(dbProfileJob.indexOf("- name: Run DB-profile tests"));
    expect(dbProfileJob).toContain("id: platform-api-selected");
    const idIdx = dbProfileJob.indexOf("id: platform-api-selected");
    const runIdx = dbProfileJob.indexOf("- name: Run DB-profile tests");
    expect(idIdx).toBeGreaterThan(-1);
    expect(runIdx).toBeGreaterThan(-1);
    expect(idIdx).toBeLessThan(runIdx);
    const selection = dbProfileJob.slice(dbProfileJob.lastIndexOf("- name:", idIdx), runIdx);
    expect(selection).not.toContain("if:");
    expect(selection).toContain("AFFECTED_WORKSPACES: ${{ needs['change-scope'].outputs.affected_workspaces }}");
    expect(selection).toContain(
      'if [[ -z "$AFFECTED_WORKSPACES" || ",$AFFECTED_WORKSPACES," == *",@chase-sets/app-platform-api,"* ]]; then',
    );
    expect(dbProfileJob).toContain("if: always() && steps.platform-api-selected.outputs.selected == 'true'");
    expect(dbProfileJob).toContain("name: bootstrap-db-evidence-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(dbProfileJob).toContain("path: deployables/platform-api/artifacts/bootstrap-db-evidence");
    expect(dbProfileJob).toContain("if-no-files-found: error");
    expect(dbProfileJob).toContain("DB_WORKSPACE_CONCURRENCY: ${{ matrix.db-workspace-group == 'api' && '2' || '3' }}");
    expect(readFileSync(resolve("package.json"), "utf8")).toContain(
      '"verify:test-db": "node ./scripts/db-test-preflight.mjs && node ./scripts/run-workspaces.mjs \\"test:db*\\" --concurrency=2"',
    );
  });

  it("runs a single workspace on one unit shard and keeps two shards for multiple workspaces or a full sweep", () => {
    const job = parse(platformPrWorkflow).jobs["unit-tests"];
    expect(job.name).toBe("Unit Tests (${{ matrix.shard }})");
    expect(job.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        shard:
          "${{ fromJSON(needs['change-scope'].outputs.affected_workspaces != '' && !contains(needs['change-scope'].outputs.affected_workspaces, ',') && '[\"1/1\"]' || '[\"1/2\",\"2/2\"]') }}",
      },
    });
    expect(job["timeout-minutes"]).toBe(20);
    expect(job.if).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.unit_tests_required == 'true'",
    );
    const execution = job.steps.find((step) => step.name === "Run non-DB tests");
    expect(execution.run).toContain(
      "node ./scripts/run-workspaces.mjs test --exclude-test-profile=db --concurrency=4 --workspace-list=\"${{ needs['change-scope'].outputs.affected_workspaces }}\" --shard=${{ matrix.shard }}",
    );
    expect(execution.run).toContain(
      "node ./scripts/run-workspaces.mjs test:unit --test-profile=db --concurrency=4 --exclusive-workspace-list=@chase-sets/catalog --workspace-list=\"${{ needs['change-scope'].outputs.affected_workspaces }}\" --shard=${{ matrix.shard }}",
    );
    expect(execution.run).toContain("--concurrency=4");

    for (const jobId of ["preview-deploy-smoke", "pr-required"]) {
      expect(workflowJob(platformPrWorkflow, jobId)).toContain("needs['unit-tests']");
    }
    expect(workflowJob(platformPrWorkflow, "pr-required")).toContain(
      'require_job "Unit Tests" "${{ needs[\'unit-tests\'].result }}" "${{ needs[\'change-scope\'].outputs.unit_tests_required }}"',
    );
  });

  it("requires both parallel static proofs before merge or preview when static checks are in scope", () => {
    const requiredJob = workflowJob(platformPrWorkflow, "pr-required");
    const sourceCall = workflowRequiredCall(requiredJob, "Static Source Checks");
    const installedCall = workflowRequiredCall(requiredJob, "Static Checks");
    const prerequisiteMatch = workflowJobCondition(platformPrWorkflow, "preview-deploy-smoke").match(
      /\(needs\['change-scope'\]\.outputs\.static_required [^()]+\([^()]+\)\)/,
    );
    expect(prerequisiteMatch).not.toBeNull();
    const previewPrerequisite = prerequisiteMatch[0];

    const statuses = ["success", "failure", "cancelled", "skipped", ""];
    for (const source of statuses) {
      for (const installed of statuses) {
        const values = {
          "needs['change-scope'].outputs.static_required": "true",
          "needs['static-source'].result": source,
          "needs.static.result": installed,
        };
        const passed = source === "success" && installed === "success";
        expect(
          evaluateRequiredWorkflowCall(sourceCall, { templateValues: values }) &&
            evaluateRequiredWorkflowCall(installedCall, { templateValues: values }),
        ).toBe(passed);
        expect(evaluateWorkflowBooleanExpression(previewPrerequisite, values)).toBe(passed);
      }
    }

    const outOfScope = {
      "needs['change-scope'].outputs.static_required": "false",
      "needs['static-source'].result": "skipped",
      "needs.static.result": "skipped",
    };
    for (const call of [sourceCall, installedCall]) {
      expect(evaluateRequiredWorkflowCall(call, { templateValues: outOfScope })).toBe(true);
    }
    expect(evaluateWorkflowBooleanExpression(previewPrerequisite, outOfScope)).toBe(true);
  });

  it("starts Compose from Change Scope alone and leaves PR Required to hold the merge on every check beside it", () => {
    const jobs = parse(platformPrWorkflow).jobs;
    const condition = workflowJobCondition(platformPrWorkflow, "compose-preview-smoke");
    const requiredJob = workflowJob(platformPrWorkflow, "pr-required");
    expect(jobs["compose-preview-smoke"].needs).toEqual(["change-scope"]);

    const statuses = ["success", "failure", "cancelled", "skipped", ""];
    for (const cancelled of [true, false]) {
      for (const changeScope of statuses) {
        for (const selected of ["true", "false", ""]) {
          expect(
            evaluateWorkflowBooleanExpression(condition, {
              "!cancelled()": !cancelled,
              "needs['change-scope'].result": changeScope,
              "needs['change-scope'].outputs.compose_preview_smoke_required": selected,
            }),
          ).toBe(!cancelled && changeScope === "success" && selected === "true");
        }
      }
    }

    // Compose can now pass while a check beside it fails, so PR Required must need and enforce each one.
    for (const [jobId, name, output] of [
      ["static-source", "Static Source Checks", "static_required"],
      ["static", "Static Checks", "static_required"],
      ["typecheck", "Typecheck", "typecheck_required"],
      ["unit-tests", "Unit Tests", "unit_tests_required"],
      ["compose-preview-smoke", "Compose Boot Smoke", "compose_preview_smoke_required"],
    ]) {
      const call = workflowRequiredCall(requiredJob, name);
      const result = call.resultArgument.slice("${{ ".length, -" }}".length);
      expect(jobs["pr-required"].needs).toContain(jobId);
      expect([`needs['${jobId}'].result`, `needs.${jobId}.result`]).toContain(result);
      for (const status of statuses) {
        expect(
          evaluateRequiredWorkflowCall(call, {
            templateValues: { [result]: status, [`needs['change-scope'].outputs.${output}`]: "true" },
          }),
          `${name}: ${status}`,
        ).toBe(status === "success");
      }
    }
    expect(jobs["pr-required"].if).toBe("always()");
  });

  it("selects a separate Discovery parity cell from the original changed files", () => {
    const scope = parse(platformPrWorkflow).jobs["change-scope"];
    const selector = scope.steps.find((step) => step.id === "discovery-parity");
    expect(scope.outputs.discovery_parity).toBe("${{ steps.discovery-parity.outputs.selected }}");
    expect(selector.env.CHANGED_FILES_JSON).toBe("${{ steps.scope.outputs.changed_files_json }}");
    for (const [files, expected] of [
      ['["bounded-contexts/catalog/package.json"]', "false"],
      ['["deployables/corten-pilot/discovery-api/src/lib.rs"]', "true"],
      ['[".github/workflows/platform-pr.yml"]', "true"],
      ["[]", "true"],
      ["invalid", "true"],
    ]) {
      const result = spawnSync(
        operatorBash,
        [
          "-c",
          `GITHUB_OUTPUT="$(mktemp)" || exit 1
trap 'rm -f "$GITHUB_OUTPUT"' EXIT
${selector.run}
cat "$GITHUB_OUTPUT"`,
        ],
        {
          env: { ...process.env, CHANGED_FILES_JSON: files },
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(`selected=${expected}`);
    }
  });

  it("runs API and both shards of the other DB workspaces, and refuses an unknown matrix group", () => {
    const job = parse(platformPrWorkflow).jobs["db-tests"];
    const step = job.steps.find((candidate) => candidate.name === "Run DB-profile tests");
    expect(step.env).toEqual({
      AFFECTED_WORKSPACES: "${{ needs['change-scope'].outputs.affected_workspaces }}",
      DB_WORKSPACE_GROUP: "${{ matrix.db-workspace-group }}",
    });
    const run = (group) =>
      spawnSync(operatorBash, ["-c", `node() { printf '%s\\n' "$@"; }\n${step.run}`], {
        env: {
          ...process.env,
          AFFECTED_WORKSPACES: "@chase-sets/a,@chase-sets/b",
          DB_WORKSPACE_CONCURRENCY: "3",
          DB_WORKSPACE_GROUP: group,
        },
        encoding: "utf8",
      });
    for (const [group, selection] of [
      ["api", ["--db-workspace-group=api", "--command-timeout-ms=600000"]],
      ["other-1", ["--db-workspace-group=other", "--shard=1/2", "--command-timeout-ms=900000"]],
      ["other-2", ["--db-workspace-group=other", "--shard=2/2", "--command-timeout-ms=900000"]],
    ]) {
      const result = run(group);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([
        "./scripts/run-workspaces.mjs",
        "test:db*",
        "--concurrency=3",
        "--workspace-list=@chase-sets/a,@chase-sets/b",
        ...selection,
      ]);
    }
    for (const group of ["", "other", "other-3", "discovery-parity"]) {
      const result = run(group);
      expect(result.status, group).toBe(1);
      expect(result.stdout, group).toBe("");
    }
  });

  it("requires every isolated DB cell and any selected parity cell before aggregation or preview", () => {
    const job = parse(platformPrWorkflow).jobs["db-tests"];
    expect(job.name).toBe("DB Profile Tests (${{ matrix.db-workspace-group }})");
    expect(job.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        "db-workspace-group":
          '${{ fromJSON(needs[\'change-scope\'].outputs.discovery_parity == \'false\' && \'["api","other-1","other-2"]\' || \'["api","other-1","other-2","discovery-parity"]\') }}',
      },
    });
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job["timeout-minutes"]).toBe("${{ matrix.db-workspace-group == 'api' && 30 || 45 }}");
    const execution = job.steps.filter((step) => step.name === "Run DB-profile tests");
    expect(execution).toHaveLength(1);
    expect(execution[0].if).toBe("matrix.db-workspace-group != 'discovery-parity'");
    expect(execution[0]["continue-on-error"]).toBeUndefined();
    const parity = job.steps.filter((step) => step.name === "Test Discovery's Rust suggestion parity");
    expect(parity).toHaveLength(1);
    expect(parity[0].if).toBe("matrix.db-workspace-group == 'discovery-parity'");
    expect(parity[0]["timeout-minutes"]).toBe(15);
    expect(parity[0]["continue-on-error"]).toBeUndefined();
    expect(parity[0].env.CHANGED_FILES_JSON).toBe("${{ needs['change-scope'].outputs.changed_files_json }}");
    expect(parity[0].env.CARGO_HTTP_TIMEOUT).toBe("30");
    expect(parity[0].env.CARGO_NET_RETRY).toBe("2");
    expect(parity[0].run).toContain("node ./scripts/lib/discovery-suggestion-parity-scope.mjs --image");
    expect(parity[0].run).toContain("matches the seeded suggestion HTTP contract");
    const prerequisite = workflowPrerequisite(
      workflowJobCondition(platformPrWorkflow, "preview-deploy-smoke"),
      "db_tests_required",
      "db-tests",
    );
    const call = workflowRequiredCall(workflowJob(platformPrWorkflow, "pr-required"), "DB Profile Tests");
    for (const api of ["success", "failure", "cancelled", "skipped", ""]) {
      for (const other of ["success", "failure", "cancelled", "skipped", ""]) {
        for (const proof of [undefined, "success", "failure", "cancelled", "skipped", ""]) {
          const cells = proof === undefined ? [api, other] : [api, other, proof];
          const values = {
            "needs['db-tests'].result": cells.every((result) => result === "success") ? "success" : "failure",
            "needs['change-scope'].outputs.db_tests_required": "true",
          };
          const passed = api === "success" && other === "success" && (proof === undefined || proof === "success");
          expect(evaluateWorkflowBooleanExpression(prerequisite, values)).toBe(passed);
          expect(evaluateRequiredWorkflowCall(call, { targetedHeavyRequired: false, templateValues: values })).toBe(
            passed,
          );
        }
      }
    }
  });

  it("evaluates the preview DB prerequisite truth table and retained-bypass mutant from workflow text", () => {
    const previewCondition = workflowJobCondition(platformPrWorkflow, "preview-deploy-smoke");
    const dbPrerequisite = workflowPrerequisite(previewCondition, "db_tests_required", "db-tests");
    const e2ePrerequisite = workflowPrerequisite(previewCondition, "e2e_tests_required", "e2e-tests");
    const expectedPreviewCondition = `
      always() &&
      (github.event_name == 'pull_request' || needs['known-failure-guard'].result == 'success') &&
      needs['change-scope'].result == 'success' &&
      needs['change-scope'].outputs.preview_deploy_smoke_required == 'true' &&
      (needs['change-scope'].outputs.static_required != 'true' ||
       (needs['static-source'].result == 'success' && needs.static.result == 'success')) &&
      (needs['change-scope'].outputs.typecheck_required != 'true' || needs.typecheck.result == 'success') &&
      (needs['change-scope'].outputs.unit_tests_required != 'true' || needs['unit-tests'].result == 'success') &&
      (needs['change-scope'].outputs.db_tests_required != 'true' || needs['db-tests'].result == 'success') &&
      (needs['change-scope'].outputs.e2e_tests_required != 'true' ||
       needs['e2e-tests'].result == 'success') &&
      (needs['change-scope'].outputs.build_required != 'true' ||
       needs.build.result == 'success') &&
      (needs['change-scope'].outputs.docker_image_required != 'true' ||
       needs['docker-image'].result == 'success') &&
      (needs['change-scope'].outputs.workflow_lint_required != 'true' || needs['workflow-lint'].result == 'success') &&
      (needs['change-scope'].outputs.terraform_preview_plan_required != 'true' ||
       (needs['terraform-preview-plan'].result == 'success' &&
        needs['terraform-staging-plan'].result == 'success' &&
        needs['terraform-production-plan'].result == 'success'))
    `
      .replace(/\s+/g, " ")
      .trim();

    expect(previewCondition.replace(/\s+/g, " ").trim()).toBe(expectedPreviewCondition);
    expect(dbPrerequisite).toBe(
      "(needs['change-scope'].outputs.db_tests_required != 'true' || needs['db-tests'].result == 'success')",
    );
    expect(e2ePrerequisite).toBe(
      "(needs['change-scope'].outputs.e2e_tests_required != 'true' || needs['e2e-tests'].result == 'success')",
    );

    const results = ["failure", "skipped", "cancelled", "success"];
    const truthTable = [];
    for (const dbTests of ["true", "false"]) {
      for (const result of results) {
        const admitted = evaluateWorkflowBooleanExpression(dbPrerequisite, {
          "needs['change-scope'].outputs.db_tests_required": dbTests,
          "needs['db-tests'].result": result,
        });
        truthTable.push({ dbTests, result, admitted });
        expect(admitted).toBe(dbTests === "true" ? result === "success" : true);
      }
    }

    const retainedBypassMutant =
      "(needs['change-scope'].outputs.full_battery_required != 'true' || needs['change-scope'].outputs.db_tests_required != 'true' || needs['db-tests'].result == 'success')";
    const retainedBypassMutantAdmitsFailure = evaluateWorkflowBooleanExpression(retainedBypassMutant, {
      "needs['change-scope'].outputs.full_battery_required": "false",
      "needs['change-scope'].outputs.db_tests_required": "true",
      "needs['db-tests'].result": "failure",
    });
    expect(retainedBypassMutantAdmitsFailure).toBe(true);
    expect(
      evaluateWorkflowBooleanExpression(dbPrerequisite, {
        "needs['change-scope'].outputs.db_tests_required": "true",
        "needs['db-tests'].result": "failure",
      }),
    ).toBe(false);
    console.info("hosted-db preview truth table", truthTable);
    console.info("hosted-db retained-preview-bypass mutant", { retainedBypassMutantAdmitsFailure });
  });

  it("evaluates DB aggregation truth tables and the retained-targeted-lane mutant from gate shell text", () => {
    const requiredJob = workflowJob(platformPrWorkflow, "pr-required");
    const dbCall = workflowRequiredCall(requiredJob, "DB Profile Tests");
    const e2eCall = workflowRequiredCall(requiredJob, "E2E Tests");
    const requireJobFunction = workflowShellFunction(requiredJob, "require_job");

    expect(dbCall.line).toBe(
      'require_job "DB Profile Tests" "${{ needs[\'db-tests\'].result }}" "${{ needs[\'change-scope\'].outputs.db_tests_required }}"',
    );
    expect(e2eCall.line).toBe(
      'require_job "E2E Tests" "${{ needs[\'e2e-tests\'].result }}" "${{ needs[\'change-scope\'].outputs.e2e_tests_required }}"',
    );
    expect(requireJobFunction).toBe(`          require_job() {
            local name="$1"
            local result="$2"
            local required="$3"

            if [ "$required" != "true" ] && [ "$required" != "false" ]; then
              echo "\${name} has unknown or missing gate-plan requirement '\${required}'." >&2
              exit 1
            fi

            if [ "$required" = "true" ]; then
              if [ "$result" != "success" ]; then
                echo "\${name} was required but finished with result '\${result}'." >&2
                exit 1
              fi
              return
            fi

            if [ "$result" != "skipped" ] && [ "$result" != "success" ]; then
              echo "\${name} was not required but finished with unexpected result '\${result}'." >&2
              exit 1
            fi
          }`);
    const expectedRequiredCalls = [
      'require_job "Known Failure Guard" "${{ needs[\'known-failure-guard\'].result }}" "${{ needs[\'change-scope\'].outputs.known_failure_guard_required }}"',
      'require_job "Change Scope" "${{ needs[\'change-scope\'].result }}" "${{ needs[\'change-scope\'].outputs.change_scope_required }}"',
      'require_job "Static Source Checks" "${{ needs[\'static-source\'].result }}" "${{ needs[\'change-scope\'].outputs.static_required }}"',
      'require_job "Static Checks" "${{ needs.static.result }}" "${{ needs[\'change-scope\'].outputs.static_required }}"',
      'require_job "Typecheck" "${{ needs.typecheck.result }}" "${{ needs[\'change-scope\'].outputs.typecheck_required }}"',
      'require_job "Unit Tests" "${{ needs[\'unit-tests\'].result }}" "${{ needs[\'change-scope\'].outputs.unit_tests_required }}"',
      dbCall.line,
      e2eCall.line,
      'require_job "Catalog UAT Synthetic Tests" "${{ needs[\'catalog-uat-synthetic\'].result }}" "${{ needs[\'change-scope\'].outputs.catalog_uat_synthetic_required }}"',
      'require_job "Corten Marketplace Browser Tests" "${{ needs[\'corten-marketplace-browser\'].result }}" "${{ needs[\'change-scope\'].outputs.corten_marketplace_browser_required }}"',
      'require_job "Corten Admin Browser Tests" "${{ needs[\'corten-admin-browser\'].result }}" "${{ needs[\'change-scope\'].outputs.corten_admin_browser_required }}"',
      'require_job "Corten Public Browser Tests" "${{ needs[\'corten-public-browser\'].result }}" "${{ needs[\'change-scope\'].outputs.corten_public_browser_required }}"',
      'require_job "Corten Pilot Check" "${{ needs[\'corten-pilot-check\'].result }}" "${{ needs[\'change-scope\'].outputs.corten_pilot_check_required }}"',
      'require_job "Capture Hermetic Chromium" "${{ needs[\'capture-hermetic-chromium\'].result }}" "$capture_required"',
      'require_job "Build" "${{ needs.build.result }}" "${{ needs[\'change-scope\'].outputs.build_required }}"',
      'require_job "Docker Image Build" "${{ needs[\'docker-image\'].result }}" "${{ needs[\'change-scope\'].outputs.docker_image_required }}"',
      'require_job "Workflow Lint" "${{ needs[\'workflow-lint\'].result }}" "${{ needs[\'change-scope\'].outputs.workflow_lint_required }}"',
      'require_job "Terraform Preview Plan" "${{ needs[\'terraform-preview-plan\'].result }}" "${{ needs[\'change-scope\'].outputs.terraform_preview_plan_required }}"',
      'require_job "Terraform Staging Plan" "${{ needs[\'terraform-staging-plan\'].result }}" "${{ needs[\'change-scope\'].outputs.terraform_staging_plan_required }}"',
      'require_job "Terraform Production Plan" "${{ needs[\'terraform-production-plan\'].result }}" "${{ needs[\'change-scope\'].outputs.terraform_production_plan_required }}"',
      'require_job "Terraform Observability Plan" "${{ needs[\'terraform-observability-plan\'].result }}" "${{ needs[\'change-scope\'].outputs.terraform_observability_plan_required }}"',
      'require_job "Deploy Preview and Smoke" "${{ needs[\'preview-deploy-smoke\'].result }}" "${{ needs[\'change-scope\'].outputs.preview_deploy_smoke_required }}"',
      'require_job "Compose Boot Smoke" "${{ needs[\'compose-preview-smoke\'].result }}" "${{ needs[\'change-scope\'].outputs.compose_preview_smoke_required }}"',
    ];
    const actualRequiredCalls = requiredJob
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^require(?:_targeted_heavy|_heavy)?_job "[A-Z]/.test(line));
    expect(actualRequiredCalls).toEqual(expectedRequiredCalls);

    const truthTable = [];
    for (const dbTests of ["true", "false"]) {
      for (const result of ["failure", "skipped", "cancelled", "success"]) {
        const admitted = evaluateRequiredWorkflowCall(dbCall, {
          targetedHeavyRequired: false,
          templateValues: {
            "needs['db-tests'].result": result,
            "needs['change-scope'].outputs.db_tests_required": dbTests,
          },
        });
        truthTable.push({ dbTests, result, admitted });
        expect(admitted).toBe(dbTests === "true" ? result === "success" : result === "skipped" || result === "success");
      }
    }

    const retainedTargetedMutant = { ...dbCall, helper: "require_targeted_heavy_job" };
    const mutantAdmitsFastLaneSkip = evaluateRequiredWorkflowCall(retainedTargetedMutant, {
      targetedHeavyRequired: false,
      templateValues: {
        "needs['db-tests'].result": "skipped",
        "needs['change-scope'].outputs.db_tests_required": "true",
      },
    });
    expect(mutantAdmitsFastLaneSkip).toBe(true);
    expect(
      evaluateRequiredWorkflowCall(dbCall, {
        targetedHeavyRequired: false,
        templateValues: {
          "needs['db-tests'].result": "skipped",
          "needs['change-scope'].outputs.db_tests_required": "true",
        },
      }),
    ).toBe(false);
    console.info("hosted-db PR Required aggregation truth table", truthTable);
    console.info("hosted-db retained-targeted-lane mutant", { mutantAdmitsFastLaneSkip });
  });

  it("requires preview deploy and smoke for deploy-scoped same-repository PRs without blocking forks", () => {
    const previewJob = workflowJob(platformPrWorkflow, "preview-deploy-smoke");
    const composeJob = workflowJob(platformPrWorkflow, "compose-preview-smoke");
    const requiredJob = workflowJob(platformPrWorkflow, "pr-required");
    const gatePlanStep = workflowStep(platformPrWorkflow, "Resolve shared gate plan");
    const runtimeSecretsStep = workflowStep(previewJob, "Apply preview Kubernetes runtime secrets");

    expect(gatePlanStep).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(previewJob).toContain("needs['change-scope'].result == 'success'");
    expect(previewJob).toContain("needs['change-scope'].outputs.preview_deploy_smoke_required == 'true'");
    expect(previewJob).not.toContain("needs['change-scope'].outputs.cluster_preview == 'true'");
    expect(previewJob).not.toContain("contains(github.event.pull_request.labels.*.name, 'preview')");
    expect(previewJob).toContain("needs['change-scope'].outputs.e2e_tests_required != 'true'");
    expect(previewJob).toContain("needs['e2e-tests'].result == 'success'");
    expect(previewJob).not.toContain("needs['change-scope'].outputs.full_battery_required != 'true'");
    expect(workflowJobCondition(platformPrWorkflow, "compose-preview-smoke")).toContain(
      "needs['change-scope'].outputs.compose_preview_smoke_required == 'true'",
    );
    expect(composeJob).not.toContain("needs['change-scope'].outputs.compose_smoke == 'true'");
    expect(composeJob).not.toContain("contains(github.event.pull_request.labels.*.name, 'preview')");
    expect(previewJob).toContain("id: preview_domains");
    expect(previewJob).toContain('echo "landing_domain_ready=${landing_domain_ready}"');
    expect(previewJob).toContain('} >> "$GITHUB_OUTPUT"');
    // Landing-only smoke is gated on landing-domain readiness through
    // SMOKE_REQUIRE_LANDING rather than a shell skip message: the smoke runner
    // is told not to require landing when its ingress is not yet reachable.
    expect(previewJob).toContain(
      "SMOKE_REQUIRE_LANDING: ${{ steps.preview_domains.outputs.landing_domain_ready == 'true' && 'true' || 'false' }}",
    );
    expect(previewJob).toContain('"https://${{ steps.preview_domains.outputs.landing_domain }}"');
    expect(previewJob).toContain("pnpm run smoke:platform --");

    // Optional provider endpoints must never be passed as empty --runtime-env
    // overrides: the deploy script fails closed on empty values, and the Helm
    // chart's preview env defaults already carry the retired runtime
    // preview posture when a repository variable is unset.
    expect(previewJob).toContain('add_optional_runtime_env "STRIPE_API_BASE_URL" "${TF_VAR_stripe_api_base_url:-}"');
    expect(previewJob).toContain(
      'add_optional_runtime_env "EASYPOST_API_BASE_URL" "${TF_VAR_easypost_api_base_url:-}"',
    );
    expect(previewJob).toContain('add_optional_runtime_env "SES_AWS_REGION" "${TF_VAR_ses_aws_region:-}"');
    expect(previewJob).toContain('add_optional_runtime_env "SES_FROM_EMAIL" "${TF_VAR_ses_from_email:-}"');
    expect(previewJob).toContain(
      'add_optional_runtime_env "SES_CONFIGURATION_SET_NAME" "${TF_VAR_ses_configuration_set_name:-}"',
    );
    expect(previewJob).not.toContain('--runtime-env "STRIPE_API_BASE_URL=');
    expect(previewJob).not.toContain('--runtime-env "EASYPOST_API_BASE_URL=');
    expect(previewJob).not.toContain('--runtime-env "SES_');

    const ucpSecretEnvironmentNames = [
      ["UCP_BUSINESS_SIGNING_KEY_ID", "ucp_business_signing_key_id"],
      ["UCP_BUSINESS_SIGNING_ALG", "ucp_business_signing_alg"],
      ["UCP_BUSINESS_SIGNING_PRIVATE_JWK", "ucp_business_signing_private_jwk"],
      ["UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS", "ucp_business_signing_previous_public_jwks"],
    ];
    for (const [environmentName, terraformName] of ucpSecretEnvironmentNames) {
      expect(runtimeSecretsStep).toContain(`TF_VAR_${terraformName}:`);
      expect(runtimeSecretsStep).toContain(`export ${environmentName}="\${TF_VAR_${terraformName}`);
    }

    expect(requiredJob).toContain(
      'require_job "Deploy Preview and Smoke" "${{ needs[\'preview-deploy-smoke\'].result }}" "${{ needs[\'change-scope\'].outputs.preview_deploy_smoke_required }}"',
    );
    expect(requiredJob).not.toContain("github.event.pull_request.head.repo.full_name == github.repository");
  });

  it("keeps non-blocking coverage off merge groups and on a daily workflow", () => {
    const fastCoverageStep = workflowStep(platformCoverageWorkflow, "Run fast coverage");
    const dbCoverageStep = workflowStep(platformCoverageWorkflow, "Run DB coverage");
    const coverageSummaryStep = workflowStep(platformCoverageWorkflow, "Summarize aggregate coverage");

    expect(platformPrWorkflow).not.toContain("coverage-fast:");
    expect(platformPrWorkflow).not.toContain("coverage-db:");
    expect(platformPrWorkflow).not.toContain("coverage-summary:");
    expect(platformPrWorkflow).not.toContain("Fast Coverage (non-blocking)");
    expect(platformPrWorkflow).not.toContain("DB Coverage (non-blocking)");
    expect(platformPrWorkflow).not.toContain("Coverage Summary (non-blocking)");
    expect(platformPrWorkflow).not.toContain("coverage_fast:");
    expect(platformPrWorkflow).not.toContain("coverage_summary:");

    expect(platformCoverageWorkflow).toContain("name: Platform Coverage");
    expect(platformCoverageWorkflow).toContain('cron: "41 9 * * *"');
    expect(platformCoverageWorkflow).toContain("workflow_dispatch:");
    expect(platformCoverageWorkflow).toContain("ref:");
    expect(platformCoverageWorkflow).toContain("default: main");
    expect(platformCoverageWorkflow).toContain("group: platform-coverage-${{ github.event.inputs.ref || github.ref }}");
    expect(platformCoverageWorkflow).toContain("name: Fast Coverage (non-blocking)");
    expect(platformCoverageWorkflow).toContain("name: DB Coverage (non-blocking)");
    expect(platformCoverageWorkflow).toContain("name: Coverage Summary (non-blocking)");
    expect(platformCoverageWorkflow).toContain("continue-on-error: true");
    expect(platformCoverageWorkflow).toContain("coverage-fast-artifacts");
    expect(platformCoverageWorkflow).toContain("coverage-db-artifacts");
    expect(platformCoverageWorkflow).toContain("coverage-summary-artifacts");
    expect(platformCoverageWorkflow).toContain("retention-days: 7");
    expect(platformCoverageWorkflow).toContain(
      "actions/download-artifact@37930b1c2abaa49bbe596cd826c3c89aef350131 # v7.0.0",
    );

    expect(fastCoverageStep).toContain("node ./scripts/run-workspaces.mjs test --exclude-test-profile=db");
    expect(fastCoverageStep).toContain("node ./scripts/run-workspaces.mjs test:unit --test-profile=db");
    expect(fastCoverageStep).toContain("--coverage --coverage.reporter=text --coverage.reporter=lcov");
    expect(dbCoverageStep).toContain('node ./scripts/run-workspaces.mjs "test:db*" --concurrency=2');
    expect(dbCoverageStep).toContain("--coverage --coverage.reporter=text --coverage.reporter=lcov");
    expect(coverageSummaryStep).toContain(
      "--status=non-db:${{ needs['coverage-fast'].outputs.fast_status || 'not-run' }}",
    );
    expect(coverageSummaryStep).toContain(
      "--status=db-profile-unit:${{ needs['coverage-fast'].outputs.unit_status || 'not-run' }}",
    );
    expect(coverageSummaryStep).toContain("--status=db:${{ needs['coverage-db'].outputs.db_status || 'not-run' }}");
    expect(coverageSummaryStep).toContain('node ./scripts/coverage-summary.mjs "${statuses[@]}"');
  });

  it("gates the release image push behind a runtime boot smoke", () => {
    const buildStep = workflowStep(platformProductionWorkflow, "Build release image");
    expect(buildStep).toContain('release_commit="${{ needs.resolve-release.outputs.release_commit }}"');
    expect(buildStep).toContain("release_tree=\"$(git rev-parse 'HEAD^{tree}')\"");
    expect(buildStep).toContain(
      'tree_image="registry.digitalocean.com/${registry_name}/${PLATFORM_IMAGE_REPOSITORY}:tree-${release_tree}"',
    );
    expect(buildStep).toContain('docker buildx imagetools create --tag "$image" "$tree_image"');
    expect(buildStep).toContain('if [ "$release_digest" != "$tree_digest" ]; then');
    expect(buildStep).toContain("Promoted merge-queue validated image");
    expect(buildStep).toContain("skipping rebuild and boot smoke");
    expect(buildStep).toContain("--load \\");
    expect(buildStep).not.toContain("--push");
    expect(buildStep).toContain('echo "built=true" >> "$GITHUB_OUTPUT"');

    // The smoke starts the image's services with their deployed commands so an
    // image that builds but will not load fails the parallel build job instead
    // of crashing the deploy lane (issue #1417). The image builds no web app, and
    // platform-api and platform-worker need a database to start, so each must
    // load its whole bundle and stop at its database configuration refusal.
    const smokeStep = workflowStep(platformProductionWorkflow, "Boot smoke release image");
    expect(smokeStep).toContain("if: steps.release_image.outputs.built == 'true'");
    for (const retired of ["app-marketplace-web", "app-public-web", "app-admin-web"]) {
      expect(smokeStep).not.toContain(retired);
    }
    expect(smokeStep).toContain("SMOKE_IMAGE: ${{ steps.release_image.outputs.image }}");
    expect(smokeStep).toContain(
      'entry_smoke platform-api "@chase-sets/app-platform-api" \\\n            "PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required for platform control-plane coordination."',
    );
    expect(smokeStep).toContain(
      'entry_smoke platform-worker "@chase-sets/app-platform-worker" \\\n            "PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required."',
    );
    expect(smokeStep).toContain(`grep -qF '"type":"observability.started"' <<<"$output"`);
    // The PR merge-group smoke runs the same function on its image.
    const prSmokeStep = workflowStep(
      readFileSync(resolve(".github/workflows/platform-pr.yml"), "utf8"),
      "Boot smoke runtime image",
    );
    const entrySmoke = (step) => step.slice(step.indexOf("entry_smoke() {"));
    expect(entrySmoke(prSmokeStep)).toBe(entrySmoke(smokeStep));

    const pushStep = workflowStep(platformProductionWorkflow, "Push release image");
    expect(pushStep).toContain('docker push "$RELEASE_IMAGE"');

    const buildIndex = platformProductionWorkflow.indexOf("- name: Build release image");
    const smokeIndex = platformProductionWorkflow.indexOf("- name: Boot smoke release image");
    const pushIndex = platformProductionWorkflow.indexOf("- name: Push release image");
    expect(buildIndex).toBeLessThan(smokeIndex);
    expect(smokeIndex).toBeLessThan(pushIndex);
  });

  it("keeps the release image dependency layer cacheable without pnpm fetch", () => {
    const dockerfile = readFileSync(resolve("Dockerfile"), "utf8");

    // pnpm fetch over the lockfile looked equivalent but emitted bin shims
    // without the NODE_PATH preamble, breaking sharp's platform binary
    // resolution at runtime (issue #1417). The dependency layer must stay a
    // real install keyed on manifests only, ahead of the source copies.
    expect(dockerfile).not.toContain("RUN pnpm fetch");
    expect(dockerfile).toContain("COPY --chown=node:node --from=manifests /manifests ./");
    expect(dockerfile).toContain("RUN pnpm install --frozen-lockfile");
    expect(dockerfile.indexOf("RUN pnpm install --frozen-lockfile")).toBeLessThan(
      dockerfile.indexOf("COPY --chown=node:node bounded-contexts ./bounded-contexts"),
    );
    expect(dockerfile).toContain(
      "FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS runtime",
    );
    const runtimeStage = dockerfile.slice(
      dockerfile.indexOf(
        "FROM ghcr.io/chase-sets/ci-mirror-node:24-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS runtime",
      ),
    );
    expect(runtimeStage).toContain("RUN pnpm install --frozen-lockfile --prod");
    expect(runtimeStage.indexOf("RUN pnpm install --frozen-lockfile --prod")).toBeLessThan(
      runtimeStage.indexOf("COPY --chown=node:node bounded-contexts ./bounded-contexts"),
    );
    // The Corten apps serve the public, marketplace and admin hosts, so the image builds and carries no web app.
    for (const retired of ["public-web", "admin-web"]) {
      expect(dockerfile).not.toContain(`app-${retired}`);
      expect(dockerfile).not.toContain(`deployables/${retired}/build`);
    }
    expect(dockerfile).toContain("-name __tests__");
    expect(dockerfile).toContain('-name "*.test.*"');
  });

  it("runs the platform release image as the non-root node user", () => {
    const dockerfile = readFileSync(resolve("Dockerfile"), "utf8");

    expect(dockerfile).toContain("ENV HOME=/home/node");
    expect(dockerfile).toContain("COPY --chown=node:node deployables ./deployables");
    expect(dockerfile).toContain("chown node:node /app");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).not.toContain("pnpm run sync:workspace-metadata");
    // Every Helm component and compose service sets its own command; the default is the API's.
    const defaultCommand = 'CMD ["pnpm", "--filter", "@chase-sets/app-platform-api", "run", "start:production"]';
    expect(dockerfile).toContain(defaultCommand);
    expect(dockerfile.indexOf("USER node")).toBeLessThan(dockerfile.indexOf(defaultCommand));
    expect(dockerfile).not.toContain("chmod 777");
  });

  it("turns off routine DOKS patch upgrades and staggers maintenance windows", () => {
    expect(doksFoundationMain).toMatch(/auto_upgrade\s*=\s*false/);
    expect(doksFoundationMain).not.toContain("var.auto_upgrade");
    expect(doksFoundationVariables).not.toMatch(/variable\s+"auto_upgrade"/);
    const githubFiles = execFileSync("git", ["ls-files", "--", ".github"], {
      encoding: "utf8",
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const relativePath of githubFiles) {
      expect(readFileSync(resolve(relativePath), "utf8"), relativePath).not.toMatch(
        /TF_VAR_auto_upgrade|-var(?:=|\s+)auto_upgrade|auto_upgrade\s*=/,
      );
    }
    const tfvarsFiles = execFileSync("git", ["ls-files", "--", "*.tfvars"], {
      encoding: "utf8",
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const relativePath of tfvarsFiles) {
      expect(readFileSync(resolve(relativePath), "utf8")).not.toMatch(/auto_upgrade\s*=/);
    }
    expect(doksFoundationMain).toContain("day        = local.maintenance_day");
    expect(doksFoundationLocals).toContain(
      'maintenance_day = var.environment == "production" ? "wednesday" : "sunday"',
    );
    expect(doksFoundationVariables).not.toMatch(/variable\s+"maintenance_day"/);
    expect(doksFoundationReadme).toContain("Routine patch auto-upgrades are disabled");
  });

  it("preflights every version change before planning and keeps the inspected plan outside artifacts", () => {
    const preflightStep = workflowStep(platformDoksFoundationWorkflow, "Preflight DOKS version change");
    const inspectStep = workflowStep(platformDoksFoundationWorkflow, "Inspect Terraform plan DOKS");
    const planIndex = platformDoksFoundationWorkflow.indexOf("- name: Terraform plan DOKS");
    const preflightIndex = platformDoksFoundationWorkflow.indexOf("- name: Preflight DOKS version change");
    const inspectIndex = platformDoksFoundationWorkflow.indexOf("- name: Inspect Terraform plan DOKS");
    const applyIndex = platformDoksFoundationWorkflow.indexOf("- name: Terraform apply DOKS");

    expect(platformDoksFoundationWorkflow).toContain("version_change:");
    expect(platformDoksFoundationWorkflow).toContain("default: none");
    expect(platformDoksFoundationWorkflow).toContain("- upgrade");
    expect(preflightStep).toContain("doctl kubernetes cluster get");
    expect(preflightStep).toContain("pre-apply-cluster.json");
    expect(preflightStep).toContain('[ "$VERSION_CHANGE" = "none" ]');
    expect(preflightStep).toContain("get-upgrades");
    expect(preflightStep).toContain('state: "read-error"');
    expect(preflightStep).toMatch(
      /if ! doctl kubernetes cluster get[\s\S]+?state: "read-error"[\s\S]+?DOKS cluster read failed/,
    );
    expect(preflightStep).toContain('state: "absent"');
    expect(preflightStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(inspectStep).toContain('terraform show -json tfplan > "$plan_json"');
    expect(inspectStep).toContain('summarize-plan "$plan_json"');
    expect(platformDoksFoundationWorkflow).toContain("TF_VAR_environment: ${{ inputs.environment }}");
    expect(inspectStep).toContain('assert-no-destructive-changes tfplan --environment="${TF_VAR_environment}"');
    expect(inspectStep).not.toContain("artifacts/doks-foundation/tfplan");
    expect(preflightIndex).toBeLessThan(planIndex);
    expect(planIndex).toBeLessThan(inspectIndex);
    expect(inspectIndex).toBeLessThan(applyIndex);
    expect(doksFoundationAuthority).toContain('"name:Preflight DOKS version change#');
  });

  it("executes the preflight against a one-element provider array", () => {
    const cluster = { id: "synthetic-cluster-id", version: "1.36.5-do.1" };
    const oneElement = executeDoksPreflight({ providerResponse: [cluster] });
    expect(oneElement).toMatchObject({
      status: 0,
      artifact: { state: "present", id: cluster.id, version: cluster.version },
    });
  });

  it("executes the preflight against a provider object", () => {
    const cluster = { id: "synthetic-cluster-id", version: "1.36.5-do.1" };
    expect(executeDoksPreflight({ providerResponse: cluster })).toMatchObject({
      status: 0,
      artifact: { state: "present", id: cluster.id, version: cluster.version },
    });
  });

  it("refuses an empty provider array during preflight", () => {
    const empty = executeDoksPreflight({ providerResponse: [] });
    expect(empty.status).not.toBe(0);
    expect(empty.artifact).toMatchObject({ state: "read-error" });
  });

  it("refuses multiple provider clusters during preflight", () => {
    const cluster = { id: "synthetic-cluster-id", version: "1.36.5-do.1" };
    const multiple = executeDoksPreflight({
      providerResponse: [cluster, { id: "other-cluster", version: cluster.version }],
    });
    expect(multiple.status).not.toBe(0);
    expect(multiple.artifact).toMatchObject({ state: "read-error" });
  });

  it("refuses a malformed provider response during preflight", () => {
    const malformed = executeDoksPreflight({ providerResponse: null, providerResponseText: "not-json" });
    expect(malformed.status).not.toBe(0);
    expect(malformed.artifact).toMatchObject({ state: "read-error" });
  });

  it("refuses a provider read error during preflight", () => {
    const readError = executeDoksPreflight({ providerResponse: null, providerReadFails: true });
    expect(readError.status).not.toBe(0);
    expect(readError.artifact).toMatchObject({ state: "read-error" });
  });

  it("fails closed for version mismatches, unlisted upgrade targets, and provider read errors", () => {
    const cluster = { id: "synthetic-cluster-id", version: "1.36.5-do.1" };
    expect(executeDoksPreflight({ providerResponse: cluster }).status).toBe(0);

    const requestedVersion = "1.37.0-do.0";
    const mismatch = executeDoksPreflight({ providerResponse: cluster, requestedVersion });
    expect(mismatch.output).toContain("version_change=none requires the live DOKS version to match");
    expect(mismatch.status).not.toBe(0);

    const upgrade = { providerResponse: cluster, versionChange: "upgrade", requestedVersion };
    const upgradesResponse = [{ slug: requestedVersion }];
    expect(executeDoksPreflight({ ...upgrade, upgradesResponse })).toMatchObject({
      status: 0,
      upgradesArtifact: upgradesResponse,
    });
    const unlisted = executeDoksPreflight({ ...upgrade, upgradesResponse: [{ slug: cluster.version }] });
    expect(unlisted.output).toContain("Requested DOKS upgrade target is not listed by get-upgrades.");
    expect(unlisted.status).not.toBe(0);

    const readError = executeDoksPreflight({ ...upgrade, upgradesResponse, upgradesReadFails: true });
    expect(readError.output).toContain("DOKS get-upgrades read failed; refusing the version change.");
    expect(readError.status).not.toBe(0);

    const preflightStep = workflowStep(platformDoksFoundationWorkflow, "Preflight DOKS version change");
    expect(preflightStep).toContain('if [ "$live_version" != "$TF_VAR_kubernetes_version" ]; then');
    expect(preflightStep).toContain('if ! jq -e --arg target "$TF_VAR_kubernetes_version"');
    expect(preflightStep).toContain("DOKS cluster read failed");
    expect(preflightStep).toContain('state: "absent"');
    expect(preflightStep).toContain('state: "read-error"');
    expect(preflightStep).toContain("DOKS cluster read failed; refusing to classify the state as absent.");
    expect(preflightStep).toMatch(
      /if ! doctl kubernetes cluster get[\s\S]+?state: "read-error"[\s\S]+?DOKS cluster read failed/,
    );
  });

  it("documents the staging-first planned-upgrade and steady-state contracts", () => {
    expect(doksPlatformOperationsRunbook).toContain("## Kubernetes Version Changes");
    expect(doksPlatformOperationsRunbook).toContain("version_change=upgrade");
    expect(doksPlatformOperationsRunbook).toContain("at least 2 days before production");
    expect(doksPlatformOperationsRunbook).toContain("CoreDNS");
    expect(doksPlatformOperationsRunbook).toContain("konnectivity");
    expect(doksPlatformOperationsRunbook).toContain("host gives a go");
    expect(doksPlatformOperationsRunbook).toContain("There is no downgrade path");
    expect(doksPlatformOperationsRunbook).toContain("monthly");
    expect(doksPlatformOperationsRunbook).toContain("30 days before end of life");
    expect(doksPlatformOperationsRunbook).toContain("unplanned upgrade is an incident");
  });

  it("provides a confirmed CI path for live DOKS foundation proof", () => {
    expect(platformDoksFoundationWorkflow).toContain("name: Platform DOKS Foundation Apply");
    expect(platformDoksFoundationWorkflow).toContain('Type "apply doks foundation"');
    expect(platformDoksFoundationWorkflow).toContain('if [ "$CONFIRM" != "apply doks foundation" ]');
    expect(platformDoksFoundationWorkflow).toContain('"-backend-config=key=doks/${TF_VAR_environment}.tfstate"');
    expect(platformDoksFoundationWorkflow).toContain("TF_VAR_kubernetes_version: ${{ inputs.kubernetes_version }}");
    expect(platformDoksFoundationWorkflow).toContain("terraform output -raw kubeconfig");
    expect(platformDoksFoundationWorkflow).toContain("kubectl wait --for=condition=Ready nodes --all");
    expect(platformDoksFoundationWorkflow).toContain("registry.digitalocean.com/chase-sets/chase-sets-platform");
    expect(platformDoksFoundationWorkflow).toContain("kubectl create job platform-image-pull-proof");
    expect(platformDoksFoundationWorkflow).toContain("platform-doks-foundation-${{ inputs.environment }}");
  });

  it("pins preview workloads to the dedicated preview node pool scheduling contract", () => {
    // The staging DOKS preview node pool itself (label, taint, scale-to-zero
    // autoscaling) ships separately with #4745 and is guarded by
    // scripts/doks-preview-node-pool.test.mjs. This guard pins the deploy-side
    // wiring: the preview deploy path pins every preview workload to the pool
    // via nodeSelector + taint toleration; other environments never set these.
    expect(platformKubernetesDeploymentScript).toContain('envOverrides.DEPLOYMENT_ENVIRONMENT === "preview"');
    expect(platformKubernetesDeploymentScript).toContain('"global.nodeSelector.chase-sets\\\\.com/pool=preview"');
    expect(platformKubernetesDeploymentScript).toContain('"global.tolerations[0].key=chase-sets.com/preview-only"');
    expect(platformKubernetesDeploymentScript).toContain('"global.tolerations[0].effect=NoSchedule"');

    // The in-cluster preview Postgres pod schedules with the same values as
    // the component workloads (which render them through the podSpec helper).
    expect(previewPostgresTemplate).toContain(".Values.global.nodeSelector");
    expect(previewPostgresTemplate).toContain(".Values.global.tolerations");
  });

  it("mounts preview storage at the PostgreSQL 18 image volume", () => {
    expect(previewPostgresTemplate).toMatch(/name: postgres-data\s+mountPath: \/var\/lib\/postgresql\s*$/m);
  });

  it("#10022: snapshots preview Postgres after the smokes and captures server diagnostics only after a successful deploy", () => {
    const deployJob = workflowJob(platformPrWorkflow, "preview-deploy-smoke");
    const stepIndex = (name) => {
      const index = deployJob.indexOf(`- name: ${name}\n`);
      expect(index).toBeGreaterThan(-1);
      return index;
    };
    const deployStep = workflowStep(deployJob, "Deploy preview Kubernetes release");
    const snapshotStep = workflowStep(deployJob, "Snapshot preview Postgres connections");
    const diagnosticsStep = workflowStep(deployJob, "Capture preview server diagnostics");

    expect(deployStep).toContain("id: preview_deploy\n");
    expect(stepIndex("Smoke check")).toBeLessThan(stepIndex("Stripe money smoke"));
    expect(stepIndex("Stripe money smoke")).toBeLessThan(stepIndex("Snapshot preview Postgres connections"));
    expect(stepIndex("Snapshot preview Postgres connections")).toBeLessThan(
      stepIndex("Capture preview server diagnostics"),
    );
    expect(deployJob.slice(stepIndex("Capture preview server diagnostics") + 1)).not.toContain("\n      - name:");

    // AC4: always prints only the structural snapshot, and a failed probe never fails the job.
    expect(snapshotStep).toContain("        if: always()\n");
    expect(snapshotStep).toContain("        continue-on-error: true\n");
    expect(snapshotStep).toContain("pnpm run platform:kubernetes-deployment -- preview-postgres-snapshot \\");
    expect(snapshotStep).toContain('--namespace "$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(snapshotStep).toContain('--release "$CHASE_SETS_HELM_RELEASE"');
    expect(snapshotStep).not.toContain("platform:kubernetes-deployment -- diagnostics");

    // AC3: only after a successful deploy, never masking the original failure.
    expect(diagnosticsStep).toContain("        if: failure() && steps.preview_deploy.outcome == 'success'\n");
    expect(diagnosticsStep).toContain("        continue-on-error: true\n");
    expect(diagnosticsStep).toContain("pnpm run platform:kubernetes-deployment -- diagnostics \\");
    expect(diagnosticsStep).toContain("--preview-postgres true || true");
    // Deploy failures keep the earlier diagnostics step, which runs before any smoke.
    expect(workflowStep(deployJob, "Capture preview Kubernetes deploy diagnostics")).toContain(
      "        if: failure()\n",
    );
    expect(stepIndex("Capture preview Kubernetes deploy diagnostics")).toBeLessThan(stepIndex("Smoke check"));

    // The smoke's own timeouts and retries are unchanged.
    const moneySmokeStep = workflowStep(deployJob, "Stripe money smoke");
    expect(moneySmokeStep).toContain(
      "SMOKE_INVITATION_PROJECTION_TIMEOUT_MS: ${{ vars.PREVIEW_STRIPE_MONEY_SMOKE_INVITATION_PROJECTION_TIMEOUT_MS || '300000' }}",
    );
    expect(moneySmokeStep).toContain("run: pnpm run stripe:money-smoke -- --edge-check --seller-flow");
  });

  it("#4857: previews never publish per-preview DNS or issue their own certificate", () => {
    const deployJob = workflowJob(platformPrWorkflow, "preview-deploy-smoke");

    // The per-PR apex + wildcard DNS publish step and the per-PR ACME
    // certificate wait are both gone: previews resolve through the ONE
    // shared `*.preview.chasesets.com` wildcard DNS record and TLS
    // certificate, bootstrapped once (docs/runbooks/doks-platform-operations.md),
    // never per-PR. A per-PR-issuance design exhausted Let's Encrypt's
    // 50-certificates-per-168h quota and blocked every PR for three hours.
    expect(deployJob).not.toContain("Publish preview DNS records");
    expect(deployJob).not.toContain("apply-dns");
    expect(deployJob).not.toContain("Wait for preview TLS certificate");
    expect(deployJob).not.toContain("kubectl wait --for=condition=Ready");
    expect(deployJob).not.toContain("DOKS_INGRESS_TARGET");

    // Teardown still cleans up any per-preview DNS record created before this
    // fix (created outside Terraform, so Terraform destroy never removes it);
    // no PR closing today creates a new one for it to find.
    const destroyStep = workflowStep(platformPreviewCleanupWorker, "Delete preview DNS records");
    expect(destroyStep).toContain("node scripts/digitalocean-preview-cleanup-sweep.mjs destroy-dns");
    expect(destroyStep).toContain('--pr-number "${{ matrix.pr_number }}"');

    // Runbook documents the shared preview DNS + TLS design and the one-time
    // bootstrap commands (doks-cluster-addons.mjs + apply-shared-dns).
    expect(digitaloceanPlatformRunbook).toContain("Preview DNS And TLS");
    expect(digitaloceanPlatformRunbook).toContain("apply-shared-dns");
    expect(digitaloceanPlatformRunbook).toContain("preview-wildcard-tls");
    expect(digitaloceanPlatformRunbook).toContain("copyPreviewWildcardTlsSecret");
  });

  it("#4857: preview deploy copies the shared wildcard TLS secret, then a fast presence check confirms it before probing https", () => {
    const deployJob = workflowJob(platformPrWorkflow, "preview-deploy-smoke");
    const verifyStep = workflowStep(deployJob, "Verify preview TLS secret");

    // A fast presence check (single `kubectl get`), not a poll: the deploy
    // step already copies the shared secret and fails loudly if it is
    // missing (copyPreviewWildcardTlsSecret in platform-kubernetes-deployment.mjs).
    expect(verifyStep).toContain('secret_name="preview-wildcard-tls"');
    expect(verifyStep).toContain('namespace="$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(verifyStep).toContain('kubectl get "secret/${secret_name}"');
    expect(verifyStep).not.toContain("kubectl wait");
    expect(verifyStep).not.toContain("--timeout=600s");

    // Sits after the Helm deploy (which performs the copy) and before the
    // https ingress-URL readiness probes, which then pass quickly.
    const deployIndex = deployJob.indexOf("- name: Deploy preview Kubernetes release");
    const verifyIndex = deployJob.indexOf("- name: Verify preview TLS secret");
    const waitIndex = deployJob.indexOf("- name: Wait for preview ingress URLs");
    expect(verifyIndex).toBeGreaterThan(deployIndex);
    expect(verifyIndex).toBeLessThan(waitIndex);

    // The https probes remain the final end-to-end gate, against single-label hosts. No marketplace app runs in a
    // preview, so its host, the preview's API origin, is probed through the platform API.
    const waitStep = workflowStep(deployJob, "Wait for preview ingress URLs");
    expect(waitStep).toContain('admin_domain="${PREVIEW_IDENTIFIER}-admin.preview.chasesets.com"');
    expect(waitStep).toContain('marketplace_domain="${PREVIEW_IDENTIFIER}-marketplace.preview.chasesets.com"');
    expect(waitStep).toContain('"https://${admin_domain}/health/ready"');
    expect(waitStep).toContain('"https://${marketplace_domain}/api/health"');

    // Every preview namespace references the same shared secret name, not a
    // per-preview derived name.
    expect(renderPlatformHelmValuesScript).toContain(
      'export const previewWildcardTlsSecretName = "preview-wildcard-tls"',
    );
    expect(renderPlatformHelmValuesScript).not.toContain("secretName: `${previewIdentifier}-platform-tls`");
  });

  it("#9268: staging deploys converge the preview DNS-01 token and fail closed on an unhealthy preview wildcard", () => {
    const stagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");

    // The token is passed only as an env secret; the script pipes it to
    // kubectl stdin through applyDoksDnsTokenSecret, never through argv.
    const convergeStep = workflowStep(stagingJob, "Converge staging preview DNS-01 token and renewal");
    expect(convergeStep).toContain("if: inputs.staging_recovery_only != true && env.SHOULD_DEPLOY != 'false'");
    expect(convergeStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(convergeStep).toContain("run: node ./scripts/preview-wildcard-certificate.mjs converge");
    expect(convergeStep).not.toMatch(/converge.*DIGITALOCEAN_ACCESS_TOKEN/);
    expect(convergeStep).not.toContain("continue-on-error");

    const guardStep = workflowStep(stagingJob, "Verify staging preview wildcard certificate");
    expect(guardStep).toContain(
      "run: node ./scripts/preview-wildcard-certificate.mjs check --min-remaining-days 14 --wait-seconds 600",
    );
    expect(guardStep).not.toContain("continue-on-error");
    expect(guardStep).not.toContain("secrets.");

    // Converge runs as soon as the staging kube context exists; the guard
    // runs after the rollout promote/abort pair (so a preview TLS fault never
    // aborts the app rollout) but before staging is marked applied.
    const indexOf = (name) => stagingJob.indexOf(`- name: ${name}`);
    expect(indexOf("Converge staging preview DNS-01 token and renewal")).toBeGreaterThan(
      indexOf("Configure staging Kubernetes context"),
    );
    expect(indexOf("Converge staging preview DNS-01 token and renewal")).toBeLessThan(
      indexOf("Deploy staging Kubernetes release"),
    );
    expect(indexOf("Verify staging preview wildcard certificate")).toBeGreaterThan(
      indexOf("Abort staging Argo Rollouts"),
    );
    expect(indexOf("Verify staging preview wildcard certificate")).toBeLessThan(indexOf("Mark staging applied"));

    // Production never hosts previews and keeps its own add-on install path.
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    expect(productionJob).not.toContain("preview-wildcard-certificate.mjs");

    // Preview deploys read the source Certificate once: fail on not-Ready or
    // expired, warn inside the 14-day floor, never poll.
    const previewVerifyStep = workflowStep(
      workflowJob(platformPrWorkflow, "preview-deploy-smoke"),
      "Verify preview TLS secret",
    );
    expect(previewVerifyStep).toContain(
      "node ./scripts/preview-wildcard-certificate.mjs check --min-remaining-days 0 --warn-remaining-days 14",
    );
    expect(previewVerifyStep).not.toContain("--wait-seconds");
    expect(previewVerifyStep).not.toContain("converge");

    // On-demand restore: confirmed dispatch only, serialized with staging
    // deploys, same converge + guard, token via env only.
    expect(platformPreviewWildcardTlsWorkflow).toMatch(/^on:\n  workflow_dispatch:\n/m);
    expect(platformPreviewWildcardTlsWorkflow).not.toMatch(/^\s+(schedule|push|pull_request):/m);
    expect(platformPreviewWildcardTlsWorkflow).toContain("group: platform-deploy-staging");
    expect(platformPreviewWildcardTlsWorkflow).toContain("if: inputs.confirm != 'restore preview wildcard tls'");
    expect(platformPreviewWildcardTlsWorkflow).toContain("environment: staging");
    const restoreJob = workflowJob(platformPreviewWildcardTlsWorkflow, "restore-preview-wildcard-tls");
    expect(workflowStep(restoreJob, "Converge staging preview DNS-01 token and renewal")).toContain(
      "run: node ./scripts/preview-wildcard-certificate.mjs converge",
    );
    expect(workflowStep(restoreJob, "Verify preview wildcard certificate")).toContain(
      "run: node ./scripts/preview-wildcard-certificate.mjs check --min-remaining-days 14 --wait-seconds 900",
    );
  });

  it("gates route-matrix evidence generation on the segment-level projection lag SLO regression gate", () => {
    expect(platformStagingRouteMatrixEvidenceWorkflow).toContain(
      "Evaluate segment-level projection lag SLO regression gate",
    );
    expect(platformStagingRouteMatrixEvidenceWorkflow).toContain(
      "pnpm run ops release-health:report -- \\\n            --dir artifacts/wake-drills \\\n            --gate \\",
    );
    expect(platformStagingRouteMatrixEvidenceWorkflow).toContain(
      "artifacts/wake-drills/release-health-segment-slo-gate.md",
    );
    expect(platformStagingRouteMatrixEvidenceWorkflow).toContain(
      "Segment-level projection lag SLO regression gate failed",
    );
  });

  it("uses one checked-in script for Terraform-state database URL exports in operational workflows", () => {
    const wakeDrillsStep = workflowStep(platformStagingWakeDrillsWorkflow, "Export staging database URLs");
    const representativeStateStep = workflowStep(platformRepresentativeWorkflow, "Export staging database URLs");
    const providerProofStep = workflowStep(
      marketplaceProviderProofStatusWorkflow,
      "Export provider proof database URLs",
    );
    const steps = [wakeDrillsStep, representativeStateStep, providerProofStep];

    for (const step of steps) {
      expect(step).toContain("uses: ./.github/actions/export-managed-postgres-authority");
      expect(step).not.toContain("node <<'NODE'");
      expect(step).not.toContain("digitalocean_database_cluster");
    }
    expect(exportManagedPostgresAuthorityAction).toContain("terraform state pull");
    expect(exportManagedPostgresAuthorityAction).toContain("node ../../../scripts/terraform-state-database-urls.mjs");
    expect(exportManagedPostgresAuthorityAction).toContain('--state "$state_path"');
    expect(exportManagedPostgresAuthorityAction).toContain('--github-env "$GITHUB_ENV"');
    expect(providerProofStep).toContain("contexts: payments,settlement,fulfillment");
  });

  it("keeps application deployment inputs at job scope and narrows root provider authority to each step", () => {
    const stagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const resetJob = workflowJob(platformStagingResetWorkflow, "reset-staging");

    for (const job of [stagingJob, productionJob, resetJob]) {
      expect(job).toContain("TF_VAR_platform_internal_auth_secret: ${{ secrets.PLATFORM_INTERNAL_AUTH_SECRET }}");
      expect(job).toContain("TF_VAR_platform_admin_email: ${{ secrets.PLATFORM_ADMIN_EMAIL }}");
      expect(job).toContain("TF_VAR_platform_admin_password: ${{ secrets.PLATFORM_ADMIN_PASSWORD }}");
      expect(job).toContain("TF_VAR_discord_invite_url: ${{ secrets.CHASE_SETS_DISCORD_INVITE_URL }}");
      expect(job).toContain("TF_VAR_notification_email_provider: ${{ vars.NOTIFICATION_EMAIL_PROVIDER || 'noop' }}");
      expect(job).toContain("TF_VAR_observability_otlp_headers: ${{ secrets.OBSERVABILITY_OTLP_HEADERS || '' }}");
      const jobHeader = job.split("\n    steps:")[0];
      expect(jobHeader).not.toContain("TF_VAR_digitalocean_token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
      expect(jobHeader).not.toContain("TF_VAR_spaces_access_id: ${{ secrets.SPACES_ACCESS_ID }}");
      expect(jobHeader).not.toContain("TF_VAR_spaces_secret_key: ${{ secrets.SPACES_SECRET_KEY }}");
    }

    expect(stagingJob).toContain("TF_VAR_stripe_api_base_url: ${{ vars.STRIPE_API_BASE_URL || '' }}");
    expect(stagingJob).toContain("TF_VAR_stripe_connect_accounts_api: ${{ vars.STRIPE_CONNECT_ACCOUNTS_API || 'v2' }}");
    expect(stagingJob).toContain("TF_VAR_easypost_webhook_secret: ${{ secrets.EASYPOST_WEBHOOK_SECRET || '' }}");
    expect(productionJob).toContain(
      "TF_VAR_stripe_api_base_url: ${{ (vars.PRODUCTION_RUNTIME_PROFILE == 'proof' || vars.PRODUCTION_RUNTIME_PROFILE == 'public' || vars.PRODUCTION_MARKETPLACE_SERVED == 'true' || vars.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED == 'true') && vars.STRIPE_API_BASE_URL || '' }}",
    );
    expect(productionJob).toContain(
      "TF_VAR_stripe_connect_accounts_api: ${{ (vars.PRODUCTION_RUNTIME_PROFILE == 'proof' || vars.PRODUCTION_RUNTIME_PROFILE == 'public' || vars.PRODUCTION_MARKETPLACE_SERVED == 'true' || vars.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED == 'true') && (vars.STRIPE_CONNECT_ACCOUNTS_API || 'v2') || 'v2' }}",
    );
    expect(productionJob).toContain(
      "TF_VAR_easypost_webhook_secret: ${{ (vars.PRODUCTION_RUNTIME_PROFILE == 'proof' || vars.PRODUCTION_RUNTIME_PROFILE == 'public' || vars.PRODUCTION_MARKETPLACE_SERVED == 'true' || vars.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED == 'true') && secrets.EASYPOST_WEBHOOK_SECRET || '' }}",
    );
    expect(resetJob).toContain('echo "TF_VAR_platform_image_tag=${release_commit}" >> "$GITHUB_ENV"');

    const deployPlanApplySteps = [
      ...workflowSteps(platformProductionWorkflow, "Terraform plan"),
      ...workflowSteps(platformProductionWorkflow, "Terraform apply"),
    ];

    for (const step of deployPlanApplySteps) {
      expect(carriesExactProviderCredentials(step)).toBe(true);
      for (const binding of [
        "TF_VAR_digitalocean_token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}",
        "TF_VAR_spaces_access_id: ${{ secrets.SPACES_ACCESS_ID }}",
        "TF_VAR_spaces_secret_key: ${{ secrets.SPACES_SECRET_KEY }}",
      ]) {
        expect(carriesExactProviderCredentials(step.replaceAll(binding, ""))).toBe(false);
      }
    }

    const resetPlanApplySteps = [
      ...workflowSteps(platformStagingResetWorkflow, "Terraform plan staging recreate"),
      ...workflowSteps(platformStagingResetWorkflow, "Terraform apply staging recreate"),
    ];
    for (const step of resetPlanApplySteps) {
      expect(carriesExactProviderCredentials(step)).toBe(true);
      for (const binding of [
        "TF_VAR_digitalocean_token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}",
        "TF_VAR_spaces_access_id: ${{ secrets.SPACES_ACCESS_ID }}",
        "TF_VAR_spaces_secret_key: ${{ secrets.SPACES_SECRET_KEY }}",
      ]) {
        expect(carriesExactProviderCredentials(step.replaceAll(binding, ""))).toBe(false);
      }
    }
  });

  it("uses scoped DigitalOcean tokens for advisory and cleanup workflows", () => {
    expect(platformDigitalOceanDriftDigestWorkflow).toContain(
      "DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_READONLY_TOKEN }}",
    );
    expect(platformDigitalOceanDriftDigestWorkflow).toContain("token: ${{ secrets.DIGITALOCEAN_READONLY_TOKEN }}");
    expect(platformDigitalOceanDriftDigestWorkflow).not.toContain("${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");

    expect(platformRegistryCleanupWorkflow).toContain(
      "DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_REGISTRY_TOKEN }}",
    );
    expect(platformRegistryCleanupWorkflow).toContain("token: ${{ secrets.DIGITALOCEAN_REGISTRY_TOKEN }}");
    expect(platformRegistryCleanupWorkflow).not.toContain("${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");

    for (const destructiveWorkflow of [
      platformPrWorkflow,
      platformProductionWorkflow,
      platformPreviewCleanupWorkflow,
      platformStagingResetWorkflow,
      platformDatabaseRestoreDrillWorkflow,
      platformProductionRestorePointCleanupWorkflow,
      platformRollbackReadinessWorkflow,
    ]) {
      expect(destructiveWorkflow).toContain("${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    }
    expect(platformEmergencyRecoveryWorkflow).not.toContain("DIGITALOCEAN_READONLY_TOKEN");
    expect(platformEmergencyRecoveryWorkflow).not.toContain("DIGITALOCEAN_REGISTRY_TOKEN");

    expect(digitaloceanPlatformRunbook).toContain("DigitalOcean API Token Scope Inventory");
    expect(digitaloceanPlatformRunbook).toContain("`DIGITALOCEAN_READONLY_TOKEN`");
    expect(digitaloceanPlatformRunbook).toContain("`DIGITALOCEAN_REGISTRY_TOKEN`");
    expect(digitaloceanPlatformRunbook).toContain(
      "Spaces and Terraform-state least privilege remain separate follow-up work.",
    );
  });

  it("maps the sole production restore-point hold authority into the drift digest alias exactly once", () => {
    const mapping =
      "DIGITALOCEAN_DRIFT_RESTORE_POINT_HOLD_NAMES: ${{ vars.PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES || '' }}";

    expect(platformDigitalOceanDriftDigestWorkflow.split(mapping)).toHaveLength(2);
    expect(
      platformDigitalOceanDriftDigestWorkflow.split("PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES"),
    ).toHaveLength(2);
    expect(platformDigitalOceanDriftDigestWorkflow.split("DIGITALOCEAN_DRIFT_RESTORE_POINT_HOLD_NAMES")).toHaveLength(
      2,
    );
  });

  it("fails closed when the DigitalOcean drift digest receipt is missing or malformed", () => {
    const validation = workflowStep(
      platformDigitalOceanDriftDigestWorkflow,
      "Validate canonical drift digest artifact",
    );
    const upload = workflowStep(platformDigitalOceanDriftDigestWorkflow, "Upload drift digest artifact");

    expect(validation).toContain("if: ${{ always() }}");
    expect(validation).toContain('test -s "$record"');
    expect(validation).toContain('typeof record.result !== "string"');
    expect(upload).toContain("path: artifacts/release-health/digitalocean-drift-digest.json");
    expect(upload).toContain("if-no-files-found: error");
    expect(upload).not.toContain("if-no-files-found: ignore");
  });

  it("renders total restore-point hold authority fields without exposing tokens or breaking older records", () => {
    const summaryStep = workflowStep(platformDigitalOceanDriftDigestWorkflow, "Summarize drift digest");
    const retainedSummaryLines = [
      "Result",
      "Mode",
      "Observed resources",
      "Terraform-managed resources",
      "Unknown Chase Sets resources",
      "Cleanup candidates",
      "Held restore points",
      "Advisory findings",
      "Warning findings",
      "Collection errors",
    ];
    const holdSummaryLines = [
      "Restore point hold authority",
      "Restore point hold tokens",
      "Restore point holds applied",
      "Restore point holds unmatched",
      "Restore point hold fingerprint",
    ];

    expect(summaryStep).toContain("if: ${{ always() }}");
    for (const label of [...retainedSummaryLines, ...holdSummaryLines]) {
      expect(summaryStep).toContain(`console.log(\`- ${label}:`);
    }
    const safeSummaryBlock = summaryStep.split("if (record.findings?.length)")[0];
    expect(safeSummaryBlock.match(/console\.log\(`- /g)).toHaveLength(15);
    expect(summaryStep).toContain("const restorePointHolds = record.policies?.restorePointHolds ?? {};");
    expect(summaryStep).toContain('restorePointHolds.status ?? "absent"');
    expect(summaryStep).toContain("restorePointHolds.tokenCount ?? 0");
    expect(summaryStep).toContain("restorePointHolds.appliedCount ?? 0");
    expect(summaryStep).toContain("restorePointHolds.unmatchedCount ?? 0");
    expect(summaryStep).toContain('restorePointHolds.effectiveTokenSetSha256 ?? "none"');
    expect(summaryStep).not.toContain("PRODUCTION_DB_RESTORE_POINT_CLEANUP_HOLD_NAMES");
    expect(summaryStep).not.toContain("restorePointHoldNames");
  });

  it("finds closed previews on the existing schedules without a privileged PR event", () => {
    const previewCleanup = parse(platformPreviewCleanupWorkflow);
    expect(Object.keys(previewCleanup.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(previewCleanup.on.schedule.map(({ cron }) => cron)).toEqual(["17 10 * * *", "47 */3 * * *"]);
    const discoverPreviewCleanup = previewCleanup.jobs["discover-preview-cleanup"];
    expect(discoverPreviewCleanup.if).toContain("github.event.schedule == '17 10 * * *'");
    const scheduledClosedDispatch = previewCleanup.jobs["retire-idle-draft-previews"].steps.find(
      (step) => step.name === "Dispatch confirmed closed preview retirements",
    );
    expect(scheduledClosedDispatch.if).toContain("github.event.schedule == '47 */3 * * *'");
    expect(scheduledClosedDispatch.run).toContain('gh api --method GET "repos/$GITHUB_REPOSITORY/pulls/$pr_number"');
    expect(scheduledClosedDispatch.run).toContain('-f closed_pr_recheck=true -f expected_pr_head="$head_sha"');
    expect(platformPreviewCleanupWorkflow).toContain("discover-preview-cleanup:");
    expect(platformPreviewCleanupWorkflow).toContain("node ./scripts/digitalocean-preview-cleanup-sweep.mjs discover");
    expect(platformPreviewCleanupWorkflow).toContain(
      "--out artifacts/release-health/platform-preview-cleanup-sweep.json",
    );
    expect(platformPreviewCleanupWorkflow).toContain("target_count: ${{ steps.targets.outputs.target_count }}");
    expect(platformPreviewCleanupWorkflow).toContain("if: needs.discover-preview-cleanup.outputs.target_count != '0'");
    expect(platformPreviewCleanupWorkflow).toContain(
      "matrix: ${{ fromJSON(needs.discover-preview-cleanup.outputs.matrix) }}",
    );
    const destroyPreview = parse(platformPreviewCleanupWorker).jobs["destroy-preview"];
    expect(destroyPreview.concurrency.group).toContain("platform-preview-pr-");
    expect(destroyPreview.steps.find((step) => step.name === "Resolve cleanup target numbers").run).toContain(
      'gh api --method GET "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER"',
    );
    expect(destroyPreview.steps.find((step) => step.name === "Terraform destroy").run).toContain(
      'TF_VAR_preview_identifier="pr-${pr_number}"',
    );
    expect(destroyPreview.steps.find((step) => step.name === "Terraform destroy").run).toContain(
      'TF_VAR_platform_image_tag="pr-${pr_number}-${{ matrix.image_sha }}"',
    );
    expect(destroyPreview.steps.find((step) => step.uses?.startsWith("actions/checkout@")).with.ref).toBe(
      "${{ matrix.checkout_ref }}",
    );
    for (const name of ["Import live preview database cluster into cleanup state", "Terraform destroy"]) {
      expect(destroyPreview.steps.find((step) => step.name === name).run).toContain(
        '"-backend-config=key=platform/previews/pr-${pr_number}.tfstate"',
      );
    }
    expect(platformPreviewCleanupWorkflow).not.toContain("Wait for active App Platform deployment");
    expect(platformPreviewCleanupWorkflow).not.toContain("digitalocean-app-deployment.mjs");
    expect(platformPreviewCleanupWorker).not.toContain("Wait for active App Platform deployment");
    expect(platformPreviewCleanupWorker).not.toContain("digitalocean-app-deployment.mjs");
    expect(digitaloceanPlatformRunbook).toContain(
      "Inspect the uploaded cleanup logs before removing a legacy state key by hand.",
    );
    expect(digitaloceanPlatformRunbook).not.toContain("waits for any active App Platform deployment to finish");
    expect(digitaloceanPlatformRunbook).not.toContain(
      "the DigitalOcean deployment helper treats the missing app as no active deployment to wait for",
    );
  });

  it("queues individual preview deploy and cleanup mutations under the same non-canceling PR lock", () => {
    const pr = parse(platformPrWorkflow);
    const cleanup = parse(platformPreviewCleanupWorker);
    const deployLock = pr.jobs["preview-deploy-smoke"].concurrency;
    const cleanupLock = cleanup.jobs["destroy-preview"].concurrency;
    expect(pr.concurrency).toEqual({
      group: "platform-pr-${{ github.event.pull_request.number || github.sha }}",
      "cancel-in-progress": true,
    });
    expect(deployLock?.group).toBe(
      "${{ github.event.pull_request.number && format('platform-preview-pr-{0}', github.event.pull_request.number) || format('platform-preview-run-{0}', github.run_id) }}",
    );
    expect(cleanupLock.group).toBe("${{ format('platform-preview-pr-{0}', matrix.pr_number) }}");
    for (const lock of [deployLock, cleanupLock]) {
      expect(lock.queue).toBe("max");
      expect(lock["cancel-in-progress"]).toBe(false);
    }
  });

  it("uploads Terraform plan text artifacts without retaining raw JSON plans", () => {
    const stagingPlanStep = workflowStep(platformProductionWorkflow, "Terraform plan");
    const productionPlanStep = workflowSteps(platformProductionWorkflow, "Terraform plan").at(-1);
    const stagingUploadStep = workflowStep(platformProductionWorkflow, "Upload staging Terraform plan");
    const productionUploadStep = workflowStep(platformProductionWorkflow, "Upload production Terraform plan");

    expect(stagingPlanStep).toContain("terraform show -json tfplan > artifacts/terraform-plans/staging-tfplan.json");
    expect(productionPlanStep).toContain(
      "terraform show -json tfplan > artifacts/terraform-plans/production-tfplan.json",
    );
    expect(stagingUploadStep).toContain(
      "path: infrastructure/digitalocean/platform/artifacts/terraform-plans/staging-tfplan.txt",
    );
    expect(productionUploadStep).toContain(
      "path: infrastructure/digitalocean/platform/artifacts/terraform-plans/production-tfplan.txt",
    );
    expect(stagingUploadStep).not.toContain("staging-tfplan.*");
    expect(stagingUploadStep).not.toContain("staging-tfplan.json");
    expect(productionUploadStep).not.toContain("production-tfplan.*");
    expect(productionUploadStep).not.toContain("production-tfplan.json");
  });

  it("provisions the checked-in observability stack behind scoped public endpoints", () => {
    expect(observabilityMain).toContain('resource "digitalocean_droplet" "observability"');
    expect(observabilityMain).toContain('resource "digitalocean_volume" "observability_data"');
    expect(observabilityMain).toContain('resource "digitalocean_firewall" "observability"');
    expect(observabilityMain).toContain('resource "digitalocean_record" "observability_a"');
    expect(observabilityMain).toContain("for_each = local.endpoint_dns_records");
    expect(observabilityMain).toContain('from = digitalocean_record.observability_a["grafana"]');
    expect(observabilityMain).toContain('to   = digitalocean_record.observability_a["production-grafana"]');
    expect(observabilityMain).toContain('from = digitalocean_record.observability_a["otel"]');
    expect(observabilityMain).toContain('to   = digitalocean_record.observability_a["production-otel"]');
    expect(observabilityMain).toContain('from = digitalocean_record.observability_a["prometheus"]');
    expect(observabilityMain).toContain('to   = digitalocean_record.observability_a["production-prometheus"]');
    expect(observabilityMain).toContain("backups    = var.droplet_backups_enabled");
    expect(observabilityMain).toContain('check "observability_storage_posture"');
    expect(observabilityMain).toContain('check "observability_retention_posture"');
    expect(observabilityMain).toContain('check "observability_alert_delivery"');
    expect(observabilityMain).toContain('check "observability_cloud_init_size"');
    expect(observabilityMain).toContain('check "observability_stack_file_classification"');
    expect(observabilityMain).toContain("length(local.cloud_init_user_data) < 64000");
    expect(observabilityMain).toContain("length(local.unclassified_stack_files) == 0");
    expect(observabilityVariables).toContain('variable "droplet_backups_enabled"');
    expect(observabilityVariables).toContain("default     = false");
    expect(observabilityVariables).toContain('variable "observability_environments"');
    expect(observabilityVariables).toContain('variable "stack_environment"');
    expect(observabilityVariables).toContain('variable "alert_emails"');
    expect(observabilityVariables).toContain('variable "ses_aws_secret_access_key"');
    expect(observabilityVariables).toContain('variable "acceptable_telemetry_data_loss_window_hours"');
    expect(observabilityMain).toContain('port_range       = "80"');
    expect(observabilityMain).toContain('port_range       = "443"');
    expect(observabilityLocals).toContain("../../observability/stack");
    expect(observabilityLocals).toContain('fileset(local.stack_source_dir, "**/*")');
    expect(observabilityLocals).toContain("stack_file_exclusions = toset([])");
    expect(observabilityLocals).toContain('setsubtract(fileset(local.stack_source_dir, "**/*")');
    expect(observabilityLocals).toContain('"collector-config.yml" = templatefile');
    expect(observabilityLocals).toContain('"prometheus.yml" = templatefile');
    expect(observabilityLocals).toContain("environment_zones");
    expect(observabilityLocals).toContain("endpoint_dns_records");
    expect(observabilityLocals).toContain("grafana_domains        = join");
    expect(observabilityLocals).toContain("otel_domains           = join");
    expect(observabilityLocals).toContain('encoding    = "gz+b64"');
    expect(observabilityLocals).toContain("content     = base64gzip(content)");
    expect(observabilityLocals).toContain("cloud_init_user_data = templatefile");
    expect(observabilityCollectorTemplate).toContain("deployment.environment");
    expect(observabilityCollectorTemplate).toContain("value: ${stack_environment}");
    expect(observabilityCollectorTemplate).toContain("resource_to_telemetry_conversion");
    expect(observabilityCollectorTemplate).not.toContain("value: local");
    expect(observabilityPrometheusTemplate).toContain("target_label: deployment_environment");
    expect(observabilityPrometheusTemplate).toContain("replacement: ${stack_environment}");
    expect(observabilityPrometheusTemplate).toContain("target_label: chase_sets_observability_stack");
    expect(observabilityPrometheusTemplate).toContain("single-shared-stack");
    expect(observabilityCaddyfile).toContain("${grafana_domains}");
    expect(observabilityCaddyfile).toContain("${otel_domains}");
    expect(observabilityCaddyfile).toContain("${prometheus_domains}");
    expect(observabilityCaddyfile).toContain("@authorized header X-Chase-Sets-Observability-Token");
    expect(observabilityCaddyfile).toContain("@authorized header X-Chase-Sets-Observability-Query");
    expect(observabilityDockerCompose).toContain("/var/lib/chase-sets-observability/diagnostics:/srv/diagnostics:ro");
    expect(observabilityDockerCompose).toContain("condition: service_started");
    expect(observabilityDockerCompose).toContain("http://127.0.0.1:3000/api/health");
    expect(observabilityDockerCompose).toContain('GF_SMTP_ENABLED: "$${GRAFANA_SMTP_ENABLED}"');
    expect(observabilityDockerCompose).toContain('SES_AWS_ACCESS_KEY_ID: "$${SES_AWS_ACCESS_KEY_ID}"');
    expect(observabilityDockerCompose).toContain("./ses-smtp-relay.mjs:/app/ses-smtp-relay.mjs:ro");
    expect(observabilityContactPointsTemplate).toContain("chase-sets-platform-alert-email");
    expect(observabilityContactPointsTemplate).toContain("addresses: ${alert_emails}");
    expect(observabilityCaddyfile).toContain("/__chase-sets/observability/boot-status");
    expect(observabilityCloudInit).toContain("chase-sets-observability-diagnostics");
    expect(observabilityCloudInit).toContain("chase-sets-observability-diagnostics.timer");
    expect(observabilityCloudInit).toContain("docker compose logs --no-color --tail=80 grafana");
    expect(observabilityCloudInit).toContain("docker compose logs --tail=120 grafana");
    expect(observabilityCloudInit).toContain("docker compose up -d --remove-orphans");
    expect(observabilityOutputs).toContain('output "app_platform_otlp_headers"');
    expect(observabilityOutputs).toContain('output "environment_endpoints"');
    // The canary-evidence promotion gate was removed in #2507, so the host no
    // longer exports canary_prometheus_* outputs. The scoped query-auth token
    // (X-Chase-Sets-Observability-Query, asserted above) stays for dashboards.
    expect(observabilityOutputs).not.toContain("canary_prometheus");
  });

  it("keeps every checked-in observability stack file deployed or explicitly excluded", () => {
    const stackFiles = listFilesRecursively(resolve("infrastructure/observability/stack"));

    expect(stackFiles).toContain("grafana/dashboards/catalog-integration-control-plane.json");
    expect(stackFiles).toContain("grafana/provisioning/alerting/catalog-integration-alerts.yml");
    expect(observabilityLocals).toContain("stack_file_paths = sort(tolist(setsubtract(");
    expect(observabilityLocals).toContain("local.stack_file_exclusions");
    expect(observabilityLocals).toContain("unclassified_stack_files = setsubtract(");
    expect(observabilityLocals).toContain("setunion(toset(keys(local.stack_files)), local.stack_file_exclusions)");
  });

  it("keeps production managed Postgres standby posture guarded and alerting source-owned", () => {
    expect(platformVariables).toContain('variable "production_database_standby_approved"');
    expect(platformVariables).toContain('variable "production_database_standby_reference"');
    expect(platformVariables).toContain('variable "managed_postgres_alerts_enabled"');
    expect(platformVariables).toContain("Production must stay at 1 until production_database_standby_approved");
    expect(platformLocals).toContain("production_database_standby_desired_node_count = 2");
    expect(platformLocals).toContain('traffic_posture          = "primary-only-runtime-bindings"');
    expect(platformLocals).toContain("read_traffic_to_standbys = false");
    expect(platformMain).toContain('check "production_database_standby_approval"');
    expect(platformMain).toContain('resource "digitalocean_monitor_alert" "managed_postgres"');
    expect(platformMain).toContain("entities    = [digitalocean_database_cluster.postgres[0].id]");
    expect(platformLocals).toContain('"v1/dbaas/alerts/disk_utilization_alerts"');
    expect(platformLocals).toContain('"v1/dbaas/alerts/memory_utilization_alerts"');
    expect(platformLocals).toContain('"v1/dbaas/alerts/cpu_alerts"');
    expect(platformLocals).toContain('"v1/dbaas/alerts/load_15_alerts"');
    expect(platformOutputs).toContain('output "production_database_standby_posture"');
    expect(platformOutputs).toContain('output "managed_postgres_alert_policies"');
    expect(platformPostgresGrowthEvidenceWorkflow).toContain('CONNECTION_UTILIZATION_WARNING_PERCENT: "80"');
    expect(platformPostgresGrowthEvidenceWorkflow).toContain("--connection-utilization-warning-percent");
  });

  it("keeps representative commerce refresh as an explicit staging-only operator workflow", () => {
    expect(platformRepresentativeWorkflow).toContain("environment: staging");
    expect(platformRepresentativeWorkflow).toContain("seed staging commerce");
    expect(platformRepresentativeWorkflow).toContain("DEPLOYMENT_ENVIRONMENT: staging");
    expect(platformRepresentativeWorkflow).toContain("REPRESENTATIVE_COMMERCE_STATE_CATALOG_ITEM_LIMIT");
    expect(platformRepresentativeWorkflow).toContain("REPRESENTATIVE_COMMERCE_STATE_STEP_TIMEOUT_MS");
    expect(platformRepresentativeWorkflow).toContain('default: "300000"');
    expect(platformRepresentativeWorkflow).toContain("uses: ./.github/actions/export-managed-postgres-authority");
    expect(platformRepresentativeWorkflow).toContain("environment: staging");
    expect(exportManagedPostgresAuthorityAction).toContain("terraform state pull");
    expect(exportManagedPostgresAuthorityAction).toContain("node ../../../scripts/terraform-state-database-urls.mjs");
    expect(exportManagedPostgresAuthorityAction).toContain('--github-env "$GITHUB_ENV"');
    expect(platformRepresentativeWorkflow).toContain("MARKETPLACE_LISTING_PHOTO_STORAGE_KIND: s3");
    expect(platformRepresentativeWorkflow).toContain(
      "pnpm --filter @chase-sets/app-platform-api run representative-commerce-state:production",
    );
    expect(workflowJob(platformProductionWorkflow, "deploy-production")).not.toContain(
      "representative-commerce-state:production",
    );
  });

  it("runs representative commerce state in the exact staging release before Buy Now and retains fail-closed evidence", () => {
    const deployStagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const deployProductionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const deployStep = workflowStep(platformProductionWorkflow, "Deploy staging Kubernetes release");
    const representativeStep = workflowStep(platformProductionWorkflow, "Await staging projection convergence");
    const uploadStep = workflowStep(platformProductionWorkflow, "Upload staging Buy Now probe evidence");
    const buyNowStep = workflowStep(platformProductionWorkflow, "Staging Buy Now freshness probes");

    expect(representativeStep).toContain("set -euo pipefail");
    expect(representativeStep).not.toContain("continue-on-error");
    expect(representativeStep).not.toContain("|| true");
    expect(representativeStep).toContain("KUBECONFIG: ${{ runner.temp }}/chase-sets-staging.kubeconfig");
    expect(representativeStep).toContain('[ -z "${KUBECONFIG:-}" ] || [ ! -s "$KUBECONFIG" ]');
    expect(representativeStep).toContain(
      "EXPECTED_RELEASE_COMMIT: ${{ needs.resolve-release.outputs.release_commit }}",
    );
    expect(representativeStep).toContain("EXPECTED_IMAGE_DIGEST: ${{ steps.image.outputs.digest }}");
    expect(representativeStep).toContain("app.kubernetes.io/component=platform-api");
    expect(representativeStep).toContain('name == "platform-api" and .ready == true');
    expect(representativeStep).toContain(".imageID | endswith($image_digest)");
    expect(representativeStep).toContain('--namespace "$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(representativeStep).toContain("--container platform-api");
    expect(representativeStep).toContain("DEPLOYMENT_ENVIRONMENT=staging");
    expect(representativeStep).toContain("REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS");
    expect(representativeStep).toContain("STAGING_CATALOG_PROJECTION_RECOVERY_TIMEOUT_MS || '1800000'");
    expect(representativeStep).toContain(
      'REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS="$REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS"',
    );
    expect(representativeStep).toContain("REPRESENTATIVE_COMMERCE_STATE_CONFIRM='seed staging commerce'");
    expect(representativeStep).toContain(
      "pnpm --filter @chase-sets/app-platform-api run representative-commerce-state:production",
    );
    expect(representativeStep).toContain("kubectl cp");
    expect(representativeStep).toContain('test -s "$evidence_path"');
    expect(representativeStep).toContain("representative-commerce-state.evidence/v2");
    expect(representativeStep).toContain('.type == "representative-commerce-state.complete"');
    expect(representativeStep).toContain('.environmentName == "staging"');
    expect(representativeStep).toContain('representative-commerce-state"\n            ]');
    expect(representativeStep).toContain("staging-representative-commerce-state-release-binding/v1");
    expect(representativeStep).toContain("evidenceSha256: $evidenceSha256");
    expect(uploadStep).toContain("if: always()");
    expect(uploadStep).toContain("steps.projection_convergence_gate.conclusion != 'skipped'");
    expect(uploadStep).toContain("artifacts/release-health/staging-representative-commerce-state");
    expect(uploadStep).toContain("if-no-files-found: error");

    expect(deployStagingJob.indexOf(deployStep)).toBeLessThan(deployStagingJob.indexOf(representativeStep));
    expect(deployStagingJob.indexOf(representativeStep)).toBeLessThan(deployStagingJob.indexOf(buyNowStep));
    expect(deployProductionJob).not.toContain("representative-commerce-state:production");

    const propagatesCommandFailure = (source) =>
      source.includes("set -euo pipefail") && !source.includes("continue-on-error") && !source.includes("|| true");
    const threadsKubernetesCredential = (source) =>
      source.includes("KUBECONFIG: ${{ runner.temp }}/chase-sets-staging.kubeconfig") &&
      source.includes('[ -z "${KUBECONFIG:-}" ] || [ ! -s "$KUBECONFIG" ]');
    const validatesEvidence = (source) =>
      source.includes('test -s "$evidence_path"') &&
      source.includes("representative-commerce-state.evidence/v2") &&
      source.includes('.type == "representative-commerce-state.complete"') &&
      source.includes('.environmentName == "staging"');
    expect(propagatesCommandFailure(representativeStep)).toBe(true);
    expect(propagatesCommandFailure(representativeStep.replace("set -euo pipefail", "set +e"))).toBe(false);
    expect(threadsKubernetesCredential(representativeStep)).toBe(true);
    expect(
      threadsKubernetesCredential(
        representativeStep.replace("KUBECONFIG: ${{ runner.temp }}/chase-sets-staging.kubeconfig", ""),
      ),
    ).toBe(false);
    expect(validatesEvidence(representativeStep)).toBe(true);
    expect(validatesEvidence(representativeStep.replace('test -s "$evidence_path"', "true"))).toBe(false);
    expect(
      validatesEvidence(representativeStep.replace("representative-commerce-state.evidence/v2", "malformed")),
    ).toBe(false);
    expect(deployProductionJob.includes("representative-commerce-state:production")).toBe(false);
    expect(
      `${deployProductionJob}\n pnpm --filter @chase-sets/app-platform-api run representative-commerce-state:production`.includes(
        "representative-commerce-state:production",
      ),
    ).toBe(true);
  });

  it("checks rollback image availability without starting a builder", () => {
    const { steps } = parse(platformRollbackReadinessWorkflow).jobs.readiness;
    expect(steps.some((step) => step.uses?.startsWith("docker/setup-buildx-action@"))).toBe(false);
    const check = steps.findIndex((step) => step.run?.includes("docker buildx imagetools inspect --help"));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(steps.findIndex((step) => step.id === "evidence"));
  });

  it("records the DOKS release and namespace in emergency and rollback-readiness evidence", () => {
    for (const workflow of [platformEmergencyRecoveryWorkflow, platformRollbackReadinessWorkflow]) {
      expect(workflow).toContain("CHASE_SETS_HELM_RELEASE: chase-sets-platform");
      expect(workflow).toContain("CHASE_SETS_KUBERNETES_NAMESPACE: chase-sets-platform");
      expect(workflow).toContain("CHASE_SETS_KUBERNETES_ROLLOUT_TIMEOUT: 15m");
      expect(workflow).not.toMatch(/app-platform|App Platform/);
    }
    expect(platformEmergencyRecoveryWorkflow).toContain("rollback_revision");
    expect(platformEmergencyRecoveryWorkflow).toContain(
      "CHASE_SETS_HELM_ROLLBACK_REVISION: ${{ inputs.rollback_revision }}",
    );
  });

  it("bounds production stale Helm recovery to the incident reviewed on main", () => {
    const { jobs } = parse(platformProductionStaleHelmRecoveryWorkflow);
    const admission = jobs["refuse-unconfirmed"];
    const recovery = jobs["recover-production-stale-helm-upgrade"];
    const recoveryJob = workflowJob(
      platformProductionStaleHelmRecoveryWorkflow,
      "recover-production-stale-helm-upgrade",
    );
    const authenticateStep = workflowStep(recoveryJob, "Authenticate immutable recovery identities");
    const contextStep = workflowStep(recoveryJob, "Configure production Kubernetes context");
    const ociStep = workflowStep(recoveryJob, "Authenticate production OCI identity");
    const recoverStep = workflowStep(recoveryJob, "Recover exact stable stale pending-upgrade frontier");
    const verifyIdentitiesStep = workflowStep(recoveryJob, "Verify immutable identities after recovery");
    const uploadStep = workflowStep(recoveryJob, "Upload production stale Helm recovery evidence");

    expect(platformProductionStaleHelmRecoveryWorkflow).toContain("group: platform-registry-mutation");
    expect(platformProductionStaleHelmRecoveryWorkflow).toContain("cancel-in-progress: false");
    expect(platformProductionStaleHelmRecoveryWorkflow).toContain("actions: read");
    // The recovery job runs only after the reviewed incident admits the dispatch, and takes every pinned
    // value from it. No dispatch input reaches that job.
    expect(admission.if).toBeUndefined();
    expect(admission.environment).toBeUndefined();
    expect(admission.steps.at(-1)).toMatchObject({
      id: "incident",
      run: "node ./scripts/production-stale-helm-recovery-incident.mjs",
    });
    expect(admission.steps.some((step) => step["continue-on-error"])).toBe(false);
    expect(recovery.needs).toBe("refuse-unconfirmed");
    expect(recovery.if).toBeUndefined();
    expect(recoveryJob).not.toMatch(/inputs\./);
    const pinned = Object.entries(recovery.env).filter(([name]) => name.startsWith("RECOVERY_"));
    expect(pinned.map(([, value]) => value).sort()).toEqual(
      Object.keys(admission.outputs)
        .map((name) => `\${{ needs.refuse-unconfirmed.outputs.${name} }}`)
        .sort(),
    );
    for (const [name, value] of pinned) {
      expect(value).toContain(`.outputs.${name.replace("RECOVERY_", "").toLowerCase()} `);
    }
    expect(recoveryJob).toContain("environment: production");
    expect(recoveryJob).not.toMatch(/branches\/main\/protection|deployment-branch-policies|can_admins_bypass/);
    expect(recoveryJob).not.toMatch(/recovery-authority|recovery-retry|prevent_self_review|required_reviewers/);

    expect(authenticateStep).toContain("git/ref/heads/main");
    expect(authenticateStep).toContain('if [ "$GITHUB_SHA" != "$current_main" ]');
    expect(authenticateStep).toContain('marker_commit="$(git rev-parse origin/production)"');
    expect(authenticateStep).toContain('if [ "$marker_commit" != "$RECOVERY_MARKER_COMMIT" ]');
    expect(authenticateStep).toContain('tag_commit="$(git rev-list -n 1 "$RECOVERY_RELEASE_TAG")"');
    expect(contextStep).toContain("doks/production.tfstate");
    expect(contextStep).toContain("terraform output -raw cluster_id");
    expect(contextStep).toContain("terraform output -raw cluster_name");
    expect(contextStep).not.toMatch(/terraform\s+(?:apply|destroy)|helm\s+(?:rollback|upgrade|uninstall)/);

    expect(ociStep).toContain('if [ "$registry_name" != "chase-sets" ]');
    expect(ociStep).toContain('if [ "$index_digest" != "$RECOVERY_OCI_INDEX_DIGEST" ]');
    expect(ociStep).toContain("docker buildx imagetools inspect");
    expect(recoverStep).toContain("recover-stale-pending-upgrade");
    expect(recoverStep).toContain('--revision "$RECOVERY_SOURCE_REVISION"');
    expect(recoverStep).toContain('--pending-revision "$RECOVERY_PENDING_REVISION"');
    expect(recoverStep).toContain('--pending-status "$RECOVERY_PENDING_STATUS"');
    expect(recoverStep).toContain('--platform-digest "$RECOVERY_PLATFORM_DIGEST"');
    expect(recoverStep).toContain('--source-description "$RECOVERY_SOURCE_DESCRIPTION"');
    expect(recoverStep).toContain('--pending-description "$RECOVERY_PENDING_DESCRIPTION"');
    expect(recoverStep).toContain('--admission-out "$evidence_dir/admission.json"');
    expect(recoverStep).toContain('--out "$evidence_dir/recovery.json"');
    expect(recoverStep).not.toMatch(/helm\s+(?:rollback|upgrade|uninstall)|kubectl\s+(?:patch|delete)/);
    expect(verifyIdentitiesStep).toContain('if [ "$marker_commit" != "$RECOVERY_MARKER_COMMIT" ]');
    expect(verifyIdentitiesStep).toContain('[ "$index_digest" != "$RECOVERY_OCI_INDEX_DIGEST" ]');
    expect(verifyIdentitiesStep).toContain(
      '[ "${{ steps.recover.outputs.recovery_observed_digest }}" != "$RECOVERY_PLATFORM_DIGEST" ]',
    );

    const orderedSteps = [authenticateStep, contextStep, ociStep, recoverStep, verifyIdentitiesStep, uploadStep];
    expect(orderedSteps.map((step) => recoveryJob.indexOf(step))).toEqual(
      [...orderedSteps].map((step) => recoveryJob.indexOf(step)).sort((left, right) => left - right),
    );
    expect(uploadStep).toContain("if: always()");
    expect(uploadStep).toContain("if-no-files-found: error");
    expect(uploadStep).toContain(
      "platform-production-stale-helm-recovery-${{ github.run_id }}-${{ github.run_attempt }}",
    );
  });

  it("captures production rollback identity before mutation and passes the exact successful revision", () => {
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const captureStep = workflowStep(productionJob, "Capture production rollback target");
    const deployStep = workflowStep(productionJob, "Deploy production Kubernetes release");
    const rollbackStep = workflowStep(productionJob, "Roll back production Kubernetes release");
    const releaseStateStep = workflowStep(productionJob, "Resolve terminal release state");
    const releaseHealthStep = workflowStep(productionJob, "Write release health summary");

    expect(productionJob.indexOf("- name: Capture production rollback target")).toBeLessThan(
      productionJob.indexOf("- name: Terraform apply"),
    );
    expect(productionJob.indexOf("- name: Reconcile production managed Postgres CA trust")).toBeLessThan(
      productionJob.indexOf("- name: Evaluate production rollback readiness"),
    );
    expect(captureStep).toContain("capture-rollback-target");
    expect(captureStep).toContain('--tag="$last_known_good_commit"');
    expect(captureStep).toContain('--digest="$rollback_digest"');
    expect(captureStep).toContain('rollback_digest="$(docker buildx imagetools inspect');
    expect(captureStep).toContain(
      'rollback_index_ref="registry.digitalocean.com/${registry_name}/${PLATFORM_IMAGE_REPOSITORY}@${rollback_digest}"',
    );
    expect(captureStep).toContain('docker buildx imagetools inspect "$rollback_index_ref" --raw');
    expect(captureStep).toContain('printf \'%s\' "$rollback_index_json" > "$rollback_index_path"');
    expect(captureStep).toContain('--index-manifest="$rollback_index_path"');
    expect(captureStep).toContain('--platform="linux/amd64"');
    expect(captureStep).toContain("production-rollback-target-failure.json");
    expect(captureStep).toContain("trap write_rollback_failure_receipt EXIT");
    expect(captureStep).toContain("rollback target capture failed before mutation");
    expect(captureStep).toContain("trap - EXIT");
    expect(captureStep).toContain("rollback identity mismatch");
    expect(deployStep).toContain("platform:kubernetes-deployment -- deploy");
    expect(rollbackStep).toContain('--revision "${{ steps.rollback_target.outputs.rollback_source_revision }}"');
    expect(rollbackStep).toContain('--rollback-target "artifacts/release-health/production-rollback-target.json"');
    expect(rollbackStep).toContain("--runtime-env DEPLOYMENT_ENVIRONMENT=production");
    expect(rollbackStep).not.toContain("Helm rolled the production Kubernetes release back to the previous revision");
    expect(releaseStateStep).toContain('terminal_commit="$ROLLBACK_TARGET_COMMIT"');
    expect(releaseStateStep).toContain('terminal_digest="$ROLLBACK_OBSERVED_DIGEST"');
    expect(releaseHealthStep).toContain(
      "ROLLBACK_SOURCE_REVISION: ${{ steps.production_rollback.outputs.rollback_source_revision || '' }}",
    );
    expect(releaseHealthStep).toContain(
      "ROLLBACK_WORKLOAD_IDENTITIES: ${{ steps.production_rollback.outputs.rollback_workload_identities || '[]' }}",
    );
  });

  it("offers the admission retry only under the workflow rollback's eligibility and reads its attempts record", () => {
    const attemptsPath = "artifacts/release-health/production-kubernetes-deploy-attempts.json";
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const stagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const deployStep = workflowStep(productionJob, "Deploy production Kubernetes release");
    const verifyStep = workflowStep(productionJob, "Verify production Kubernetes deployment transition");
    const classifyStep = workflowStep(productionJob, "Classify production deployment failure");
    const rollbackStep = workflowStep(productionJob, "Roll back production Kubernetes release");

    expect(deployStep).toContain("ADMISSION_RETRY_READINESS_RESULT: ${{ steps.rollback_readiness.outputs.result }}");
    expect(deployStep).toContain(
      "ADMISSION_RETRY_ROLLBACK_COMMIT: ${{ steps.rollback_target.outputs.last_known_good_commit }}",
    );
    expect(deployStep).toContain(
      [
        'if [ "$ADMISSION_RETRY_READINESS_RESULT" = "success" ] && node ./scripts/agent-grant-revocation-release.mjs check-rollback \\',
        '            --namespace "$CHASE_SETS_KUBERNETES_NAMESPACE" \\',
        '            --commit "$ADMISSION_RETRY_ROLLBACK_COMMIT"; then',
        '            admission_retry_args=(--admission-retry-rollback-target "artifacts/release-health/production-rollback-target.json")',
        "          fi",
      ].join("\n"),
    );
    // The workflow rollback is gated by the same readiness result and check-rollback commit.
    expect(rollbackStep).toContain("steps.rollback_readiness.outputs.result == 'success'");
    expect(rollbackStep).toContain('--commit "${{ steps.rollback_target.outputs.last_known_good_commit }}"');
    expect(deployStep).toContain(`--attempts-out "${attemptsPath}"`);
    expect(deployStep).toContain('"${admission_retry_args[@]}"');
    expect(deployStep).toContain('--timeout "$CHASE_SETS_KUBERNETES_ROLLOUT_TIMEOUT"');
    expect(platformProductionWorkflow.split("--admission-retry-rollback-target")).toHaveLength(2);
    expect(verifyStep).toContain(`--deploy-attempts "${attemptsPath}"`);
    expect(classifyStep).toContain(`--diagnostics ${attemptsPath}`);
    expect(classifyStep).toContain("--diagnostics artifacts/release-health/production-rollback-target-failure.json");
    expect(workflowStep(productionJob, "Upload release health summary")).toContain(
      "artifacts/release-health/production-rollback-target-failure.json",
    );

    expect(stagingJob).not.toContain("--attempts-out");
    expect(stagingJob).not.toContain("--admission-retry-rollback-target");
    expect(stagingJob).not.toContain("deploy-attempts");
    expect(workflowStep(stagingJob, "Deploy staging Kubernetes release")).toContain(
      "platform:kubernetes-deployment -- deploy",
    );
    for (const job of [productionJob, stagingJob]) {
      expect(job).toContain("\n    timeout-minutes: 180\n");
    }

    expect(doksPlatformOperationsRunbook).toContain("### Admission-Webhook Transient Retry (#9662)");
    expect(doksPlatformOperationsRunbook).toContain("doks-admission-webhook-unreachable");
    expect(doksPlatformOperationsRunbook).toContain("If both attempts fail");
    expect(doksPlatformOperationsRunbook).toContain("rerun the failed Platform Deploy run");
  });

  it("binds production marker recovery callers and handoff outputs to the verified producer", () => {
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const recoveryStep = workflowStep(productionJob, "Capture production rollback target");
    const markerStep = workflowStep(productionJob, "Mark production release");
    const transitionStep = workflowStep(productionJob, "Verify production Kubernetes deployment transition");
    for (const step of [recoveryStep, markerStep, transitionStep]) {
      expect(step).toContain("GITHUB_TOKEN: ${{ github.token }}");
      expect(step).toContain("RELEASE_COMMIT: ${{ needs.resolve-release.outputs.release_commit }}");
      expect(step).toContain("RELEASE_IMAGE_DIGEST: ${{ steps.image.outputs.digest }}");
    }
    expect(recoveryStep).toContain("production-release-marker.mjs reconcile");
    expect(recoveryStep.indexOf("production-release-marker.mjs reconcile")).toBeLessThan(
      recoveryStep.indexOf("git fetch origin production --tags"),
    );
    expect(markerStep).toContain("production-release-marker.mjs publish");
    expect(transitionStep).toContain("production-release-marker.mjs retain-identity");
    expect(recoveryStep).not.toContain("id: production_marker");
    for (const name of ["Write promoted release handoff", "Upload promoted release handoff"]) {
      expect(workflowStep(productionJob, name)).toContain(
        "if: steps.production_marker.outputs.marker_updated == 'true'",
      );
    }
    expect(workflowStep(productionJob, "Write promoted release handoff")).toContain(
      '--producer-run-attempt "${{ github.run_attempt }}"',
    );
    expect(workflowStep(productionJob, "Resolve terminal release state")).toContain(
      "steps.production_marker.outputs.marker_updated || 'false'",
    );
    expect(workflowStep(productionJob, "Write release health summary")).toContain(
      "steps.production_marker.outputs.marker_mismatch == 'true'",
    );
  });

  it("verifies and uploads the exact production Kubernetes transition before every failure handler and marker", () => {
    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const promoteStep = workflowStep(productionJob, "Promote production Argo Rollouts");
    const verifyStep = workflowStep(productionJob, "Verify production Kubernetes deployment transition");
    const uploadStep = workflowStep(productionJob, "Upload production Kubernetes deployment transition");
    const abortStep = workflowStep(productionJob, "Abort production Argo Rollouts");
    const diagnosticsStep = workflowStep(productionJob, "Capture post-cutover production Kubernetes diagnostics");
    const rollbackStep = workflowStep(productionJob, "Roll back production Kubernetes release");
    const markerStep = workflowStep(productionJob, "Mark production release");
    const releaseHealthUpload = workflowStep(productionJob, "Upload release health summary");

    const orderedSteps = [promoteStep, verifyStep, uploadStep, abortStep, diagnosticsStep, rollbackStep, markerStep];
    expect(orderedSteps.map((step) => productionJob.indexOf(step))).toEqual(
      [...orderedSteps].map((step) => productionJob.indexOf(step)).sort((left, right) => left - right),
    );
    expect(productionJob.indexOf('echo "KUBECONFIG=${kubeconfig}" >> "$GITHUB_ENV"')).toBeLessThan(
      productionJob.indexOf(verifyStep),
    );

    expect(verifyStep).toContain("if: env.SHOULD_DEPLOY != 'false'");
    expect(verifyStep).not.toContain("ARGO_ROLLOUTS_ENABLED == 'true'");
    expect(verifyStep).toContain("verify-deployment-transition");
    expect(verifyStep).toContain('--rollback-target "artifacts/release-health/production-rollback-target.json"');
    expect(verifyStep).toContain('--out "artifacts/release-health/production-kubernetes-deployment-transition.json"');
    expect(verifyStep).not.toMatch(/DIGITALOCEAN_ACCESS_TOKEN|SPACES_ACCESS_ID|SPACES_SECRET_KEY|TF_VAR_/);

    expect(uploadStep).toContain("if: env.SHOULD_DEPLOY != 'false'");
    expect(uploadStep).not.toContain("ARGO_ROLLOUTS_ENABLED == 'true'");
    expect(uploadStep).toContain("uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(uploadStep).toContain("name: production-kubernetes-deployment-transition");
    expect(uploadStep).toContain("path: artifacts/release-health/production-kubernetes-deployment-transition.json");
    expect(uploadStep).toContain("if-no-files-found: error");
    expect(uploadStep).not.toMatch(/DIGITALOCEAN_ACCESS_TOKEN|SPACES_ACCESS_ID|SPACES_SECRET_KEY|TF_VAR_/);
    expect(releaseHealthUpload).toContain("artifacts/release-health/production-kubernetes-deployment-transition.json");
  });

  it("keeps deployment-transition verification out of staging, rollback, and incident-resolution call sites", () => {
    for (const workflow of [
      platformStagingHelmRecoveryWorkflow,
      platformStagingRollbackDrillWorkflow,
      platformRollbackReadinessWorkflow,
    ]) {
      expect(workflow).not.toContain("verify-deployment-transition");
    }

    const productionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const rollbackStep = workflowStep(productionJob, "Roll back production Kubernetes release");
    expect(rollbackStep).toContain("platform:kubernetes-deployment -- rollback");
    expect(rollbackStep).not.toContain("verify-deployment-transition");

    const incidentJob = workflowJob(platformProductionWorkflow, "close-resolved-deploy-incidents");
    expect(incidentJob).toContain('startswith("Incident: Platform Deploy ")');
    expect(incidentJob).not.toContain("verify-deployment-transition");
  });

  it("runs the database restore drill as a confirmed staging-only monthly workflow", () => {
    const restoreJob = workflowJob(platformDatabaseRestoreDrillWorkflow, "restore-drill");
    const restoreStep = workflowStep(platformDatabaseRestoreDrillWorkflow, "Run staging database restore drill");
    const uploadStep = workflowStep(platformDatabaseRestoreDrillWorkflow, "Upload restore drill evidence");

    expect(platformDatabaseRestoreDrillWorkflow).toContain("Cadence decision (#4029)");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("keep the full restore drill monthly");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("about 29 wall-minutes");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("confirmed manual dispatch");
    expect(platformDatabaseRestoreDrillWorkflow).toContain('cron: "23 7 3 * *"');
    expect(platformDatabaseRestoreDrillWorkflow).toContain("workflow_dispatch:");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("run staging database restore drill");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("permissions:\n  contents: read");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("group: platform-database-restore-drill");
    expect(restoreJob).toContain("environment: staging");
    expect(restoreJob).toContain("timeout-minutes: 90");
    expect(restoreJob).toContain("DEPLOYMENT_ENVIRONMENT: staging");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10");
    expect(platformDatabaseRestoreDrillWorkflow).toContain(
      "digitalocean/action-doctl@3cb3953159719656269e044e0e24ca16dd2a690f",
    );
    expect(restoreStep).toContain("STAGING_DATABASE_CLUSTER_ID");
    expect(restoreStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(restoreStep).toContain("MANAGED_POSTGRES_CA_PATH: ${{ runner.temp }}/digitalocean-managed-postgres-ca.pem");
    expect(restoreStep).toContain("DIGITALOCEAN_DATABASE_RESTORE_DRILL_OUT");
    expect(restoreStep).toContain("node ./scripts/digitalocean-database-restore-drill.mjs");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("token: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(platformDatabaseRestoreDrillWorkflow).toContain("- name: Remove managed Postgres CA");
    expect(uploadStep).toContain("actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(uploadStep).toContain("platform-database-restore-drill-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(uploadStep).toContain("retention-days: 30");
    expect(platformDatabaseRestoreDrillWorkflow).not.toContain("PRODUCTION_DATABASE_CLUSTER_ID");
    expect(platformDatabaseRestoreDrillWorkflow).not.toContain("DEPLOYMENT_ENVIRONMENT: production");
  });

  it("runs the DOKS Helm rollback drill as a confirmed staging-only workflow", () => {
    const drillJob = workflowJob(platformStagingRollbackDrillWorkflow, "staging-rollback-drill");
    const revisionsStep = workflowStep(platformStagingRollbackDrillWorkflow, "Capture and validate Helm revisions");
    const rollbackStep = workflowStep(platformStagingRollbackDrillWorkflow, "Roll back staging DOKS Helm release");
    const rollForwardStep = workflowStep(
      platformStagingRollbackDrillWorkflow,
      "Roll forward staging DOKS Helm release",
    );
    const uploadStep = workflowStep(platformStagingRollbackDrillWorkflow, "Upload staging rollback drill evidence");

    expect(platformStagingRollbackDrillWorkflow).toContain("workflow_dispatch:");
    expect(platformStagingRollbackDrillWorkflow).toContain("run staging rollback drill");
    expect(platformStagingRollbackDrillWorkflow).toContain("rollback_revision");
    expect(platformStagingRollbackDrillWorkflow).toContain("rollback_reference");
    expect(platformStagingRollbackDrillWorkflow).toContain("permissions:\n  contents: read");
    expect(platformStagingRollbackDrillWorkflow).toContain("group: platform-deploy-staging");
    expect(platformStagingRollbackDrillWorkflow).toContain("cancel-in-progress: false");
    expect(drillJob).toContain("environment: staging");
    expect(drillJob).toContain("timeout-minutes: 60");
    expect(drillJob).toContain("DEPLOYMENT_ENVIRONMENT: staging");
    expect(drillJob).toContain("CHASE_SETS_HELM_RELEASE: chase-sets-platform");
    expect(drillJob).toContain("CHASE_SETS_KUBERNETES_NAMESPACE: chase-sets-platform");
    expect(platformStagingRollbackDrillWorkflow).toContain("actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10");
    expect(platformStagingRollbackDrillWorkflow).toContain(
      "digitalocean/action-doctl@3cb3953159719656269e044e0e24ca16dd2a690f",
    );
    expect(platformStagingRollbackDrillWorkflow).toContain("backend-config=key=doks/staging.tfstate");
    expect(revisionsStep).toContain('helm history "$CHASE_SETS_HELM_RELEASE"');
    expect(revisionsStep).toContain("original_revision=${current.revision}");
    expect(rollbackStep).toContain("platform:kubernetes-deployment -- rollback");
    expect(rollbackStep).toContain('--revision "$ROLLBACK_REVISION"');
    expect(rollbackStep).toContain("--runtime-env DEPLOYMENT_ENVIRONMENT=staging");
    expect(rollForwardStep).toContain('--revision "${{ steps.helm_revisions.outputs.original_revision }}"');
    expect(rollForwardStep).toContain("--runtime-env DEPLOYMENT_ENVIRONMENT=staging");
    expect(uploadStep).toContain("actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(uploadStep).toContain("platform-staging-rollback-drill-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(uploadStep).toContain("if-no-files-found: error");
    expect(uploadStep).toContain("retention-days: 30");
    expect(platformStagingRollbackDrillWorkflow).toContain("Report staging rollback drill failure");
    expect(platformStagingRollbackDrillWorkflow).toContain("Report staging rollback drill recovery");
    expect(platformStagingRollbackDrillWorkflow).not.toContain("digitalocean-staging-rollback-drill.mjs");
    expect(platformStagingRollbackDrillWorkflow).not.toContain("doctl apps");
    expect(platformStagingRollbackDrillWorkflow).not.toContain("environment: production");
    expect(platformStagingRollbackDrillWorkflow).not.toContain("PRODUCTION_DATABASE_CLUSTER_ID");
  });

  it("runs staging Helm recovery as a confirmed DOKS-only rollback workflow", () => {
    const recoveryJob = workflowJob(platformStagingHelmRecoveryWorkflow, "staging-helm-recovery");
    const kubeconfigStep = workflowStep(platformStagingHelmRecoveryWorkflow, "Configure staging Kubernetes context");
    const preDiagnosticsStep = workflowStep(
      platformStagingHelmRecoveryWorkflow,
      "Capture pre-recovery Helm diagnostics",
    );
    const rollbackStep = workflowStep(platformStagingHelmRecoveryWorkflow, "Roll back staging Helm release");
    const uploadStep = workflowStep(platformStagingHelmRecoveryWorkflow, "Upload staging Helm recovery evidence");

    expect(platformStagingHelmRecoveryWorkflow).toContain("workflow_dispatch:");
    expect(platformStagingHelmRecoveryWorkflow).toContain("recover staging helm release");
    expect(platformStagingHelmRecoveryWorkflow).toContain("rollback_revision");
    expect(platformStagingHelmRecoveryWorkflow).toContain("recovery_reference");
    expect(platformStagingHelmRecoveryWorkflow).toContain("permissions:\n  contents: read");
    expect(platformStagingHelmRecoveryWorkflow).toContain("group: platform-deploy-staging");
    expect(platformStagingHelmRecoveryWorkflow).toContain("cancel-in-progress: false");
    expect(recoveryJob).toContain("environment: staging");
    expect(recoveryJob).toContain("DEPLOYMENT_ENVIRONMENT: staging");
    expect(recoveryJob).toContain("CHASE_SETS_HELM_RELEASE: chase-sets-platform");
    expect(recoveryJob).toContain("CHASE_SETS_KUBERNETES_NAMESPACE: chase-sets-platform");
    expect(recoveryJob).toContain("RECOVERY_REFERENCE: ${{ inputs.recovery_reference }}");
    expect(recoveryJob).toContain("ROLLBACK_REVISION: ${{ inputs.rollback_revision }}");
    expect(kubeconfigStep).toContain("infrastructure/digitalocean/doks");
    expect(kubeconfigStep).toContain("-backend-config=key=doks/staging.tfstate");
    expect(kubeconfigStep).toContain("DIGITALOCEAN_ACCESS_TOKEN: ${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}");
    expect(preDiagnosticsStep).toContain('helm status "$CHASE_SETS_HELM_RELEASE"');
    expect(preDiagnosticsStep).toContain("pnpm run platform:kubernetes-deployment -- diagnostics");
    expect(rollbackStep).toContain("pnpm run");
    expect(rollbackStep).toContain("platform:kubernetes-deployment -- rollback");
    expect(rollbackStep).toContain('--namespace "$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(rollbackStep).toContain('--release "$CHASE_SETS_HELM_RELEASE"');
    expect(rollbackStep).toContain("--runtime-env DEPLOYMENT_ENVIRONMENT=staging");
    expect(rollbackStep).toContain('--out "$rollback_record"');
    expect(rollbackStep).toContain('--github-output "$GITHUB_OUTPUT"');
    expect(rollbackStep).toContain('--revision "$ROLLBACK_REVISION"');
    expect(rollbackStep).not.toContain('if [ -n "$ROLLBACK_REVISION" ]');
    expect(uploadStep).toContain("actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(uploadStep).toContain("platform-staging-helm-recovery-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(platformStagingHelmRecoveryWorkflow).not.toContain("environment: production");
    expect(platformStagingHelmRecoveryWorkflow).not.toContain("PRODUCTION_DATABASE_CLUSTER_ID");
  });

  it("runs the staging bootstrap hook acceptance drill as a confirmed DOKS-only workflow", () => {
    const drillJob = workflowJob(platformStagingBootstrapHookDrillWorkflow, "staging-bootstrap-hook-drill");
    const kubeconfigStep = workflowStep(
      platformStagingBootstrapHookDrillWorkflow,
      "Configure staging Kubernetes context",
    );
    const smokeDomainsStep = workflowStep(platformStagingBootstrapHookDrillWorkflow, "Resolve staging smoke domains");
    const drillStep = workflowStep(platformStagingBootstrapHookDrillWorkflow, "Run staging bootstrap hook drill");
    const uploadStep = workflowStep(
      platformStagingBootstrapHookDrillWorkflow,
      "Upload staging bootstrap hook drill evidence",
    );

    expect(platformStagingBootstrapHookDrillWorkflow).toContain("workflow_dispatch:");
    expect(platformStagingBootstrapHookDrillWorkflow).toContain("run staging bootstrap hook drill");
    expect(platformStagingBootstrapHookDrillWorkflow).toContain("drill_reference");
    expect(platformStagingBootstrapHookDrillWorkflow).toContain("permissions:\n  contents: read");
    expect(platformStagingBootstrapHookDrillWorkflow).toContain("group: platform-deploy-staging");
    expect(platformStagingBootstrapHookDrillWorkflow).toContain("cancel-in-progress: false");
    expect(drillJob).toContain("environment: staging");
    expect(drillJob).toContain("timeout-minutes: 90");
    expect(drillJob).toContain("DEPLOYMENT_ENVIRONMENT: staging");
    expect(drillJob).toContain("CHASE_SETS_HELM_RELEASE: chase-sets-platform");
    expect(drillJob).toContain("CHASE_SETS_KUBERNETES_NAMESPACE: chase-sets-platform");
    expect(drillJob).toContain("STAGING_BOOTSTRAP_HOOK_DRILL_OUT_DIR: artifacts/staging-bootstrap-hook-drill");
    expect(kubeconfigStep).toContain("infrastructure/digitalocean/doks");
    expect(kubeconfigStep).toContain("-backend-config=key=doks/staging.tfstate");
    expect(smokeDomainsStep).toContain("-backend-config=key=landing/staging.tfstate");
    expect(smokeDomainsStep).toContain("LANDING_URL=https://${landing_domain}");
    expect(smokeDomainsStep).toContain("MARKETPLACE_ROOT_WEB_URL=https://${staging_root_marketplace_domain}");
    expect(drillStep).toContain("node ./scripts/staging-bootstrap-hook-drill.mjs");
    expect(drillStep).toContain('--release "$CHASE_SETS_HELM_RELEASE"');
    expect(drillStep).toContain('--namespace "$CHASE_SETS_KUBERNETES_NAMESPACE"');
    expect(drillStep).toContain('--out-dir "$STAGING_BOOTSTRAP_HOOK_DRILL_OUT_DIR"');
    expect(uploadStep).toContain("actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a");
    expect(uploadStep).toContain(
      "platform-staging-bootstrap-hook-drill-${{ github.run_id }}-${{ github.run_attempt }}",
    );
    expect(platformStagingBootstrapHookDrillWorkflow).not.toContain("environment: production");
    expect(platformStagingBootstrapHookDrillWorkflow).not.toContain("PRODUCTION_DATABASE_CLUSTER_ID");
  });

  it("documents DOKS staging operations with current Helm release and namespace names", () => {
    expect(doksPlatformOperationsRunbook).toContain("| Helm release | `chase-sets-platform` |");
    expect(doksPlatformOperationsRunbook).toContain("| Namespace | `chase-sets-platform` |");
    expect(doksPlatformOperationsRunbook).toContain("Platform Staging Bootstrap Hook Drill");
    expect(doksPlatformOperationsRunbook).toContain("run staging bootstrap hook drill");
    expect(doksPlatformOperationsRunbook).toContain("held-lock-evidence.json");
    expect(doksPlatformOperationsRunbook).toContain("successful-bootstrap-upgrade");
    expect(doksPlatformOperationsRunbook).not.toContain("--release chase-sets-staging");
    expect(doksPlatformOperationsRunbook).not.toContain("--namespace staging");
  });

  it("runs advisory staging seed and marketplace E2E outside the production promotion gate", () => {
    const deployStagingJob = workflowJob(platformProductionWorkflow, "deploy-staging");
    const deployProductionJob = workflowJob(platformProductionWorkflow, "deploy-production");
    const advisoryEvidenceJob = workflowJob(platformStagingAdvisoryEvidenceWorkflow, "staging-advisory-evidence");
    const advisoryNotificationJob = workflowJob(
      platformStagingAdvisoryEvidenceWorkflow,
      "notify-staging-advisory-evidence",
    );
    const advisoryDispatchFailureJob = workflowJob(
      platformProductionWorkflow,
      "notify-staging-advisory-dispatch-failure",
    );
    const advisoryDispatchStep = workflowStep(platformProductionWorkflow, "Dispatch advisory staging evidence");
    const stagingPlaywrightVersionStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Resolve Playwright Chromium version",
    );
    const stagingPlaywrightCacheStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Cache Playwright Chromium for staging critical flows",
    );
    const stagingPlaywrightInstallStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Install Playwright Chromium for staging critical flows",
    );
    const stagingCriticalFlowStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Staging marketplace critical flows",
    );
    const stagingScenarioSeedStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Seed staging Kubernetes scenario data",
    );
    const stagingBuyNowProbesStep = workflowStep(platformProductionWorkflow, "Staging Buy Now freshness probes");
    const stagingBlockingProbeEvidenceStep = workflowStep(
      platformProductionWorkflow,
      "Upload staging blocking probe release-health evidence",
    );
    const stagingBuyNowEvidenceStep = workflowStep(platformProductionWorkflow, "Upload staging Buy Now probe evidence");
    const stagingAdvisoryEvidenceUploadStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Upload staging advisory evidence",
    );
    const stagingAccountCartCanaryStep = workflowStep(
      platformProductionWorkflow,
      "Staging account-cart freshness canary",
    );
    const stagingAccountCartCanaryEvidenceStep = workflowStep(
      platformProductionWorkflow,
      "Upload staging account-cart canary evidence",
    );
    const stagingMoneySmokeStep = workflowStep(platformProductionWorkflow, "Staging Stripe money smoke");
    const previewMoneySmokeStep = workflowStep(platformPrWorkflow, "Stripe money smoke");
    const markStagingDeployedIndex = platformProductionWorkflow.indexOf("- name: Mark staging applied");

    expect(deployStagingJob).not.toContain("pnpm run platform:kubernetes-deployment -- scenario-seed");
    expect(deployStagingJob).not.toContain("pnpm run test:e2e:deployed");
    expect(deployProductionJob).not.toContain("staging-advisory-evidence");
    expect(deployProductionJob).toContain("- deploy-staging");
    expect(advisoryDispatchStep).toContain("continue-on-error: true");
    expect(advisoryDispatchStep).toContain("gh workflow run platform-staging-advisory-evidence.yml");
    expect(advisoryDispatchStep).toContain('--field release_commit="$RELEASE_COMMIT"');
    expect(advisoryDispatchStep).toContain('--field platform_image="$PLATFORM_IMAGE"');
    expect(advisoryDispatchStep).toContain('--field platform_image_digest="$PLATFORM_IMAGE_DIGEST"');
    expect(platformStagingResetWorkflow).not.toContain("platform-production.yml");
    expect(deployStagingJob.indexOf("- name: Wait for staging ingress URLs")).toBeLessThan(
      deployStagingJob.indexOf("- name: Dispatch advisory staging evidence"),
    );
    expect(deployStagingJob.indexOf("- name: Dispatch advisory staging evidence")).toBeLessThan(
      deployStagingJob.indexOf("- name: Smoke check"),
    );
    expect(advisoryEvidenceJob).toContain("timeout-minutes: 106");
    expect(advisoryEvidenceJob).toContain("environment: staging");
    expect(advisoryEvidenceJob).not.toContain("group: platform-deploy-staging");
    expect(advisoryEvidenceJob).not.toContain("cancel-in-progress: false");
    expect(advisoryEvidenceJob).not.toContain("github.run_started_at");
    expect(platformStagingAdvisoryEvidenceWorkflow).toContain("group: platform-staging-advisory-evidence");
    expect(platformStagingAdvisoryEvidenceWorkflow).toContain("cancel-in-progress: false");
    expect(stagingScenarioSeedStep).toContain("continue-on-error: true");
    expect(stagingScenarioSeedStep).toContain("artifacts/staging-advisory-evidence/scenario-seed.json");
    // Leave headroom over the 7 to 8 minute seed: the Job's active deadline is the CLI timeout less 60 seconds.
    expect(stagingScenarioSeedStep).toContain("--timeout 14m");
    expect(stagingScenarioSeedStep).toContain("timeout-minutes: 15");
    expect(stagingCriticalFlowStep).toContain("continue-on-error: true");
    expect(advisoryEvidenceJob).toContain("Upload staging advisory evidence");
    expect(advisoryEvidenceJob).toContain("staging-advisory-evidence-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(advisoryEvidenceJob).toContain("Fail scenario-seed advisory signal");
    expect(advisoryEvidenceJob).toContain("Fail marketplace E2E advisory signal");
    expect(advisoryEvidenceJob).toContain("Fail post-window advisory freshness signal");
    expect(advisoryEvidenceJob).toContain('"scenario-seed"');
    expect(advisoryEvidenceJob).toContain('"marketplace-e2e"');
    expect(advisoryEvidenceJob).toContain("failedPhases:$failedPhases");
    expect(stagingAdvisoryEvidenceUploadStep).toContain("if: always()");
    expect(stagingAdvisoryEvidenceUploadStep).not.toContain("if: failure()");
    expect(stagingAdvisoryEvidenceUploadStep).toContain("artifacts/staging-advisory-evidence/summary.json");
    expect(stagingAdvisoryEvidenceUploadStep).toContain("artifacts/hosted-responsive-evidence");
    expect(stagingAdvisoryEvidenceUploadStep).toContain("if-no-files-found: error");
    expect(stagingAdvisoryEvidenceUploadStep).toContain("retention-days: 30");
    expect(stagingAdvisoryEvidenceUploadStep).not.toContain("artifacts/playwright");
    expect(advisoryEvidenceJob.indexOf("- name: Upload staging advisory evidence")).toBeLessThan(
      advisoryEvidenceJob.indexOf("- name: Fail scenario-seed advisory signal"),
    );
    expect(advisoryNotificationJob).toContain("needs: staging-advisory-evidence");
    expect(advisoryNotificationJob).toContain("issues: write");
    expect(advisoryNotificationJob).toContain("Incident: Staging advisory evidence failing");
    expect(advisoryNotificationJob).toContain("file-incident.sh file ");
    expect(advisoryNotificationJob).toContain("file-incident.sh resolve ");
    expect(advisoryDispatchFailureJob).toContain("needs: deploy-staging");
    expect(advisoryDispatchFailureJob).toContain("issues: write");
    expect(advisoryDispatchFailureJob).toContain("advisory_dispatch_result == 'failure'");
    expect(advisoryDispatchFailureJob).not.toContain("deploy-production");

    expect(stagingPlaywrightVersionStep).toContain("id: staging-playwright-chromium");
    expect(stagingPlaywrightVersionStep).toContain("pnpm exec playwright --version");
    expect(stagingPlaywrightVersionStep).toContain('echo "version=${version}" >> "$GITHUB_OUTPUT"');
    expect(stagingPlaywrightCacheStep).toContain(
      "uses: actions/cache@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0",
    );
    expect(stagingPlaywrightCacheStep).toContain("id: staging-playwright-chromium-cache");
    expect(stagingPlaywrightCacheStep).toContain("path: ${{ runner.temp }}/playwright-chromium");
    expect(stagingPlaywrightCacheStep).toContain(
      "key: playwright-chromium-${{ runner.os }}-${{ steps.staging-playwright-chromium.outputs.version }}",
    );
    expect(stagingPlaywrightCacheStep).toContain("playwright-chromium-${{ runner.os }}-");
    expect(stagingPlaywrightInstallStep).not.toContain("cache-hit != 'true'");
    expect(stagingPlaywrightInstallStep).toContain("PLAYWRIGHT_BROWSERS_PATH: ${{ runner.temp }}/playwright-chromium");
    expect(stagingPlaywrightInstallStep).toContain("PLAYWRIGHT_INSTALL_SITE: platform-staging-advisory-evidence");
    expect(stagingPlaywrightInstallStep).toContain("node scripts/playwright-chromium-install.mjs");
    expect(platformStagingAdvisoryEvidenceWorkflow.indexOf("- name: Resolve Playwright Chromium version")).toBeLessThan(
      platformStagingAdvisoryEvidenceWorkflow.indexOf("- name: Cache Playwright Chromium for staging critical flows"),
    );
    expect(
      platformStagingAdvisoryEvidenceWorkflow.indexOf("- name: Cache Playwright Chromium for staging critical flows"),
    ).toBeLessThan(
      platformStagingAdvisoryEvidenceWorkflow.indexOf("- name: Install Playwright Chromium for staging critical flows"),
    );
    expect(
      platformStagingAdvisoryEvidenceWorkflow.indexOf("- name: Install Playwright Chromium for staging critical flows"),
    ).toBeLessThan(platformStagingAdvisoryEvidenceWorkflow.indexOf("- name: Staging marketplace critical flows"));
    expect(stagingCriticalFlowStep).toContain("PLAYWRIGHT_SKIP_WEB_SERVER");
    expect(stagingCriticalFlowStep).toContain("continue-on-error: true");
    expect(stagingCriticalFlowStep).toContain("PLAYWRIGHT_BROWSERS_PATH: ${{ runner.temp }}/playwright-chromium");
    expect(stagingCriticalFlowStep).toContain('admin_domain="$(terraform output -raw admin_domain)"');
    expect(stagingCriticalFlowStep).toContain('ADMIN_WEB_URL="https://${admin_domain}"');
    expect(stagingCriticalFlowStep).toContain('MARKETPLACE_WEB_URL="https://${marketplace_domain}"');
    expect(stagingCriticalFlowStep).toContain(
      'CHASE_SETS_BROWSER_E2E_SYSTEM="$system" PLAYWRIGHT_JSON_OUTPUT_FILE="$report"',
    );
    expect(stagingCriticalFlowStep).toContain('timeout --kill-after=10s "${budget}s"');
    // Each list has its own budget, and the native wait and every budget (plus kill graces) fit in the step.
    expect(stagingCriticalFlowStep).toContain(
      "declare -A list_budget_seconds=([corten-marketplace]=180 [corten-admin]=420 [corten-public]=120)",
    );
    expect(stagingCriticalFlowStep).toContain("timeout-minutes: 16");
    expect(130 + 5 + (180 + 10) + (420 + 10) + (120 + 10)).toBeLessThan(16 * 60 - 60);
    expect(stagingCriticalFlowStep).not.toContain("lists_deadline");
    // The native Discovery host applies the seeded category and search events. The lists wait for it,
    // bounded and before their budgets start, and still run if the wait cannot.
    const nativeWait = stagingCriticalFlowStep.indexOf(
      "timeout --kill-after=5s 130s node ./scripts/guest-buy-now-freshness-probe.mjs",
    );
    expect(nativeWait).toBeGreaterThan(stagingCriticalFlowStep.indexOf("declare -A list_budget_seconds="));
    expect(nativeWait).toBeLessThan(stagingCriticalFlowStep.indexOf("run_kept_specs corten-marketplace "));
    expect(stagingCriticalFlowStep).toContain(
      '--convergence-projection-names "discovery-category-projection,discovery-search-item-projection"',
    );
    expect(stagingCriticalFlowStep).toContain("--convergence-budget-ms 120000");
    expect(stagingCriticalFlowStep).toContain('--out "$native_gate" >/dev/null 2>&1 || native_status=$?');
    // A timeout kill is reported as an unfinished wait, not as a wait that could not run.
    expect(stagingCriticalFlowStep).toContain('if [ "$native_status" -eq 124 ] || [ "$native_status" -eq 137 ]; then');
    expect(stagingCriticalFlowStep).toContain('pnpm exec playwright test "$@" --project="$project" \\');
    expect(stagingCriticalFlowStep).toContain("--reporter=json,./scripts/lib/playwright-progress-reporter.ts");
    expect(stagingCriticalFlowStep).toContain('PLAYWRIGHT_PROGRESS_FILE="$progress"');
    expect(stagingCriticalFlowStep).toContain("MARKETPLACE_E2E_EMAIL");
    expect(stagingCriticalFlowStep).toContain("MARKETPLACE_E2E_PASSWORD");
    expect(stagingCriticalFlowStep).toContain("PLATFORM_ADMIN_EMAIL: ${{ secrets.PLATFORM_ADMIN_EMAIL || '' }}");
    expect(stagingCriticalFlowStep).toContain("PLATFORM_ADMIN_PASSWORD: ${{ secrets.PLATFORM_ADMIN_PASSWORD || '' }}");
    expect(stagingCriticalFlowStep).toContain("for name in PLATFORM_ADMIN_EMAIL PLATFORM_ADMIN_PASSWORD");
    expect(stagingCriticalFlowStep).toContain(
      "credentials-not-threaded: staging marketplace E2E missing required trust inputs",
    );
    expect(stagingCriticalFlowStep).toContain("CATALOG_ADMIN_E2E_EMAIL");
    expect(stagingCriticalFlowStep).toContain("CATALOG_ADMIN_E2E_PASSWORD");
    // Staging registration is invitation-only, so without a dedicated buyer or admin login each list signs in
    // as the platform admin (email and password as one pair) rather than skipping every signed-in case. Admin
    // tests that write shared records skip on deployed targets (skipDeployedAdminWrites), which makes that safe.
    expect(stagingCriticalFlowStep).toContain("vars.MARKETPLACE_E2E_EMAIL || secrets.PLATFORM_ADMIN_EMAIL || ''");
    expect(stagingCriticalFlowStep).toContain(
      "vars.MARKETPLACE_E2E_EMAIL && secrets.MARKETPLACE_E2E_PASSWORD || !vars.MARKETPLACE_E2E_EMAIL && secrets.PLATFORM_ADMIN_PASSWORD || ''",
    );
    expect(stagingCriticalFlowStep).toContain("vars.CATALOG_ADMIN_E2E_EMAIL || secrets.PLATFORM_ADMIN_EMAIL || ''");
    expect(stagingCriticalFlowStep).toContain(
      "vars.CATALOG_ADMIN_E2E_EMAIL && secrets.CATALOG_ADMIN_E2E_PASSWORD || !vars.CATALOG_ADMIN_E2E_EMAIL && secrets.PLATFORM_ADMIN_PASSWORD || ''",
    );
    expect(stagingCriticalFlowStep).not.toContain("secrets.CATALOG_ADMIN_E2E_PASSWORD || ''");
    const adminSpecs = readFileSync(
      new URL("../deployables/corten-pilot/e2e/admin/support/admin-e2e.ts", import.meta.url),
      "utf8",
    );
    expect(adminSpecs).toContain(
      'export const skipDeployedAdminWrites = process.env.PLAYWRIGHT_SKIP_WEB_SERVER === "true";',
    );
    expect(stagingCriticalFlowStep).toContain("AWS_ACCESS_KEY_ID");
    expect(stagingCriticalFlowStep).toContain("AWS_SECRET_ACCESS_KEY");

    // The deployed advisory run covers three hosts. /privacy is a Public
    // Presence route contributed to the public-web deployable only, so the
    // landing domain has to be resolved from the same exact-release Terraform
    // state and threaded as PUBLIC_WEB_URL; without it the public-web project
    // is absent and the coverage disappears silently.
    expect(stagingCriticalFlowStep).toContain('landing_domain="$(terraform output -raw landing_domain)"');
    expect(stagingCriticalFlowStep).toContain('PUBLIC_WEB_URL="https://${landing_domain}"');
    expect(stagingCriticalFlowStep).toContain('[ -z "$landing_domain" ]');
    expect(stagingCriticalFlowStep).toContain(
      "Required staging admin, marketplace, or landing domain was not present in Terraform outputs.",
    );
    expect(stagingCriticalFlowStep).toContain("--prepare-hosted-artifact --suite-batch=staging-advisory");
    expect(stagingCriticalFlowStep).toContain("RESPONSIVE_EVIDENCE_PRODUCER_REPORTS");
    expect(stagingCriticalFlowStep).toContain("export RESPONSIVE_EVIDENCE_JOB_INDEX=0");
    expect(stagingMoneySmokeStep).not.toContain("continue-on-error");
    expect(platformStagingAdvisoryEvidenceWorkflow).toContain("staging-advisory-evidence");
    expect(stagingBuyNowProbesStep).toContain("GUEST_BUY_NOW_PROBE_SEARCH_QUERY");
    expect(stagingBuyNowProbesStep).toContain("PLAYWRIGHT_BROWSERS_PATH: ${{ runner.temp }}/playwright-chromium");
    expect(stagingBuyNowProbesStep).toContain("vars.STAGING_GUEST_BUY_NOW_CANARY_SEARCH_QUERY");
    expect(stagingBuyNowProbesStep).toContain("'air balloon'");
    expect(stagingBuyNowProbesStep).not.toContain("vars.MARKETPLACE_E2E_SEARCH_QUERY");
    expect(stagingBuyNowProbesStep).toContain("--search-query");
    expect(stagingBuyNowProbesStep).toContain("GUEST_BUY_NOW_PROBE_ITEM_PATH");
    expect(stagingBuyNowProbesStep).toContain('common_args+=(--item-path "${GUEST_BUY_NOW_PROBE_ITEM_PATH}")');
    expect(stagingBuyNowProbesStep).toContain('admin_domain="$(terraform output -raw admin_domain)"');
    expect(stagingBuyNowProbesStep).toContain("--admin-base-url");
    expect(stagingBuyNowProbesStep).toContain("PLATFORM_ADMIN_EMAIL: ${{ secrets.PLATFORM_ADMIN_EMAIL }}");
    expect(stagingBuyNowProbesStep).toContain("PLATFORM_ADMIN_PASSWORD: ${{ secrets.PLATFORM_ADMIN_PASSWORD }}");
    expect(stagingBuyNowProbesStep).toContain("pnpm run guest-buy-now:freshness-probe");
    expect(stagingBuyNowProbesStep).toContain(
      "GUEST_BUY_NOW_PROBE_READY_SLO_MS: ${{ vars.STAGING_GUEST_BUY_NOW_CANARY_READY_SLO_MS || '10000' }}",
    );
    expect(stagingBuyNowProbesStep).toContain(
      "GUEST_BUY_NOW_PROBE_ATTEMPTS: ${{ vars.STAGING_GUEST_BUY_NOW_CANARY_ATTEMPTS || '3' }}",
    );
    expect(stagingBuyNowProbesStep).toContain(
      "GUEST_BUY_NOW_PROBE_WAKE_RUNTIME_READY_BUDGET_MS: ${{ vars.STAGING_GUEST_BUY_NOW_WAKE_RUNTIME_READY_BUDGET_MS || '120000' }}",
    );
    expect(stagingBuyNowProbesStep).toContain(
      "GUEST_BUY_NOW_PROBE_WAKE_RUNTIME_READY_POLL_INTERVAL_MS: ${{ vars.STAGING_GUEST_BUY_NOW_WAKE_RUNTIME_READY_POLL_INTERVAL_MS || '5000' }}",
    );
    expect(stagingBuyNowProbesStep).toContain("--ready-slo-ms");
    expect(stagingBuyNowProbesStep).toContain("--attempts");
    expect(stagingBuyNowProbesStep).toContain("--wake-runtime-ready-budget-ms");
    expect(stagingBuyNowProbesStep).toContain("--wake-runtime-ready-poll-interval-ms");
    expect(stagingBuyNowProbesStep).toContain("--flow guest");
    expect(stagingBuyNowProbesStep).toContain("--flow account");
    expect(stagingBuyNowProbesStep).toContain("artifacts/release-health/guest-buy-now-freshness-probe.json");
    expect(stagingBuyNowProbesStep).toContain("artifacts/release-health/account-buy-now-freshness-probe.json");
    expect(stagingBlockingProbeEvidenceStep).toContain("if: failure()");
    expect(stagingBlockingProbeEvidenceStep).toContain("name: staging-blocking-probe-playwright-artifacts");
    expect(stagingBlockingProbeEvidenceStep).toContain("artifacts/release-health/guest-buy-now-freshness-probe.json");
    expect(stagingBlockingProbeEvidenceStep).toContain("artifacts/release-health/account-buy-now-freshness-probe.json");
    expect(stagingBlockingProbeEvidenceStep).not.toContain("artifacts/playwright");
    expect(stagingBuyNowProbesStep).toContain("guest_failure_reason=");
    expect(stagingBuyNowProbesStep).toContain("account_failure_reason=");
    expect(stagingBuyNowProbesStep).toContain(
      'echo "| Flow | Final state | Promotion decision | Failure reason | Ready latency (ms) | Correlation id |"',
    );
    expect(stagingBuyNowProbesStep).not.toContain("MARKETPLACE_E2E_EMAIL");
    expect(stagingBuyNowProbesStep).not.toContain("MARKETPLACE_E2E_PASSWORD");
    expect(stagingBuyNowProbesStep).toContain("--flow account");
    expect(stagingBuyNowProbesStep).toContain("PLATFORM_ADMIN_EMAIL");
    expect(stagingBuyNowEvidenceStep).toContain(
      "if: always() && env.SHOULD_DEPLOY != 'false' && (steps.projection_convergence_gate.conclusion != 'skipped' || steps.buy_now_probes.conclusion != 'skipped')",
    );
    expect(stagingBuyNowEvidenceStep).toContain("staging-buy-now-freshness-probes");
    expect(stagingBuyNowEvidenceStep).toContain("artifacts/release-health/account-buy-now-freshness-probe.json");
    expect(platformProductionWorkflow).toContain("buy_now_probe_result: ${{ steps.buy_now_probes.outputs.result }}");
    expect(platformProductionWorkflow).toContain(
      "buy_now_probe_guest_failure_reason: ${{ steps.buy_now_probes.outputs.guest_failure_reason }}",
    );
    expect(platformProductionWorkflow).toContain(
      "buy_now_probe_account_failure_reason: ${{ steps.buy_now_probes.outputs.account_failure_reason }}",
    );
    expect(platformProductionWorkflow).toContain(
      "CANARY_RESULT: ${{ needs.deploy-staging.outputs.buy_now_probe_result || 'skipped' }}",
    );
    expect(platformProductionWorkflow).toContain(
      "CANARY_PROMOTION_DECISION: ${{ needs.deploy-staging.outputs.buy_now_probe_promotion_decision || 'skipped' }}",
    );

    // #2516: account-cart-post-write-consistency promoted to a required
    // migrated canary. It blocks staging promotion when a redacted
    // observation is configured (STAGING_ACCOUNT_CART_CANARY_OBSERVATION_JSON)
    // and the probe does not promote; otherwise it records an explicit
    // warning instead of a silent pass.
    expect(stagingAccountCartCanaryStep).toContain("id: account_cart_canary");
    expect(stagingAccountCartCanaryStep).toContain(
      "ACCOUNT_CART_CANARY_OBSERVATION_JSON: ${{ vars.STAGING_ACCOUNT_CART_CANARY_OBSERVATION_JSON || '' }}",
    );
    expect(stagingAccountCartCanaryStep).toContain("pnpm run ops account-cart:consistency-probe");
    expect(stagingAccountCartCanaryStep).toContain("--observation-file");
    expect(stagingAccountCartCanaryStep).toContain('echo "configured=false"');
    expect(stagingAccountCartCanaryStep).toContain('echo "configured=true"');
    expect(stagingAccountCartCanaryStep).toContain('echo "promotion_decision=not-configured"');
    expect(stagingAccountCartCanaryStep).toContain(
      "Staging account-cart freshness canary aborted promotion (exit ${probe_exit}).",
    );
    expect(stagingAccountCartCanaryEvidenceStep).toContain(
      "if: always() && env.SHOULD_DEPLOY != 'false' && steps.account_cart_canary.outputs.configured == 'true'",
    );
    expect(stagingAccountCartCanaryEvidenceStep).toContain("staging-account-cart-freshness-canary");
    expect(platformProductionWorkflow).toContain(
      "account_cart_canary_result: ${{ steps.account_cart_canary.outputs.result || 'skipped' }}",
    );
    expect(platformProductionWorkflow).toContain(
      "account_cart_canary_promotion_decision: ${{ steps.account_cart_canary.outputs.promotion_decision || 'skipped' }}",
    );
    expect(platformProductionWorkflow).toContain(
      "account_cart_canary_configured: ${{ steps.account_cart_canary.outputs.configured || 'false' }}",
    );
    expect(platformProductionWorkflow).toContain(
      "ACCOUNT_CART_CANARY_RESULT: ${{ needs.deploy-staging.outputs.account_cart_canary_result || 'skipped' }}",
    );
    expect(platformProductionWorkflow).toContain(
      "ACCOUNT_CART_CANARY_PROMOTION_DECISION: ${{ needs.deploy-staging.outputs.account_cart_canary_promotion_decision || 'skipped' }}",
    );
    expect(platformProductionWorkflow).toContain(
      "ACCOUNT_CART_CANARY_CONFIGURED: ${{ needs.deploy-staging.outputs.account_cart_canary_configured || 'false' }}",
    );

    expect(stagingMoneySmokeStep).toContain("AWS_ACCESS_KEY_ID");
    expect(stagingMoneySmokeStep).toContain("AWS_SECRET_ACCESS_KEY");
    expect(stagingMoneySmokeStep).toContain("SMOKE_REGISTER_SELLER");
    expect(stagingMoneySmokeStep).toContain(
      "SMOKE_SELLER_DISPLAY_NAME: Stripe Staging Smoke ${{ github.run_id }}-${{ github.run_attempt }}",
    );
    expect(stagingMoneySmokeStep).toContain(
      "SMOKE_INVITATION_PROJECTION_TIMEOUT_MS: ${{ vars.STAGING_STRIPE_MONEY_SMOKE_INVITATION_PROJECTION_TIMEOUT_MS || '300000' }}",
    );
    expect(stagingMoneySmokeStep).toContain(
      "PLATFORM_ADMIN_EMAIL: ${{ secrets.PLATFORM_ADMIN_EMAIL || env.TF_VAR_platform_admin_email || '' }}",
    );
    expect(stagingMoneySmokeStep).toContain(
      "PLATFORM_ADMIN_PASSWORD: ${{ secrets.PLATFORM_ADMIN_PASSWORD || env.TF_VAR_platform_admin_password || '' }}",
    );
    expect(stagingMoneySmokeStep).not.toContain("STRIPE_CONNECT_RETURN_URL");
    expect(stagingMoneySmokeStep).not.toContain("STRIPE_CONNECT_REFRESH_URL");
    expect(stagingMoneySmokeStep).toContain("STRIPE_MONEY_SMOKE_ENVIRONMENT: staging");
    expect(stagingMoneySmokeStep).toContain('STRIPE_MONEY_SMOKE_REQUIRE_DELIVERED_WEBHOOKS: "false"');
    expect(stagingMoneySmokeStep).not.toContain("STAGING_STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE");
    expect(stagingMoneySmokeStep).not.toContain("STAGING_STRIPE_PAYMENT_WEBHOOK_DELIVERY_EVENT_ID");
    expect(stagingMoneySmokeStep).not.toContain("STAGING_STRIPE_CONNECT_WEBHOOK_DELIVERY_EVENT_ID");
    expect(stagingMoneySmokeStep).toContain("STAGING_SMOKE_ORDER_IDS");
    expect(stagingMoneySmokeStep).toContain('PLATFORM_API_BASE_URL="https://${marketplace_domain}"');
    expect(stagingMoneySmokeStep).toContain("pnpm run stripe:money-smoke -- --edge-check --seller-flow");
    // Staging's marketplace host is served by the Corten marketplace, so its smoke loads the payout setup page.
    expect(stagingMoneySmokeStep).not.toContain("STRIPE_MONEY_SMOKE_MARKETPLACE_WEB");

    expect(platformProductionWorkflow).not.toContain("STAGING_STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE");
    expect(platformProductionWorkflow).not.toContain("STAGING_STRIPE_PAYMENT_WEBHOOK_DELIVERY_EVENT_ID");
    expect(platformProductionWorkflow).not.toContain("STAGING_STRIPE_CONNECT_WEBHOOK_DELIVERY_EVENT_ID");
    expect(previewMoneySmokeStep).toContain("SMOKE_REGISTER_SELLER");
    // The Kubernetes preview job no longer exports TF_VAR_platform_admin_* at
    // job scope, so the money smoke reads admin credentials straight from
    // repository secrets instead of falling back through Terraform variables.
    expect(previewMoneySmokeStep).toContain("PLATFORM_ADMIN_EMAIL: ${{ secrets.PLATFORM_ADMIN_EMAIL }}");
    expect(previewMoneySmokeStep).toContain("PLATFORM_ADMIN_PASSWORD: ${{ secrets.PLATFORM_ADMIN_PASSWORD }}");
    expect(previewMoneySmokeStep).toContain("STRIPE_MONEY_SMOKE_ENVIRONMENT: preview");
    expect(previewMoneySmokeStep).toContain(
      "SMOKE_INVITATION_PROJECTION_TIMEOUT_MS: ${{ vars.PREVIEW_STRIPE_MONEY_SMOKE_INVITATION_PROJECTION_TIMEOUT_MS || '300000' }}",
    );
    expect(previewMoneySmokeStep).toContain('STRIPE_MONEY_SMOKE_REQUIRE_DELIVERED_WEBHOOKS: "false"');
    expect(previewMoneySmokeStep).toContain("pnpm run stripe:money-smoke -- --edge-check --seller-flow");
    // A preview's marketplace host routes only the API, so the smoke skips the payout setup page.
    expect(previewMoneySmokeStep).toContain("STRIPE_MONEY_SMOKE_MARKETPLACE_WEB: absent");

    expect(platformProductionWorkflow).not.toContain("- name: Staging marketplace critical flows");
    expect(platformProductionWorkflow).not.toContain("- name: Seed staging Kubernetes scenario data");
    expect(platformStagingAdvisoryEvidenceWorkflow).toContain("- name: Staging marketplace critical flows");
    expect(platformStagingAdvisoryEvidenceWorkflow).toContain("- name: Seed staging Kubernetes scenario data");
    expect(platformProductionWorkflow.indexOf("- name: Staging Buy Now freshness probes")).toBeLessThan(
      markStagingDeployedIndex,
    );
    expect(platformProductionWorkflow.indexOf("- name: Staging Stripe money smoke")).toBeLessThan(
      markStagingDeployedIndex,
    );
  });

  it("executes real advisory admission, bounded wait and declared-token controls", async () => {
    const missingToken = await executeAdvisoryWait({ token: false });
    expect(missingToken.status, missingToken.stderr).not.toBe(0);
    expect(missingToken.evidence).toContain("freshness_status=unknown");
    expect(missingToken.evidence).toContain("admission_outcome=unknown");

    const admitted = await executeAdvisoryWait({ dispatcherDoneAfter: 3 });
    expect(admitted.status, admitted.stderr).toBe(0);
    expect(admitted.evidence).toContain("admission_outcome=admitted");
    expect(admitted.outputs.admission_outcome).toBe("admitted");
    expect(admitted.memberCensusPasses).toBe(2);
    expect(admitted.outputs.freshness_status).toBe("unknown");
    expect(admitted.evidence).toContain("freshness_status=unknown");
    expect(admitted.evidence).not.toContain("freshness_status=fresh");
    expect(admitted.evidence).toContain("freshness_reason=post-window advisory qualification is owned by Slice B");

    for (const options of [{ anchor: false }, { invalidAnchor: true }]) {
      const missingAnchor = await executeAdvisoryWait(options);
      expect(missingAnchor.status, missingAnchor.stderr).not.toBe(0);
      expect(missingAnchor.evidence).toContain("freshness_status=unknown");
      expect(missingAnchor.evidence).toContain("job-start anchor missing");
      expect(missingAnchor.jobReads).toBe(0);
    }

    const overlap = await executeAdvisoryWait({ memberActive: true });
    expect(overlap.status, overlap.stderr).not.toBe(0);
    expect(overlap.evidence).toContain("freshness_status=stale");
    expect(overlap.evidence).toContain("admission_outcome=refused");
    // M1 post-admission overlap refusal and M3 created-bound mutants must not admit.
    expect(overlap.evidence).toContain("staging member platform-preview-wildcard-tls.yml run 2001");

    const identity = await executeAdvisoryWait({ identityMismatch: true });
    expect(identity.status, identity.stderr).not.toBe(0);
    expect(identity.evidence).toContain("admission_outcome=refused");
    expect(identity.evidence).toContain("freshness_status=stale");
    expect(identity.evidence).toContain(`observed_release_commit=${"a".repeat(40)}`);
    expect(identity.evidence).toContain(`observed_platform_image_digest=sha256:${"b".repeat(64)}`);

    const hook = await executeAdvisoryWait({ helmHook: true });
    expect(hook.status, hook.stderr).not.toBe(0);
    expect(hook.evidence).toContain("admission_outcome=refused");
    expect(hook.evidence).toContain("freshness_status=stale");
    expect(hook.evidence).toContain("active Helm hook Job/hook");

    const oversized = await executeAdvisoryWait({ oversizedCensus: true });
    expect(oversized.status, oversized.stderr).not.toBe(0);
    expect(oversized.outputs.freshness_status).toBe("unknown");
    expect(oversized.outputs.admission_outcome).toBe("unknown");

    const incompleteJobs =
      "advisory preflight authority unknown: GitHub authority job census is incomplete for platform-production.yml run 1001";
    const reread = await executeAdvisoryWait({ shortJobReads: 3 });
    expect(reread.status, reread.stderr).toBe(0);
    expect(reread.outputs.admission_outcome).toBe("admitted");
    expect(reread.jobReads).toBe(4);

    const short = await executeAdvisoryWait({ shortJobReads: Number.POSITIVE_INFINITY });
    expect(short.status, short.stderr).not.toBe(0);
    expect(short.outputs.admission_outcome).toBe("unknown");
    expect(short.outputs.freshness_reason).toBe(incompleteJobs);
    expect(short.jobReads).toBe(4);

    const uncountable = await executeAdvisoryWait({ uncountableJobs: true });
    expect(uncountable.status, uncountable.stderr).not.toBe(0);
    expect(uncountable.outputs.freshness_reason).toBe(incompleteJobs);
    expect(uncountable.jobReads).toBe(1);

    const timeout = await executeAdvisoryWait({ dispatcherDoneAfter: Number.POSITIVE_INFINITY, anchorMinutesAgo: 46 });
    expect(timeout.status, timeout.stderr).not.toBe(0);
    expect(timeout.evidence).toContain("freshness_status=stale");
    expect(timeout.evidence).toContain("staging member wait timed out");
    // M7 wait-gate removal would admit instead of reaching this stale refusal.
  });

  it("executes real post-window mode and fails closed for token, overlap, supersession and census caps", async () => {
    const missingToken = await executeAdvisoryPostWindow({ token: false });
    expect(missingToken.status).not.toBe(0);
    expect(missingToken.outputs.freshness_status).toBe("unknown");

    const clean = await executeAdvisoryPostWindow();
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.outputs.freshness_status).toBe("fresh");
    expect(clean.outputs.observed_release_commit).toBe("a".repeat(40));
    expect(clean.outputs.window_census).toContain('"overlaps":[]');

    const overlap = await executeAdvisoryPostWindow({ overlap: true });
    expect(overlap.status).not.toBe(0);
    expect(overlap.outputs.freshness_status).toBe("stale");

    const superseded = await executeAdvisoryPostWindow({ superseded: true });
    expect(superseded.status).not.toBe(0);
    expect(superseded.outputs.freshness_status).toBe("stale");
    expect(superseded.outputs.observed_release_commit).toBe("c".repeat(40));
    expect(superseded.outputs.observed_superseding_identity).toBe("true");

    const capped = await executeAdvisoryPostWindow({ capped: true });
    expect(capped.status).not.toBe(0);
    expect(capped.outputs.freshness_status).toBe("unknown");
    expect(capped.outputs.freshness_reason).toBe(
      "advisory post-window authority unknown: GitHub authority census is incomplete for platform-preview-wildcard-tls.yml",
    );

    const paginated = await executeAdvisoryPostWindow({ paginated: true });
    expect(paginated.status).not.toBe(0);
    expect(paginated.outputs.freshness_status).toBe("stale");
    expect(paginated.outputs.freshness_reason).toContain("run 5200");

    const duplicateIds = await executeAdvisoryPostWindow({ duplicateIds: true });
    expect(duplicateIds.status).not.toBe(0);
    expect(duplicateIds.outputs.freshness_status).toBe("unknown");

    const shortNonfinalPage = await executeAdvisoryPostWindow({ shortNonfinalPage: true });
    expect(shortNonfinalPage.status).not.toBe(0);
    expect(shortNonfinalPage.outputs.freshness_status).toBe("unknown");
  });

  it.each([
    ["past GitHub's 1,000 served results", { deployRuns: 1_053 }],
    ["past GitHub's 2,500 total, which is only a lower bound", { deployRuns: 5_000 }],
  ])("reads every deploy run in the post-window census %s", async (_, options) => {
    const census = await executeAdvisoryPostWindow(options);
    expect(census.status).not.toBe(0);
    expect(census.outputs.freshness_status, census.stderr).toBe("stale");
    expect(census.outputs.freshness_reason).toContain("run 5200");
  });

  it.each([
    ["fewer runs than the whole window", { deployRuns: 1_053, wholeWindowTotal: 1_054 }],
    ["more runs than the whole window", { deployRuns: 1_053, wholeWindowTotal: 1_052 }],
    ["fewer runs than a total at GitHub's limit", { deployRuns: 1_053, wholeWindowTotal: 2_500 }],
  ])("refuses a post-window census whose halves hold %s", async (_, options) => {
    const census = await executeAdvisoryPostWindow(options);
    expect(census.status).not.toBe(0);
    expect(census.outputs.freshness_status).toBe("unknown");
    expect(census.outputs.freshness_reason).toBe(
      "advisory post-window authority unknown: GitHub authority census is incomplete for platform-production.yml",
    );
  });

  it("stops a consistent post-window census at its request budget", async () => {
    const census = await executeAdvisoryPostWindow({ deployRuns: 9_000 });
    expect(census.status).not.toBe(0);
    expect(census.outputs.freshness_status).toBe("unknown");
    expect(census.outputs.freshness_reason).toBe(
      "advisory post-window authority unknown: GitHub authority census is incomplete for platform-production.yml",
    );
    expect(census.deployCensusRequests).toBe(80);
  });

  it("reads a post-window job listing again when GitHub lists fewer jobs than it counts", async () => {
    const steady = await executeAdvisoryPostWindow({ caJob: caReconcileJob() });
    const reread = await executeAdvisoryPostWindow({ caJob: caReconcileJob(), shortJobReads: 3 });
    expect(reread.outputs.freshness_status, reread.stderr).toBe(steady.outputs.freshness_status);
    expect(reread.outputs.freshness_reason).toBe(steady.outputs.freshness_reason);
    expect(reread.jobReads).toBe(steady.jobReads + 3);

    const short = await executeAdvisoryPostWindow({ caJob: caReconcileJob(), shortJobReads: Number.POSITIVE_INFINITY });
    expect(short.status).not.toBe(0);
    expect(short.outputs.freshness_status).toBe("unknown");
    expect(short.outputs.freshness_reason).toContain("GitHub authority job census is incomplete");
  });

  it("executes each post-window guard against the declared YAML environment", async () => {
    const preempted = await executeAdvisoryPostWindow({ preempted: true });
    expect(preempted.status).not.toBe(0);
    expect(preempted.outputs.freshness_status).toBe("stale");
    expect(preempted.outputs.freshness_reason).toContain("preempted");

    const seedFailure = await executeAdvisoryPostWindow({ seedFailure: true });
    expect(seedFailure.status).not.toBe(0);
    expect(seedFailure.outputs.freshness_status).toBe("stale");
    expect(seedFailure.outputs.freshness_reason).toContain("not successful");

    const cancelled = await executeAdvisoryPostWindow({ cancelled: true });
    expect(cancelled.status).not.toBe(0);
    expect(cancelled.outputs.freshness_reason).toContain("cancelled");

    const mutator = await executeAdvisoryPostWindow({ mutator: true });
    expect(mutator.status).not.toBe(0);
    expect(mutator.outputs.freshness_reason).toContain("mutated staging");

    const driftOnly = await executeAdvisoryPostWindow({ driftOnly: true });
    expect(driftOnly.status).toBe(0);
    expect(driftOnly.outputs.freshness_status).toBe("fresh");

    const unreadable = await executeAdvisoryPostWindow({ unreadable: true });
    expect(unreadable.status).not.toBe(0);
    expect(unreadable.outputs.freshness_status).toBe("unknown");
    expect(unreadable.outputs.observed_release_commit).toBeUndefined();

    const unsafe = await executeAdvisoryPostWindow({ unsafeTimestamp: true });
    expect(unsafe.status).not.toBe(0);
    expect(unsafe.outputs.freshness_status).toBe("unknown");

    expect(skippedTimestampJobFixture).toMatchObject({
      name: "Reconcile Managed Postgres CA (staging)",
      status: "completed",
      conclusion: "skipped",
    });
    expect(Date.parse(skippedTimestampJobFixture.completed_at)).toBeLessThan(
      Date.parse(skippedTimestampJobFixture.started_at),
    );
    expect(skippedTimestampJobsFixture.total_count).toBe(16);
    expect(skippedTimestampJobsFixture.jobs).toHaveLength(16);
    expect(skippedTimestampRunFixture).toMatchObject({
      id: 40605810706,
      path: ".github/workflows/platform-production.yml",
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
      created_at: "2026-10-27T23:59:25Z",
      run_started_at: "2026-10-27T23:59:25Z",
      updated_at: "2026-10-28T00:20:06Z",
    });
    const admissionAt = "2026-10-28T00:12:27.415Z";
    const skippedTimestamp = await executeAdvisoryPostWindow({ skippedTimestampFixture: true, admissionAt });
    expect(skippedTimestamp.status, skippedTimestamp.stderr).toBe(0);
    expect(skippedTimestamp.outputs.freshness_status).toBe("fresh");
    expect(JSON.parse(skippedTimestamp.outputs.window_census)).toMatchObject({ admissionAt, overlaps: [] });

    // GitHub records a skipped job with a zero-length span at the instant its run reached it. Deploy Staging never
    // executed in deploy run 49050475652, yet that span sat inside advisory run 49051118603's evidence window.
    const skippedDeployStaging = skippedOverlapJobsFixture.jobs.find((job) => job.name === "Deploy Staging");
    expect(skippedDeployStaging).toMatchObject({ status: "completed", conclusion: "skipped", steps: [] });
    expect(skippedOverlapJobsFixture.total_count).toBe(17);
    expect(skippedOverlapJobsFixture.jobs).toHaveLength(17);
    expect(skippedOverlapRunFixture).toMatchObject({
      id: 49050475652,
      path: ".github/workflows/platform-production.yml",
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
    });
    const skippedOverlapAdmissionAt = "2026-12-13T01:30:55.726Z";
    expect(Date.parse(skippedDeployStaging.started_at)).toBeGreaterThan(Date.parse(skippedOverlapAdmissionAt));
    const skippedOverlap = await executeAdvisoryPostWindow({
      skippedOverlapFixture: true,
      admissionAt: skippedOverlapAdmissionAt,
    });
    expect(skippedOverlap.status, skippedOverlap.stderr).toBe(0);
    expect(skippedOverlap.outputs.freshness_status).toBe("fresh");
    expect(JSON.parse(skippedOverlap.outputs.window_census)).toMatchObject({
      admissionAt: skippedOverlapAdmissionAt,
      overlaps: [
        {
          workflow: "platform-production.yml",
          runId: 49050475652,
          job: "Reconcile Managed Postgres CA (staging)",
          conclusion: "success",
          status: "completed",
          unchanged: true,
        },
      ],
    });

    const executedReversedTimestamp = await executeAdvisoryPostWindow({ executedReversedTimestamp: true });
    expect(executedReversedTimestamp.status).not.toBe(0);
    expect(executedReversedTimestamp.outputs.freshness_status).toBe("unknown");

    const cancelledReversedTimestamp = await executeAdvisoryPostWindow({ cancelledReversedTimestamp: true });
    expect(cancelledReversedTimestamp.status).not.toBe(0);
    expect(cancelledReversedTimestamp.outputs.freshness_status).toBe("unknown");

    const skippedNoncompletedTimestamp = await executeAdvisoryPostWindow({ skippedNoncompletedTimestamp: true });
    expect(skippedNoncompletedTimestamp.status).not.toBe(0);
    expect(skippedNoncompletedTimestamp.outputs.freshness_status).toBe("unknown");

    const rerun = await executeAdvisoryPostWindow({ rerun: true });
    expect(rerun.status).not.toBe(0);
    expect(rerun.outputs.freshness_status).toBe("stale");

    const active = await executeAdvisoryPostWindow({ active: true });
    expect(active.status).not.toBe(0);
    expect(active.outputs.freshness_status).toBe("stale");
    expect(active.outputs.freshness_reason).toContain("platform-staging-reset.yml run 3001 remained active");

    const activeCompleted = await executeAdvisoryPostWindow({ activeCompleted: true });
    expect(activeCompleted.status, activeCompleted.stderr).toBe(0);
    expect(activeCompleted.outputs.freshness_status).toBe("fresh");

    const completedOverlap = await executeAdvisoryPostWindow({ completedOverlap: true });
    expect(completedOverlap.status).not.toBe(0);
    expect(completedOverlap.outputs.freshness_status).toBe("stale");
    expect(completedOverlap.outputs.freshness_reason).toContain("overlaps the evidence window");
  });

  it("treats only a day-after CA job that confirmed it changed nothing as no staging mutation", async () => {
    const caJobSteps = parse(platformProductionWorkflow).jobs["reconcile-managed-postgres-ca-staging"].steps.map(
      (step) => step.name,
    );
    for (const step of caReconcileJob().steps) expect(caJobSteps).toContain(step.name);

    const unchanged = await executeAdvisoryPostWindow({ caJob: caReconcileJob() });
    expect(unchanged.status, unchanged.stderr).toBe(0);
    expect(unchanged.outputs.freshness_status).toBe("fresh");
    expect(JSON.parse(unchanged.outputs.window_census).overlaps).toEqual([
      {
        workflow: "platform-production.yml",
        runId: 2001,
        job: "Reconcile Managed Postgres CA (staging)",
        conclusion: "success",
        status: "completed",
        unchanged: true,
      },
    ]);

    const duplicated = caReconcileJob();
    duplicated.steps.push(caReconcileStep("Confirm the staging CA reconciliation changed nothing"));
    const inProgressConfirmation = caReconcileJob();
    inProgressConfirmation.steps.at(-1).status = "in_progress";
    // The step record GitHub kept for run 49025424136, before the confirmation step existed.
    const recordedBeforeConfirmation = caReconcileJob();
    recordedBeforeConfirmation.steps = recordedBeforeConfirmation.steps.filter(
      (step) => !/state|Confirm/u.test(step.name),
    );
    for (const [label, caJob] of [
      ["staging state changed", caReconcileJob({ confirmed: "skipped" })],
      ["pod templates reconciled", caReconcileJob({ podTemplates: "success", confirmed: "skipped" })],
      ["pod templates reconciled despite a confirmation", caReconcileJob({ podTemplates: "success" })],
      ["recorded before the confirmation step existed", recordedBeforeConfirmation],
      ["failed", caReconcileJob({ conclusion: "failure" })],
      ["without a step record", { ...caReconcileJob(), steps: undefined }],
      ["with a duplicated confirmation", duplicated],
      ["with its confirmation still running", inProgressConfirmation],
    ]) {
      const result = await executeAdvisoryPostWindow({ caJob });
      expect(result.status, label).not.toBe(0);
      expect(result.outputs.freshness_status, label).toBe("stale");
      expect(result.outputs.freshness_reason, label).toContain("Reconcile Managed Postgres CA (staging)");
    }

    // Re-run all jobs: attempt 1 changed staging CA state, so attempt 2 finds nothing left to change and skips its deploy.
    const skippedDeploy = () => {
      const at = new Date(Date.now() - 30_000).toISOString();
      return {
        name: "Deploy Staging",
        status: "completed",
        conclusion: "skipped",
        started_at: at,
        completed_at: at,
        steps: [],
      };
    };
    const rerunOverMutation = await executeAdvisoryPostWindow({
      attemptJobs: [
        [caReconcileJob({ confirmed: "skipped" }), skippedDeploy()],
        [caReconcileJob(), skippedDeploy()],
      ],
    });
    expect(rerunOverMutation.status).not.toBe(0);
    expect(rerunOverMutation.outputs.freshness_status).toBe("stale");
    expect(rerunOverMutation.outputs.freshness_reason).toContain(
      "job Reconcile Managed Postgres CA (staging) mutated staging",
    );

    const rerunUnchanged = await executeAdvisoryPostWindow({
      attemptJobs: [
        [caReconcileJob(), skippedDeploy()],
        [caReconcileJob(), skippedDeploy()],
      ],
    });
    expect(rerunUnchanged.status, rerunUnchanged.stderr).toBe(0);
    expect(rerunUnchanged.outputs.freshness_status).toBe("fresh");
  });

  it("publishes a parseable v2 summary for every post-window outcome", () => {
    for (const freshness of ["fresh", "stale", "unknown"]) {
      const result = executeAdvisorySummary({ freshness, postWindow: freshness === "fresh" ? "success" : "failure" });
      expect(result.status, result.output).toBe(0);
      expect(result.artifact?.schemaVersion).toBe("staging-advisory-evidence/v2");
      expect(result.artifact?.freshness?.status).toBe(freshness);
      expect(result.artifact?.freshness?.windowCensus?.overlaps).toEqual([]);
      expect(result.artifact?.postWindow?.outcome).toBe(freshness === "fresh" ? "success" : "failure");
    }
    const absent = executeAdvisorySummary({ postWindow: "failure", freshness: "unknown", postWindowOutputs: {} });
    expect(absent.status, absent.output).toBe(0);
    expect(absent.artifact?.freshness?.observed).toEqual({
      releaseCommit: "",
      platformImage: "",
      platformImageDigest: "",
      supersedingIdentity: null,
    });
  });

  it("signals absent and cancelled post-window steps and keeps incident error input", () => {
    const job = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"];
    const signal = job.steps.find((step) => step.name === "Fail post-window advisory freshness signal");
    for (const outcome of ["skipped", "cancelled", "failure"]) {
      expect(advisoryCondition(signal.if, { post_window: { outcome } })).toBe(true);
    }
    const outputExpression = job.outputs.freshness_status;
    const evaluateOutput = (expression, steps) => {
      const match = String(expression).match(/steps\.post_window\.outputs\.freshness_status \|\| '([^']+)'/u);
      if (!match) throw new Error("Unexpected freshness output contract");
      return steps.post_window?.outputs?.freshness_status || match[1];
    };
    expect(evaluateOutput(outputExpression, { post_window: { outputs: {} } })).toBe("unknown");
    expect(evaluateOutput(outputExpression, { post_window: { outputs: { freshness_status: "fresh" } } })).toBe("fresh");
    const success = executeAdvisoryNotify({ result: "success" });
    expect(success.status, success.output).toBe(0);
    expect(success.trace).toContain("issue close");
    const absent = executeAdvisoryNotify({
      result: "failure",
      postWindowOutputs: {},
      advisoryPreflightOutputs: {
        error: "synthetic advisory preflight error",
        observed_release_commit: "c".repeat(40),
        observed_platform_image: "admission-image",
        observed_platform_image_digest: `sha256:${"d".repeat(64)}`,
      },
    });
    expect(absent.status, absent.output).toBe(0);
    expect(absent.jobOutputs.observed_release_commit).toBe("");
    expect(absent.jobOutputs.observed_platform_image).toBe("");
    expect(absent.jobOutputs.observed_platform_image_digest).toBe("");
    expect(absent.trace).toContain("Observed identity: unknown / unknown@unknown");

    const postWindowError = executeAdvisoryNotify({
      result: "failure",
      postWindowError: "synthetic post-window error",
      advisoryPreflightOutputs: { error: "different preflight error" },
    });
    expect(postWindowError.status, postWindowError.output).toBe(0);
    expect(postWindowError.jobOutputs.post_window_error).toBe("synthetic post-window error");
    expect(postWindowError.trace).toContain("Post-window evaluator: synthetic post-window error");
    expect(postWindowError.trace).not.toContain("Post-window evaluator: different preflight error");
  });

  it("refuses advisory legacy or unavailable markers before seed admission", () => {
    const job = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"];
    const seed = job.steps.find((step) => step.id === "scenario_seed");
    for (const [protocol, exit] of [
      ["legacy", 0],
      ["", 1],
    ]) {
      const result = executeAdvisoryMarker(protocol, exit);
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.evidence).toContain("freshness_status=stale");
      expect(result.evidence).toContain("admission_outcome=refused");
      expect(advisoryCondition(seed.if, { advisory_preflight: { outcome: "failure" } })).toBe(false);
    }
    expect(executeAdvisoryMarker("owner-fenced-seed-yield/v1").status).toBe(0);
  });

  it("keeps every advisory deadline inside the complete 106-minute job budget", () => {
    const job = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"];
    const preflightIndex = job.steps.findIndex((step) => step.id === "advisory_preflight");
    const preflight = job.steps[preflightIndex];
    const cap = Number(
      extractAdvisoryEvaluator().match(
        /const deadline = (?:startedAt|\(startedAt \?\? Date.now\(\)\)) \+ (\d+) \* 60 \* 1000/u,
      )?.[1],
    );
    const postWaitReadMinutes = 4;
    const cleanupBoundSeconds = 45;
    expect(cap).toBeLessThanOrEqual(45);
    expect(cap).toBeGreaterThan(0);
    expect(preflight["timeout-minutes"]).toBeGreaterThan(cap + postWaitReadMinutes);
    const later = job.steps.slice(preflightIndex + 1);
    for (const step of later) expect(step["timeout-minutes"], step.name).toBeGreaterThan(0);
    const install = later.find((step) => step.name === "Install Playwright Chromium for staging critical flows");
    const consumer = later.find((step) => step.id === "marketplace_e2e");
    expect(later.find((step) => step.id === "staging-playwright-chromium")["timeout-minutes"]).toBe(2);
    expect(install["timeout-minutes"]).toBe(11);
    expect(consumer["timeout-minutes"]).toBe(16);
    expect(605 + consumer["timeout-minutes"] * 60 + 55).toBeLessThanOrEqual(job["timeout-minutes"] * 60);
    const laterTimeoutTotal = later.reduce((sum, step) => sum + step["timeout-minutes"], 0);
    expect(cap + laterTimeoutTotal).toBeLessThanOrEqual(job["timeout-minutes"]);
    expect(job["timeout-minutes"]).toBe(106);
    const awaitStep = later.find((step) => step.id === "await_scenario_seed");
    const deadline = Number(awaitStep.run.match(/deadline=\$\(\( \$\(date \+%s\) \+ (\d+) \)\)/u)?.[1]);
    expect(deadline).toBeLessThan(60 * awaitStep["timeout-minutes"] - cleanupBoundSeconds);
    const seed = later.find((step) => step.id === "scenario_seed");
    const seedMinutes = Number(seed.run.match(/--timeout (\d+)m/u)?.[1]);
    expect(seedMinutes).toBeLessThan(seed["timeout-minutes"]);
    expect(seedMinutes * 60 - 60 + cleanupBoundSeconds).toBeLessThan(deadline);
    expect(Number(preflight.run.match(/export ADVISORY_WAIT_POLL_MS=(\d+)/u)?.[1])).toBe(30_000);
  });

  it("evaluates advisory Playwright gates and the final non-fresh signal", () => {
    const job = parse(platformStagingAdvisoryEvidenceWorkflow).jobs["staging-advisory-evidence"];
    const gates = job.steps.filter((step) =>
      [
        "Resolve Playwright Chromium version",
        "Cache Playwright Chromium for staging critical flows",
        "Install Playwright Chromium for staging critical flows",
        "Staging marketplace critical flows",
      ].includes(step.name),
    );
    expect(gates).toHaveLength(4);
    for (const [preflight, seed, cleanup, expected] of [
      ["failure", "skipped", "skipped", false],
      ["success", "failure", "success", false],
      ["success", "success", "failure", false],
      ["success", "success", "success", true],
    ]) {
      const steps = {
        advisory_preflight: { outcome: preflight },
        scenario_seed: { outcome: seed },
        await_scenario_seed: { outcome: cleanup },
      };
      for (const gate of gates) expect(advisoryCondition(gate.if, steps), gate.name).toBe(expected);
    }
    const signal = job.steps.find((step) => step.name === "Fail post-window advisory freshness signal");
    for (const [status, expected] of [
      ["unknown", true],
      ["stale", true],
      ["fresh", false],
    ]) {
      const steps = {
        advisory_preflight: { outcome: "success" },
        post_window: { outcome: status === "fresh" ? "success" : "failure", outputs: { freshness_status: status } },
        scenario_seed: { outcome: "success" },
        marketplace_e2e: { outcome: "success" },
      };
      expect(advisoryCondition(signal.if, steps)).toBe(expected);
    }
  });

  it("executes Await cleanup modes and preserves cancellation, owner and deleted-job refusals", () => {
    const noOwner = executeAdvisoryAwait();
    expect(noOwner.status, noOwner.stderr).toBe(0);
    expect(noOwner.trace).toContain("delete rolebinding,role,serviceaccount");
    expect(noOwner.trace).not.toContain("node ");

    const owned = executeAdvisoryAwait({ mode: "owned" });
    expect(owned.status, owned.stderr).toBe(0);
    expect(owned.trace).toContain("node ./scripts/platform-kubernetes-deployment.mjs scenario-seed-release");
    expect(owned.trace).toContain("delete rolebinding,role,serviceaccount");

    const hookOwner = executeAdvisoryAwait({ mode: "helm-hook" });
    expect(hookOwner.status, hookOwner.stderr).toBe(0);
    expect(hookOwner.trace).not.toContain("node ");
    expect(hookOwner.trace).toContain("delete rolebinding,role,serviceaccount");

    const deleted = executeAdvisoryAwait({ mode: "deleted" });
    expect(deleted.status).not.toBe(0);
    expect(`${deleted.stdout}${deleted.stderr}`).toContain("scenario-seed Job was deleted");
    expect(deleted.trace).toContain("delete rolebinding,role,serviceaccount");
    expect(deleted.evidence).toContain("stale_consumed=true");

    for (const options of [{ mode: "owned-deleted" }, { mode: "owned", releaseExit: 1 }]) {
      const result = executeAdvisoryAwait(options);
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("::error::");
      expect(result.evidence).toContain("stale_consumed=true");
      expect(result.trace).toContain("scenario-seed-release");
      expect(result.trace).toContain("--reclaim true");
      expect(result.trace).toContain("delete rolebinding,role,serviceaccount");
    }

    const cancelled = executeAdvisoryAwait({ cancelled: true });
    expect(cancelled.status, cancelled.stderr).toBe(0);
    expect(cancelled.trace).toContain("delete job");
    // M5 cancelled-check removal would omit the guaranteed deletion.
    expect(cancelled.trace).toContain("--cascade=foreground");
    expect(owned.trace).toContain("scenario-seed-release");
  });

  it("executes Await cleanup after deleting a still-active advisory seed Job", () => {
    const result = executeAdvisoryAwait({ mode: "active", deadlineSeconds: 0 });
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("::error::scenario-seed Job still active");
    expect(result.evidence).toContain("stale_consumed=true");
    expect(result.trace).toContain("delete job");
    expect(result.trace).toContain("--cascade=foreground --wait=true");
    expect(result.trace).toContain("scenario-seed-release");
    expect(result.trace).toContain("delete rolebinding,role,serviceaccount");
    expect(result.trace.indexOf("delete job")).toBeLessThan(result.trace.indexOf("get scaledobject"));
    expect(result.trace.indexOf("scenario-seed-release")).toBeLessThan(
      result.trace.indexOf("delete rolebinding,role,serviceaccount"),
    );
  });

  it("carries the scenario seed bootstrap error into the advisory step summary and incident comment", () => {
    const advisoryEvidenceJob = workflowJob(platformStagingAdvisoryEvidenceWorkflow, "staging-advisory-evidence");
    const summarizeStep = workflowStep(platformStagingAdvisoryEvidenceWorkflow, "Summarize staging advisory evidence");
    const notifyStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Create, update, or resolve advisory evidence incident",
    );

    // The seed step is continue-on-error, so the pod's bootstrap error only reaches a human if the
    // summarize step lifts it out of the failure record and the notify step repeats it on the incident.
    expect(summarizeStep).toContain("id: summarize");
    expect(summarizeStep).toContain(
      "scenario_seed_error=\"$(jq -r '.bootstrapError // empty' artifacts/staging-advisory-evidence/scenario-seed.json)\"",
    );
    expect(summarizeStep).toContain('echo "scenario_seed_error<<SCENARIO_SEED_ERROR_EOF"');
    expect(summarizeStep).toContain('} >> "$GITHUB_OUTPUT"');
    expect(summarizeStep).toContain('echo "Scenario seed bootstrap error: ${scenario_seed_error:-none captured}"');
    expect(summarizeStep.indexOf('echo "Scenario seed bootstrap error')).toBeLessThan(
      summarizeStep.indexOf('} >> "$GITHUB_STEP_SUMMARY"'),
    );
    expect(advisoryEvidenceJob).toContain("scenario_seed_error: ${{ steps.summarize.outputs.scenario_seed_error }}");
    expect(notifyStep).toContain(
      "SCENARIO_SEED_ERROR: ${{ needs.staging-advisory-evidence.outputs.scenario_seed_error }}",
    );
    expect(notifyStep).toContain("- Scenario seed bootstrap error: ${SCENARIO_SEED_ERROR:-none captured}");

    // The uploaded evidence record keeps its v2 shape; the bootstrap error travels as a job output only.
    expect(summarizeStep).toContain('schemaVersion:"staging-advisory-evidence/v2"');
    expect(summarizeStep).not.toContain("bootstrapError:");
  });

  it("binds each deployed Playwright project to its own host and never crosses deployables", () => {
    // Each project's testMatch is anchored to the e2e trees of the deployables
    // that serve its host, and each baseURL comes from that host's own URL input. The failure
    // this pins is a spec answered by a host that does not serve its route: the
    // deployed run then asserts against another deployable's not-found shell.
    expect(playwrightConfig).toContain('name: "marketplace-chromium"');
    expect(playwrightConfig).toContain('testMatch: "deployables/corten-pilot/e2e/*.spec.ts"');
    expect(playwrightConfig).toContain("baseURL: marketplaceBaseUrl");
    expect(playwrightConfig).toContain('name: "admin-web-chromium"');
    expect(playwrightConfig).toContain('testMatch: "deployables/corten-pilot/e2e/admin/**/*.spec.ts"');
    expect(playwrightConfig).toContain("baseURL: adminWebBaseUrl");
    expect(playwrightConfig).toContain('name: "public-web-chromium"');
    expect(playwrightConfig).toContain('testMatch: "deployables/corten-pilot/e2e/public/**/*.spec.ts"');
    expect(playwrightConfig).toContain("baseURL: publicWebBaseUrl");
    expect(playwrightConfig).toContain(
      "const publicWebBaseUrl = process.env.PUBLIC_WEB_URL ?? sandbox.urls.publicWeb;",
    );
    expect(playwrightConfig).toContain(
      "const includePublicWebProject =\n  browserE2eSystemTarget === browserE2eCortenPublicTarget || Boolean(process.env.PUBLIC_WEB_URL);",
    );

    // Negative control: no project may widen its testMatch across deployables,
    // which is how the public-web privacy spec previously answered on the
    // marketplace host.
    const projectTestMatches = [...playwrightConfig.matchAll(/testMatch: (\[[^\]]+\]|"[^"]+")/g)].map(([, pattern]) =>
      JSON.parse(pattern),
    );
    expect(projectTestMatches).toEqual([
      "deployables/corten-pilot/e2e/*.spec.ts",
      "deployables/corten-pilot/e2e/admin/**/*.spec.ts",
      "deployables/corten-pilot/e2e/public/**/*.spec.ts",
    ]);
    expect(playwrightConfig).not.toContain("deployables/*/e2e");
    expect(playwrightConfig).not.toContain("deployables/**/e2e");

    // The deployed advisory lane is the only caller that names all three hosts.
    const stagingCriticalFlowStep = workflowStep(
      platformStagingAdvisoryEvidenceWorkflow,
      "Staging marketplace critical flows",
    );
    expect(stagingCriticalFlowStep).toContain(
      'export ADMIN_WEB_URL="https://${admin_domain}" MARKETPLACE_WEB_URL="https://${marketplace_domain}" PUBLIC_WEB_URL="https://${landing_domain}"',
    );
  });

  it("runs each staging host's exact kept Corten spec list under its Corten gate's system flag", () => {
    const stagingRun = keptSpecsStepRun();
    const expected = keptSpecGateInvocations();
    expect(expected.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    const result = executeKeptSpecsStep(stagingRun);
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("SYNTHETIC_MARKER");
    expect(result.calls).toEqual(expected);
    // The evidence check reads exactly the directories the three lists wrote.
    expect([...result.output.matchAll(/^--artifact-root=(\S+)$/gmu)].map(([, root]) => root)).toEqual(
      expected.map((call) => call.find((arg) => arg.startsWith("--output=")).slice("--output=".length)),
    );
    expect(stagingRun).not.toContain("test:e2e:deployed");

    // Each mutation must change the invocations the stubbed step actually makes.
    const firstAdminSpec = "deployables/corten-pilot/e2e/admin/access-account-badges.spec.ts";
    const lastAdminSpec = "deployables/corten-pilot/e2e/admin/support-requests.spec.ts";
    const mutations = {
      "appended spec": stagingRun.replace(
        lastAdminSpec + "\n",
        lastAdminSpec + " \\\n  deployables/admin-web/e2e/ink-foil-visual-identity.evidence.spec.ts\n",
      ),
      "dropped spec": stagingRun.replace("  deployables/corten-pilot/e2e/admin/growth-promo-bar.spec.ts \\\n", ""),
      "missing continuation": stagingRun.replace(firstAdminSpec + " \\\n", firstAdminSpec + "\n"),
      "extra project": stagingRun.replace(
        '--project="$project" \\\n',
        '--project="$project" --project=admin-web-tablet \\\n',
      ),
      "shared output directory": stagingRun.replace("test-results/${system}", "test-results"),
      "dropped progress reporter": stagingRun.replace(
        "--reporter=json,./scripts/lib/playwright-progress-reporter.ts",
        "--reporter=json",
      ),
      "wrong system flag": stagingRun.replace("run_kept_specs corten-public ", "run_kept_specs corten-marketplace "),
      "wrong project": stagingRun.replace(
        "run_kept_specs corten-admin admin-web-chromium",
        "run_kept_specs corten-admin admin-web-tablet",
      ),
      "duplicated list": stagingRun.replace(
        "run_kept_specs corten-public public-web-chromium",
        "run_kept_specs corten-public public-web-chromium deployables/corten-pilot/e2e/public/privacy-policy.spec.ts\nrun_kept_specs corten-public public-web-chromium",
      ),
    };
    for (const [label, mutated] of Object.entries(mutations)) {
      expect(mutated, label).not.toBe(stagingRun);
      expect(executeKeptSpecsStep(mutated).calls, label).not.toEqual(expected);
    }
  }, 90_000);

  it("reports a failed staging list by test and location without printing page text or error bodies", () => {
    const marker = "key_SYNTHETIC_REVIEW_NOT_A_CREDENTIAL";
    const result = executeKeptSpecsStep(keptSpecsStepRun(), {
      modes: { "corten-admin": "fail" },
      marker,
    });
    expect(result.status).toBe(1);
    expect(result.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    // The stub prints the marker on both Playwright streams in every list, as its console reporter would.
    expect(result.output).not.toContain(marker);
    expect(result.output).toContain("corten-admin: 0 passed, 1 failed, 0 flaky, 0 skipped in 4s");
    expect(result.output).toContain(
      "failed deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:20 [admin-web-chromium] API keys > shows a created key once 0: failed after 3 attempt(s); assertion at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
    );
    expect(result.output).toContain("  run error: other at location withheld");
    expect(result.output.match(/::error::Staging kept browser specs failed: corten-admin\n/g)).toHaveLength(1);
  });

  it("prints fixed error categories and withholds error text and untrusted locations", () => {
    const marker = "SYNTHETIC_TOKEN_NOT_A_KEY";
    const result = executeKeptSpecsStep(keptSpecsStepRun(), { modes: { "corten-admin": "probes" }, marker });
    expect(result.status).toBe(1);
    expect(result.output).not.toContain(marker);
    const failed = result.output.split("\n").filter((line) => line.startsWith("  failed "));
    expect(failed.map((line) => line.slice(line.indexOf("; ") + 2))).toEqual([
      "network-error at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
      "action-timeout at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
      "assertion at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
      "other at location withheld",
    ]);
  });

  it("prints a fixed line for a truncated report and keeps running the remaining lists", () => {
    const marker = "SYNTHETIC_TOKEN_NOT_A_KEY";
    const result = executeKeptSpecsStep(keptSpecsStepRun(), { modes: { "corten-admin": "truncated" }, marker });
    expect(result.status).toBe(1);
    expect(result.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(result.output).not.toContain(marker);
    expect(result.output).toContain("corten-admin: the Playwright report was unreadable; details withheld.");
    expect(result.output).toContain("corten-public: 1 passed, 0 failed, 0 flaky, 0 skipped in 4s");
    expect(result.output.match(/::error::Staging kept browser specs failed: corten-admin\n/g)).toHaveLength(1);
  });
  it("stops a hung list at its own budget and still runs the lists after it in theirs", () => {
    const run = keptSpecsStepRun().replace("[corten-admin]=420", "[corten-admin]=2");
    expect(run).not.toBe(keptSpecsStepRun());
    const result = executeKeptSpecsStep(run, { modes: { "corten-admin": "hang" } });
    expect(result.status).toBe(1);
    expect(result.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(result.output).toContain("corten-admin: no Playwright report");
    expect(result.output).toContain("  before it ended: 4 finished (2 passed, 2 not passed, 0 skipped)");
    expect(result.output).toContain(
      "  unfinished deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:50: attempt 1 was running",
    );
    expect(result.output).not.toContain("a1-");
    expect(result.output).toContain(
      "  not passed deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:30: timedOut after 3 attempt(s), 90s",
    );
    expect(result.output).toContain(
      "  not passed deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:40: failed after 1 attempt(s), 1s",
    );
    expect(result.output).toContain(
      "  unfinished deployables/corten-pilot/e2e/admin/access-sessions.spec.ts:12: attempt 1 was running",
    );
    expect(result.output).not.toContain("API keys");
    expect(result.output).not.toContain("Sessions >");
    expect(result.output).not.toContain("SYNTHETIC_MARKER");
    expect(result.output).toContain("corten-public: 1 passed, 0 failed, 0 flaky, 0 skipped in 4s");
    expect(result.output).not.toContain("did not start");
    expect(result.output.match(/::error::Staging kept browser specs failed: corten-admin\n/g)).toHaveLength(1);
  }, 90_000);

  it("keeps running the remaining staging lists when a list ends before writing its report", () => {
    const early = executeKeptSpecsStep(keptSpecsStepRun(), { modes: { "corten-marketplace": "early" } });
    expect(early.status).toBe(1);
    expect(early.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(early.output).toContain("corten-marketplace: no Playwright report");
    expect(early.output).not.toContain("SYNTHETIC_MARKER");
    expect(early.output.match(/::error::Staging kept browser specs failed: corten-marketplace\n/g)).toHaveLength(1);

    // A failed list's report and results stay with it; a later list that ends early reports only itself.
    const stale = executeKeptSpecsStep(keptSpecsStepRun(), {
      modes: { "corten-marketplace": "fail", "corten-admin": "early" },
      marker: "SYNTHETIC_PAGE_TEXT",
    });
    expect(stale.status).toBe(1);
    expect(stale.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(stale.output).toContain("corten-admin: no Playwright report");
    expect(stale.output.match(/  failed /g)).toHaveLength(1);
    expect(stale.output).not.toContain("SYNTHETIC_PAGE_TEXT");
    expect(
      stale.output.match(/::error::Staging kept browser specs failed: corten-marketplace corten-admin\n/g),
    ).toHaveLength(1);
  });

  it("scopes every staging Buy Now convergence gate to checkout.session-projection and publishes its evidence", () => {
    const deployGateStep = workflowStep(platformProductionWorkflow, "Await staging projection convergence");
    const routeMatrixGateStep = workflowStep(
      platformStagingRouteMatrixEvidenceWorkflow,
      "Await staging projection convergence",
    );
    const evidenceUploadStep = workflowStep(platformProductionWorkflow, "Upload staging Buy Now probe evidence");
    const scopedDefault =
      "PROJECTION_CONVERGENCE_PROJECTION_NAMES: ${{ vars.STAGING_PROJECTION_CONVERGENCE_PROJECTION_NAMES || 'checkout.session-projection' }}";

    expect(deployGateStep).toContain(scopedDefault);
    expect(routeMatrixGateStep).toContain(scopedDefault);
    expect(deployGateStep).toContain('--convergence-projection-names "${PROJECTION_CONVERGENCE_PROJECTION_NAMES}"');
    expect(routeMatrixGateStep).toContain(
      '--convergence-projection-names "${PROJECTION_CONVERGENCE_PROJECTION_NAMES}"',
    );
    const truthfulConvergenceSummary =
      'if .gate.converged == null then "unknown" else (.gate.converged | tostring) end';
    expect(deployGateStep).toContain(truthfulConvergenceSummary);
    expect(routeMatrixGateStep).toContain(truthfulConvergenceSummary);
    expect(deployGateStep).not.toContain('.gate.converged // "unknown"');
    expect(routeMatrixGateStep).not.toContain('.gate.converged // "unknown"');
    expect(deployGateStep).not.toContain(
      "PROJECTION_CONVERGENCE_PROJECTION_NAMES: ${{ vars.STAGING_PROJECTION_CONVERGENCE_PROJECTION_NAMES || 'all' }}",
    );
    expect(routeMatrixGateStep).not.toContain(
      "PROJECTION_CONVERGENCE_PROJECTION_NAMES: ${{ vars.STAGING_PROJECTION_CONVERGENCE_PROJECTION_NAMES || 'all' }}",
    );
    expect(evidenceUploadStep).toContain("artifacts/release-health/staging-projection-convergence-gate.json");
    expect(platformProductionWorkflow.indexOf("- name: Await staging projection convergence")).toBeLessThan(
      platformProductionWorkflow.indexOf("- name: Staging Buy Now freshness probes"),
    );
  });
});

describe("Release qualification evidence root (issue #5836)", () => {
  const rootDir = "infrastructure/digitalocean/release-qualification";
  const rqMain = readFileSync(resolve(`${rootDir}/main.tf`), "utf8");
  const rqVersions = readFileSync(resolve(`${rootDir}/versions.tf`), "utf8");
  const rqVariables = readFileSync(resolve(`${rootDir}/variables.tf`), "utf8");
  const rqOutputs = readFileSync(resolve(`${rootDir}/outputs.tf`), "utf8");
  const rqBackendExample = readFileSync(resolve(`${rootDir}/backend.hcl.example`), "utf8");
  const rqReadme = readFileSync(resolve(`${rootDir}/README.md`), "utf8");
  const rqAllTf = [rqMain, rqVersions, rqVariables, rqOutputs].join("\n");

  it("creates only the dedicated private evidence Space and nothing else (cost wager)", () => {
    const resources = rqAllTf.match(/^resource "/gm) ?? [];
    expect(resources).toHaveLength(1);
    expect(rqMain).toContain('resource "digitalocean_spaces_bucket" "release_qualification"');
    expect(rqVariables).toContain('default = "chase-sets-release-qualification"');
    expect(rqMain).toContain('acl    = "private"');
    expect(rqAllTf).not.toMatch(/digitalocean_spaces_bucket_object|digitalocean_cdn|digitalocean_project/);
  });

  it("requires versioning, destroy protection, and the 400-day evidence-retention lifecycle", () => {
    expect(rqMain).toMatch(/versioning\s*{\s*enabled = true\s*}/);
    expect(rqMain).toContain("force_destroy = false");
    expect(rqMain).toMatch(/lifecycle\s*{\s*prevent_destroy = true\s*}/);

    const expirationDays = [...rqMain.matchAll(/^\s+days = (\d+)$/gm)].map((match) => Number(match[1]));
    expect(expirationDays).toHaveLength(2);
    for (const days of expirationDays) {
      expect(days).toBeGreaterThanOrEqual(400);
    }
    expect(rqMain).toContain("noncurrent_version_expiration");
  });

  it("uses the shared remote-state backend at a DEDICATED key, never the state-bootstrap pattern", () => {
    expect(rqVersions).toContain('backend "s3" {}');
    expect(rqBackendExample).toContain('key                         = "release-qualification/shared.tfstate"');
    expect(rqBackendExample).toContain('bucket                      = "chase-sets-terraform-state"');

    // The intentionally local-state bootstrap root stays evidence-only: it
    // must not grow a second bucket or any release-qualification wiring.
    expect(stateBootstrapMain).not.toContain("release");
    expect((stateBootstrapMain.match(/^resource "/gm) ?? []).length).toBe(1);
  });

  it("documents the runtime/terraform credential split and the record contract ownership", () => {
    expect(rqVariables).toMatch(/RELEASE_EVIDENCE_SPACES_\*/);
    expect(rqReadme).toContain("RELEASE_EVIDENCE_SPACES_ACCESS_ID");
    expect(rqReadme).toContain("RELEASE_EVIDENCE_SPACES_SECRET_KEY");
    expect(rqReadme).toContain("merge-gate");
    expect(rqReadme).toContain("production");
    expect(rqReadme).toContain("scripts/release-qualification-record.mjs");
    expect(rqReadme).toContain("docs/runbooks/release-qualification-evidence.md");
  });

  it("keeps qualification records out of the Terraform-state bucket at runtime", () => {
    // Records live in the dedicated Space; only this root's *state* uses the
    // shared state bucket. The record CLI must default to the dedicated Space.
    const recordScript = readFileSync(resolve("scripts/release-qualification-record.mjs"), "utf8");
    expect(recordScript).toContain('RELEASE_QUALIFICATION_EVIDENCE_BUCKET = "chase-sets-release-qualification"');
    expect(recordScript).not.toContain('"chase-sets-terraform-state"');
  });
});

describe("Seed Pack storage root (issue #5874)", () => {
  const rootDir = "infrastructure/digitalocean/seed-packs";
  const seedMain = readFileSync(resolve(`${rootDir}/main.tf`), "utf8");
  const seedVersions = readFileSync(resolve(`${rootDir}/versions.tf`), "utf8");
  const seedVariables = readFileSync(resolve(`${rootDir}/variables.tf`), "utf8");
  const seedOutputs = readFileSync(resolve(`${rootDir}/outputs.tf`), "utf8");
  const seedBackendExample = readFileSync(resolve(`${rootDir}/backend.hcl.example`), "utf8");
  const seedReadme = readFileSync(resolve(`${rootDir}/README.md`), "utf8");
  const seedRunbook = readFileSync(resolve("docs/runbooks/seed-pack-storage.md"), "utf8");
  const seedWorkflow = readFileSync(resolve(".github/workflows/platform-seed-packs-apply.yml"), "utf8");
  const stateSnapshotScript = readFileSync(resolve("scripts/digitalocean-terraform-state-snapshot.mjs"), "utf8");
  const seedAllTf = [seedMain, seedVersions, seedVariables, seedOutputs].join("\n");

  it("owns exactly the approved private versioned Space and two bucket-scoped keys", () => {
    expect(seedAllTf.match(/^resource "/gm) ?? []).toHaveLength(3);
    expect(seedVariables).toContain('default = "cs-dev-seed-packs"');
    expect(seedMain).toMatch(/resource "digitalocean_spaces_bucket" "seed_packs"/);
    expect(seedMain).toContain('acl    = "private"');
    expect(seedMain).toMatch(/versioning\s*{\s*enabled = true\s*}/);
    expect(seedMain).toContain("force_destroy = false");
    expect(seedMain).toMatch(/lifecycle\s*{\s*prevent_destroy = true\s*}/);
    expect(seedAllTf).not.toMatch(/digitalocean_cdn|digitalocean_spaces_bucket_policy|public-read/);

    const keys = seedMain.match(/resource "digitalocean_spaces_key" "(?:dev|ci)"/g) ?? [];
    expect(keys).toHaveLength(2);
    expect(seedMain.match(/bucket\s+= digitalocean_spaces_bucket\.seed_packs\.name/g)).toHaveLength(2);
    expect(seedMain.match(/permission\s+= "readwrite"/g)).toHaveLength(2);
    expect(seedMain).not.toContain("fullaccess");
  });

  it("retains accepted current objects and expires deleted payload versions within 30 days", () => {
    expect(seedMain).toMatch(/expiration\s*{\s*expired_object_delete_marker = true\s*}/);
    expect(seedMain).toMatch(/noncurrent_version_expiration\s*{\s*days = 30\s*}/);
    expect(seedMain).not.toMatch(/^\s*expiration\s*{\s*days\s*=/m);
    expect(seedMain).toContain("abort_incomplete_multipart_upload_days = 7");
    expect(seedReadme).toContain("Accepted packs have no age-based expiration");
    expect(seedRunbook).toContain("within 30 days");
  });

  it("uses the sibling shared-state convention and registers the durable state key", () => {
    expect(seedVersions).toContain('backend "s3" {}');
    expect(seedVersions).toContain('source  = "digitalocean/digitalocean"');
    expect(seedVersions).toContain('version = "~> 2.85"');
    expect(seedBackendExample).toContain('bucket                      = "chase-sets-terraform-state"');
    expect(seedBackendExample).toContain('key                         = "seed-packs/shared.tfstate"');
    expect(stateSnapshotScript).toContain('"seed-packs/shared.tfstate"');
  });

  it("keeps key material sensitive and names both operator destinations", () => {
    for (const output of [
      "dev_spaces_access_id",
      "dev_spaces_secret_key",
      "ci_spaces_access_id",
      "ci_spaces_secret_key",
    ]) {
      expect(seedOutputs).toMatch(new RegExp(`output "${output}" \\{[\\s\\S]*?sensitive = true[\\s\\S]*?\\}`));
    }
    expect(seedRunbook).toContain("SEED_PACKS_SPACES_ACCESS_ID");
    expect(seedRunbook).toContain("SEED_PACKS_SPACES_SECRET_KEY");
    expect(seedRunbook).toContain("`preview` and `merge-gate`");
    expect(seedRunbook).toContain("Do not add them to `staging` or `production`");
  });

  it("binds the reviewed encrypted plan payload to apply and wires live privacy/isolation probes", () => {
    expect(seedWorkflow).toContain('plan -out="$binary_plan"');
    expect(seedWorkflow).toContain('apply -auto-approve "$decrypted_plan"');
    expect(seedWorkflow).toContain("reviewed_plan_run_id:");
    expect(seedWorkflow).toContain("reviewed_plan_run_attempt:");
    expect(seedWorkflow).toContain("reviewed_plan_artifact_digest:");
    expect(seedWorkflow).toContain("scripts/terraform-reviewed-plan.mjs seal");
    expect(seedWorkflow).toContain("scripts/terraform-reviewed-plan.mjs verify-source");
    expect(seedWorkflow).toContain("scripts/terraform-reviewed-plan.mjs open");
    expect(seedWorkflow).toContain("probe_key dev dev_spaces_access_id dev_spaces_secret_key");
    expect(seedWorkflow).toContain("probe_key ci ci_spaces_access_id ci_spaces_secret_key");
    expect(seedWorkflow).toContain('status" != "403"');
    expect(seedWorkflow).toContain("--bucket chase-sets-terraform-state");
    expect(seedWorkflow).toContain('grep -qi "AccessDenied"');
    expect(seedRunbook).toContain("terraform apply -replace=digitalocean_spaces_key.dev");
    expect(seedRunbook).toContain("terraform apply -replace=digitalocean_spaces_key.ci");
    expect(seedRunbook).toContain("aws s3api delete-objects");
    expect(seedRunbook).toContain("Post the terminal operator evidence on #5951 and cross-link it from #5874");
  });
});
