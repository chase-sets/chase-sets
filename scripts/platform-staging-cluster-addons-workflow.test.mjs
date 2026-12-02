import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { repoRoot } from "./lib/repo.mjs";
import { releaseQualificationScopeRegistry } from "./release-qualification-scope.mjs";
import { stagingRefreshOverlapWorkflowFiles } from "./staging-refresh-preflight-config.mjs";
import {
  checkWorkflowProviderCredentials,
  checkWorkflowSpacesEvidenceCredentials,
} from "./workflow-provider-credentials.mjs";

const workflowFile = ".github/workflows/platform-staging-cluster-addons.yml";
const authorityFile = ".github/authority/platform-staging-cluster-addons/apply-staging-cluster-addons.json";
const runbookFile = "docs/runbooks/doks-platform-operations.md";
const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const source = read(workflowFile);

const CONFIRM = "apply staging cluster addons";
const CONFIRM_INGRESS = "apply staging ingress nginx";
const REFUSE_JOB = "refuse-invalid-dispatch";
const APPLY_JOB = "apply-staging-cluster-addons";
const PLANNER = "node ./scripts/doks-cluster-addons.mjs";
const TOKEN = "DIGITALOCEAN_ACCESS_TOKEN";
const bashLauncher = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
const STEP = Object.freeze({
  resolve: "Resolve release commit",
  context: "Configure staging Kubernetes context",
  before: "Capture Helm releases before apply",
  probe: "Probe DigitalOcean token presence",
  apply: "Apply staging cluster add-ons",
  after: "Capture Helm releases after apply",
  evidence: "Write staging cluster add-on evidence",
  scan: "Scan evidence for the DigitalOcean token",
  upload: "Upload staging cluster add-on evidence",
});
const TOKEN_STEPS = [STEP.context, STEP.probe, STEP.apply, STEP.scan];
const MUTATING_COMMAND = /\bhelm\s+(?:upgrade|install)\b|\bkubectl\s+apply\b/;

const applySteps = (workflow) => workflow.jobs[APPLY_JOB].steps;
const stepIndex = (workflow, name) => {
  const index = applySteps(workflow).findIndex((step) => step.name === name);
  if (index < 0) throw new Error(`missing step ${name}`);
  return index;
};
const stepNamed = (workflow, name) => applySteps(workflow)[stepIndex(workflow, name)];
const allSteps = (workflow) => Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
const referencesSecrets = (value) => JSON.stringify(value ?? {}).includes("secrets.");
const asList = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

function ingressEvidenceFixture(check) {
  const workflow = parseYaml(source);
  const before = stepNamed(workflow, STEP.before).run;
  const after = stepNamed(workflow, STEP.after).run;
  const directory = mkdtempSync(path.join(tmpdir(), "staging-ingress-test-"));
  const helm = {
    name: "ingress-nginx",
    namespace: "ingress-nginx",
    revision: "3",
    chart: "ingress-nginx-4.11.3",
    app_version: "1.11.3",
    status: "deployed",
  };
  const appliedHelm = { ...helm, revision: "4", chart: "ingress-nginx-4.15.1", app_version: "1.15.1" };
  const pinnedControllerImage =
    "registry.k8s.io/ingress-nginx/controller:v1.15.1@sha256:594ceea76b01c592858f803f9ff4d2cb40542cae2060410b2c95f75907d659e1";
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      uid: "synthetic-stable-service",
      name: "ingress-nginx-controller",
      namespace: "ingress-nginx",
      annotations: {
        "meta.helm.sh/release-name": "ingress-nginx",
        "meta.helm.sh/release-namespace": "ingress-nginx",
        "service.beta.kubernetes.io/do-loadbalancer-name": "chase-sets-staging-doks-ingress",
        "service.beta.kubernetes.io/do-loadbalancer-type": "REGIONAL_NETWORK",
        "service.beta.kubernetes.io/do-loadbalancer-size-unit": "1",
      },
    },
    spec: {
      type: "LoadBalancer",
      externalTrafficPolicy: "Local",
      clusterIP: "10.0.0.1",
      ports: [
        { name: "http", port: 80, protocol: "TCP" },
        { name: "https", port: 443, protocol: "TCP" },
      ],
    },
    status: { loadBalancer: { ingress: [{ ip: "192.0.2.1" }] } },
  };
  const pods = {
    items: [
      {
        metadata: { name: "synthetic-controller" },
        status: {
          conditions: [{ type: "Ready", status: "True" }],
          containerStatuses: [
            { name: "controller", ready: true, image: "synthetic:prior", imageID: "synthetic@sha256:prior" },
          ],
        },
      },
    ],
  };
  const appliedPods = structuredClone(pods);
  appliedPods.items[0].spec = { containers: [{ name: "controller", image: pinnedControllerImage }] };
  Object.assign(appliedPods.items[0].status.containerStatuses[0], {
    image: pinnedControllerImage.split("@")[0],
    imageID: `registry.k8s.io/ingress-nginx/controller@sha256:${"a".repeat(64)}`,
  });
  const fakeCommands = `
helm() {
  if [[ "$*" == 'version --template {{.Version}}' ]]; then
    printf '%s' 'v4.2.3'
  else
    printf '%s\n' "$HELM_FIXTURE"
  fi
}
wire_fixture() {
  if [[ "$1" == *"@NUL@"* ]]; then
    printf '%s\\0%s\n' "\${1%%@NUL@*}" "\${1#*@NUL@}"
  else
    printf '%s\n' "$1"
  fi
}
kubectl() {
  case " $* " in
    *' get service '*) test -n "$SERVICE_FIXTURE" || return 1; wire_fixture "$SERVICE_FIXTURE" ;;
    *' get pods '*) wire_fixture "$PODS_FIXTURE" ;;
    *' rollout status '*) return "$ROLLOUT_FIXTURE" ;;
    *' version '*) test -n "$VERSION_FIXTURE" || return 1; printf '%s\n' "$VERSION_FIXTURE" ;;
    *) return 99 ;;
  esac
}
`;
  const run = (body, inventory = [helm], serviceFixture = JSON.stringify(service), overrides = {}) =>
    spawnSync(
      process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash",
      ["--noprofile", "--norc", "-s"],
      {
        input: `${fakeCommands}\n${body}`,
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          EVIDENCE_DIR: directory.replaceAll("\\", "/"),
          INGRESS_NGINX_ONLY: "true",
          PREFLIGHT_ONLY: "false",
          APPLY_OUTCOME: "failure",
          EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.11.3,1.11.3",
          HELM_FIXTURE: JSON.stringify(inventory),
          SERVICE_FIXTURE: serviceFixture,
          PODS_FIXTURE: JSON.stringify(pods),
          ROLLOUT_FIXTURE: "0",
          VERSION_FIXTURE: '{"serverVersion":{"gitVersion":"v1.36.0"}}',
          ...overrides,
        },
      },
    );
  try {
    check({
      before,
      after,
      run,
      helm,
      appliedHelm,
      appliedPods,
      service,
      pods,
      readImages: () => JSON.parse(readFileSync(path.join(directory, "ingress-nginx-controller-images.json"), "utf8")),
      readPodDiagnostics: () =>
        JSON.parse(readFileSync(path.join(directory, "ingress-nginx-controller-diagnostics.json"), "utf8")),
      readReceipt: () =>
        JSON.parse(readFileSync(path.join(directory, "ingress-nginx-failed-apply-readback.json"), "utf8")),
    });
  } finally {
    for (const file of readdirSync(directory)) unlinkSync(path.join(directory, file));
    rmdirSync(directory);
  }
}

