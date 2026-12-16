import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  DIGITALOCEAN_PREVIEW_CLEANUP_SWEEP_VERSION,
  cleanupBatchesForTargets,
  cleanupMatrixForBatches,
  cleanupMatrixForTargets,
  previewDatabaseClusterNameForPrNumber,
} from "./digitalocean-preview-cleanup-sweep.mjs";
import { repoRoot } from "./lib/repo.mjs";

const workflowPath = path.join(repoRoot, ".github/workflows/platform-preview-cleanup.yml");
const workerPath = path.join(repoRoot, ".github/workflows/platform-preview-cleanup-worker.yml");
const authorityPath = path.join(repoRoot, ".github/authority/platform-preview-cleanup-worker/destroy-preview.json");
const prValidator = path.join(repoRoot, "scripts/lib/preview-cleanup-pr.mjs").replaceAll("\\", "/");
const sweepModule = pathToFileURL(path.join(repoRoot, "scripts/digitalocean-preview-cleanup-sweep.mjs")).href;
const syntheticRepository = "synthetic-owner/synthetic-repo";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workflow() {
  return parse(readFileSync(workflowPath, "utf8"));
}

function worker() {
  return parse(readFileSync(workerPath, "utf8"));
}

function step(jobId, name) {
  const job = worker().jobs[jobId] ?? workflow().jobs[jobId];
  const found = job.steps.find((candidate) => candidate.name === name);
  expect(found, `${jobId}/${name}`).toBeDefined();
  return found;
}

function nodeHereDoc(run) {
  const match = run.match(/node (?:--input-type=module )?- <<'NODE'(?:\s+>>[^\r\n]+)?\r?\n([\s\S]*?)\r?\nNODE/);
  expect(match).not.toBeNull();
  return match[1];
}

