import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadImageSources, mirrorReference } from "../ci-image-sources.mjs";
import { repoRoot } from "../lib/repo.mjs";

const workflowsRoot = path.join(repoRoot, ".github", "workflows");
// #9230: the builder steps run exactly this pinned mirror builder on
// the host network (which inherits the blocked Docker Hub hosts).
const mirroredBuilderDriverOpts = `image=${mirrorReference(
  loadImageSources().find((source) => source.id === "buildkit"),
)}\nnetwork=host\n`;
// #9230: the Docker Hub guard and its helper load from one immutable trusted
// main commit, never from target_sha. The literal is written out here on
// purpose; scripts/check-github-actions-runtime.mjs keeps its own exact
// reference exception for the same pin, so a pin change updates both.
const trustedBlockDockerHubAction =
  "chase-sets/chase-sets/.github/actions/block-docker-hub@9763ba0932d3904493e02ba6cb1df9d5133626d9";

function workflowDocuments() {
  return readdirSync(workflowsRoot)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .map((file) => {
      const relativePath = `.github/workflows/${file}`;
      const text = readFileSync(path.join(repoRoot, relativePath), "utf8");
      return { relativePath, text, workflow: parseYaml(text) };
    });
}

function exactTargetInput(trigger, name) {
  return trigger?.inputs?.[name];
}

function isExactTargetReceiver({ workflow }) {
  const called = workflow.on?.workflow_call;
  return ["target_sha", "expected_base_sha"].every(
    (name) => exactTargetInput(called, name)?.required === true && exactTargetInput(called, name)?.type === "string",
  );
}

const documents = workflowDocuments();
const receivers = documents.filter(isExactTargetReceiver);
const receiver = receivers[0];
const receiverJobs = Object.entries(receiver?.workflow.jobs ?? {});
const receiverJobEntry = receiverJobs.find(([, job]) =>
  job.steps?.some(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/checkout@") &&
      step.with?.ref === "${{ inputs.target_sha }}",
  ),
);
const receiverJob = receiverJobEntry?.[1];
const receiverSteps = receiverJob?.steps ?? [];

function findStepByShape(predicate) {
  const step = receiverSteps.find(predicate);
  if (!step) throw new Error("Expected exact-target workflow step was not found by code shape.");
  return step;
}

const guardShapeViolation = `the Docker Hub guard step must be exactly { uses: ${trustedBlockDockerHubAction} }, with no if, continue-on-error, with or env`;
const guardOrderViolation =
  "the Docker Hub guard must directly follow the inline provenance step, as the second step, and directly precede the sole target checkout";

function isDockerHubGuardLike(step) {
  return (
    (typeof step?.uses === "string" && /block-docker-hub/iu.test(step.uses)) ||
    (typeof step?.run === "string" && /\b(?:docker-hub-hosts|hub-block-preflight|hub-block-canary)\b/u.test(step.run))
  );
}

function isProvenanceStep(step) {
  return (
    step?.env?.TARGET_SHA === "${{ inputs.target_sha }}" &&
    step?.env?.EXPECTED_BASE_SHA === "${{ inputs.expected_base_sha }}"
  );
}

function isCheckoutStep(step) {
  return typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@");
}

// One validator for the real receiver steps and every mutated shape: exactly
// one guard (by action reference or by an inline helper invocation), spelled
// as the literal trusted full-SHA reference with nothing that can skip or
// tolerate it, placed between provenance and the sole checkout so it precedes
// every target-controlled setup, install, render and build step.
function trustedDockerHubGuardViolations(steps) {
  const guards = steps.filter(isDockerHubGuardLike);
  if (guards.length !== 1) return [`expected exactly one Docker Hub guard step, found ${guards.length}`];
  const [guard] = guards;
  const violations = [];
  if (guard.uses !== trustedBlockDockerHubAction || Object.keys(guard).join() !== "uses") {
    violations.push(guardShapeViolation);
  }
  const provenanceIndexes = steps.flatMap((step, index) => (isProvenanceStep(step) ? [index] : []));
  const checkoutIndexes = steps.flatMap((step, index) => (isCheckoutStep(step) ? [index] : []));
  const guardIndex = steps.indexOf(guard);
  if (
    provenanceIndexes.join() !== "0" ||
    checkoutIndexes.length !== 1 ||
    guardIndex !== 1 ||
    checkoutIndexes[0] !== guardIndex + 1
  ) {
    violations.push(guardOrderViolation);
  }
  return violations;
}