function replaceOnce(raw, from, to) {
  if (!raw.includes(from)) throw new Error(`negative control anchor not found: ${from}`);
  return raw.replace(from, to);
}

function mutate(raw, change) {
  const workflow = parseYaml(raw);
  change(workflow);
  return stringifyYaml(workflow, { lineWidth: 0 });
}

function assertDispatchBoundary(raw) {
  const workflow = parseYaml(raw);
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  const inputs = workflow.on.workflow_dispatch.inputs;
  expect(Object.keys(inputs).sort()).toEqual([
    "confirm",
    "expected_ingress_release",
    "ingress_nginx_only",
    "preflight_only",
    "release_ref",
  ]);
  expect(inputs.confirm).toMatchObject({ required: true, type: "string" });
  expect(inputs.release_ref).toMatchObject({ required: true, type: "string" });
  expect(inputs.preflight_only).toMatchObject({ type: "boolean", default: false });
  expect(inputs.ingress_nginx_only).toMatchObject({ type: "boolean", default: false });
  expect(inputs.expected_ingress_release).toMatchObject({ type: "string", required: false });
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.concurrency).toEqual({ group: "platform-staging-mutating-operations", "cancel-in-progress": false });
  expect(Object.keys(workflow.jobs).sort()).toEqual([APPLY_JOB, REFUSE_JOB].sort());

  const refuse = workflow.jobs[REFUSE_JOB];
  expect(refuse.environment).toBeUndefined();
  expect(refuse.if).toBeUndefined();
  expect(refuse.steps).toHaveLength(1);
  const [refusal] = refuse.steps;
  expect(refusal.env).toEqual({
    CONFIRM: "${{ inputs.confirm }}",
    RELEASE_REF: "${{ inputs.release_ref }}",
    PREFLIGHT_ONLY: "${{ inputs.preflight_only }}",
    INGRESS_NGINX_ONLY: "${{ inputs.ingress_nginx_only }}",
    EXPECTED_INGRESS_RELEASE: "${{ inputs.expected_ingress_release }}",
  });
  expect(refusal.run).toContain(`true) expected_confirmation="${CONFIRM_INGRESS}" ;;`);
  expect(refusal.run).toContain(`false) expected_confirmation="${CONFIRM}" ;;`);
  expect(refusal.run).toContain('if [ "$CONFIRM" != "$expected_confirmation" ]; then');
  expect(refusal.run).toContain('if ! [[ "$RELEASE_REF" =~ ^[0-9a-f]{40}$ ]]; then');
  expect(refusal.run).toContain('if [ "$GITHUB_REF" != "refs/heads/main" ]; then');
  expect(refusal.run).toContain('if [ "$INGRESS_NGINX_ONLY" = "true" ] && [ "$RELEASE_REF" != "$GITHUB_SHA" ]; then');
  expect(refusal.run).toContain('if [ "$INGRESS_NGINX_ONLY" = "true" ] && [ "$PREFLIGHT_ONLY" = "false" ]; then');
  expect(refusal.run).toContain('if ! [[ "$EXPECTED_INGRESS_RELEASE" =~ ^[1-9]');
  expect(refusal.run).toContain('elif [ -n "$EXPECTED_INGRESS_RELEASE" ]; then');
  expect(refusal.run.match(/^\s+exit 1$/gm)?.length ?? 0).toBeGreaterThanOrEqual(3);

  const apply = workflow.jobs[APPLY_JOB];
  expect(asList(apply.needs)).toEqual([REFUSE_JOB]);
  expect(apply.if).toBeUndefined();
  expect(apply.environment).toBe("staging");
  expect(Object.entries(workflow.jobs).filter(([, job]) => job.environment !== undefined)).toEqual([
    [APPLY_JOB, apply],
  ]);
  expect(apply.concurrency).toEqual({ group: "platform-deploy-staging", "cancel-in-progress": false });
  expect(apply["timeout-minutes"]).toBeGreaterThan(0);
  expect(apply["timeout-minutes"]).toBeLessThanOrEqual(60);
  expect(apply.env).toMatchObject({
    RELEASE_REF: "${{ inputs.release_ref }}",
    PREFLIGHT_ONLY: "${{ inputs.preflight_only }}",
    INGRESS_NGINX_ONLY: "${{ inputs.ingress_nginx_only }}",
    EXPECTED_INGRESS_RELEASE: "${{ inputs.expected_ingress_release }}",
  });

  for (const step of allSteps(workflow).filter((candidate) => candidate.run !== undefined)) {
    expect(step.run, `${step.name ?? "unnamed step"} interpolates an expression inside run`).not.toContain("${{");
  }

  const steps = applySteps(workflow);
  const checkout = steps.findIndex((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
  const resolve = stepIndex(workflow, STEP.resolve);
  const firstSecret = steps.findIndex((step) => referencesSecrets(step));
  expect(checkout).toBeGreaterThanOrEqual(0);
  expect(steps[checkout].with?.["fetch-depth"]).toBe(0);
  expect(checkout).toBeLessThan(resolve);
  expect(firstSecret).toBeGreaterThan(resolve);
  expect(steps[resolve].run).toContain(`node ./scripts/resolve-release-commit.mjs`);
  expect(steps[resolve].run).toContain('--release-ref "$RELEASE_REF"');
  expect(steps[resolve].run).toContain("--checkout true");
  expect(steps[resolve].run).toContain('test "$(git rev-parse HEAD)" = "$RELEASE_REF"');
}

function assertStepLocalSecrets(raw) {
  const workflow = parseYaml(raw);
  expect(referencesSecrets(workflow.env)).toBe(false);
  for (const job of Object.values(workflow.jobs)) {
    expect(referencesSecrets(job.env)).toBe(false);
    for (const step of job.steps ?? []) {
      const { env: _env, ...rest } = step;
      expect(referencesSecrets(rest), `${step.name ?? step.uses} reads a secret outside step env`).toBe(false);
    }
  }
  const stepsWith = (secret) =>
    allSteps(workflow)
      .filter((step) => JSON.stringify(step.env ?? {}).includes(`secrets.${secret} `))
      .map((step) => step.name);
  expect(stepsWith(TOKEN)).toEqual(TOKEN_STEPS);
  expect(stepsWith("SPACES_ACCESS_ID")).toEqual([STEP.context]);
  expect(stepsWith("SPACES_SECRET_KEY")).toEqual([STEP.context]);
  expect(
    JSON.stringify(workflow)
      .match(/secrets\.[A-Z_]+/g)
      ?.every((ref) =>
        ["secrets.DIGITALOCEAN_ACCESS_TOKEN", "secrets.SPACES_ACCESS_ID", "secrets.SPACES_SECRET_KEY"].includes(ref),
      ),
  ).toBe(true);
  const doctl = applySteps(workflow).find((step) => String(step.uses ?? "").startsWith("digitalocean/action-doctl@"));
  expect(doctl?.with).toEqual({ no_auth: "true" });
}

function assertStagingOnlyContext(raw) {
  const workflow = parseYaml(raw);
  const context = stepNamed(workflow, STEP.context);
  expect(context.run).toContain("-backend-config=key=doks/staging.tfstate");
  expect(context.run).toContain('kubeconfig="${RUNNER_TEMP}/chase-sets-staging.kubeconfig"');
  expect(context.run).toContain('doctl kubernetes cluster kubeconfig show "$cluster_id" > "$kubeconfig"');
  expect(context.run).toContain('doctl kubernetes cluster kubeconfig show "$cluster_name" > "$kubeconfig"');
  const guard = context.run.indexOf('case "$current_context" in');
  const production = context.run.indexOf("*production*)", guard);
  const staging = context.run.indexOf("*chase-sets-staging*)", guard);
  const fallthrough = context.run.indexOf("*)", staging + "*chase-sets-staging*)".length);
  const exported = context.run.indexOf('echo "KUBECONFIG=${kubeconfig}" >> "$GITHUB_ENV"');
  expect(guard).toBeGreaterThan(0);
  expect(production).toBeGreaterThan(guard);
  expect(staging).toBeGreaterThan(production);
  expect(fallthrough).toBeGreaterThan(staging);
  expect(exported).toBeGreaterThan(fallthrough);
  expect(context.run.slice(production, staging)).toMatch(/\n\s+exit 1\n/);
  expect(context.run.slice(fallthrough, exported)).toMatch(/\n\s+exit 1\n/);

  const steps = applySteps(workflow);
  const contextIndex = stepIndex(workflow, STEP.context);
  for (const step of steps.slice(0, contextIndex)) {
    expect(String(step.run ?? "")).not.toMatch(/\bhelm\b|\bkubectl\b/);
  }
  const probe = stepNamed(workflow, STEP.probe);
  expect(stepIndex(workflow, STEP.probe) + 1).toBe(stepIndex(workflow, STEP.apply));
  expect(probe.if).toBeUndefined();
  expect(probe.run).toContain('if [ -n "${DIGITALOCEAN_ACCESS_TOKEN:-}" ]; then');
  expect(probe.run).toContain('echo "DIGITALOCEAN_ACCESS_TOKEN presence count: ${token_presence_count}"');
  for (const step of steps.filter((candidate) => candidate.run !== undefined)) {
    expect(step.run).not.toMatch(/(?:echo|printf)[^\n]*\$\{?DIGITALOCEAN_ACCESS_TOKEN\}?"?\s*(?:$|[;|>])/m);
    expect(step.run).not.toMatch(/\bset\s+-[a-z]*x/);
  }

  expect(raw).not.toMatch(/environment:\s*["']?production/);
  expect(raw).not.toMatch(/production\.tfstate/);
  expect(raw).not.toMatch(/--environment\s+production/);
  expect(raw).not.toMatch(/chase-sets-production/);
}

function assertScopedApply(raw) {
  const workflow = parseYaml(raw);
  const apply = stepNamed(workflow, STEP.apply);
  expect(apply.id).toBe("apply");
  expect(apply.if).toBe("inputs.preflight_only == false");
  expect(apply.run).toMatch(/^set -euo pipefail$/m);
  const invocations = [...apply.run.matchAll(/node \.\/scripts\/doks-cluster-addons\.mjs([^|\n]*)/g)];
  expect(invocations.map((match) => match[1].trim())).toEqual(['--environment staging "${component_args[@]}" 2>&1']);
  expect(apply.run).toContain("true) component_args=(--component ingress-nginx --existing-ingress-only) ;;");
  expect(apply.run).toContain("false) component_args=() ;;");
  expect(apply.run).toContain("*) echo 'Unknown staging add-on mode.' >&2; exit 1 ;;");

  for (const step of allSteps(workflow)) {
    expect(step["continue-on-error"], `${step.name ?? step.uses} masks a failure`).toBeUndefined();
    if (step.run === undefined) continue;
    if (step.run.includes("\n")) expect(step.run, `${step.name} is not fail-closed`).toMatch(/^set -euo pipefail$/m);
    if (step.name === STEP.apply) continue;
    expect(step.run, `${step.name} invokes the planner`).not.toContain("doks-cluster-addons.mjs");
    expect(step.run, `${step.name} mutates the cluster`).not.toMatch(MUTATING_COMMAND);
  }
}

function assertBoundedEvidence(raw) {
  const workflow = parseYaml(raw);
  const apply = workflow.jobs[APPLY_JOB];
  expect(apply.env.EVIDENCE_DIR).toBe("${{ github.workspace }}/artifacts/staging-cluster-addons");
  const order = [STEP.before, STEP.probe, STEP.apply, STEP.after, STEP.evidence, STEP.scan, STEP.upload].map((name) =>
    stepIndex(workflow, name),
  );
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(applySteps(workflow)[0].run).toContain(
    'echo "JOB_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_ENV"',
  );

  const before = stepNamed(workflow, STEP.before);
  expect(before.if).toBeUndefined();
  expect(before.run).toContain('> "$EVIDENCE_DIR/helm-releases-before.json"');
  expect(before.run).toContain('.name == "ingress-nginx"))');
  expect(before.run).toContain(
    'select(length == 1) | .[0] | select(.status == "deployed") | {revision, chart, app_version}',
  );
  expect(before.run).toContain('[.revision, .chart, .app_version] | join(",") == $expected');
  expect(before.run).toContain("jq -es -f ./scripts/staging-ingress-load-balancer-receipt.jq");
  expect(before.run).toContain('> "$EVIDENCE_DIR/ingress-nginx-load-balancer-before.json"');
  expect(before.run).toContain('> "$EVIDENCE_DIR/ingress-nginx-controller-images-before.json"');
  const after = stepNamed(workflow, STEP.after);
  expect(after.if).toBe("always() && (steps.apply.outcome == 'success' || steps.apply.outcome == 'failure')");
  expect(after.run).toContain('> "$EVIDENCE_DIR/helm-releases-after.json"');
  expect(after.env).toEqual({ APPLY_OUTCOME: "${{ steps.apply.outcome }}" });
  expect(after.run).toContain('if [ "$INGRESS_NGINX_ONLY" = "true" ]; then');
  expect(after.run).toContain('if [ "$APPLY_OUTCOME" = "success" ]; then');
  expect(after.run).toContain('if [ "$APPLY_OUTCOME" = "failure" ]; then');
  expect(after.run).toContain("jq -es --argjson allowDrift true -f ./scripts/staging-ingress-load-balancer-receipt.jq");
  expect(after.run).toContain(
    'cmp -s "$EVIDENCE_DIR/ingress-nginx-load-balancer-before.json" "$EVIDENCE_DIR/ingress-nginx-load-balancer-after.json"',
  );
  expect(after.run).toContain("rollout status deployment/ingress-nginx-controller");
  expect(after.run).toContain("app.kubernetes.io/instance=ingress-nginx,app.kubernetes.io/component=controller");
  expect(after.run).toContain('> "$EVIDENCE_DIR/ingress-nginx-kubernetes-version.json"');
  expect(after.run).toContain('> "$EVIDENCE_DIR/ingress-nginx-controller-images.json"');
  expect(after.run).toContain('> "$EVIDENCE_DIR/ingress-nginx-controller-diagnostics.json"');
  expect(after.run).toContain('> "$EVIDENCE_DIR/ingress-nginx-failed-apply-readback.json"');
  expect(after.run).toContain("unchanged/unchanged/unchanged) readback=restored-baseline");
  for (const step of [before, after]) {
    expect(step.run).toContain("{name, namespace, chart, app_version, revision, status}");
  }
  expect(stepNamed(workflow, STEP.apply).run).toContain(
    'echo "PLANNER_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_ENV"',
  );

  const evidence = stepNamed(workflow, STEP.evidence);
  expect(evidence.id).toBe("evidence");
  expect(evidence.if).toBe("always()");
  for (const field of [
    "checkedOutSha",
    "preflightOnly",
    "jobStartedAt",
    "plannerStartedAt",
    "endedAt",
    "plannerStep",
    '"apply-staging-cluster-addons"',
    '"preflight-only"',
  ]) {
    expect(evidence.run).toContain(field);
  }
  expect(evidence.run).toContain('> "$EVIDENCE_DIR/staging-cluster-addons-evidence.json"');
  expect(evidence.env).toEqual({ APPLY_OUTCOME: "${{ steps.apply.outcome }}" });

  const scan = stepNamed(workflow, STEP.scan);
  expect(scan.id).toBe("scan");
  expect(scan.if).toBe("always() && steps.evidence.outcome == 'success'");
  expect(scan.env).toEqual({ [TOKEN]: `\${{ secrets.${TOKEN} }}` });
  expect(scan.run).toContain(`grep -rFoh -f <(printf '%s\\n' "$DIGITALOCEAN_ACCESS_TOKEN") -- "$EVIDENCE_DIR"`);
  expect(scan.run).toContain("| wc -l");
  expect(scan.run).toContain('if [ "$token_count" -ne 0 ]; then');
  expect(scan.run).toContain("certificate-authority-data");
  expect(scan.run).not.toMatch(/grep[^\n]*-e\s+"?\$\{?DIGITALOCEAN_ACCESS_TOKEN/);

  const uploads = allSteps(workflow).filter((step) => String(step.uses ?? "").startsWith("actions/upload-artifact@"));
  expect(uploads).toHaveLength(1);
  const [upload] = uploads;
  expect(upload.name).toBe(STEP.upload);
  expect(upload.if).toBe("always() && steps.scan.outcome == 'success'");
  expect(upload.with).toMatchObject({
    name: "staging-cluster-addons-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ env.EVIDENCE_DIR }}",
    "if-no-files-found": "error",
  });
  expect(upload.with["retention-days"]).toBeGreaterThan(0);
  expect(raw).not.toMatch(/path:[^\n]*(?:RUNNER_TEMP|runner\.temp|kubeconfig)/i);
}

const assertions = {
  "dispatch boundary": assertDispatchBoundary,
  "step-local secrets": assertStepLocalSecrets,
  "staging-only context": assertStagingOnlyContext,
  "scoped apply": assertScopedApply,
  "bounded evidence": assertBoundedEvidence,
};

function runHelmInventoryStep(name, version, versionExit = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "staging-helm-inventory-"));
  const run = stepNamed(parseYaml(source), name).run;
  const stubs = `
    EVIDENCE_DIR="$3"
    INGRESS_NGINX_ONLY=false
    mock_version="$1"
    mock_version_exit="$2"
    mkdir() { :; }
    helm() {
      if [[ "$*" == 'version --template {{.Version}}' ]]; then
        printf '%s' "$mock_version"
        return "$mock_version_exit"
      fi
      printf '%s\\n' "$*"
    }
    jq() {
      local line
      if [[ "$1" == '-r' ]]; then
        IFS= read -r line < "$3"
      else
        IFS= read -r line
      fi
      printf '%s\\n' "$line"
    }
  `;
  try {
    const result = spawnSync(
      bashLauncher,
      ["-c", `${stubs}\n${run}`, "inventory", version, String(versionExit), dir.replaceAll("\\", "/")],
      { cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout.trim() };
  } finally {
    rmSync(path.join(dir, "helm-releases-before.json"), { force: true });
    rmSync(path.join(dir, "helm-releases-after.json"), { force: true });
    rmdirSync(dir);
  }
}

describe("Platform Staging Cluster Add-ons workflow contract (#10045)", () => {
  it.each(["exact", "chart", "app version", "revision", "missing", "failed", "duplicate deployed", "mixed status"])(
    "SYNTHETIC ingress before-apply baseline: %s",
    (scenario) =>
      ingressEvidenceFixture(({ before, run, helm }) => {
        const changed = {
          chart: { chart: "other-chart-4.11.3" },
          "app version": { app_version: "1.11.4" },
          revision: { revision: "4" },
          failed: { status: "failed" },
        }[scenario];
        const inventory = scenario === "missing" ? [] : [{ ...helm, ...changed }];
        if (scenario === "mixed status" || scenario === "duplicate deployed") {
          inventory.push({ ...helm, revision: "4", status: scenario === "mixed status" ? "failed" : "deployed" });
        }
        const result = run(before, inventory);
        expect(result.error).toBeUndefined();
        expect(result.status === 0).toBe(scenario === "exact");
      }),
  );

  it.each([
    ["unchanged", "restored-baseline", 0],
    ["changed", "drifted", 1],
    ["missing IPv4", "drifted", 1],
    ["missing status", "drifted", 1],
    ["malformed status", "unverified", 1],
    ["malformed ingress", "unverified", 1],
    ["raw NUL", "unverified", 1],
    ["unavailable", "unverified", 1],
  ])("SYNTHETIC failed ingress apply reads back the %s Service", (scenario, expected, status) =>
    ingressEvidenceFixture(({ before, after, run, helm, service, readReceipt }) => {
      expect(run(before).status).toBe(0);
      const serviceFixture =
        scenario === "unavailable"
          ? ""
          : JSON.stringify({
              ...service,
              metadata: {
                ...service.metadata,
                uid: scenario === "changed" ? "synthetic-changed-service" : service.metadata.uid,
                name: scenario === "raw NUL" ? "ingress-nginx-con@NUL@troller" : service.metadata.name,
              },
              status:
                scenario === "missing status"
                  ? undefined
                  : ({
                      "missing IPv4": { loadBalancer: {} },
                      "malformed status": "synthetic-malformed",
                      "malformed ingress": { loadBalancer: { ingress: ["not-an-object"] } },
                    }[scenario] ?? service.status),
            });
      const result = run(after, [{ ...helm, revision: "5" }], serviceFixture);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(readReceipt()).toEqual({
        result: expected,
        service: status === 0 ? "unchanged" : expected,
        release: "unchanged",
        images: "unchanged",
      });
    }),
  );
  it("SYNTHETIC ingress rollout timeout retains an unready Pod without a strict receipt", () =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, pods, readImages, readPodDiagnostics }) => {
      expect(run(before).status).toBe(0);
      pods.items[0].status.conditions[0].status = "False";
      pods.items[0].status.containerStatuses[0].ready = false;
      pods.items[0].spec = { containers: [{ env: [{ name: "SYNTHETIC", value: "not-in-diagnostics" }] }] };
      expect(
        run(after, [appliedHelm], undefined, {
          APPLY_OUTCOME: "success",
          PODS_FIXTURE: JSON.stringify(pods),
          ROLLOUT_FIXTURE: "1",
        }).status,
      ).toBe(1);
      expect(() => readImages()).toThrow();
      expect(readPodDiagnostics()).toEqual([
        {
          pod: "synthetic-controller",
          podReady: false,
          controllerReady: false,
          declaredImage: null,
          image: "synthetic:prior",
          imageID: "synthetic@sha256:prior",
        },
      ]);
    }));

  it.each(["success", "failure"])("SYNTHETIC %s apply rejects any raw NUL in Pod evidence", (outcome) =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, pods, readImages, readReceipt, readPodDiagnostics }) => {
      expect(run(before).status).toBe(0);
      pods.items[0].status.conditions[0].type = "Rea@NUL@dy";
      expect(
        run(after, outcome === "success" ? [appliedHelm] : undefined, undefined, {
          APPLY_OUTCOME: outcome,
          PODS_FIXTURE: JSON.stringify(pods),
        }).status,
      ).toBe(1);
      expect(() => readImages()).toThrow();
      expect(() => readPodDiagnostics()).toThrow();
      if (outcome === "failure") {
        expect(readReceipt()).toEqual({
          result: "unverified",
          service: "unchanged",
          release: "unchanged",
          images: "unverified",
        });
      }
    }),
  );
  it("SYNTHETIC failed ingress apply does not restore a non-Ready Pod with a ready container", () =>
    ingressEvidenceFixture(({ before, after, run, pods, readReceipt }) => {
      expect(run(before).status).toBe(0);
      pods.items[0].status.conditions[0].status = "False";
      expect(run(after, undefined, undefined, { PODS_FIXTURE: JSON.stringify(pods) }).status).toBe(1);
      expect(readReceipt()).toEqual({
        result: "unverified",
        service: "unchanged",
        release: "unchanged",
        images: "unverified",
      });
    }));

  it.each([
    "no release",
    "unchanged baseline",
    "old chart",
    "wrong app version",
    "old revision",
    "malformed revision",
    "failed release",
    "duplicate release",
  ])("SYNTHETIC successful planner cannot prove ingress apply with %s", (scenario) =>
    ingressEvidenceFixture(({ before, after, run, helm, appliedHelm }) => {
      expect(run(before).status).toBe(0);
      const inventory = {
        "no release": [],
        "unchanged baseline": [helm],
        "old chart": [{ ...appliedHelm, chart: helm.chart }],
        "wrong app version": [{ ...appliedHelm, app_version: helm.app_version }],
        "old revision": [{ ...appliedHelm, revision: helm.revision }],
        "malformed revision": [{ ...appliedHelm, revision: "4.5" }],
        "failed release": [{ ...appliedHelm, status: "failed" }],
        "duplicate release": [appliedHelm, { ...appliedHelm, revision: "5" }],
      }[scenario];
      const result = run(after, inventory, undefined, { APPLY_OUTCOME: "success" });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Could not verify the pinned ingress controller");
    }),
  );
  it.each([
    ["normal", {}, 0],
    ["rollout timeout", { ROLLOUT_FIXTURE: "1" }, 1],
    ["version query", { VERSION_FIXTURE: "" }, 1],
  ])(
    "SYNTHETIC successful ingress planner retains controller evidence with %s readback",
    (_scenario, overrides, status) =>
      ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, readImages }) => {
        expect(run(before).status).toBe(0);
        expect(
          run(after, [appliedHelm], undefined, {
            APPLY_OUTCOME: "success",
            PODS_FIXTURE: JSON.stringify(appliedPods),
            ...overrides,
          }).status,
        ).toBe(status);
        expect(readImages()).toHaveLength(1);
      }),
  );

  it.each([
    "old spec",
    "old runtime image",
    "missing runtime ID",
    "numeric runtime ID",
    "malformed runtime digest",
    "unrelated runtime repository",
    "object-shaped declared containers",
    "object-shaped observed container statuses",
  ])("SYNTHETIC newer ingress Helm release refuses %s", (scenario) =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, readImages, readPodDiagnostics }) => {
      expect(run(before).status).toBe(0);
      const pod = structuredClone(appliedPods.items[0]);
      pod.metadata.name = "synthetic-second-controller";
      appliedPods.items.push(pod);
      const status = pod.status.containerStatuses[0];
      if (scenario === "old spec") pod.spec.containers[0].image = "registry.k8s.io/ingress-nginx/controller:v1.11.3";
      if (scenario === "old runtime image") status.image = "registry.k8s.io/ingress-nginx/controller:v1.11.3";
      if (scenario === "missing runtime ID") delete status.imageID;
      if (scenario === "numeric runtime ID") status.imageID = 1337;
      if (scenario === "malformed runtime digest") status.imageID = `not-a-referencesha256:${"b".repeat(64)}`;
      if (scenario === "unrelated runtime repository")
        status.imageID = `synthetic.invalid/unrelated/controller@sha256:${"b".repeat(64)}`;
      if (scenario === "object-shaped declared containers")
        pod.spec.containers = { unexpected: pod.spec.containers[0] };
      if (scenario === "object-shaped observed container statuses")
        pod.status.containerStatuses = { unexpected: status };
      expect(
        run(after, [appliedHelm], undefined, {
          APPLY_OUTCOME: "success",
          PODS_FIXTURE: JSON.stringify(appliedPods),
        }).status,
      ).toBe(1);
      expect(() => readImages()).toThrow();
      expect(readPodDiagnostics()).toHaveLength(2);
    }),
  );

  it("is named for the dispatch route the #9951 rollout calls", () => {
    expect(parseYaml(source).name).toBe("Platform Staging Cluster Add-ons");
  });

  it.each(Object.entries(assertions))("holds the %s contract", (_label, assertion) => {
    assertion(source);
  });

  it.each([STEP.before, STEP.after])("collects every status with either Helm CLI in %s", (name) => {
    expect(runHelmInventoryStep(name, "v3.19.0")).toEqual({ status: 0, stdout: "list -A --all --output json" });
    expect(runHelmInventoryStep(name, "v4.2.3")).toEqual({ status: 0, stdout: "list -A --output json" });
    expect(runHelmInventoryStep(name, "v5.0.0")).toEqual({ status: 1, stdout: "" });
    expect(runHelmInventoryStep(name, "v4.2.3", 7)).toEqual({ status: 7, stdout: "" });
  });

  it("threads provider credentials step-locally under the shared credential guards", () => {
    const provider = checkWorkflowProviderCredentials(source, { workflowFile });
    expect(provider.violations).toEqual([]);
    expect(provider.checkedSteps.map((step) => step.name)).toContain(STEP.context);
    expect(checkWorkflowSpacesEvidenceCredentials(source, { workflowFile }).violations).toEqual([]);
  });

  it("is registered with every repository guard that inventories staging mutators", () => {
    expect(releaseQualificationScopeRegistry.workflows["platform-staging-cluster-addons.yml"]).toBe("release");
    expect(stagingRefreshOverlapWorkflowFiles).toContain(workflowFile);
    const workflow = parseYaml(source);
    const expectedGrants = applySteps(workflow).flatMap((step, index) =>
      Object.values(step.env ?? {})
        .map((value) => String(value).match(/^\$\{\{ secrets\.([A-Z_]+) \}\}$/)?.[1])
        .filter(Boolean)
        .map((secretName) => `name:${step.name}#${index + 1}|${secretName}`),
    );
    const grants = JSON.parse(read(authorityFile)).grants;
    expect(grants.every((grant) => grant.file === workflowFile && grant.jobId === APPLY_JOB)).toBe(true);
    expect(grants.map((grant) => `${grant.stepAnchor}|${grant.secretName}`).sort()).toEqual(expectedGrants.sort());
  });

  it("documents the dispatch command beside the planner dry-run", () => {
    const lines = read(runbookFile).split(/\r?\n/);
    const dryRun = lines.indexOf("node scripts/doks-cluster-addons.mjs --environment staging --dry-run");
    expect(dryRun).toBeGreaterThan(0);
    expect(lines[dryRun + 1]).toMatch(
      /^gh workflow run platform-staging-cluster-addons\.yml --ref main -f confirm="apply staging cluster addons" -f release_ref=<main-sha> -f preflight_only=true\b/,
    );
  });

  describe("negative controls", () => {
    const cases = [
      ["dispatch boundary", "a push trigger", (raw) => mutate(raw, (wf) => (wf.on.push = { branches: ["main"] }))],
      ["dispatch boundary", "write permissions", (raw) => mutate(raw, (wf) => (wf.permissions.contents = "write"))],
      [
        "dispatch boundary",
        "a cancelling workflow group",
        (raw) => mutate(raw, (wf) => (wf.concurrency["cancel-in-progress"] = true)),
      ],
      ["dispatch boundary", "no job group", (raw) => mutate(raw, (wf) => delete wf.jobs[APPLY_JOB].concurrency)],
      [
        "dispatch boundary",
        "a 90-minute job",
        (raw) => mutate(raw, (wf) => (wf.jobs[APPLY_JOB]["timeout-minutes"] = 90)),
      ],
      [
        "dispatch boundary",
        "a production binding",
        (raw) => mutate(raw, (wf) => (wf.jobs[APPLY_JOB].environment = "production")),
      ],
      [
        "dispatch boundary",
        "a second binding",
        (raw) => mutate(raw, (wf) => (wf.jobs[REFUSE_JOB].environment = "staging")),
      ],
      ["dispatch boundary", "a bypassed refusal", (raw) => mutate(raw, (wf) => delete wf.jobs[APPLY_JOB].needs)],
      ["dispatch boundary", "an always() apply", (raw) => mutate(raw, (wf) => (wf.jobs[APPLY_JOB].if = "always()"))],
      [
        "dispatch boundary",
        "no hex refusal",
        (raw) =>
          replaceOnce(raw, 'if ! [[ "$RELEASE_REF" =~ ^[0-9a-f]{40}$ ]]; then', 'if [ -z "$RELEASE_REF" ]; then'),
      ],
      [
        "dispatch boundary",
        "a non-main workflow ref",
        (raw) => replaceOnce(raw, '"$GITHUB_REF" != "refs/heads/main"', '-z "$GITHUB_REF"'),
      ],
      [
        "dispatch boundary",
        "an older ingress-only release ref",
        (raw) => replaceOnce(raw, '"$RELEASE_REF" != "$GITHUB_SHA"', '-z "$RELEASE_REF"'),
      ],
      [
        "dispatch boundary",
        "an interpolated release ref",
        (raw) => replaceOnce(raw, '--release-ref "$RELEASE_REF"', '--release-ref "${{ inputs.release_ref }}"'),
      ],
      [
        "dispatch boundary",
        "resolution after the first secret",
        (raw) =>
          mutate(raw, (wf) => {
            const steps = wf.jobs[APPLY_JOB].steps;
            const [resolve] = steps.splice(stepIndex(wf, STEP.resolve), 1);
            steps.splice(stepIndex(wf, STEP.context) + 1, 0, resolve);
          }),
      ],
      [
        "step-local secrets",
        "a job-level token",
        (raw) => mutate(raw, (wf) => (wf.jobs[APPLY_JOB].env[TOKEN] = `\${{ secrets.${TOKEN} }}`)),
      ],
      [
        "step-local secrets",
        "a token on the inventory step",
        (raw) => mutate(raw, (wf) => (stepNamed(wf, STEP.before).env = { [TOKEN]: `\${{ secrets.${TOKEN} }}` })),
      ],
      [
        "step-local secrets",
        "an authenticating doctl install",
        (raw) => replaceOnce(raw, 'no_auth: "true"', 'no_auth: "false"'),
      ],
      ["staging-only context", "no context guard", (raw) => replaceOnce(raw, "*chase-sets-staging*)", "*)")],
      [
        "staging-only context",
        "a production state key",
        (raw) => replaceOnce(raw, "key=doks/staging.tfstate", "key=doks/production.tfstate"),
      ],
      [
        "staging-only context",
        "a probe away from the planner",
        (raw) =>
          mutate(raw, (wf) => {
            const steps = wf.jobs[APPLY_JOB].steps;
            const [probe] = steps.splice(stepIndex(wf, STEP.probe), 1);
            steps.splice(stepIndex(wf, STEP.before), 0, probe);
          }),
      ],
      [
        "staging-only context",
        "a printed token",
        (raw) =>
          replaceOnce(
            raw,
            'echo "DIGITALOCEAN_ACCESS_TOKEN presence count: ${token_presence_count}"',
            'echo "DIGITALOCEAN_ACCESS_TOKEN presence count: ${token_presence_count}"\n          echo "$DIGITALOCEAN_ACCESS_TOKEN"',
          ),
      ],
      [
        "scoped apply",
        "a dry-run apply",
        (raw) => replaceOnce(raw, `${PLANNER} --environment staging `, `${PLANNER} --environment staging --dry-run `),
      ],
      [
        "scoped apply",
        "an unscoped ingress run",
        (raw) => replaceOnce(raw, "(--component ingress-nginx --existing-ingress-only)", "()"),
      ],
      ["scoped apply", "installation in ingress-only", (raw) => replaceOnce(raw, " --existing-ingress-only", "")],
      ["scoped apply", "an apply in preflight runs", (raw) => mutate(raw, (wf) => delete stepNamed(wf, STEP.apply).if)],
      [
        "scoped apply",
        "a mutation outside the planner",
        (raw) =>
          mutate(raw, (wf) => {
            const before = stepNamed(wf, STEP.before);
            before.run = `${before.run}helm upgrade --install extra ./chart\n`;
          }),
      ],
      [
        "scoped apply",
        "a masked failure",
        (raw) => mutate(raw, (wf) => (stepNamed(wf, STEP.apply)["continue-on-error"] = true)),
      ],
      [
        "bounded evidence",
        "an ungated upload",
        (raw) => replaceOnce(raw, "if: always() && steps.scan.outcome == 'success'", "if: always()"),
      ],
      [
        "bounded evidence",
        "a token in grep argv",
        (raw) =>
          replaceOnce(raw, `-f <(printf '%s\\n' "$DIGITALOCEAN_ACCESS_TOKEN")`, '-e "$DIGITALOCEAN_ACCESS_TOKEN"'),
      ],
      [
        "bounded evidence",
        "a lenient upload",
        (raw) => replaceOnce(raw, "if-no-files-found: error", "if-no-files-found: warn"),
      ],
      [
        "bounded evidence",
        "no after inventory",
        (raw) => replaceOnce(raw, '> "$EVIDENCE_DIR/helm-releases-after.json"', "> /dev/null"),
      ],
      [
        "bounded evidence",
        "an ingress baseline that ignores the approved revision",
        (raw) => replaceOnce(raw, "[.revision, .chart, .app_version]", "[.chart, .app_version]"),
      ],
      [
        "bounded evidence",
        "no failed ingress readback",
        (raw) => replaceOnce(raw, '> "$EVIDENCE_DIR/ingress-nginx-failed-apply-readback.json"', "> /dev/null"),
      ],
      [
        "bounded evidence",
        "a restored receipt without all matches",
        (raw) =>
          replaceOnce(
            raw,
            "unchanged/unchanged/unchanged) readback=restored-baseline",
            "*) readback=restored-baseline",
          ),
      ],
      ["bounded evidence", "no load balancer comparison", (raw) => replaceOnce(raw, "cmp -s", "test -e")],
    ];

    it.each(cases)("%s rejects %s", (label, _description, change) => {
      const mutated = change(source);
      expect(mutated).not.toBe(source);
      expect(() => assertions[label](mutated)).toThrow();
    });
  });
});