function runNode(script, { cwd, env }) {
  return spawnSync(process.execPath, ["-e", script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function renderWorkflowRun(run, replacements) {
  return Object.entries(replacements).reduce((rendered, [from, to]) => rendered.replaceAll(from, to), run);
}

function renderCleanupStep(name, rootPath, targetFile, replacements = {}) {
  return renderWorkflowRun(step("destroy-preview", name).run, {
    "${{ steps.batch-targets.outputs.target_file }}": targetFile,
    "${{ steps.preview-context.outcome }}": "success",
    "${{ github.event_name }}": "schedule",
    "${{ matrix.pr_number }}": "1",
    "${{ matrix.image_sha }}": "abc123",
    $RUNNER_TEMP: `${rootPath}/runner`,
    $GITHUB_ENV: `${rootPath}/github-env`,
    "bash scripts/lib/preview-terraform-init-phase.sh": `bash "${path.join(repoRoot, "scripts/lib/preview-terraform-init-phase.sh").replaceAll("\\", "/")}"`,
    ...replacements,
  });
}

const bashLauncher = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";

function fixtureTargets(count) {
  return Array.from({ length: count }, (_, index) => {
    const prNumber = index + 1;
    return {
      prNumber,
      stateKey: `platform/previews/pr-${prNumber}.tfstate`,
      databaseClusters: [
        { clusterId: `cluster-${prNumber}`, clusterName: previewDatabaseClusterNameForPrNumber(prNumber) },
      ],
      dnsRecords: [],
      namespace: `chase-sets-pr-${prNumber}`,
    };
  });
}

function executeClosedRecheck({
  pr,
  apiFailure = false,
  apiExit = apiFailure ? 1 : 0,
  apiOutput = JSON.stringify(pr),
  guarded = true,
  refType = "branch",
  refName = "main",
  expectedHead = "",
  number = 12259,
  eventName = "workflow_dispatch",
  idleNamespace,
  runCleanup = false,
}) {
  const root = mkdtempSync(path.join(tmpdir(), "preview-closed-recheck-")).replaceAll("\\", "/");
  roots.push(root);
  const repository = syntheticRepository;
  const targetFile = `${root}/preview-cleanup-targets`;
  const outputFile = `${root}/github-output`;
  writeFileSync(`${root}/fixture-pr.json`, apiOutput);
  const run = renderWorkflowRun(step("destroy-preview", "Resolve cleanup target numbers").run, {
    "${{ github.event_name }}": "workflow_dispatch",
    "${{ matrix.pr_number }}": "12259",
    "./scripts/lib/preview-cleanup-pr.mjs": `"${prValidator}"`,
  });
  const cleanup = ["Delete preview DNS records", "Delete preview Kubernetes namespace", "Terraform destroy"].map(
    (name) =>
      renderCleanupStep(name, root, targetFile, {
        "${{ github.event_name }}": eventName,
        "${{ matrix.pr_number }}": String(number),
        $RUNNER_TEMP: root,
      }),
  );
  const child = spawnSync(
    bashLauncher,
    [
      "-c",
      [
        'export PATH="/usr/bin:$PATH"',
        'timeout() { test "$1" = 30s || return 9; shift; "$@"; }',
        'gh() { printf "%s\\n" "$*" > "$RUNNER_TEMP/calls"; cat "$RUNNER_TEMP/fixture-pr.json" || return 9; printf "%s\\n" "fixture raw GitHub diagnostic" >&2; return "$FIXTURE_API_EXIT"; }',
        'kubectl() { test "$*" = "get namespace chase-sets-pr-$PR_NUMBER -o json --request-timeout=15s" && printf "%s\\n" "$FIXTURE_NAMESPACE"; }',
        run,
        ...(runCleanup
          ? [
              'if [ -s "$GITHUB_OUTPUT" ]; then',
              'node() { printf "%s\\n" "$*" >> provider.log; }',
              'pnpm() { printf "%s\\n" "$*" >> provider.log; }',
              'terraform() { printf "%s\\n" "$*" >> provider.log; }',
              ...cleanup,
              "fi",
            ]
          : []),
      ].join("\n"),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        CLOSED_PR_RECHECK: String(guarded),
        IDLE_DRAFT_RECHECK: String(idleNamespace !== undefined),
        CONTEXT_OUTCOME: "success",
        EVENT_NAME: eventName,
        DEFAULT_BRANCH: "main",
        EXPECTED_PR_HEAD: expectedHead,
        FIXTURE_API_EXIT: String(apiExit),
        FIXTURE_NAMESPACE: JSON.stringify(idleNamespace ?? null),
        GITHUB_OUTPUT: outputFile,
        GITHUB_REF_NAME: refName,
        GITHUB_REF_TYPE: refType,
        GITHUB_REPOSITORY: repository,
        PR_NUMBER: String(number),
        RUNNER_TEMP: root,
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const read = (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  };
  return {
    ...child,
    target: read(targetFile),
    output: read(outputFile),
    calls: read(`${root}/calls`),
    provider: read(`${root}/provider.log`),
    retainedLookupFiles: readdirSync(root).filter((name) => name.startsWith("preview-cleanup-pr.")),
  };
}

const closedHead = "c".repeat(40);
const closedPullRequest = {
  number: 12259,
  state: "closed",
  closed_at: "2026-12-03T20:00:00Z",
  merged: false,
  merged_at: null,
  head: { sha: closedHead },
  base: { ref: "main", repo: { full_name: syntheticRepository } },
};

describe("closed preview cleanup re-check", () => {
  it("emits the exact target only after the native lookup affirms the closed PR", () => {
    const result = executeClosedRecheck({ pr: closedPullRequest });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls?.trim()).toBe(`api --method GET repos/${syntheticRepository}/pulls/12259`);
    expect(result.target?.trim()).toBe("12259");
    expect(result.output).toContain("target_file=");
    expect(result.retainedLookupFiles).toEqual([]);
  });

  it("accepts a merged PR when its observed head and native merge metadata match", () => {
    const result = executeClosedRecheck({
      expectedHead: closedHead,
      pr: { ...closedPullRequest, merged: true, merged_at: closedPullRequest.closed_at },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.target?.trim()).toBe("12259");
  });

  it.each([
    ["lookup failure with a valid record", { apiExit: 1 }, "GitHub PR lookup failed (exit 1)"],
    ["lookup timeout with a valid record", { apiExit: 124 }, "GitHub PR lookup failed (exit 124)"],
    ["successful lookup of malformed JSON", { apiOutput: "fixture raw payload" }, "GitHub PR record rejected"],
    [
      "successful lookup of a raw NUL inside the expected head",
      {
        apiOutput: JSON.stringify(closedPullRequest).replace(
          closedHead,
          `${closedHead.slice(0, 12)}\0${closedHead.slice(12)}`,
        ),
        expectedHead: closedHead,
      },
      "GitHub PR record rejected",
    ],
    ["successful lookup of the wrong head", { expectedHead: "a".repeat(40) }, "GitHub PR record rejected"],
  ])("reports %s without exposing raw diagnostics or making an authorized target", (_label, options, reason) => {
    const result = executeClosedRecheck({ pr: closedPullRequest, ...options, runCleanup: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).not.toContain("fixture raw");
    expect(result.stdout).not.toContain("fixture raw");
    expect(result.target).toBeNull();
    expect(result.output).toBeNull();
    expect(result.provider).toBeNull();
    expect(result.retainedLookupFiles).toEqual([]);
  });

  it.each([
    ["reopened", { pr: { ...closedPullRequest, state: "open" } }],
    ["wrong PR", { pr: { ...closedPullRequest, number: 12247 } }],
    ["wrong repository", { pr: { ...closedPullRequest, base: { ref: "main", repo: { full_name: "other/repo" } } } }],
    ["wrong PR base", { pr: { ...closedPullRequest, base: { ...closedPullRequest.base, ref: "next" } } }],
    ["missing closure", { pr: { ...closedPullRequest, closed_at: null } }],
    ["invalid closure date", { pr: { ...closedPullRequest, closed_at: "2026-02-30T00:00:00Z" } }],
    ["untyped number", { pr: { ...closedPullRequest, number: "12259" } }],
    ["untyped merge status", { pr: { ...closedPullRequest, merged: "false" } }],
    ["missing merge evidence", { pr: { ...closedPullRequest, merged: true } }],
    ["missing head", { pr: { ...closedPullRequest, head: null } }],
    ["invalid head", { pr: { ...closedPullRequest, head: { sha: "invalid" } } }],
    ["changed head after scheduling", { pr: closedPullRequest, expectedHead: "a".repeat(40) }],
    ["failed API with plausible body", { pr: closedPullRequest, apiFailure: true }],
    ["dispatched on a tag", { pr: closedPullRequest, refType: "tag" }],
    ["dispatched off main", { pr: closedPullRequest, refName: "next" }],
  ])("does not emit a target for %s", (_label, options) => {
    const result = executeClosedRecheck(options);
    expect(result.status).toBe(1);
    expect(result.output).toBeNull();
    expect(result.target).toBeNull();
    if (options.refType || options.refName) expect(result.calls).toBeNull();
  });

  it("leaves other manual cleanup modes without the closed PR lookup", () => {
    const result = executeClosedRecheck({ pr: { state: "open" }, guarded: false });
    expect(result.status, result.stderr).toBe(0);
    expect(result.target?.trim()).toBe("12259");
    expect(result.calls).toBeNull();
  });
});

describe("reusable cleanup caller admission", () => {
  // Synthetic runner events use the canonical repository only to exercise its exact allowlist.
  const canonicalRepository = "chase-sets/chase-sets";
  const dispatchTarget = {
    pr_number: 41,
    expected_database_cluster_name: previewDatabaseClusterNameForPrNumber(41),
  };
  const closedDispatch = { pr_number: "41", closed_pr_recheck: "true", expected_pr_head: closedHead };
  const cases = [
    { name: "emergency dispatch", dispatch: { pr_number: "41" }, allowed: true },
    { name: "closed dispatch", dispatch: closedDispatch, closed: "true", head: closedHead, allowed: true },
    {
      name: "idle draft dispatch",
      dispatch: { pr_number: "41", idle_draft_recheck: "true" },
      idle: "true",
      allowed: true,
    },
    { name: "daily schedule", eventName: "schedule", cron: "17 10 * * *", allowed: true },
    { name: "wrong ref casing", ref: "refs/heads/Main" },
    { name: "unprotected ref", protectedRef: "false" },
    { name: "tag ref", ref: "refs/tags/main", refType: "tag" },
    { name: "unrelated caller", caller: `${canonicalRepository}/.github/workflows/unrelated.yml` },
    { name: "different repository with the same caller path", repository: syntheticRepository },
    { name: "changed PR", target: { ...dispatchTarget, pr_number: 42 } },
    { name: "changed target commit", target: { ...dispatchTarget, checkout_ref: "b".repeat(40) } },
    { name: "changed closed flag", dispatch: closedDispatch, head: closedHead },
    { name: "changed idle flag", dispatch: { pr_number: "41", idle_draft_recheck: "true" } },
    { name: "changed expected head", dispatch: closedDispatch, closed: "true", head: "a".repeat(40) },
    { name: "malformed original flag", dispatch: { pr_number: "41", idle_draft_recheck: null } },
    { name: "wrong cron", eventName: "schedule", cron: "47 */3 * * *" },
    { name: "scheduled wrong case", eventName: "schedule", cron: "17 10 * * *", ref: "refs/heads/Main" },
    { name: "scheduled dispatch flags", eventName: "schedule", cron: "17 10 * * *", idle: "true" },
    { name: "dispatch target on schedule", eventName: "schedule", cron: "17 10 * * *", target: dispatchTarget },
    { name: "schedule batch on dispatch", target: { batch_index: 0, batch_count: 1 } },
  ];

  it.each(cases)("gates checkout, artifact and credential witnesses: $name", (fixture) => {
    const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-admission-"));
    roots.push(root);
    const ref = fixture.ref ?? "refs/heads/main";
    const eventName = fixture.eventName ?? "workflow_dispatch";
    const repository = fixture.repository ?? canonicalRepository;
    const caller = fixture.caller ?? `${repository}/.github/workflows/platform-preview-cleanup.yml`;
    const eventPath = path.join(root, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        ...(eventName === "schedule"
          ? { schedule: fixture.cron }
          : {
              repository: { default_branch: "main" },
              ref: "refs/heads/main",
              inputs: fixture.dispatch ?? { pr_number: "41" },
            }),
      }),
    );
    const env = {
      GITHUB_REPOSITORY: repository,
      GITHUB_WORKFLOW_REF: `${caller}@${ref}`,
      GITHUB_REF: ref,
      GITHUB_REF_TYPE: fixture.refType ?? "branch",
      GITHUB_REF_PROTECTED: fixture.protectedRef ?? "true",
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: closedHead,
      CLEANUP_TARGET: JSON.stringify({
        checkout_ref: closedHead,
        image_sha: closedHead,
        ...(fixture.target ?? (eventName === "schedule" ? { batch_index: 0, batch_count: 1 } : dispatchTarget)),
      }),
      CLOSED_PR_RECHECK: fixture.closed ?? "false",
      IDLE_DRAFT_RECHECK: fixture.idle ?? "false",
      EXPECTED_PR_HEAD: fixture.head ?? "",
    };
    const jobs = worker().jobs;
    expect(jobs["destroy-preview"].needs).toBe("resolve-targets");
    const progress = [];
    let result;
    for (const candidate of jobs["resolve-targets"].steps) {
      if (candidate.name === "Validate cleanup caller event") {
        expect(candidate.if).toBeUndefined();
        expect(candidate.env).toEqual({
          CLEANUP_TARGET: "${{ inputs.target }}",
          CLOSED_PR_RECHECK: "${{ inputs.closed_pr_recheck && 'true' || 'false' }}",
          IDLE_DRAFT_RECHECK: "${{ inputs.idle_draft_recheck && 'true' || 'false' }}",
          EXPECTED_PR_HEAD: "${{ inputs.expected_pr_head }}",
        });
        result = runNode(nodeHereDoc(candidate.run), { cwd: root, env });
        if (result.status !== 0) break;
      } else if (candidate.uses?.startsWith("actions/checkout@")) {
        progress.push("checkout");
      } else if (candidate.uses?.startsWith("actions/download-artifact@") && eventName === "schedule") {
        progress.push("artifact");
      }
    }
    if (!result || result.status === 0) progress.push("privileged job");
    expect(progress, result?.stderr).toEqual(
      fixture.allowed ? ["checkout", ...(eventName === "schedule" ? ["artifact"] : []), "privileged job"] : [],
    );
    expect(result?.status).toBe(fixture.allowed ? 0 : 1);
  });
});

function syntheticDiscoveryRecord(batches, overrides = {}) {
  return {
    schemaVersion: DIGITALOCEAN_PREVIEW_CLEANUP_SWEEP_VERSION,
    repository: syntheticRepository,
    checkoutRef: closedHead,
    imageSha: closedHead,
    result: "success",
    batchCount: batches.length,
    batches,
    ...overrides,
  };
}

function expandBatch(root, batchIndex, batchCount) {
  const script = nodeHereDoc(step("resolve-targets", "Resolve preview worker matrix").run).replace(
    "./scripts/digitalocean-preview-cleanup-sweep.mjs",
    sweepModule,
  );
  return runNode(script, {
    cwd: root,
    env: {
      CLEANUP_TARGET: JSON.stringify({
        batch_index: batchIndex,
        batch_count: batchCount,
        checkout_ref: closedHead,
        image_sha: closedHead,
      }),
      EVENT_NAME: "schedule",
      GITHUB_REPOSITORY: syntheticRepository,
      GITHUB_SHA: closedHead,
    },
  });
}

function expandDailyTargets(numbers, overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "preview-daily-recheck-"));
  roots.push(root);
  const artifacts = path.join(root, "artifacts/release-health");
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(
    path.join(artifacts, "platform-preview-cleanup-sweep.json"),
    JSON.stringify(
      syntheticDiscoveryRecord([{ index: 0, targets: numbers.map((prNumber) => ({ prNumber })) }], overrides),
    ),
  );
  return expandBatch(root, 0, 1);
}

describe("daily preview cleanup re-check", () => {
  it("leaves a reopened/redeployed target untouched but cleans a different closed target from the same batch", () => {
    const expansion = expandDailyTargets([1, 2, 3, 4, 5]);
    expect(expansion.status, expansion.stderr).toBe(0);
    const { include } = JSON.parse(expansion.stdout.trim().slice("matrix=".length));
    const priorToQueue = new Map(
      include.map(({ pr_number }) => [pr_number, { ...closedPullRequest, number: pr_number }]),
    );
    // Batch admission saw all PRs closed; PR 1 reopened and deployed while its worker was waiting.
    const current = [
      { ...priorToQueue.get(1), state: "open", closed_at: null, head: { sha: "a".repeat(40) } },
      priorToQueue.get(2),
      priorToQueue.get(3),
      { ...priorToQueue.get(4), head: null },
      { ...priorToQueue.get(5), base: { ref: "historical-base", repo: closedPullRequest.base.repo } },
    ];
    for (const [{ pr_number: number }, pr] of include.map((target, i) => [target, current[i]])) {
      const result = executeClosedRecheck({
        number,
        pr,
        eventName: "schedule",
        guarded: false,
        apiFailure: number === 3,
        runCleanup: true,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls?.trim()).toBe(`api --method GET repos/${syntheticRepository}/pulls/${number}`);
      if (number === 2 || number === 5) {
        expect(result.target?.trim()).toBe(String(number));
        expect(result.provider).toContain(`destroy-dns --pr-number ${number}`);
        expect(result.provider).toContain(`teardown --namespace chase-sets-pr-${number}`);
        expect(result.provider).toContain("apply-destroy-plan");
      } else {
        expect(result.stdout).toContain("current closure not confirmed");
        expect(result.target).toBeNull();
        expect(result.provider).toBeNull();
      }
    }
  });

  it.each([[1, 1], [0], Array.from({ length: 33 }, (_, index) => index + 1)])(
    "refuses an invalid, duplicate or over-cap batch %j before worker creation",
    (...numbers) => {
      const result = expandDailyTargets(numbers);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Invalid preview cleanup targets");
    },
  );

  it.each([
    { repository: "synthetic-other/repo" },
    { checkoutRef: "b".repeat(40) },
    { imageSha: "b".repeat(40) },
    { schemaVersion: "synthetic-invalid" },
    { result: "failure" },
    { batchCount: 2 },
    { batches: [{ index: 1, targets: [{ prNumber: 41 }] }] },
  ])("refuses a mismatched discovery artifact %j before worker creation", (overrides) => {
    const result = expandDailyTargets([41], overrides);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Invalid scheduled preview cleanup discovery record");
  });
});

function executeClosedSchedule(namespaces, overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "preview-closed-schedule-")).replaceAll("\\", "/");
  roots.push(root);
  const artifacts = `${root}/artifacts/release-health`;
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(
    `${artifacts}/platform-preview-idle-drafts.json`,
    JSON.stringify({
      schemaVersion: "platform-preview-idle-drafts/v1",
      mode: "sweep",
      result: "success",
      repository: "chase-sets/chase-sets",
      namespaces,
      ...overrides,
    }),
  );
  const run = renderWorkflowRun(
    step("retire-idle-draft-previews", "Dispatch confirmed closed preview retirements").run,
    {
      "./scripts/lib/preview-cleanup-pr.mjs": `"${prValidator}"`,
    },
  );
  const child = spawnSync(
    bashLauncher,
    [
      "-c",
      [
        'export PATH="/usr/bin:$PATH"',
        'timeout() { test "$1" = 15s || return 9; shift; "$@"; }',
        "gh() {",
        '  printf "%s\\n" "$*" >> calls',
        '  if [ "$1" != api ]; then return 0; fi',
        "  number=${4##*/}",
        "  state=closed ref=main",
        '  case "$number" in 12259) state=open ;; 12260) ref=next ;; 12267) echo invalid-json; return 0 ;; esac',
        "  if [ \"$number\" = 12268 ]; then printf '\\000'; fi",
        '  if [ "$number" = 12266 ]; then printf \'{"number":12266,"state":"closed","closed_at":"2026-12-03T20:00:00Z","base":{"ref":"main","repo":{"full_name":"chase-sets/chase-sets"}}}\\n\'; return 0; fi',
        `  printf '{"number":%s,"state":"%s","closed_at":"2026-12-03T20:00:00Z","merged":false,"merged_at":null,"head":{"sha":"${closedHead}"},"base":{"ref":"%s","repo":{"full_name":"chase-sets/chase-sets"}}}\\n' "$number" "$state" "$ref"`,
        '  if [ "$number" = 12261 ]; then echo synthetic-lookup-error >&2; return 1; fi',
        '  if [ "$number" = 12269 ]; then return 124; fi',
        "}",
        run,
      ].join("\n"),
    ],
    {
      cwd: root,
      env: { ...process.env, GITHUB_REPOSITORY: "chase-sets/chase-sets", DEFAULT_BRANCH: "main", RUNNER_TEMP: root },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  let calls = [];
  try {
    calls = readFileSync(`${root}/calls`, "utf8").trim().split(/\r?\n/);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const lookupFiles = readdirSync(root).filter((name) => name.startsWith("preview-cleanup-pr."));
  return { ...child, calls, lookupFiles };
}

const scheduledNamespace = (prNumber, decision = "not-open") => ({
  prNumber,
  decision,
  namespace: `chase-sets-pr-${prNumber}`,
});

describe("automatic closed preview cleanup", () => {
  it("checks actual scheduled candidates and dispatches only an exact closed PR with the second re-check enabled", () => {
    const scheduled = step("retire-idle-draft-previews", "Dispatch confirmed closed preview retirements");
    expect(scheduled.if).toContain("steps.idle-drafts.outcome == 'success'");
    expect(scheduled.if).toContain("github.event.schedule == '47 */3 * * *'");
    const result = executeClosedSchedule([
      scheduledNamespace(12259),
      scheduledNamespace(12260),
      scheduledNamespace(12261),
      scheduledNamespace(12262, "open-ready"),
      scheduledNamespace(12263, "idle-draft"),
      { ...scheduledNamespace(12264), namespace: "foreign" },
      scheduledNamespace(12265),
      scheduledNamespace(12265),
      scheduledNamespace(12266),
      scheduledNamespace(12267),
      scheduledNamespace(12268),
      scheduledNamespace(12269),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual([
      ...[12259, 12260, 12261, 12265].map((number) => `api --method GET repos/chase-sets/chase-sets/pulls/${number}`),
      `workflow run platform-preview-cleanup.yml --repo chase-sets/chase-sets --ref main -f pr_number=12265 -f closed_pr_recheck=true -f expected_pr_head=${closedHead}`,
      ...[12266, 12267, 12268, 12269].map((number) => `api --method GET repos/chase-sets/chase-sets/pulls/${number}`),
    ]);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual([
      "GitHub PR record rejected for preview 12259; no cleanup was dispatched.",
      "GitHub PR record rejected for preview 12260; no cleanup was dispatched.",
      "GitHub PR lookup failed for preview 12261 (exit 1); no cleanup was dispatched.",
      "Dispatched a closed-PR re-check for preview 12265.",
      "GitHub PR record rejected for preview 12266; no cleanup was dispatched.",
      "GitHub PR record rejected for preview 12267; no cleanup was dispatched.",
      "GitHub PR record rejected for preview 12268; no cleanup was dispatched.",
      "GitHub PR lookup failed for preview 12269 (exit 124); no cleanup was dispatched.",
    ]);
    expect(result.stderr).toBe("");
    expect(result.lookupFiles).toEqual([]);
  });

  it("bounds and orders the discovery work without expanding the full daily sweep", () => {
    const result = executeClosedSchedule(Array.from({ length: 15 }, (_, index) => scheduledNamespace(120 - index)));
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.filter((call) => call.startsWith("api"))).toEqual(
      Array.from({ length: 10 }, (_, index) => `api --method GET repos/chase-sets/chase-sets/pulls/${106 + index}`),
    );
    expect(result.calls.filter((call) => call.startsWith("workflow"))).toHaveLength(10);
  });

  it.each([{ result: "failure" }, { mode: "recheck" }, { repository: "foreign/repo" }])(
    "does not trust an incomplete or unrelated inventory %j",
    (overrides) => {
      const result = executeClosedSchedule([scheduledNamespace(12265)], overrides);
      expect(result.status).not.toBe(0);
      expect(result.calls).toEqual([]);
    },
  );
});

describe("manual preview cleanup input validation", () => {
  it.each([
    ["branch", "refs/heads/synthetic-main", "true", true],
    ["branch", "refs/heads/SYNTHETIC-MAIN", "true", false],
    ["tag", "refs/tags/synthetic-main", "true", false],
    ["branch", "refs/heads/synthetic-main", "false", false],
  ])("gates every manual mode and the reporter on exact protected ref %s %s (%s)", (type, ref, protection, allowed) => {
    const jobs = workflow().jobs;
    const name = "Require the exact protected default ref for manual cleanup";
    const gate = step("validate-cleanup-ref", name);
    expect(jobs["validate-cleanup-ref"].steps).toEqual([gate]);
    expect(jobs["validate-cleanup-ref"].permissions).toEqual({});
    expect(jobs["discover-preview-cleanup"].needs).toBe("validate-cleanup-ref");
    expect(jobs["destroy-preview"].needs).toBe("discover-preview-cleanup");
    expect(jobs.reporter.needs).toContain("validate-cleanup-ref");
    expect(jobs.reporter.if).toContain("needs.validate-cleanup-ref.result == 'success'");
    const result = spawnSync(bashLauncher, ["-c", `${gate.run}\nprintf 'checkout-reached\\n'`], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DEFAULT_BRANCH: "synthetic-main",
        GITHUB_REF_TYPE: type,
        GITHUB_REF: ref,
        GITHUB_REF_PROTECTED: protection,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(allowed ? 0 : 1);
    expect(result.stdout.trim()).toBe(allowed ? "checkout-reached" : "");
  });

  it.each([
    ["conflicting modes", "true", "true", "", "12259", false],
    ["head without closed mode", "false", "false", closedHead, "12259", false],
    ["malformed expected head", "false", "true", "stale", "12259", false],
    ["zero expected head", "false", "true", "0".repeat(40), "12259", false],
    ["invalid PR number", "false", "false", "", "9007199254740992", false],
    ["legacy emergency", "false", "false", "", "12259", true],
    ["idle draft", "true", "false", "", "12259", true],
    ["closed manual", "false", "true", "", "12259", true],
    ["closed scheduled dispatch", "false", "true", closedHead, "12259", true],
  ])("handles %s before any infrastructure setup", (_label, idle, closed, head, pr, allowed) => {
    const validation = step("discover-preview-cleanup", "Validate manual cleanup inputs");
    expect(workflow().jobs["discover-preview-cleanup"].steps[0]).toEqual(validation);
    expect(validation.if).toBe("github.event_name == 'workflow_dispatch'");
    const result = spawnSync(bashLauncher, ["-c", `${validation.run}\nprintf 'setup-reached\\n'`], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PR_NUMBER: pr,
        IDLE_DRAFT_RECHECK: idle,
        CLOSED_PR_RECHECK: closed,
        EXPECTED_PR_HEAD: head,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(allowed ? 0 : 1);
    expect(result.stdout.trim()).toBe(allowed ? "setup-reached" : "");
  });
});

describe("idle draft cleanup under the PR lock", () => {
  it.each([
    ["fresh redeploy", true, 1, false],
    ["ready for review", false, 25, false],
    ["missing namespace", true, null, false],
    ["still idle", true, 24, true],
  ])("rechecks current evidence before teardown: %s", (_name, draft, age, allowed) => {
    const pr = { ...closedPullRequest, state: "open", draft, closed_at: null };
    const idleNamespace =
      age === null
        ? null
        : {
            metadata: {
              name: `chase-sets-pr-${pr.number}`,
              creationTimestamp: new Date(Date.now() - age * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
            },
          };
    const result = executeClosedRecheck({ pr, guarded: false, idleNamespace, runCleanup: true });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain(`/pulls/${pr.number}`);
    if (allowed) {
      expect(result.provider).toContain(`teardown --namespace chase-sets-pr-${pr.number}`);
      expect(result.provider).toContain("apply-destroy-plan");
    } else {
      expect(result.target).toBeNull();
      expect(result.provider).toBeNull();
    }
  });
});

describe("preview deploy under the PR lock", () => {
  const current = {
    ...closedPullRequest,
    state: "open",
    head: { sha: closedHead, repo: { full_name: syntheticRepository } },
    labels: [],
  };
  it.each([
    ["unlabelled", current, true],
    ["unrelated label", { ...current, labels: [{ name: "catalog" }] }, true],
    ["review requested during smoke", { ...current, labels: [{ name: "Preview" }] }, false],
    ["unknown labels", { ...current, labels: null }, false],
    ["invalid label", { ...current, labels: [{}] }, false],
    ["wrong PR", { ...current, number: current.number + 1 }, false],
    ["closed", { ...current, state: "closed" }, false],
    ["new head", { ...current, head: { ...current.head, sha: "a".repeat(40) } }, false],
    ["fork", { ...current, head: { ...current.head, repo: { full_name: "other/repo" } } }, false],
    ["unavailable", current, false, true],
  ])(
    "checks live review intent before releasing a successful smoke: %s",
    (_, fixture, allowed, unavailable = false) => {
      const { steps } = parse(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8")).jobs[
        "preview-deploy-smoke"
      ];
      const check = steps.find(({ id }) => id === "smoke_retention");
      const root = mkdtempSync(path.join(tmpdir(), "preview-retention-"));
      roots.push(root);
      const output = path.join(root, "output").replaceAll("\\", "/");
      writeFileSync(output, "");
      expect(check.if).toContain("success() && github.event_name == 'pull_request'");
      expect(check.if).toContain("needs['change-scope'].outputs.gate_plan_json != ''");
      expect(check.if).toContain("!contains(fromJSON(needs['change-scope'].outputs.gate_plan_json).labels, 'preview')");
      for (const id of ["preview_deploy", "preview_smoke", "preview_money_smoke"]) {
        expect(check.if).toContain(`steps.${id}.outcome == 'success'`);
        expect(steps.findIndex((step) => step.id === id)).toBeGreaterThan(-1);
      }
      const result = spawnSync(
        bashLauncher,
        [
          "-c",
          [
            'timeout() { test "$1" = 30s || return 9; shift; "$@"; }',
            'gh() { test "$*" = "api --method GET repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" || return 9; printf "%s\\n" "$FIXTURE_PR"; test "$UNAVAILABLE" = false; }',
            check.run,
          ].join("\n"),
        ],
        {
          env: {
            ...process.env,
            PR_NUMBER: String(current.number),
            EXPECTED_PR_HEAD: closedHead,
            GITHUB_REPOSITORY: syntheticRepository,
            GITHUB_OUTPUT: output,
            FIXTURE_PR: JSON.stringify(fixture),
            UNAVAILABLE: String(unavailable),
          },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, "utf8").trim()).toBe(allowed ? "release=true" : "");
    },
  );

  it("releases only this attempt's failed install or confirmed disposable smoke after collecting evidence", () => {
    const { steps } = parse(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8")).jobs[
      "preview-deploy-smoke"
    ];
    const cleanup = steps.find(({ name }) => name === "Release disposable preview namespace");
    const reset = steps.findIndex(({ name }) => name === "Reset preview namespace");
    const deploy = steps.findIndex(({ id }) => id === "preview_deploy");
    expect(reset).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(reset);
    expect(steps[reset].if).toBeUndefined();
    expect(steps[reset]["continue-on-error"]).toBeFalsy();
    expect(steps[deploy].if).toBeUndefined();
    expect(cleanup?.if).toBe(
      "always() && (steps.preview_deploy.outcome == 'failure' || steps.preview_deploy.outcome == 'cancelled' || (success() && steps.smoke_retention.outputs.release == 'true'))",
    );
    expect(cleanup.env.PR_NUMBER).toBe("${{ github.event.pull_request.number }}");
    expect(cleanup["continue-on-error"]).toBe("${{ steps.smoke_retention.outputs.release == 'true' }}");
    const retention = steps.findIndex(({ id }) => id === "smoke_retention");
    for (const name of ["Smoke check", "Stripe money smoke", "Snapshot preview Postgres connections"]) {
      const index = steps.findIndex((step) => step.name === name);
      expect(index).toBeGreaterThan(deploy);
      expect(index).toBeLessThan(retention);
    }
    expect(retention).toBeLessThan(steps.indexOf(cleanup));
    expect(cleanup.id).toBe("preview_release");
    expect(steps[steps.indexOf(cleanup) + 1]).toMatchObject({
      name: "Confirm smoke-only preview released (pr-${{ github.event.pull_request.number }})",
      if: "success() && steps.preview_release.outcome == 'success'",
    });
    for (const name of ["Capture preview Kubernetes deploy diagnostics", "Snapshot preview Postgres connections"]) {
      const index = steps.findIndex((step) => step.name === name);
      expect(index).toBeGreaterThan(deploy);
      expect(index).toBeLessThan(steps.indexOf(cleanup));
    }
    for (const [number, namespace, allowed] of [
      ["41", "chase-sets-pr-41", true],
      ["041", "chase-sets-pr-041", false],
      ["41", "chase-sets-pr-42", false],
      ["41", "chase-sets-staging", false],
      ["", "chase-sets-pr-", false],
    ]) {
      const result = spawnSync(bashLauncher, ["-c", 'kubectl() { printf "%s\\n" "$*"; }\n' + cleanup.run], {
        env: { ...process.env, PR_NUMBER: number, CHASE_SETS_KUBERNETES_NAMESPACE: namespace },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(allowed ? 0 : 1);
      expect(result.stdout.trim()).toBe(
        allowed ? "delete namespace chase-sets-pr-41 --ignore-not-found --wait=true --timeout=5m" : "",
      );
    }
  });

  it.each([
    ["closed", closedPullRequest, false, false],
    ["moved head", { ...closedPullRequest, state: "open", head: { sha: "a".repeat(40) } }, false, false],
    ["unreadable", { ...closedPullRequest, state: "open" }, true, false],
    ["current and open", { ...closedPullRequest, state: "open" }, false, true],
    ["not from a PR event", { ...closedPullRequest, state: "open" }, false, false, "merge_group"],
  ])(
    "protects preview writes when native PR evidence is %s",
    (_name, pr, unavailable, allowed, eventName = "pull_request") => {
      const deploy = parse(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8")).jobs[
        "preview-deploy-smoke"
      ];
      const [guard] = deploy.steps;
      expect(guard.name).toBe("Verify current preview PR and configure Git defaults");
      const reset = deploy.steps.find(({ name }) => name === "Reset preview namespace");
      const result = spawnSync(
        bashLauncher,
        [
          "-c",
          [
            'timeout() { test "$1" = 30s || return 9; shift; "$@"; }',
            'gh() { test "$*" = "api --method GET repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" || return 9; printf "%s\\n" "$FIXTURE_PR"; test "$FIXTURE_UNAVAILABLE" = false; }',
            'git() { printf "deploy-prerequisites-reached\\n"; }',
            'kubectl() { printf "%s\\n" "$*"; }',
            guard.run,
            reset.run,
          ].join("\n"),
        ],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            EVENT_NAME: eventName,
            PR_NUMBER: String(pr.number),
            EXPECTED_PR_HEAD: closedHead,
            GITHUB_REPOSITORY: syntheticRepository,
            FIXTURE_PR: JSON.stringify(pr),
            FIXTURE_UNAVAILABLE: String(unavailable),
            CHASE_SETS_KUBERNETES_NAMESPACE: `chase-sets-pr-${pr.number}`,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(result.status, result.stderr).toBe(allowed ? 0 : 1);
      if (allowed) expect(result.stdout).toContain(`create namespace chase-sets-pr-${pr.number}`);
      else expect(result.stdout).toBe("");
    },
  );
});

function executeCleanup({ eventName = "schedule", failure = "none", contextOutcome = "success" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-execution-"));
  const rootPath = root.replaceAll("\\", "/");
  const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
  const names = [
    "Delete preview DNS records",
    "Delete preview Kubernetes namespace",
    "Disable stateful destroy guard for approved preview cleanup",
    "Import live preview database cluster into cleanup state",
    "Terraform destroy",
    "Retire empty preview Terraform state",
  ];
  const shell = [
    "set -uo pipefail",
    "export CLOSED_PR_RECHECK=false",
    `export RUNNER_TEMP="${rootPath}/runner" GITHUB_ENV="${rootPath}/github-env" PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
    `export FIXTURE_FAILURE="${failure}" FIXTURE_ROOT="${rootPath}"`,
    `mkdir -p "${rootPath}/bin" "${rootPath}/runner" "${rootPath}/artifacts/release-health"`,
    `printf '${eventName === "schedule" ? "1\\n2\\n3\\n" : "2\\n"}' > "${targetFile}"`,
    "node() {",
    'command="$2"; shift 2; pr=""; cleanup=""',
    'while [ "$#" -gt 0 ]; do case "$1" in --pr-number) pr="$2"; shift 2;; --cleanup-succeeded) cleanup="$2"; shift 2;; *) shift;; esac; done',
    'if [[ "$command" =~ ^(import-database|apply-destroy-plan)$ ]]; then test "$(cat "$FIXTURE_ROOT/initialized-pr")" = "$pr" || return 8; fi',
    'printf "%s|%s|%s\\n" "$command" "$pr" "$cleanup" >> "$FIXTURE_ROOT/commands.log"',
    `if [[ "$FIXTURE_FAILURE" =~ ^(ownership|foreign|foreign-empty|unknown-state|changed-state|stale-plan|empty-state-ok|owned-state-ok)$ ]] &&
      [[ "$command" =~ ^(import-database|apply-destroy-plan)$ ]]; then
      "${process.execPath.replaceAll("\\", "/")}" -e '
        import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
        import { importPreviewDatabaseClusterIntoTerraformState, applyPreviewDestroyPlan } from ${JSON.stringify(sweepModule)};
        const pr = Number(process.argv[2]);
        const failure = pr === 2 ? process.env.FIXTURE_FAILURE : "owned-state-ok";
        const applying = process.argv[1] === "apply-destroy-plan";
        const owned = { id: "synthetic-owned-" + pr, name: "chase-sets-pr-" + pr + "-postgres" };
        const bucket = "chase-sets-terraform-state";
        const key = "platform/previews/pr-" + pr + ".tfstate";
        const endpoint = "https://nyc3.digitaloceanspaces.com";
        const log = (line) => appendFileSync(process.env.FIXTURE_ROOT + "/commands.log", line + "\\n");
        let backendSerial = 1;
        const options = {
          prNumber: pr,
          terraformDirectory: "infrastructure/digitalocean/platform",
          runnerTemp: process.env.FIXTURE_ROOT + "/runner",
          stateProofPath: process.env.FIXTURE_ROOT + "/runner/preview-state-proof-" + pr,
        };
        const dependencies = {
          readBackend: async () => ({ backend: { type: "s3", config: {
            bucket, key, region: "us-east-1", endpoints: { s3: endpoint }, use_path_style: true, use_lockfile: true,
          } } }),
          listDatabaseClusters: async () => failure === "ownership"
            ? [{ id: "synthetic-production-db", name: "synthetic-production", tags: ["production", "pr-2"] }]
            : (failure === "foreign-empty" || failure === "empty-state-ok") ? [] : [owned],
          commandOutput: async (command, args) => {
            if (command === "aws") {
              log("proved-absent|" + pr);
              return JSON.stringify({ Name: bucket, Prefix: key, KeyCount: 0, IsTruncated: false });
            }
            log([command, ...args].join(" "));
            if (args.includes("import")) throw new Error("Fixture observed unexpected import");
            if (args[1] === "plan") {
              if (!args.includes("-lock=true") || !args.includes("-destroy")) throw new Error("Unlocked or wrong plan");
              writeFileSync(args.at(-1).slice(5), String(backendSerial));
              return "";
            }
            if (args[1] === "show") return JSON.stringify({
              format_version: "1.2", complete: true, errored: false,
              ...(failure === "empty-state-ok" ? {} : { resource_changes: [{
                address: "digitalocean_database_cluster.postgres", mode: "managed", type: "digitalocean_database_cluster",
                name: "postgres", provider_name: "registry.terraform.io/digitalocean/digitalocean",
                change: { actions: ["delete"], before: owned, after: null },
              }] }),
            });
            if (args[1] === "apply") {
              if (!args.includes("-lock=true")) throw new Error("Unlocked apply");
              if (failure === "stale-plan") backendSerial++;
              if (Number(readFileSync(args.at(-1), "utf8")) !== backendSerial) {
                log("backend-rejected-stale-plan|" + pr);
                throw new Error("synthetic-private-provider-body");
              }
              log("applied|" + pr);
              return "";
            }
            if (failure === "unknown-state") throw new Error("synthetic-private-provider-body");
            if (failure === "empty-state-ok") return "";
            const attributes = failure.startsWith("foreign")
              ? { id: "synthetic-foreign", name: "chase-sets-staging-postgres" }
              : applying && failure === "changed-state" ? { ...owned, id: "synthetic-state-replacement" } : owned;
            return JSON.stringify({ version: 4, lineage: "synthetic-state", serial: backendSerial, resources: [
              { mode: "managed", type: "digitalocean_database_cluster", name: "postgres", instances: [{ attributes }] },
            ] });
          },
        };
        process.exitCode = applying
          ? Number((await applyPreviewDestroyPlan(options, dependencies)) !== null)
          : Number((await importPreviewDatabaseClusterIntoTerraformState(options, dependencies)).result !== "success");
      ' "$command" "$pr"
      return $?
    fi`,
    'if [ "$command" = "infrastructure/digitalocean/platform/main.tf" ] && [ "$FIXTURE_FAILURE" = disable ]; then return 1; fi',
    'if [ "$pr" = 2 ]; then case "$command:$FIXTURE_FAILURE" in destroy-dns:dns|import-database:import|apply-destroy-plan:destroy|retire-state:retire) return 1;; esac; fi',
    'if [ "$command" = retire-state ] && [ "$cleanup" != true ]; then return 1; fi',
    "return 0",
    "}",
    "pnpm() {",
    'if [ "$FIXTURE_FAILURE" = namespace ] && [[ "$*" = *"chase-sets-pr-2"* ]]; then return 1; fi',
    "return 0",
    "}",
    "terraform() {",
    '[[ "$*" =~ -backend-config=key=platform/previews/pr-([0-9]+)[.]tfstate ]] || return 8',
    'local pr="${BASH_REMATCH[1]}"',
    'printf "init|%s\\n" "$pr" >> "$FIXTURE_ROOT/commands.log"',
    'if [ "$FIXTURE_FAILURE" = init ] && [ "$pr" = 2 ]; then return 1; fi',
    'printf "%s\\n" "$pr" > "$FIXTURE_ROOT/initialized-pr"',
    "return 0",
    "}",
    "set +e",
    "prior_failed=0",
  ];
  for (const [index, name] of names.entries()) {
    const gate = step("destroy-preview", name).if;
    const unconditional = gate === "always()" || !gate.includes("success()");
    shell.push(
      `if [ "${eventName}" = schedule ] || [ "$prior_failed" = 0 ] || [ "${unconditional}" = true ]; then`,
      "(",
      renderCleanupStep(name, rootPath, targetFile, {
        "${{ github.event_name }}": eventName,
        "${{ matrix.pr_number }}": "2",
        "${{ steps.preview-context.outcome }}": contextOutcome,
      }),
      ")",
      "status=$?",
      `printf '${index}|%s\\n' "$status" >> "${rootPath}/statuses.log"`,
      '[ "$status" = 0 ] || prior_failed=1',
      "fi",
      `if [ -f "${rootPath}/github-env" ]; then set -a; source "${rootPath}/github-env"; set +a; fi`,
    );
  }
  const shellPath = `${rootPath}/workflow.sh`;
  try {
    writeFileSync(shellPath, shell.join("\n"));
    const result = spawnSync(bashLauncher, [shellPath], {
      cwd: root,
      env: { ...process.env, GITHUB_OUTPUT: `${rootPath}/github-output`, GITHUB_REPOSITORY: "chase-sets/chase-sets" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(path.join(root, "runner")).filter((entry) => entry.startsWith("preview-destroy-"))).toEqual([]);
    expect(result.stderr).not.toContain("synthetic-private-provider-body");
    return {
      commands: readFileSync(path.join(root, "commands.log"), "utf8").trim().split(/\r?\n/),
      statuses: readFileSync(path.join(root, "statuses.log"), "utf8").trim().split(/\r?\n/),
      environment: readFileSync(path.join(root, "github-env"), { encoding: "utf8", flag: "a+" }),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("scheduled preview cleanup batching", () => {
  it("initializes the exact preview key only immediately before import and destroy", () => {
    const result = executeCleanup();
    expect(result.commands.filter((line) => /^(init|import-database|apply-destroy-plan)\|/.test(line))).toEqual([
      ...[1, 2, 3].flatMap((number) => [`init|${number}`, `import-database|${number}|`]),
      ...[1, 2, 3].flatMap((number) => [`init|${number}`, `apply-destroy-plan|${number}|`]),
    ]);
  });

  it.each(["empty-state-ok", "owned-state-ok"])("destroys with %s on the same backend without import", (fixture) => {
    const result = executeCleanup({ failure: fixture });
    const proof = result.commands.indexOf("apply-destroy-plan|2|");
    expect(proof).toBeGreaterThan(result.commands.indexOf("import-database|2|"));
    expect(result.commands.slice(proof, result.commands.indexOf("applied|2") + 1)).toEqual([
      "apply-destroy-plan|2|",
      "terraform -chdir=infrastructure/digitalocean/platform state pull",
      ...(fixture === "empty-state-ok" ? ["proved-absent|2"] : []),
      expect.stringMatching(/ plan -destroy -input=false -lock=true -out=.*destroy\.tfplan$/),
      expect.stringMatching(/ show -json .*destroy\.tfplan$/),
      "terraform -chdir=infrastructure/digitalocean/platform state pull",
      ...(fixture === "empty-state-ok" ? ["proved-absent|2"] : []),
      expect.stringMatching(/ apply -input=false -lock=true .*destroy\.tfplan$/),
      "applied|2",
    ]);
    expect(result.commands).not.toContainEqual(expect.stringMatching(/^terraform .* import /));
    expect(result.commands).toContain("retire-state|2|true");
  });

  it.each(["ownership", "foreign", "foreign-empty", "unknown-state", "changed-state", "stale-plan"])(
    "records %s as a failure without Terraform import or destroy for that PR",
    (failure) => {
      const result = executeCleanup({ failure });
      expect(result.commands).toContain("import-database|2|");
      if (["changed-state", "stale-plan"].includes(failure)) expect(result.commands).toContain("apply-destroy-plan|2|");
      else expect(result.commands).not.toContain("apply-destroy-plan|2|");
      if (failure === "stale-plan") expect(result.commands).toContain("backend-rejected-stale-plan|2");
      if (failure === "changed-state")
        expect(result.commands.filter((line) => line.includes(" plan -destroy "))).toHaveLength(2);
      expect(result.commands).not.toContainEqual(expect.stringMatching(/^terraform .* import /));
      expect(result.commands.join("\n")).not.toContain("synthetic-production-db");
      expect(result.commands.filter((line) => line.startsWith("applied|"))).toEqual(["applied|1", "applied|3"]);
      expect(result.commands).toContain("retire-state|2|false");
      expect(result.statuses).toContain("5|1");
    },
  );

  it.each(["dns", "namespace", "init", "import", "destroy", "retire"])(
    "executes the full scheduled cleanup sequence with a PR 2 %s failure",
    (failure) => {
      const result = executeCleanup({ failure });
      expect(result.commands.filter((line) => line.startsWith("retire-state|"))).toEqual([
        "retire-state|1|true",
        `retire-state|2|${failure === "retire" ? "true" : "false"}`,
        "retire-state|3|true",
      ]);
      expect(result.statuses).toContain("5|1");
      expect(result.environment).toContain("PREVIEW_BATCH_FAILED=1");
      if (["dns", "namespace", "destroy", "retire"].includes(failure)) {
        expect(result.commands.filter((line) => line.startsWith("apply-destroy-plan|"))).toEqual([
          "apply-destroy-plan|1|",
          "apply-destroy-plan|2|",
          "apply-destroy-plan|3|",
        ]);
      }
    },
  );

  it.each(["workflow_dispatch", "closed-pr-recheck", "idle-draft-recheck", "schedule"])(
    "executes the %s caller target shape through the same retirement guard",
    (caller) => {
      // The two re-check modes continue as ordinary dispatch targets after admission.
      const eventName = caller.endsWith("-recheck") ? "workflow_dispatch" : caller;
      const result = executeCleanup({ eventName });
      expect(result.commands.filter((line) => line.startsWith("retire-state|"))).toEqual(
        eventName === "schedule"
          ? ["retire-state|1|true", "retire-state|2|true", "retire-state|3|true"]
          : ["retire-state|2|true"],
      );
      expect(result.statuses).toContain("5|0");
      const refused = executeCleanup({ eventName, failure: "dns" });
      expect(refused.commands).toContain("retire-state|2|false");
      expect(refused.statuses).toContain("5|1");
    },
  );

  it("refuses every retirement target when Kubernetes context failed", () => {
    const result = executeCleanup({ contextOutcome: "failure" });
    expect(result.commands.filter((line) => line.startsWith("retire-state|"))).toEqual([
      "retire-state|1|false",
      "retire-state|2|false",
      "retire-state|3|false",
    ]);
    expect(result.statuses).toContain("5|1");
  });

  it("preserves scheduled destroy and manual skip semantics after disable failure", () => {
    const scheduled = executeCleanup({ failure: "disable" });
    expect(scheduled.commands.filter((line) => line.startsWith("apply-destroy-plan|"))).toEqual([
      "apply-destroy-plan|1|",
      "apply-destroy-plan|2|",
      "apply-destroy-plan|3|",
    ]);
    expect(scheduled.commands.filter((line) => line.startsWith("retire-state|"))).toEqual([
      "retire-state|1|false",
      "retire-state|2|false",
      "retire-state|3|false",
    ]);
    expect(scheduled.statuses).toEqual(expect.arrayContaining(["2|1", "3|1", "5|1"]));
    const dispatched = executeCleanup({ eventName: "workflow_dispatch", failure: "disable" });
    expect(dispatched.statuses).toContain("2|1");
    expect(dispatched.statuses.some((line) => line.startsWith("3|") || line.startsWith("4|"))).toBe(false);
    expect(dispatched.commands).toContain("retire-state|2|false");
  });

  it("executes every artifact-backed batch from the 1,260-target record", () => {
    const targets = fixtureTargets(1260);
    const batches = cleanupBatchesForTargets(targets);
    const recordDir = mkdtempSync(path.join(tmpdir(), "preview-cleanup-batches-"));
    roots.push(recordDir);
    const artifactDir = path.join(recordDir, "artifacts/release-health");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(
      path.join(artifactDir, "platform-preview-cleanup-sweep.json"),
      JSON.stringify(syntheticDiscoveryRecord(batches)),
    );

    const script = nodeHereDoc(step("resolve-targets", "Resolve preview worker matrix").run).replace(
      /^import.*\n/gm,
      "",
    );
    const result = runNode(
      `
      import { readFileSync } from "node:fs";
      import { cleanupMatrixForTargets, DIGITALOCEAN_PREVIEW_CLEANUP_SWEEP_VERSION, PREVIEW_CLEANUP_BATCH_SIZE } from ${JSON.stringify(sweepModule)};
      function expand() { ${script} }
      for (let index = 0; index < 40; index++) {
        process.env.CLEANUP_TARGET = JSON.stringify({ batch_index: index, batch_count: 40, checkout_ref: process.env.GITHUB_SHA, image_sha: process.env.GITHUB_SHA });
        expand();
      }`,
      {
        cwd: recordDir,
        env: { EVENT_NAME: "schedule", GITHUB_REPOSITORY: syntheticRepository, GITHUB_SHA: closedHead },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const resolved = result.stdout
      .trim()
      .split(/\r?\n/)
      .flatMap((row) => JSON.parse(row.slice("matrix=".length)).include.map((target) => target.pr_number));
    expect(resolved).toEqual(targets.map((target) => target.prNumber));
    expect(new Set(resolved).size).toBe(1260);

    const outOfRange = expandBatch(recordDir, 40, 40);
    expect(outOfRange.status).not.toBe(0);
    expect(outOfRange.stderr).toContain("Invalid preview cleanup targets");
  });

  it("executes workflow import and destroy loops with the batched cleanup inputs", () => {
    const targets = fixtureTargets(5);
    const expected = cleanupMatrixForTargets(targets, { checkoutRef: "main", imageSha: "abc123" }).include;
    const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-loop-"));
    const rootPath = root.replaceAll("\\", "/");
    const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
    const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
    const importRun = step("destroy-preview", "Import live preview database cluster into cleanup state")
      .run.replaceAll("${{ steps.batch-targets.outputs.target_file }}", targetFile)
      .replaceAll("$RUNNER_TEMP", `${rootPath}/runner`)
      .replaceAll("$GITHUB_ENV", `${rootPath}/github-env`)
      .replaceAll("${{ matrix.image_sha }}", "abc123");
    const destroyRun = step("destroy-preview", "Terraform destroy")
      .run.replaceAll("${{ steps.batch-targets.outputs.target_file }}", targetFile)
      .replaceAll("$RUNNER_TEMP", `${rootPath}/runner`)
      .replaceAll("$GITHUB_ENV", `${rootPath}/github-env`)
      .replaceAll("${{ matrix.image_sha }}", "abc123");
    const shell = [
      "set -euo pipefail",
      `export RUNNER_TEMP="${rootPath}/runner" GITHUB_ENV="${rootPath}/github-env" PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
      `mkdir -p "${rootPath}/bin" "${rootPath}/runner"`,
      `cat > "${rootPath}/bin/terraform" <<'EOF'`,
      "#!/usr/bin/env bash",
      `printf 'TERRAFORM|%s|%s|%s\\n' "$TF_VAR_preview_identifier" "$TF_VAR_platform_image_tag" "$*" >> "${rootPath}/commands.log"`,
      "exit 0",
      "EOF",
      `cat > "${rootPath}/bin/node" <<'EOF'`,
      "#!/usr/bin/env bash",
      `printf 'NODE|%s|%s|%s\\n' "$TF_VAR_preview_identifier" "$TF_VAR_platform_image_tag" "$*" >> "${rootPath}/commands.log"`,
      "exit 0",
      "EOF",
      `chmod +x "${rootPath}/bin/terraform" "${rootPath}/bin/node"`,
      `printf '1\\n2\\n3\\n4\\n5\\n' > "${targetFile}"`,
      importRun,
      destroyRun,
      `cat "${rootPath}/commands.log"`,
    ].join("\n");
    const shellPath = `${rootPath}/workflow.sh`;
    try {
      writeFileSync(shellPath, shell);
      const result = spawnSync(bashLauncher, [shellPath], { cwd: repoRoot, encoding: "utf8", timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      const log = readFileSync(path.join(root, "commands.log"), "utf8");
      for (const target of expected) {
        const prNumber = target.pr_number;
        expect(log).toContain(`--cluster-name ${target.expected_database_cluster_name}`);
        expect(log).toContain(`-backend-config=key=platform/previews/pr-${prNumber}.tfstate`);
        expect(log).toContain(`|pr-${prNumber}|`);
        expect(log).toContain(`pr-${prNumber}-abc123`);
      }
      expect(log.match(/-backend-config=key=platform\/previews\/pr-[1-5]\.tfstate/g)).toHaveLength(10);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses only the pinned workflow commit for a single preview target", () => {
    expect(workflow().jobs["discover-preview-cleanup"].if).toBe(
      "(github.event_name == 'schedule' && github.event.schedule == '17 10 * * *') || github.event_name == 'workflow_dispatch'",
    );
    const resolve = step("discover-preview-cleanup", "Resolve cleanup targets");
    expect(resolve.env.CHECKOUT_REF).toBe("${{ github.sha }}");
    const script = nodeHereDoc(resolve.run);
    const commit = "c".repeat(40);
    const output = runNode(script, {
      cwd: repoRoot,
      env: {
        EVENT_NAME: "workflow_dispatch",
        DISPATCH_PR_NUMBER: "123",
        CHECKOUT_REF: commit,
        IMAGE_SHA: commit,
      },
    });
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout.match(/matrix=(.*)/)?.[1] ?? "null").include).toEqual([
      {
        pr_number: 123,
        checkout_ref: commit,
        image_sha: commit,
        expected_database_cluster_name: "chase-sets-pr-123-postgres",
      },
    ]);
  });

  it.each(["pull_request", "pull_request_target", "workflow_run"])(
    "refuses a direct single target from %s",
    (event) => {
      const script = nodeHereDoc(step("discover-preview-cleanup", "Resolve cleanup targets").run);
      const output = runNode(script, {
        cwd: repoRoot,
        env: {
          EVENT_NAME: event,
          PULL_REQUEST_NUMBER: "123",
          DISPATCH_PR_NUMBER: "123",
          CHECKOUT_REF: "c".repeat(40),
          IMAGE_SHA: "c".repeat(40),
        },
      });
      expect(output.status).not.toBe(0);
      expect(output.stdout).toBe("");
      expect(output.stderr).toContain("Single-PR preview cleanup requires a workflow dispatch.");
    },
  );

  it.each([
    ["Import live preview database cluster into cleanup state", "before-import"],
    ["Terraform destroy", "before-destroy"],
  ])("reports only safe init progress for %s and continues later targets", (stepName, operation) => {
    const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-loop-"));
    const rootPath = root.replaceAll("\\", "/");
    const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
    const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
    const workflowRun = renderCleanupStep(stepName, rootPath, targetFile);
    const privateOutput = "synthetic private backend URL and credential";
    const shell = [
      "set -uo pipefail",
      `export PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
      `mkdir -p "${rootPath}/bin" "${rootPath}/runner"`,
      `: > "${rootPath}/github-env"`,
      `node() { printf '%s\\n' "$*" >> "${rootPath}/node.log"; }`,
      `cat > "${rootPath}/bin/terraform" <<'EOF'`,
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${rootPath}/terraform.log"`,
      'case "$*" in',
      `  *pr-2.tfstate*) printf '%s\\n' 'Initializing the backend...' 'Initializing provider plugins...' '${privateOutput}'; exit 7;;`,
      `  *pr-4.tfstate*) printf '%s\\n' 'Initializing the backend... ${privateOutput}'; exit 9;;`,
      "esac",
      `printf '%s\\n' '${privateOutput}'`,
      "exit 0",
      "EOF",
      `chmod +x "${rootPath}/bin/terraform"`,
      `printf '1\\n2\\n3\\n4\\n5\\n' > "${targetFile}"`,
      "(",
      workflowRun,
      ")",
      "workflow_status=$?",
      `printf 'WORKFLOW_STATUS=%s\\n' "$workflow_status"`,
      `printf 'TERRAFORM_LOG_BEGIN\\n'; cat "${rootPath}/terraform.log"`,
      `printf 'GITHUB_ENV_BEGIN\\n'; cat "${rootPath}/github-env"`,
      `printf 'FAILED_TARGETS_BEGIN\\n'; cat "${rootPath}/runner/preview-cleanup-failed-targets"`,
    ].join("\n");
    const shellPath = `${rootPath}/workflow.sh`;
    try {
      writeFileSync(shellPath, shell);
      const result = spawnSync(bashLauncher, [shellPath], { cwd: repoRoot, encoding: "utf8", timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("WORKFLOW_STATUS=1");
      expect(result.stdout.match(/pr-[1-5]\.tfstate/g)).toEqual([
        "pr-1.tfstate",
        "pr-2.tfstate",
        "pr-3.tfstate",
        "pr-4.tfstate",
        "pr-5.tfstate",
      ]);
      if (operation !== "before-destroy") expect(result.stdout).toContain("PREVIEW_BATCH_FAILED=1");
      expect(result.stdout).toMatch(/FAILED_TARGETS_BEGIN\n2\n4\n/);
      expect(result.stderr.trim().split("\n")).toEqual([
        `Preview Terraform initialization failed for PR 2 (operation=${operation}, exit=7, last-phase=provider-plugins).`,
        `Preview Terraform initialization failed for PR 4 (operation=${operation}, exit=9, last-phase=not-reported).`,
      ]);
      expect(result.stdout + result.stderr).not.toContain(privateOutput);
      const commands = readFileSync(path.join(root, "node.log"), "utf8");
      expect([...commands.matchAll(/--pr-number (\d+)/g)].map((match) => match[1])).toEqual(["1", "3", "5"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["Delete preview DNS records", "Delete preview Kubernetes namespace"])(
    "records %s failures in the retirement-only ledger",
    (stepName) => {
      const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-ledger-"));
      const rootPath = root.replaceAll("\\", "/");
      const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
      const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
      const run = renderCleanupStep(stepName, rootPath, targetFile);
      const retire = renderCleanupStep("Retire empty preview Terraform state", rootPath, targetFile);
      const shell = [
        "set -uo pipefail",
        `export RUNNER_TEMP="${rootPath}/runner" GITHUB_ENV="${rootPath}/github-env" PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
        `mkdir -p "${rootPath}/bin" "${rootPath}/runner"`,
        `printf '1\\n2\\n3\\n' > "${targetFile}"`,
        `cat > "${rootPath}/bin/node" <<'EOF'`,
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$*" >> "${rootPath}/node.log"`,
        'case "$*" in *"--pr-number 2"*) if [[ "$*" != *"retire-state"* ]]; then exit 1; fi;; esac',
        "exit 0",
        "EOF",
        `chmod +x "${rootPath}/bin/node"`,
        `cat > "${rootPath}/bin/pnpm" <<'EOF'`,
        "#!/usr/bin/env bash",
        'case "$*" in *"chase-sets-pr-2"*) exit 1;; esac',
        "exit 0",
        "EOF",
        `chmod +x "${rootPath}/bin/pnpm"`,
        `(${run}) || dns_status=$?`,
        `source "${rootPath}/github-env" 2>/dev/null || true`,
        `(${retire})`,
      ].join("\n");
      const shellPath = `${rootPath}/workflow.sh`;
      try {
        writeFileSync(shellPath, shell);
        const result = spawnSync(bashLauncher, [shellPath], { cwd: repoRoot, encoding: "utf8", timeout: 30_000 });
        expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(1);
        expect(readFileSync(path.join(root, "runner/preview-cleanup-incomplete-targets"), "utf8")).toContain("2");
        expect(readFileSync(path.join(root, "node.log"), "utf8")).toMatch(
          /retire-state --pr-number 2 --cleanup-succeeded false/,
        );
        expect(readFileSync(path.join(root, "node.log"), "utf8")).toMatch(
          /retire-state --pr-number 1 --cleanup-succeeded true/,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("runs Terraform destroy for a DNS or namespace failure while retirement still refuses that target", () => {
    const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-destroy-"));
    const rootPath = root.replaceAll("\\", "/");
    const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
    const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
    const destroy = renderCleanupStep("Terraform destroy", rootPath, targetFile);
    const shell = [
      "set -uo pipefail",
      `export RUNNER_TEMP="${rootPath}/runner" GITHUB_ENV="${rootPath}/github-env" PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
      `mkdir -p "${rootPath}/bin" "${rootPath}/runner"`,
      `printf '1\\n2\\n3\\n' > "${targetFile}"`,
      `printf '2\\n' > "${rootPath}/runner/preview-cleanup-incomplete-targets"`,
      `: > "${rootPath}/runner/preview-cleanup-failed-targets"`,
      `cat > "${rootPath}/bin/terraform" <<'EOF'`,
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${rootPath}/terraform.log"`,
      "exit 0",
      "EOF",
      `chmod +x "${rootPath}/bin/terraform"`,
      'node() { printf "%s\\n" "$*" >> "$RUNNER_TEMP/../terraform.log"; }',
      `(${destroy})`,
    ].join("\n");
    const shellPath = `${rootPath}/workflow.sh`;
    try {
      writeFileSync(shellPath, shell);
      const result = spawnSync(bashLauncher, [shellPath], { cwd: repoRoot, encoding: "utf8", timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      const log = readFileSync(path.join(root, "terraform.log"), "utf8");
      expect(log.match(/apply-destroy-plan/g)).toHaveLength(3);
      expect(log).toContain("key=platform/previews/pr-2.tfstate");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "Disable stateful destroy guard for approved preview cleanup",
    "Import live preview database cluster into cleanup state",
  ])("keeps %s red when its command fails", (stepName) => {
    const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-step-failure-"));
    const rootPath = root.replaceAll("\\", "/");
    const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
    const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
    const run = renderCleanupStep(stepName, rootPath, targetFile);
    const shell = [
      "set -uo pipefail",
      `export RUNNER_TEMP="${rootPath}/runner" GITHUB_ENV="${rootPath}/github-env" PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
      `mkdir -p "${rootPath}/bin" "${rootPath}/runner"`,
      `printf '1\\n2\\n3\\n' > "${targetFile}"`,
      `cat > "${rootPath}/bin/node" <<'EOF'`,
      "#!/usr/bin/env bash",
      'case "$*" in *"disable-terraform-prevent-destroy"*) exit 1;; *"import-database --pr-number 2"*) exit 1;; esac',
      "exit 0",
      "EOF",
      `chmod +x "${rootPath}/bin/node"`,
      `cat > "${rootPath}/bin/terraform" <<'EOF'`,
      "#!/usr/bin/env bash",
      "exit 0",
      "EOF",
      `chmod +x "${rootPath}/bin/terraform"`,
      `set +e; (${run}); status=$?; set -e; printf 'STATUS=%s\\n' "$status"`,
    ].join("\n");
    const shellPath = `${rootPath}/workflow.sh`;
    try {
      writeFileSync(shellPath, shell);
      const result = spawnSync(bashLauncher, [shellPath], { cwd: repoRoot, encoding: "utf8", timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("STATUS=1");
      expect(readFileSync(path.join(root, "github-env"), "utf8")).toContain("PREVIEW_BATCH_FAILED=1");
      const ledger = stepName.startsWith("Disable") ? "incomplete" : "failed";
      expect(readFileSync(path.join(root, `runner/preview-cleanup-${ledger}-targets`), "utf8")).toContain("2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("continues retirement after one target fails and preserves aggregate failure", () => {
    const root = mkdtempSync(path.join(tmpdir(), "preview-cleanup-retirement-"));
    const rootPath = root.replaceAll("\\", "/");
    const bashRoot = rootPath.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
    const targetFile = `${rootPath}/runner/preview-cleanup-targets`;
    const retire = renderCleanupStep("Retire empty preview Terraform state", rootPath, targetFile);
    const shell = [
      "set -uo pipefail",
      `export RUNNER_TEMP="${rootPath}/runner" GITHUB_ENV="${rootPath}/github-env" PATH="${bashRoot}/bin:/usr/bin:/bin:/mingw64/bin"`,
      `mkdir -p "${rootPath}/bin" "${rootPath}/runner"`,
      `printf '1\\n2\\n3\\n' > "${targetFile}"`,
      `cat > "${rootPath}/bin/node" <<'EOF'`,
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${rootPath}/node.log"`,
      'case "$*" in *"retire-state --pr-number 2"*) exit 1;; esac',
      "exit 0",
      "EOF",
      `chmod +x "${rootPath}/bin/node"`,
      `set +e; (${retire}); status=$?; set -e; printf 'STATUS=%s\\n' "$status"`,
    ].join("\n");
    const shellPath = `${rootPath}/workflow.sh`;
    try {
      writeFileSync(shellPath, shell);
      const result = spawnSync(bashLauncher, [shellPath], { cwd: repoRoot, encoding: "utf8", timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("STATUS=1");
      const log = readFileSync(path.join(root, "node.log"), "utf8");
      expect(log).toMatch(/retire-state --pr-number 1/);
      expect(log).toMatch(/retire-state --pr-number 2/);
      expect(log).toMatch(/retire-state --pr-number 3/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps empty discovery as a successful no-op with no destroy matrix", () => {
    const parsed = workflow();
    const discover = parsed.jobs["discover-preview-cleanup"];
    const destroy = parsed.jobs["destroy-preview"];
    expect(destroy.if).toBe("needs.discover-preview-cleanup.outputs.target_count != '0'");
    expect(cleanupMatrixForBatches([])).toEqual({ include: [] });
    expect(discover.outputs.target_count).toBe("${{ steps.targets.outputs.target_count }}");
    expect(discover.outputs.result).toBe("${{ steps.targets.outputs.result }}");
  });

  it("passes only the named inputs used by the preview cleanup worker", () => {
    const caller = workflow().jobs["destroy-preview"];
    const cleanupWorker = worker();
    const names = [
      "CHASE_SETS_DISCORD_INVITE_URL",
      "DIGITALOCEAN_ACCESS_TOKEN",
      "EASYPOST_API_KEY",
      "PLATFORM_ADMIN_EMAIL",
      "PLATFORM_ADMIN_PASSWORD",
      "PLATFORM_INTERNAL_AUTH_SECRET",
      "SPACES_ACCESS_ID",
      "SPACES_SECRET_KEY",
      "STRIPE_CONNECT_WEBHOOK_SECRET",
      "STRIPE_PUBLISHABLE_KEY",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "VOYAGE_API_KEY",
    ];
    const optional = new Set(["STRIPE_CONNECT_WEBHOOK_SECRET", "VOYAGE_API_KEY"]);
    const destroy = cleanupWorker.jobs["destroy-preview"];
    const used = [
      ...new Set([...JSON.stringify(destroy).matchAll(/\bsecrets\.([A-Z0-9_]+)\b/g)].map((match) => match[1])),
    ];
    expect(used.sort()).toEqual(names);
    expect(caller.secrets).toEqual(Object.fromEntries(names.map((name) => [name, `\${{ secrets.${name} }}`])));
    expect(cleanupWorker.on.workflow_call.secrets).toEqual(
      Object.fromEntries(names.map((name) => [name, { required: !optional.has(name) }])),
    );
    expect(cleanupWorker.jobs["destroy-preview"].environment).toBe("preview");
    expect(cleanupWorker.jobs["resolve-targets"].environment).toBeUndefined();
  });

  it("guards Terraform phases, bounds worker fan-out, and carries import identity", () => {
    const caller = workflow().jobs["destroy-preview"];
    const destroy = worker().jobs["destroy-preview"];
    expect(destroy["timeout-minutes"]).toBe(45);
    expect(caller.uses).toBe("./.github/workflows/platform-preview-cleanup-worker.yml");
    expect(caller.strategy).toMatchObject({ "max-parallel": 2, "fail-fast": false });
    expect(destroy.strategy).toMatchObject({ "max-parallel": 1, "fail-fast": false });
    expect(destroy.concurrency.group).toBe("${{ format('platform-preview-pr-{0}', matrix.pr_number) }}");
    for (const name of [
      "Disable stateful destroy guard for approved preview cleanup",
      "Import live preview database cluster into cleanup state",
      "Terraform destroy",
    ]) {
      expect(step("destroy-preview", name).if).toBe(
        "${{ !cancelled() && steps.batch-targets.outcome == 'success' && steps.batch-targets.outputs.target_file != '' && (github.event_name == 'schedule' || success()) }}",
      );
    }
    expect(step("destroy-preview", "Import live preview database cluster into cleanup state").run).toContain(
      'TF_VAR_preview_identifier="pr-${pr_number}" node scripts/digitalocean-preview-cleanup-sweep.mjs import-database',
    );
    for (const name of ["Delete preview DNS records", "Delete preview Kubernetes namespace"]) {
      expect(step("destroy-preview", name).if).toBe(
        "always() && steps.batch-targets.outcome == 'success' && steps.batch-targets.outputs.target_file != ''",
      );
    }
    const steps = destroy.steps.map(({ name }) => name).filter(Boolean);
    expect(steps.indexOf("Configure preview Kubernetes context")).toBeLessThan(
      steps.indexOf("Resolve cleanup target numbers"),
    );
    expect(steps.indexOf("Resolve cleanup target numbers")).toBeLessThan(steps.indexOf("Delete preview DNS records"));
    expect(steps).not.toContain("Terraform init");
    expect(steps.indexOf("Disable stateful destroy guard for approved preview cleanup")).toBeLessThan(
      steps.indexOf("Import live preview database cluster into cleanup state"),
    );
  });

  it("records per-target cleanup failures before the shared retirement guard", () => {
    const source = readFileSync(workerPath, "utf8");
    const retirement = step("destroy-preview", "Retire empty preview Terraform state");
    expect(retirement.if).toBe(
      "${{ !cancelled() && steps.batch-targets.outcome == 'success' && steps.batch-targets.outputs.target_file != '' }}",
    );
    expect(retirement.run).toContain('grep -Fxq "$pr_number" "$failed_targets"');
    expect(retirement.run).toContain('grep -Fxq "$pr_number" "$incomplete_targets"');
    expect(retirement.run).toContain('--cleanup-succeeded "$cleanup_succeeded"');
    expect(retirement.run).toContain('--out "$record_path"');
    expect(source).toContain('echo "$pr_number" >> "$RUNNER_TEMP/preview-cleanup-incomplete-targets"');
    expect(step("destroy-preview", "Upload preview state retirement record").if).toBe("always()");
  });

  it("keeps all managed-postgres secret-ingress anchors aligned with the workflow", () => {
    const manifest = JSON.parse(readFileSync(authorityPath, "utf8"));
    const anchors = new Set(
      manifest.grants
        .filter(
          (grant) =>
            grant.file === ".github/workflows/platform-preview-cleanup-worker.yml" &&
            grant.jobId === "destroy-preview" &&
            grant.stepAnchor.startsWith("name:"),
        )
        .map((grant) => grant.stepAnchor),
    );
    expect(anchors).toEqual(
      new Set([
        "name:Delete preview DNS records#9",
        "name:Configure Git defaults#1",
        "name:Install dependencies#6",
        "name:Configure preview Kubernetes context#7",
        "name:Delete preview Kubernetes namespace#10",
        "name:Disable stateful destroy guard for approved preview cleanup#11",
        "name:Import live preview database cluster into cleanup state#12",
        "name:Terraform destroy#13",
        "name:Retire empty preview Terraform state#14",
      ]),
    );
  });
});