function callersOf(receiverPath) {
  const expectedUse = `./${receiverPath}`;
  return documents.flatMap(({ relativePath, workflow }) =>
    Object.entries(workflow.jobs ?? {})
      .filter(([, job]) => job.uses === expectedUse)
      .map(([jobId, job]) => ({ relativePath, workflow, jobId, job })),
  );
}

/** The pull request's own job. The other caller, native-browser.yml, is no check of a pull request. */
const pullRequestCaller = () =>
  callersOf(receiver.relativePath).find(({ relativePath }) => relativePath === ".github/workflows/platform-pr.yml");

function bashExecutable() {
  if (process.platform !== "win32") return "bash";
  const gitExecPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  return path.resolve(gitExecPath, "../../../bin/bash.exe");
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const fixtureRoot = mkdtempSync(path.join(tmpdir(), "exact-target-workflow-"));
const fixtureOrigin = path.join(fixtureRoot, "origin");
let baseSha;
let targetSha;
let unrelatedSha;
let provenanceScript;

beforeAll(() => {
  mkdirSync(fixtureOrigin);
  git(fixtureOrigin, "init", "--initial-branch=main");
  git(fixtureOrigin, "config", "user.email", "exact-target-control@chasesets.test");
  git(fixtureOrigin, "config", "user.name", "Exact Target Control");
  git(fixtureOrigin, "config", "core.autocrlf", "false");

  writeFileSync(path.join(fixtureOrigin, "proof.txt"), "base\n");
  git(fixtureOrigin, "add", "proof.txt");
  git(fixtureOrigin, "commit", "-m", "base");
  baseSha = git(fixtureOrigin, "rev-parse", "HEAD");

  writeFileSync(path.join(fixtureOrigin, "proof.txt"), "target\n");
  git(fixtureOrigin, "add", "proof.txt");
  git(fixtureOrigin, "commit", "-m", "target");
  targetSha = git(fixtureOrigin, "rev-parse", "HEAD");

  git(fixtureOrigin, "switch", "--orphan=unrelated");
  writeFileSync(path.join(fixtureOrigin, "unrelated.txt"), "unrelated\n");
  git(fixtureOrigin, "add", "unrelated.txt");
  git(fixtureOrigin, "commit", "-m", "unrelated");
  unrelatedSha = git(fixtureOrigin, "rev-parse", "HEAD");

  provenanceScript = findStepByShape(
    (step) =>
      step.env?.TARGET_SHA === "${{ inputs.target_sha }}" &&
      step.env?.EXPECTED_BASE_SHA === "${{ inputs.expected_base_sha }}",
  ).run;
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

// The step waits between attempts to fetch; no test needs to.
const withoutWaiting = "sleep() { :; }\n";
/** git, whose fetches with these numbers fail as they do when GitHub refuses a commit for a moment. */
const refusingFetches = (...numbers) =>
  `git() { if [ "$1" = fetch ]; then fetches=$((\${fetches:-0} + 1)); case " ${numbers.join(" ")} " in *" $fetches "*) echo "refused $fetches" >&2; return 128;; esac; fi; command git "$@"; }\n`;

function runProvenance({ target = targetSha, base = baseSha, shell = "" } = {}) {
  const workdir = path.join(fixtureRoot, `run-${randomUUID()}`);
  mkdirSync(workdir);
  const result = spawnSync(bashExecutable(), ["-euo", "pipefail", "-c", withoutWaiting + shell + provenanceScript], {
    cwd: workdir,
    encoding: "utf8",
    env: {
      ...process.env,
      TARGET_SHA: target,
      EXPECTED_BASE_SHA: base,
      REPOSITORY_URL: pathToFileURL(fixtureOrigin).href,
      TRIGGER_EVENT: "pull_request",
      TRIGGER_REF: "refs/pull/1/merge",
      TRIGGER_SHA: "1".repeat(40),
      GITHUB_STEP_SUMMARY: "summary.md",
    },
  });
  return {
    ...result,
    output: `${result.stdout}${result.stderr}`,
    summary: result.status === 0 ? readFileSync(path.join(workdir, "summary.md"), "utf8") : "",
  };
}

describe("exact-target provenance assertions execute from the real workflow block", () => {
  it("accepts two existing immutable commits only when the expected base is an ancestor", () => {
    const result = runProvenance();
    expect(result.status).toBe(0);
    expect(result.output).not.toContain("Invalid Compose target provenance");
    expect(result.summary).toContain(`| target_sha | \`${targetSha}\` |`);
    expect(result.summary).toContain(`| expected_base_sha | \`${baseSha}\` |`);
    expect(result.summary).toContain("The trigger ref and `github.sha` are attribution only");
  });

  it("asks again for a commit that is refused for a moment, and gives up after the third refusal", () => {
    const recovered = runProvenance({ shell: refusingFetches(1, 2) });
    expect(recovered.output).toContain("refused 2");
    expect(recovered.status).toBe(0);

    const refused = runProvenance({ shell: refusingFetches(1, 2, 3) });
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain("refused 3");
    expect(refused.output).toContain("target_sha could not be fetched from the repository");
  });

  it("asks three times for the base commit too", () => {
    const recovered = runProvenance({ shell: refusingFetches(2, 3) });
    expect(recovered.output).toContain("refused 3");
    expect(recovered.status).toBe(0);

    const refused = runProvenance({ shell: refusingFetches(2, 3, 4) });
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain("expected_base_sha could not be fetched from the repository");
  });

  it.each([
    ["missing target_sha", { target: "" }, "target_sha is required and cannot be empty."],
    ["malformed target_sha", { target: "A".repeat(40) }, "target_sha must be a lowercase 40-character"],
    ["multiline target_sha", { target: `${"a".repeat(40)}\n-e` }, "target_sha must be a lowercase 40-character"],
    ["missing expected_base_sha", { base: "" }, "expected_base_sha is required and cannot be empty."],
    [
      "malformed expected_base_sha",
      { base: "not-an-immutable-commit" },
      "expected_base_sha must be a lowercase 40-character",
    ],
    [
      "multiline expected_base_sha",
      { base: `${"b".repeat(40)}\n--help` },
      "expected_base_sha must be a lowercase 40-character",
    ],
    [
      "nonexistent target_sha object",
      { target: "e".repeat(40) },
      "target_sha could not be fetched from the repository",
    ],
    [
      "nonexistent expected_base_sha object",
      { base: "d".repeat(40) },
      "expected_base_sha could not be fetched from the repository",
    ],
    [
      "non-ancestor expected_base_sha",
      { base: () => unrelatedSha },
      "expected_base_sha is not an ancestor of target_sha",
    ],
  ])("negative control: %s reaches its named refusal", (_name, inputs, expectedError) => {
    const resolvedInputs = Object.fromEntries(
      Object.entries(inputs).map(([name, value]) => [name, typeof value === "function" ? value() : value]),
    );
    const result = runProvenance(resolvedInputs);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(expectedError);
  });
});

describe("exact-target extraction and trigger/caller structure", () => {
  it("discovers exactly one receiver by input and checkout shape across the complete workflow surface", () => {
    const totalJobs = documents.reduce(
      (total, document) => total + Object.keys(document.workflow.jobs ?? {}).length,
      0,
    );
    // The Compose stack is booted in one place only: no other job keeps its own copy of these steps.
    const implementationJobs = documents.flatMap(({ relativePath, workflow }) =>
      Object.entries(workflow.jobs ?? {})
        .filter(([, job]) => JSON.stringify(job.steps ?? []).includes("docker-compose.pr-smoke.yml"))
        .map(([jobId]) => ({ relativePath, jobId })),
    );

    console.info(
      `exact-target workflow surface: scanned=${totalJobs}/total=${totalJobs}; receivers=${receivers.length}; implementations=${implementationJobs.length}`,
    );
    expect(receivers).toHaveLength(1);
    expect(receiverJobEntry).toBeDefined();
    expect(implementationJobs).toEqual([{ relativePath: receiver.relativePath, jobId: receiverJobEntry[0] }]);
  });

  it("keeps the surfaces the Compose smoke has to find", () => {
    const smoke = receiverSteps.filter((step) => step.name === "Smoke check");
    expect(smoke).toHaveLength(1);
    expect(smoke[0]["continue-on-error"]).toBeUndefined();
    // Every switch the smoke is given: a surface is dropped, or a new one left out, only by changing this list.
    expect(
      Object.fromEntries(Object.entries(smoke[0].env).filter(([name]) => name.startsWith("SMOKE_REQUIRE_"))),
    ).toEqual({
      SMOKE_REQUIRE_ADMIN: "true",
      SMOKE_REQUIRE_LANDING: "true",
      SMOKE_REQUIRE_SOCIAL_LOGIN: "false",
      SMOKE_REQUIRE_ADMIN_GOOGLE_WORKSPACE_SSO: "false",
      SMOKE_REQUIRE_FULFILLMENT_POSTAGE: "false",
    });
  });

  it("builds on the host network behind the Docker Hub guard, with exact worker boot evidence", () => {
    const builders = receiverSteps.filter((step) => String(step.uses).startsWith("docker/setup-buildx-action@"));
    expect(builders).toHaveLength(2);
    for (const builder of builders) expect(builder.with).toEqual({ "driver-opts": mirroredBuilderDriverOpts });
    expect(trustedDockerHubGuardViolations(receiverSteps)).toEqual([]);
    expect(receiverSteps.filter((step) => step.uses === trustedBlockDockerHubAction)).toHaveLength(1);
    const bootEvidence = receiverSteps.filter((step) => step.name === "Worker registry boot evidence");
    expect(bootEvidence).toEqual([
      {
        name: "Worker registry boot evidence",
        if: "always()",
        run: "docker compose -f docker-compose.pr-smoke.yml logs --no-color platform-worker",
      },
    ]);
    expect(receiverSteps.indexOf(bootEvidence[0])).toBeGreaterThan(
      receiverSteps.findIndex((step) => step.name === "Smoke check"),
    );
    expect(receiverSteps.indexOf(bootEvidence[0])).toBeLessThan(
      receiverSteps.findIndex((step) => step.name === "Compose teardown"),
    );
    // The native Discovery host check runs after the smoke, before the worker's logs.
    const nativeHost = receiverSteps.filter((step) => step.name === "Verify the native Discovery host");
    expect(nativeHost).toEqual([
      {
        name: "Verify the native Discovery host",
        run: 'node ./scripts/compose-native-discovery-host.mjs --status-url http://localhost:18191/internal/workers/status --worker "$COMPOSE_SMOKE_WORKER"',
      },
    ]);
    expect(receiverSteps.indexOf(nativeHost[0])).toBeGreaterThan(
      receiverSteps.findIndex((step) => step.name === "Smoke check"),
    );
    expect(receiverSteps.indexOf(nativeHost[0])).toBeLessThan(receiverSteps.indexOf(bootEvidence[0]));
    // The image build only reads main's saved native hosts, just before it runs.
    const savedHosts = receiverSteps.filter((step) => String(step.uses).startsWith("actions/cache"));
    expect(savedHosts).toEqual([
      {
        uses: "actions/cache/restore@caa296126883cff596d87d8935842f9db880ef25",
        with: {
          path: "${{ runner.temp }}/native-hosts",
          key: "native-hosts-checks-v1-${{ github.sha }}",
          "restore-keys": "native-hosts-checks-v1-",
        },
      },
    ]);
    expect(receiverSteps.indexOf(savedHosts[0]) + 1).toBe(
      receiverSteps.findIndex((step) => step.name === "Build runtime image"),
    );
  });

  const guardIndexIn = (steps) => steps.findIndex(isDockerHubGuardLike);
  const withGuard = (fields) => (steps) => {
    steps[guardIndexIn(steps)] = { uses: trustedBlockDockerHubAction, ...fields };
  };
  const moveGuard = (destination) => (steps) => {
    const [guard] = steps.splice(guardIndexIn(steps), 1);
    steps.splice(destination(steps), 0, guard);
  };
  const firstBuildxIndex = (steps) =>
    steps.findIndex((step) => String(step.uses).startsWith("docker/setup-buildx-action@"));
  const trustedGuardPath = "chase-sets/chase-sets/.github/actions/block-docker-hub";

  it.each([
    ["a target-local reference", withGuard({ uses: "./.github/actions/block-docker-hub" }), guardShapeViolation],
    [
      "an input-derived reference",
      withGuard({ uses: `${trustedGuardPath}@\${{ inputs.target_sha }}` }),
      guardShapeViolation,
    ],
    ["a mutable branch reference", withGuard({ uses: `${trustedGuardPath}@main` }), guardShapeViolation],
    [
      "a different full-SHA reference",
      withGuard({ uses: `${trustedGuardPath}@9763ba0932d3904493e02ba6cb1df9d5133626d8` }),
      guardShapeViolation,
    ],
    [
      "an uppercase SHA spelling",
      withGuard({ uses: `${trustedGuardPath}@9763BA0932D3904493E02BA6CB1DF9D5133626D9` }),
      guardShapeViolation,
    ],
    ["a conditional guard", withGuard({ if: "github.event_name == 'pull_request'" }), guardShapeViolation],
    ["a tolerated guard", withGuard({ "continue-on-error": true }), guardShapeViolation],
    [
      "a missing guard",
      (steps) => {
        steps.splice(guardIndexIn(steps), 1);
      },
      "expected exactly one Docker Hub guard step, found 0",
    ],
    [
      "a duplicate late target-local guard",
      (steps) => {
        steps.splice(firstBuildxIndex(steps), 0, { uses: "./.github/actions/block-docker-hub" });
      },
      "expected exactly one Docker Hub guard step, found 2",
    ],
    [
      "an extra inline helper invocation",
      (steps) => {
        steps.splice(firstBuildxIndex(steps), 0, {
          run: "node ./scripts/ci-image-sources.mjs hub-block-preflight",
        });
      },
      "expected exactly one Docker Hub guard step, found 2",
    ],
    ["a guard before provenance", moveGuard(() => 0), guardOrderViolation],
    [
      "a guard after the target checkout",
      moveGuard((steps) => steps.findIndex(isCheckoutStep) + 1),
      guardOrderViolation,
    ],
    ["a guard after target setup and render", moveGuard(firstBuildxIndex), guardOrderViolation],
  ])("negative control: the Docker Hub guard validator refuses %s", (_name, mutate, expectedViolation) => {
    const steps = structuredClone(receiverSteps);
    mutate(steps);
    expect(trustedDockerHubGuardViolations(steps)).toContain(expectedViolation);
  });

  it("negative control: provenance validates before the sole checkout, which can materialize only target_sha", () => {
    const provenance = findStepByShape(
      (step) =>
        step.env?.TARGET_SHA === "${{ inputs.target_sha }}" &&
        step.env?.EXPECTED_BASE_SHA === "${{ inputs.expected_base_sha }}" &&
        step.run?.includes('[[ "$TARGET_SHA" =~ ^[0-9a-f]{40}$ ]] || {') &&
        step.run?.includes('[[ "$EXPECTED_BASE_SHA" =~ ^[0-9a-f]{40}$ ]] || {') &&
        step.run?.includes('git cat-file -e "${TARGET_SHA}^{commit}"') &&
        step.run?.includes('git cat-file -e "${EXPECTED_BASE_SHA}^{commit}"') &&
        step.run?.includes('git merge-base --is-ancestor "$EXPECTED_BASE_SHA" "$TARGET_SHA"'),
    );
    const checkouts = receiverSteps.filter(
      (step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"),
    );

    expect(checkouts).toHaveLength(1);
    for (const name of ["TARGET_SHA", "EXPECTED_BASE_SHA"]) {
      expect(provenance.run.indexOf(`[[ "$${name}" =~`)).toBeLessThan(provenance.run.indexOf("git init --quiet"));
    }
    expect(receiverSteps.indexOf(provenance)).toBeLessThan(receiverSteps.indexOf(checkouts[0]));
    expect(checkouts[0].with).toEqual({
      ref: "${{ inputs.target_sha }}",
      "fetch-depth": 1,
      "persist-credentials": false,
    });
    expect(receiver.text).not.toContain("inputs.target_sha ||");
    expect(receiver.text).not.toContain("inputs.expected_base_sha ||");
  });

  it("has the complete trigger/caller matrix with one scoped PR caller and no merge-group widening", () => {
    expect(callersOf(receiver.relativePath).map(({ relativePath }) => relativePath)).toEqual([
      ".github/workflows/native-browser.yml",
      ".github/workflows/platform-pr.yml",
    ]);
    const { workflow, jobId, job } = pullRequestCaller();
    expect(Object.hasOwn(workflow.on, "pull_request")).toBe(true);
    expect(Object.hasOwn(workflow.on, "merge_group")).toBe(true);
    expect(jobId).toBe("compose-preview-smoke");
    expect(job.if).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.compose_preview_smoke_required == 'true'",
    );
    expect(job.if).not.toContain("outputs.compose_smoke");
    expect(job.if).not.toContain("!contains(github.event.pull_request.labels.*.name, 'preview')");
    expect(job.needs).toEqual(["change-scope"]);
    expect(job.with).toEqual({
      target_sha: "${{ github.sha }}",
      expected_base_sha: "${{ github.event.pull_request.base.sha }}",
    });
    // Only its callers start it.
    expect(Object.keys(receiver.workflow.on)).toEqual(["workflow_call"]);
    expect(Object.keys(receiver.workflow.on.workflow_call.inputs)).toEqual([
      "target_sha",
      "expected_base_sha",
      "worker",
    ]);
    // A pull request names no worker, so it has the one that is deployed.
    expect(receiver.workflow.on.workflow_call.inputs.worker).toMatchObject({ required: false, default: "node" });

    const matrix = [
      {
        entry: "pull_request",
        runs: "only when the unchanged caller if-expression is true",
        tree: "github.sha",
        terminalRecord: "caller result + reusable job/run conclusion + exact-target summary",
      },
      {
        entry: "merge_group",
        runs: "no (unchanged caller if-expression rejects it)",
        tree: "none",
        terminalRecord: "skipped caller job",
      },
      {
        entry: "workflow_call",
        runs: "yes, with both required immutable inputs",
        tree: "inputs.target_sha",
        terminalRecord: "reusable job/run conclusion + exact-target summary",
      },
    ];
    console.info(`exact-target trigger matrix: ${JSON.stringify(matrix)}`);
    expect(matrix.map(({ entry }) => entry)).toEqual(["pull_request", "merge_group", "workflow_call"]);
  });
});

describe("exact-target terminal behavior and isolation", () => {
  it("prepares every derived env/log diagnostic before image build and keeps diagnostics plus teardown reachable", () => {
    const prepare = findStepByShape(
      (step) => typeof step.run === "string" && step.run.includes("mkdir -p artifacts/compose-smoke/env"),
    );
    const render = findStepByShape(
      (step) => typeof step.run === "string" && step.run.includes("render-env-all --out-dir"),
    );
    const build = findStepByShape((step) => typeof step.run === "string" && step.run.includes("docker buildx build"));
    const serviceStatus = findStepByShape(
      (step) => step.if === "always()" && typeof step.run === "string" && step.run.endsWith(" ps"),
    );
    const teardown = findStepByShape(
      (step) =>
        step.if === "always()" && typeof step.run === "string" && step.run.includes("down --volumes --remove-orphans"),
    );

    const stack = readFileSync(path.join(repoRoot, "docker-compose.pr-smoke.yml"), "utf8");
    const envFiles = [...stack.matchAll(/env_file: [^\n]*\/([a-z-]+\.env)/gu)].map((match) => match[1]);
    expect(envFiles.length).toBeGreaterThan(0);
    for (const envFile of envFiles) {
      expect(prepare.run).toContain(`artifacts/compose-smoke/env/${envFile}`);
    }

    const ingress = findStepByShape(
      (step) => typeof step.run === "string" && step.run.includes("nohup node") && step.run.includes("2>&1 &"),
    );
    const ingressLogs = [...ingress.run.matchAll(/> (artifacts\/[^ ]+\.log) 2>&1/gu)].map((match) => match[1]);
    expect(ingressLogs).toHaveLength(2);
    for (const log of ingressLogs) {
      expect(prepare.run).toContain(log);
    }

    const order = [prepare, render, build].map((step) => receiverSteps.indexOf(step));
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(serviceStatus.if).toBe("always()");
    expect(teardown.if).toBe("always()");
    expect(receiverJob["timeout-minutes"]).toBe(30);
  });

  it("runs the always-run diagnostics and teardown after the boot, in that order", () => {
    const boot = findStepByShape(
      (step) => typeof step.run === "string" && step.run.includes("up --detach --wait --wait-timeout"),
    );
    const serviceStatus = findStepByShape(
      (step) => step.if === "always()" && typeof step.run === "string" && step.run.endsWith(" ps"),
    );
    const teardown = findStepByShape(
      (step) =>
        step.if === "always()" && typeof step.run === "string" && step.run.includes("down --volumes --remove-orphans"),
    );
    const order = [boot, serviceStatus, teardown].map((step) => receiverSteps.indexOf(step));

    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("boots the worker without Node by hand and with the daily run, never for a pull request", () => {
    const { workflow, job } = callersOf(receiver.relativePath)[0];
    expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(job.with).toEqual({
      target_sha: "${{ github.sha }}",
      expected_base_sha: "${{ github.sha }}",
      worker: "native",
    });
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.secrets).toBeUndefined();
    const boot = findStepByShape((step) => step.name === "Boot compose stack");
    const [native, deployed] = boot.run.split("\nelse\n");
    expect(native).toContain('if [ "$COMPOSE_SMOKE_WORKER" = native ]; then');
    expect(native).toContain("-f docker-compose.pr-smoke.yml -f docker-compose.native-worker.yml up");
    expect(deployed).toContain("docker compose -f docker-compose.pr-smoke.yml up");
  });

  it("negative control: a known-bad image build remains an enforcing red caller and rollup result", () => {
    const { job: caller, workflow } = pullRequestCaller();
    const imageBuild = findStepByShape(
      (step) => typeof step.run === "string" && step.run.includes("docker buildx build"),
    );
    const toleratedSteps = receiverSteps.filter((step) => step["continue-on-error"] === true);
    const rollup = workflow.jobs["pr-required"];
    const rollupScript = rollup.steps.find((step) => step.name === "Verify required jobs")?.run;

    expect(receiverJob["continue-on-error"]).toBeUndefined();
    expect(caller["continue-on-error"]).toBeUndefined();
    expect(imageBuild["continue-on-error"]).toBeUndefined();
    expect(toleratedSteps).toHaveLength(1);
    expect(toleratedSteps[0].id).toBe("buildx");
    expect(rollup.needs).toContain("compose-preview-smoke");
    expect(rollupScript).toContain(
      `require_job "Compose Boot Smoke" "\${{ needs['compose-preview-smoke'].result }}" "\${{ needs['change-scope'].outputs.compose_preview_smoke_required }}"`,
    );
    expect(rollupScript).not.toContain("compose_result=");
    expect(rollupScript).not.toContain("compose_required");
  });

  it("is credential-free and has no environment, provider, cluster, or inherited-secret surface", () => {
    expect(receiver.text).not.toContain("secrets.");
    expect(receiver.text).not.toContain("secrets: inherit");
    expect(receiver.text).not.toMatch(/^\s+environment:/mu);
    expect(receiver.text).not.toMatch(/\b(?:doctl|kubectl|terraform)\b/u);
    expect(receiver.workflow.permissions).toEqual({ contents: "read" });
    expect(pullRequestCaller().job.secrets).toBeUndefined();
  });

  it("records both immutable inputs and all trigger attribution in the job name and summary", () => {
    for (const expression of [
      "${{ inputs.target_sha }}",
      "${{ inputs.expected_base_sha }}",
      "${{ github.event_name }}",
      "${{ github.ref }}",
      "${{ github.sha }}",
    ]) {
      expect(receiverJob.name).toContain(expression);
    }
    const provenance = findStepByShape((step) => step.env?.TARGET_SHA === "${{ inputs.target_sha }}");
    for (const field of ["target_sha", "expected_base_sha", "github.event_name", "github.ref", "github.sha"]) {
      expect(provenance.run).toContain(`| ${field} |`);
    }
    expect(provenance.run).toContain("they are not silently substituted for the tree under test");
  });
});
