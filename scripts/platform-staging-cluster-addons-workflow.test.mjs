import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { repoRoot } from "./lib/repo.mjs";
import { helmReleaseSecret } from "./staging-ingress-helm-payload.test-support.mjs";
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
const receiptsFile = "scripts/staging-addons-receipts.sh";
const receiptsSource = read(receiptsFile);
const receiptsCommand = (command) => `set -- ${command} '${repoRoot.replaceAll("\\", "/")}'\n${receiptsSource}`;

const CONFIRM = "apply staging cluster addons";
const CONFIRM_INGRESS = "apply staging ingress nginx";
const CONFIRM_RESTORE = "restore staging ingress nginx";
const CONFIRM_RECONCILED_RESTORE = "restore reconciled staging ingress nginx";
const REFUSE_JOB = "refuse-invalid-dispatch";
const APPLY_JOB = "apply-staging-cluster-addons";
const PLANNER = "node ./scripts/doks-cluster-addons.mjs";
const TOKEN = "DIGITALOCEAN_ACCESS_TOKEN";
const SYNTHETIC_SCAN_TOKEN = "synthetic-scan-pattern";
const bashLauncher = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash";
const STEP = Object.freeze({
  resolve: "Resolve release commit",
  context: "Configure staging Kubernetes context",
  identity: "Record staging cluster identity",
  before: "Capture Helm releases before apply",
  candidatePreflight: "Prepare staging ingress maintenance candidate",
  probe: "Probe DigitalOcean token presence",
  apply: "Apply staging cluster add-ons",
  after: "Capture Helm releases after apply",
  evidence: "Write staging cluster add-on evidence",
  candidate: "Collect staging ingress maintenance candidate",
  scan: "Scan evidence for the DigitalOcean token",
  upload: "Upload staging cluster add-on evidence",
  candidateUpload: "Upload scanned staging ingress maintenance candidate",
  restoreDeps: "Prepare staging ingress restore dependencies",
  restore: "Restore verified staging ingress predecessor",
  restoreUpload: "Upload staging ingress restore readback",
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

const successfulBaselineCaptures = new Map();

function ingressEvidenceFixture(check) {
  const workflow = parseYaml(source);
  const before = receiptsCommand("before");
  const after = receiptsCommand("after");
  const apply = stepNamed(workflow, STEP.apply).run;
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
  const selector = {
    "app.kubernetes.io/name": "ingress-nginx",
    "app.kubernetes.io/instance": "ingress-nginx",
    "app.kubernetes.io/component": "controller",
  };
  const applyId = "staging-ingress-900000001-1";
  const marker = "chasesets.com/ingress-apply-id";
  const controllerName = "ingress-nginx-controller";
  const workloadUID = "synthetic-deployment-uid";
  const owner = (kind, name, uid) => [{ apiVersion: "apps/v1", kind, name, uid, controller: true }];
  const workload = (state, replicas) => {
    const changed = state === "applied";
    const revision = changed ? "8" : "7";
    const uid = changed ? "synthetic-applied-replicaset" : "synthetic-baseline-replicaset";
    const hash = changed ? "synthetic-applied-hash" : "synthetic-baseline-hash";
    const labels = { ...selector, "pod-template-hash": hash };
    const annotations = { "deployment.kubernetes.io/revision": revision };
    const image = state === "baseline" ? "synthetic:prior" : pinnedControllerImage;
    const template = {
      metadata: { labels: selector },
      spec: { containers: [{ name: "controller", image }] },
    };
    const status = { observedGeneration: 7, replicas, readyReplicas: replicas, availableReplicas: replicas };
    return {
      deployment: {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: {
          name: controllerName,
          namespace: "ingress-nginx",
          uid: workloadUID,
          generation: 7,
          annotations: {
            ...annotations,
            "meta.helm.sh/release-name": "ingress-nginx",
            "meta.helm.sh/release-namespace": "ingress-nginx",
            ...(["applied", "unchanged"].includes(state) ? { [marker]: applyId } : {}),
          },
        },
        spec: { replicas, selector: { matchLabels: selector }, template },
        status: { ...status, updatedReplicas: replicas },
      },
      replicaSet: {
        apiVersion: "apps/v1",
        kind: "ReplicaSet",
        metadata: {
          name: `${controllerName}-${hash}`,
          namespace: "ingress-nginx",
          uid,
          generation: 7,
          annotations,
          ownerReferences: owner("Deployment", controllerName, workloadUID),
        },
        spec: { replicas, selector: { matchLabels: labels }, template: { ...template, metadata: { labels } } },
        status,
      },
    };
  };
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
      selector,
      externalTrafficPolicy: "Local",
      clusterIP: "10.0.0.1",
      ports: [
        { name: "http", port: 80, protocol: "TCP", targetPort: "http", nodePort: 31080 },
        { name: "https", port: 443, protocol: "TCP", targetPort: "https", nodePort: 31443 },
      ],
    },
    status: { loadBalancer: { ingress: [{ ip: "192.0.2.1" }] } },
  };
  const pods = {
    items: [
      {
        apiVersion: "v1",
        kind: "Pod",
        metadata: { name: "synthetic-controller", namespace: "ingress-nginx", uid: "synthetic-baseline-pod" },
        spec: { containers: [{ name: "controller", image: "synthetic:prior" }] },
        status: {
          phase: "Running",
          conditions: [{ type: "Ready", status: "True" }],
          containerStatuses: [
            { name: "controller", ready: true, image: "synthetic:prior", imageID: "synthetic@sha256:prior" },
          ],
        },
      },
    ],
  };
  const ownedPod = (pod, state) => {
    const { replicaSet } = workload(state, 1);
    Object.assign(pod.metadata, {
      labels: replicaSet.spec.selector.matchLabels,
      ownerReferences: owner("ReplicaSet", replicaSet.metadata.name, replicaSet.metadata.uid),
    });
    return pod;
  };
  ownedPod(pods.items[0], "baseline");
  const appliedPods = structuredClone(pods);
  appliedPods.items[0].metadata.uid = "synthetic-applied-pod";
  appliedPods.items[0].metadata.name = "synthetic-new-controller";
  ownedPod(appliedPods.items[0], "applied");
  appliedPods.items[0].spec = { containers: [{ name: "controller", image: pinnedControllerImage }] };
  Object.assign(appliedPods.items[0].status.containerStatuses[0], {
    image: pinnedControllerImage.split("@")[0],
    imageID: `registry.k8s.io/ingress-nginx/controller@sha256:${"a".repeat(64)}`,
  });
  const historyEntry = (row, description = "Synthetic release history") => ({
    revision: Number(row.revision),
    status: row.status,
    chart: row.chart,
    app_version: row.app_version,
    description,
  });
  const rolledBackHelm = { ...helm, revision: "5" };
  const manifest = (state) => {
    const { deployment } = workload(state, 1);
    return {
      apiVersion: deployment.apiVersion,
      kind: deployment.kind,
      metadata: {
        name: controllerName,
        namespace: "ingress-nginx",
        ...(state === "applied" ? { annotations: { [marker]: applyId } } : {}),
      },
      spec: { template: deployment.spec.template },
    };
  };
  const rollbackHistory = [
    historyEntry({ ...helm, status: "superseded" }),
    historyEntry({ ...appliedHelm, status: "failed" }),
    historyEntry(rolledBackHelm, "Rollback to 3"),
  ];
  const fakeCommands = `
pnpm() {
  test "$*" = '--filter chase-sets install --frozen-lockfile --ignore-scripts'
}
helm() {
  case "$*" in
    'version --template {{.Version}}') printf '%s' 'v4.2.3' ;;
    'list -A --output json') printf '%s\n' "$HELM_FIXTURE" ;;
    'history ingress-nginx --namespace ingress-nginx --max 3 --output json')
      if [ -s "$EVIDENCE_DIR/ingress-nginx-history-after.json" ]; then
        wire_fixture "$HISTORY_RECHECK_FIXTURE"
      else
        wire_fixture "$HISTORY_FIXTURE"
      fi ;;
    'get values ingress-nginx --namespace ingress-nginx --revision 4 --output json') wire_fixture "$VALUES_FIXTURE" ;;
    'get manifest ingress-nginx --namespace ingress-nginx --revision 3')
      wire_fixture "$BASELINE_MANIFEST_FIXTURE"; return "$BASELINE_MANIFEST_EXIT" ;;
    'get manifest ingress-nginx --namespace ingress-nginx --revision 4')
      wire_fixture "$ATTEMPT_MANIFEST_FIXTURE"; return "$ATTEMPT_MANIFEST_EXIT" ;;
    'get manifest ingress-nginx --namespace ingress-nginx --revision 5')
      wire_fixture "$RESTORED_MANIFEST_FIXTURE"; return "$RESTORED_MANIFEST_EXIT" ;;
    *) return 99 ;;
  esac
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
    *' get secret sh.helm.release.v1.ingress-nginx.v3 '*) wire_fixture "$BASELINE_RELEASE_FIXTURE"; return "$BASELINE_MANIFEST_EXIT" ;;
    *' get secret sh.helm.release.v1.ingress-nginx.v4 '*) wire_fixture "$ATTEMPT_RELEASE_FIXTURE"; return "$ATTEMPT_MANIFEST_EXIT" ;;
    *' get service '*) test -n "$SERVICE_FIXTURE" || return 1; wire_fixture "$SERVICE_FIXTURE" ;;
    *' get deployment '*) wire_fixture "$DEPLOYMENT_FIXTURE" ;;
    *' get replicasets '*) wire_fixture "$REPLICASETS_FIXTURE" ;;
    *' get pods '*) wire_fixture "$PODS_FIXTURE" ;;
    *' rollout status '*) return "$ROLLOUT_FIXTURE" ;;
    *' version '*) test -n "$VERSION_FIXTURE" || return 1; printf '%s\n' "$VERSION_FIXTURE" ;;
    *) return 99 ;;
  esac
}
`;
  let baseline = helm;
  const run = (body, inventory = [helm], serviceFixture = JSON.stringify(service), overrides = {}) => {
    if (body === before) baseline = inventory[0] ?? helm;
    const isSuccess = body === after && overrides.APPLY_OUTCOME === "success";
    const state = overrides.WORKLOAD_STATE ?? (isSuccess ? "applied" : "baseline");
    const selectedPods = isSuccess ? appliedPods : pods;
    const { deployment, replicaSet } = workload(
      state,
      overrides.REPLICAS ?? selectedPods.items.filter((pod) => pod.metadata.deletionTimestamp === undefined).length,
    );
    const history = inventory.map((row) => historyEntry(row));
    if (body === after && inventory[0]?.revision === "4") {
      history.unshift(historyEntry({ ...baseline, status: "superseded" }));
    }
    const baselineManifest =
      overrides.BASELINE_MANIFEST_FIXTURE ??
      stringifyYaml(manifest(baseline.chart === appliedHelm.chart ? "pinned-incumbent" : "baseline"));
    const attemptedManifest = overrides.ATTEMPT_MANIFEST_FIXTURE ?? stringifyYaml(manifest("applied"));
    const inputs = {
      input: `${fakeCommands}\n${body}`,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        EVIDENCE_DIR: directory.replaceAll("\\", "/"),
        GITHUB_ENV: path.join(directory, "github-env").replaceAll("\\", "/"),
        INGRESS_NGINX_ONLY: "true",
        PREFLIGHT_ONLY: "false",
        APPLY_OUTCOME: "failure",
        EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.11.3,1.11.3",
        INGRESS_APPLY_ID: applyId,
        INGRESS_CONTROLLER_LABELS: JSON.stringify(selector),
        HELM_FIXTURE: JSON.stringify(inventory),
        HISTORY_FIXTURE: JSON.stringify(history),
        HISTORY_RECHECK_FIXTURE: overrides.HISTORY_FIXTURE ?? JSON.stringify(history),
        VALUES_FIXTURE: JSON.stringify({ controller: { annotations: { [marker]: applyId } } }),
        BASELINE_RELEASE_FIXTURE: JSON.stringify(helmReleaseSecret(3, baselineManifest.replaceAll("@NUL@", "\0"))),
        ATTEMPT_RELEASE_FIXTURE: JSON.stringify(helmReleaseSecret(4, attemptedManifest.replaceAll("@NUL@", "\0"))),
        RESTORED_MANIFEST_FIXTURE: stringifyYaml(manifest("baseline")),
        BASELINE_MANIFEST_EXIT: "0",
        ATTEMPT_MANIFEST_EXIT: "0",
        RESTORED_MANIFEST_EXIT: "0",
        SERVICE_FIXTURE: serviceFixture,
        DEPLOYMENT_FIXTURE: JSON.stringify(deployment),
        REPLICASETS_FIXTURE: JSON.stringify({ items: [replicaSet] }),
        PODS_FIXTURE: JSON.stringify(selectedPods),
        ROLLOUT_FIXTURE: "0",
        VERSION_FIXTURE: '{"serverVersion":{"gitVersion":"v1.36.0"}}',
        ...overrides,
      },
    };
    const launch = () =>
      spawnSync(bashLauncher, ["--noprofile", "--norc", "-s"], {
        ...inputs,
        // The receipts must change to the release checkout themselves.
        cwd: body === before || body === after ? directory : repoRoot,
        encoding: "utf8",
      });
    if (body !== before) return launch();
    // Most cases start from the same healthy capture. Run it once for each distinct set of inputs and give the later
    // cases a copy of the files it wrote. A failed capture is never reused.
    const key = JSON.stringify(inputs).replaceAll(JSON.stringify(inputs.env.EVIDENCE_DIR).slice(1, -1), "");
    const captured = successfulBaselineCaptures.get(key);
    if (captured) {
      expect(readdirSync(directory)).toEqual([]);
      for (const [file, content] of captured.files) writeFileSync(path.join(directory, file), content);
      return captured.result;
    }
    const result = launch();
    if (result.status === 0) {
      const files = readdirSync(directory).map((file) => [file, readFileSync(path.join(directory, file))]);
      successfulBaselineCaptures.set(key, { result, files });
    }
    return result;
  };
  try {
    const readArtifact = (name) => JSON.parse(readFileSync(path.join(directory, `ingress-nginx-${name}.json`), "utf8"));
    check({
      before,
      after,
      apply,
      run,
      helm,
      appliedHelm,
      rolledBackHelm,
      rollbackHistory,
      appliedPods,
      service,
      pods,
      ownedPod,
      workload,
      manifest,
      readArtifact,
      readImages: () =>
        JSON.parse(readFileSync(path.join(directory, "ingress-nginx-controller-images.json"), "utf8")).pods,
      readPodDiagnostics: () =>
        JSON.parse(readFileSync(path.join(directory, "ingress-nginx-controller-diagnostics.json"), "utf8")),
      readReceipt: () =>
        JSON.parse(readFileSync(path.join(directory, "ingress-nginx-failed-apply-readback.json"), "utf8")),
      readSuccess: () => readArtifact("success-readback").result,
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
    "capture_maintenance_candidate",
    "confirm",
    "expected_ingress_release",
    "ingress_nginx_only",
    "ingress_restore",
    "preflight_only",
    "release_ref",
    "restore_source_attempt",
    "restore_source_commit",
    "restore_source_run",
  ]);
  expect(inputs.capture_maintenance_candidate).toMatchObject({ required: false, type: "boolean", default: false });
  expect(inputs.confirm).toMatchObject({ required: true, type: "string" });
  expect(inputs.release_ref).toMatchObject({ required: true, type: "string" });
  expect(inputs.preflight_only).toMatchObject({ type: "boolean", default: false });
  expect(inputs.ingress_nginx_only).toMatchObject({ type: "boolean", default: false });
  expect(inputs.ingress_restore).toMatchObject({ type: "boolean", default: false });
  for (const key of ["restore_source_attempt", "restore_source_commit", "restore_source_run"]) {
    expect(inputs[key]).toMatchObject({ type: "string", required: false });
  }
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
    INGRESS_RESTORE_MODE: "${{ inputs.ingress_restore }}",
    CAPTURE_MAINTENANCE_CANDIDATE: "${{ inputs.capture_maintenance_candidate }}",
    RESTORE_SOURCE_RUN: "${{ inputs.restore_source_run }}",
    RESTORE_SOURCE_ATTEMPT: "${{ inputs.restore_source_attempt }}",
    RESTORE_SOURCE_COMMIT: "${{ inputs.restore_source_commit }}",
  });
  expect(refusal.run).toContain(
    `"true,true,false,${CONFIRM_RESTORE}"|"true,true,false,${CONFIRM_RECONCILED_RESTORE}") ;;`,
  );
  expect(refusal.run).toContain(`"false,true,true,${CONFIRM_INGRESS}"|"false,true,false,${CONFIRM_INGRESS}") ;;`);
  expect(refusal.run).toContain(`"false,false,true,${CONFIRM}"|"false,false,false,${CONFIRM}") ;;`);
  expect(refusal.run).toContain('if ! [[ "$RELEASE_REF" =~ ^[0-9a-f]{40}$ ]]; then');
  expect(refusal.run).toContain('if [ "$GITHUB_REF" != "refs/heads/main" ]; then');
  expect(refusal.run).toContain('if [ "$INGRESS_NGINX_ONLY" = "true" ] && [ "$RELEASE_REF" != "$GITHUB_SHA" ]; then');
  expect(refusal.run).toContain('elif [ "$INGRESS_NGINX_ONLY" = "true" ] && [ "$PREFLIGHT_ONLY" = "false" ]; then');
  expect(refusal.run).toContain('if ! [[ "$EXPECTED_INGRESS_RELEASE" =~ ^[1-9]');
  expect(refusal.run).toContain('elif [ -n "$EXPECTED_INGRESS_RELEASE" ]; then');
  expect(refusal.run.match(/^\s+exit 1$/gm)?.length ?? 0).toBeGreaterThanOrEqual(3);

  const apply = workflow.jobs[APPLY_JOB];
  expect(asList(apply.needs)).toEqual([REFUSE_JOB]);
  expect(apply.if).toBeUndefined();
  expect(apply.environment).toBe("staging");
  expect(apply.permissions).toEqual({ contents: "read", actions: "read" });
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
    CONFIRM: "${{ inputs.confirm }}",
    INGRESS_RESTORE_MODE: "${{ inputs.ingress_restore }}",
    RESTORE_SOURCE_RUN: "${{ inputs.restore_source_run }}",
    RESTORE_SOURCE_ATTEMPT: "${{ inputs.restore_source_attempt }}",
    RESTORE_SOURCE_COMMIT: "${{ inputs.restore_source_commit }}",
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
  expect(new Set(JSON.stringify(workflow).match(/secrets\.[A-Z_]+/g))).toEqual(new Set([`secrets.${TOKEN}`]));
  const doctl = applySteps(workflow).find((step) => String(step.uses ?? "").startsWith("digitalocean/action-doctl@"));
  expect(doctl?.with).toEqual({ version: "2.19.0", no_auth: "true" });
}

function assertStagingOnlyContext(raw, receipts = receiptsSource) {
  const workflow = parseYaml(raw);
  const context = stepNamed(workflow, STEP.context);
  expect(context.run.trim().split("\n").at(-1)).toBe('"$lookup/scripts/use-staging-cluster.sh"');
  expect(context.run).not.toMatch(/\bdoctl\b|\bterraform\b/);

  const steps = applySteps(workflow);
  const contextIndex = stepIndex(workflow, STEP.context);
  for (const step of steps.slice(0, contextIndex)) {
    expect(String(step.run ?? "")).not.toMatch(/\bhelm\b|\bkubectl\b/);
  }
  const identity = steps[contextIndex + 1];
  expect(identity.name).toBe(STEP.identity);
  expect(identity).not.toHaveProperty("if");
  expect(identity).not.toHaveProperty("continue-on-error");
  const probe = stepNamed(workflow, STEP.probe);
  expect(stepIndex(workflow, STEP.probe) + 1).toBe(stepIndex(workflow, STEP.apply));
  expect(probe.if).toBe("inputs.ingress_restore == false");
  expect(probe.run).toContain('if [ -n "${DIGITALOCEAN_ACCESS_TOKEN:-}" ]; then');
  expect(probe.run).toContain('echo "DIGITALOCEAN_ACCESS_TOKEN presence count: ${token_presence_count}"');
  for (const shell of [...steps.map((step) => step.run ?? ""), receipts]) {
    expect(shell).not.toMatch(/(?:echo|printf)[^\n]*\$\{?DIGITALOCEAN_ACCESS_TOKEN\}?"?\s*(?:$|[;|>])/m);
    expect(shell).not.toMatch(/\bset\s+-[a-z]*x/);
  }

  expect(raw).not.toMatch(/environment:\s*["']?production/);
  expect(raw).not.toMatch(/production\.tfstate/);
  expect(raw).not.toMatch(/--environment\s+production/);
  expect(raw).not.toMatch(/chase-sets-production/);
}

function assertScopedApply(raw, receipts = receiptsSource) {
  const workflow = parseYaml(raw);
  const apply = stepNamed(workflow, STEP.apply);
  expect(apply.id).toBe("apply");
  expect(apply.if).toBe(
    "inputs.preflight_only == false && inputs.ingress_restore == false && " +
      "(inputs.capture_maintenance_candidate == false || steps.candidate-preflight.outcome == 'success')",
  );
  expect(apply.run).toMatch(/^set -euo pipefail$/m);
  const invocations = [...apply.run.matchAll(/node \.\/scripts\/doks-cluster-addons\.mjs([^|\n]*)/g)];
  expect(invocations.map((match) => match[1].trim())).toEqual(['--environment staging "${component_args[@]}" 2>&1']);
  expect(apply.run).toContain(
    'true) component_args=(--component ingress-nginx --existing-ingress-only --ingress-apply-id "$INGRESS_APPLY_ID") ;;',
  );
  expect(apply.run).toContain("false) component_args=() ;;");
  expect(apply.run).toContain("*) echo 'Unknown staging add-on mode.' >&2; exit 1 ;;");

  for (const step of allSteps(workflow)) {
    const optionalCandidate = [STEP.candidate, STEP.candidateUpload].includes(step.name);
    expect(step["continue-on-error"], `${step.name ?? step.uses} changed failure handling`).toBe(
      optionalCandidate ? true : undefined,
    );
    if (step.run === undefined) continue;
    if (step.run.includes("\n")) expect(step.run, `${step.name} is not fail-closed`).toMatch(/^set -euo pipefail$/m);
    if (step.name === STEP.apply) continue;
    expect(step.run, `${step.name} invokes the planner`).not.toContain("doks-cluster-addons.mjs");
    expect(step.run, `${step.name} mutates the cluster`).not.toMatch(MUTATING_COMMAND);
  }
  expect(receipts).toMatch(/^set -euo pipefail$/m);
  expect(
    receipts.replace('import { pinned } from "./scripts/doks-cluster-addons.mjs";', ""),
    "the receipts invoke the planner",
  ).not.toContain("doks-cluster-addons.mjs");
  expect(receipts, "the receipts mutate the cluster").not.toMatch(MUTATING_COMMAND);
  const restoreDeps = stepNamed(workflow, STEP.restoreDeps);
  const restore = stepNamed(workflow, STEP.restore);
  expect(stepIndex(workflow, STEP.restoreDeps)).toBeGreaterThan(stepIndex(workflow, STEP.context));
  expect(stepIndex(workflow, STEP.restore)).toBeGreaterThan(stepIndex(workflow, STEP.restoreDeps));
  expect(restoreDeps.if).toBe("inputs.ingress_restore == true");
  expect(restoreDeps.env).toBeUndefined();
  expect(restoreDeps.run).toContain("pnpm --filter chase-sets install --frozen-lockfile --ignore-scripts");
  expect(restore.if).toBe("inputs.ingress_restore == true");
  expect(restore.env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
  expect(restore.run).toContain(
    'node ./scripts/staging-ingress-rollback.mjs > "$EVIDENCE_DIR/staging-ingress-restore-readback.json"',
  );
}

function assertBoundedEvidence(raw, receipts = receiptsSource) {
  const workflow = parseYaml(raw);
  const apply = workflow.jobs[APPLY_JOB];
  expect(apply.env.EVIDENCE_DIR).toBe("${{ github.workspace }}/artifacts/staging-cluster-addons");
  const order = [
    STEP.before,
    STEP.probe,
    STEP.apply,
    STEP.after,
    STEP.evidence,
    STEP.candidate,
    STEP.scan,
    STEP.upload,
    STEP.candidateUpload,
  ].map((name) => stepIndex(workflow, name));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(applySteps(workflow)[0].run).toContain(
    'echo "JOB_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_ENV"',
  );

  const before = stepNamed(workflow, STEP.before);
  expect(before.if).toBe("inputs.ingress_restore == false");
  // A full run can check out a release older than the script.
  expect(before.run).toContain(`receipts="$RUNNER_TEMP/staging-addons-receipts"
mkdir -p "$receipts"
git archive "$GITHUB_SHA" ${receiptsFile} | tar -x -C "$receipts"
cd "$receipts"
bash ${receiptsFile} before "$GITHUB_WORKSPACE"
`);
  expect(receipts).toContain('record_releases "$EVIDENCE_DIR/helm-releases-before.json"');
  expect(receipts).toContain('.name == "ingress-nginx"))');
  expect(receipts).toContain(
    'select(length == 1) | .[0] | select(.status == "deployed") | {revision, chart, app_version}',
  );
  expect(receipts).toContain('[.revision, .chart, .app_version] | join(",") == $expected');
  expect(receipts).toContain("pnpm --filter chase-sets install --frozen-lockfile --ignore-scripts");
  expect(receipts).toContain('load_balancer_receipt > "$EVIDENCE_DIR/ingress-nginx-load-balancer-before.json"');
  expect(receipts).toContain('> "$EVIDENCE_DIR/ingress-nginx-controller-images-before.json"');
  const after = stepNamed(workflow, STEP.after);
  expect(after.id).toBe("after-apply");
  expect(after.if).toBe(
    "always() && inputs.ingress_restore == false && (steps.apply.outcome == 'success' || steps.apply.outcome == 'failure')",
  );
  expect(after.run).toBe(`set -euo pipefail
cd "$RUNNER_TEMP/staging-addons-receipts"
bash ${receiptsFile} after "$GITHUB_WORKSPACE"
`);
  expect(after.env).toEqual({ APPLY_OUTCOME: "${{ steps.apply.outcome }}" });
  expect(receipts).toContain('record_releases "$EVIDENCE_DIR/helm-releases-after.json"');
  expect(receipts).toContain('if [ "$INGRESS_NGINX_ONLY" = "true" ]; then');
  expect(receipts).toContain('if [ "$APPLY_OUTCOME" = "success" ]; then');
  expect(receipts).toContain('if [ "$APPLY_OUTCOME" = "failure" ]; then');
  expect(receipts).toContain(
    'load_balancer_receipt --argjson allowDrift true > "$EVIDENCE_DIR/ingress-nginx-load-balancer-after.json"',
  );
  expect(receipts).toContain('jq -es "$@" -f ./scripts/staging-ingress-load-balancer-receipt.jq');
  expect(receipts).toContain(
    'cmp -s "$EVIDENCE_DIR/ingress-nginx-load-balancer-before.json" "$EVIDENCE_DIR/ingress-nginx-load-balancer-after.json"',
  );
  expect(receipts).toContain("rollout status deployment/ingress-nginx-controller");
  expect(receipts).toContain("app.kubernetes.io/instance=ingress-nginx,app.kubernetes.io/component=controller");
  expect(receipts).toContain('> "$EVIDENCE_DIR/ingress-nginx-kubernetes-version.json"');
  expect(receipts).toContain('> "$EVIDENCE_DIR/ingress-nginx-controller-images.json"');
  expect(receipts).toContain('> "$EVIDENCE_DIR/ingress-nginx-controller-diagnostics.json"');
  expect(receipts).toContain('> "$EVIDENCE_DIR/ingress-nginx-failed-apply-readback.json"');
  expect(receipts).toContain("unchanged/verified-template-rollback/unchanged) readback=verified-template-rollback");
  expect(receipts).toContain("unchanged/unchanged-baseline/unchanged) readback=unchanged-baseline");
  expect(receipts).toContain("{name, namespace, chart, app_version, revision, status}");
  expect(stepNamed(workflow, STEP.apply).run).toContain(
    'echo "PLANNER_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_ENV"',
  );

  const evidence = stepNamed(workflow, STEP.evidence);
  expect(evidence.id).toBe("evidence");
  expect(evidence.if).toBe("always() && inputs.ingress_restore == false");
  for (const field of [
    "checkedOutSha",
    "preflightOnly",
    'ingressNginxOnly: ($ENV.INGRESS_NGINX_ONLY == "true")',
    'kubeSystemUID: text("KUBE_SYSTEM_UID")',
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

  const candidate = stepNamed(workflow, STEP.candidate);
  expect(candidate.id).toBe("maintenance-candidate");
  expect(candidate.if).toBe(
    "inputs.capture_maintenance_candidate == true && github.ref == 'refs/heads/main' && " +
      "inputs.release_ref == github.sha && inputs.ingress_nginx_only == true && " +
      "inputs.preflight_only == false && inputs.ingress_restore == false && " +
      "steps.candidate-preflight.outcome == 'success' && " +
      "steps.apply.outcome == 'success' && steps.after-apply.outcome == 'success' && steps.evidence.outcome == 'success'",
  );
  expect(candidate["continue-on-error"]).toBe(true);
  expect(candidate["timeout-minutes"]).toBe(5);
  expect(candidate.env).toEqual({
    DOKS_CLUSTER_IDENTITY: "${{ vars.STAGING_DOKS_KUBE_SYSTEM_UID }}",
    DOKS_ARGO_ROLLOUTS_ENABLED: "${{ vars.STAGING_ARGO_ROLLOUTS_ENABLED }}",
    DOKS_CERT_MANAGER_ARCHIVE: "${{ steps.candidate-preflight.outputs.archive }}",
  });
  expect(candidate.run).not.toContain("curl");
  const prepare = stepNamed(workflow, STEP.candidatePreflight);
  expect(prepare.id).toBe("candidate-preflight");
  expect(prepare.run).toContain("https://charts.jetstack.io/charts/cert-manager-v1.16.2.tgz");
  expect(prepare.run).toContain("0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef");
  expect(apply.env.CANDIDATE_FILE).toBe("${{ github.workspace }}/artifacts/staging-ingress-maintenance-candidate.json");

  const scan = stepNamed(workflow, STEP.scan);
  expect(scan.id).toBe("scan");
  expect(scan.if).toBe("always() && steps.evidence.outcome == 'success'");
  expect(scan.env).toEqual({
    [TOKEN]: `\${{ secrets.${TOKEN} }}`,
    CANDIDATE_OUTCOME: "${{ steps.maintenance-candidate.outcome }}",
  });
  expect(scan.run).toContain(`grep -raqE 'certificate-authority-data|client-key-data|current-context:' -- "$target"`);
  expect(scan.run).toContain(`grep -raqF -f <(printf '%s\\n' "$DIGITALOCEAN_ACCESS_TOKEN") -- "$target"`);
  expect(scan.run).not.toMatch(/grep[^\n]*-e\s+"?\$\{?DIGITALOCEAN_ACCESS_TOKEN/);

  const uploads = allSteps(workflow).filter((step) => String(step.uses ?? "").startsWith("actions/upload-artifact@"));
  expect(uploads).toHaveLength(3);
  const [upload, candidateUpload, restoreUpload] = uploads;
  expect(upload.name).toBe(STEP.upload);
  expect(upload.if).toBe("always() && steps.scan.outcome == 'success'");
  expect(upload.with).toMatchObject({
    name: "staging-cluster-addons-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ env.EVIDENCE_DIR }}",
    "if-no-files-found": "error",
  });
  expect(upload.with["retention-days"]).toBeGreaterThan(0);
  expect(candidateUpload.name).toBe(STEP.candidateUpload);
  expect(candidateUpload.if).toBe(
    "steps.maintenance-candidate.outcome == 'success' && steps.scan.outcome == 'success' && " +
      "steps.scan.outputs.candidate_scan == 'approved'",
  );
  expect(candidateUpload["continue-on-error"]).toBe(true);
  expect(candidateUpload.with).toMatchObject({
    name: "staging-ingress-maintenance-candidate-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ env.CANDIDATE_FILE }}",
    "if-no-files-found": "error",
  });
  expect(restoreUpload.name).toBe(STEP.restoreUpload);
  expect(restoreUpload.if).toBe("steps.ingress-restore.outcome == 'success'");
  expect(restoreUpload.with).toMatchObject({
    name: "staging-ingress-restore-${{ github.run_id }}-${{ github.run_attempt }}",
    path: "${{ env.EVIDENCE_DIR }}/staging-ingress-restore-readback.json",
    "if-no-files-found": "error",
  });
  expect(raw).not.toMatch(/path:[^\n]*(?:RUNNER_TEMP|runner\.temp|kubeconfig)/i);
}

const assertions = {
  "dispatch boundary": assertDispatchBoundary,
  "step-local secrets": assertStepLocalSecrets,
  "staging-only context": assertStagingOnlyContext,
  "scoped apply": assertScopedApply,
  "bounded evidence": assertBoundedEvidence,
};

function runHelmInventory(command, version, versionExit = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "staging-helm-inventory-"));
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
        # Like jq, prints nothing and succeeds when the input is empty.
        IFS= read -r line || return 0
      fi
      printf '%s\\n' "$line"
    }
  `;
  try {
    const result = spawnSync(
      bashLauncher,
      ["--noprofile", "--norc", "-s", "--", version, String(versionExit), dir.replaceAll("\\", "/")],
      { input: `${stubs}\n${receiptsCommand(command)}`, cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
    );
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout.trim() };
  } finally {
    rmSync(path.join(dir, "helm-releases-before.json"), { force: true });
    rmSync(path.join(dir, "helm-releases-after.json"), { force: true });
    rmdirSync(dir);
  }
}

function candidateFixture(onTestFinished, { rootEvidence = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "staging-ingress-candidate-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const common = {
    RUNNER_TEMP: dir,
    EVIDENCE_DIR: path.join(dir, "evidence"),
    CANDIDATE_FILE: path.join(dir, "candidate.json"),
  };
  const root = path.join(common.EVIDENCE_DIR, "staging-cluster-addons-evidence.json");
  const outputs = path.join(dir, "outputs");
  const calls = path.join(dir, "calls");
  const baseline = '{"synthetic":"existing evidence"}\n';
  const uid = "11111111-2222-4333-8444-555555555555";
  mkdirSync(common.EVIDENCE_DIR);
  if (rootEvidence) writeFileSync(root, baseline);
  const run = (name, variables, prelude = "") => {
    const result = spawnSync(bashLauncher, ["--noprofile", "--norc", "-s"], {
      input: `${prelude}\n${stepNamed(parseYaml(source), name).run}`,
      cwd: repoRoot,
      env: {
        ...process.env,
        ...Object.fromEntries(Object.entries(common).map(([key, value]) => [key, value.replaceAll("\\", "/")])),
        ...variables,
      },
      timeout: 15_000,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    return result;
  };
  const prepare = (overrides = {}) => {
    writeFileSync(outputs, "");
    const result = run(
      STEP.candidatePreflight,
      {
        DOKS_CLUSTER_IDENTITY: uid,
        KUBE_SYSTEM_UID: uid,
        DOKS_ARGO_ROLLOUTS_ENABLED: "false",
        PIN_CASE: "accepted",
        GITHUB_OUTPUT: outputs.replaceAll("\\", "/"),
        ...overrides,
      },
      `
        curl() {
          printf 'fetch\\n' >> "$RUNNER_TEMP/calls"
          while [ "$#" -gt 0 ] && [ "$1" != '--output' ]; do shift; done
          test "$#" -eq 3 && test "$3" = 'https://charts.jetstack.io/charts/cert-manager-v1.16.2.tgz' || return 1
          if [ "$PIN_CASE" != 'missing' ]; then printf 'synthetic archive bytes' > "$2"; fi
        }
        if [ "$PIN_CASE" = 'accepted' ]; then
          sha256sum() { IFS= read -r _; }
        fi
      `,
    );
    return { ...result, output: readFileSync(outputs, "utf8").trim() };
  };
  const collect = (overrides = {}, prepared = prepare()) => {
    expect(prepared.status).toBe(0);
    expect(prepared.output).toMatch(/^archive=.+/);
    return run(
      STEP.candidate,
      {
        DOKS_CERT_MANAGER_ARCHIVE: prepared.output.slice("archive=".length),
        COLLECT_EXIT: "0",
        ...overrides,
      },
      `
        node() {
          printf 'collect\\n' >> "$RUNNER_TEMP/calls"
          test "$1" = './scripts/doks-capture-staging-maintenance-receipt.mjs' &&
            test -s "$DOKS_CERT_MANAGER_ARCHIVE" || return 1
          printf '%s\\n' '{"status":"candidate","receipt":{"schema":"doks-staging-ingress-receipt-candidate/v1"}}'
          return "$COLLECT_EXIT"
        }
      `,
    );
  };
  const scan = (outcome, prelude) => {
    writeFileSync(outputs, "");
    const result = run(
      STEP.scan,
      {
        CANDIDATE_OUTCOME: outcome,
        DIGITALOCEAN_ACCESS_TOKEN: SYNTHETIC_SCAN_TOKEN,
        GITHUB_OUTPUT: outputs.replaceAll("\\", "/"),
      },
      prelude,
    );
    const output = readFileSync(outputs, "utf8").trim();
    const standard = result.status === 0;
    // Evaluate the upload gates pinned by assertBoundedEvidence against real scan results.
    const uploads = { standard, candidate: standard && outcome === "success" && output === "candidate_scan=approved" };
    return { ...result, output, uploads };
  };
  return { baseline, root, calls, candidate: common.CANDIDATE_FILE, prepare, collect, scan };
}

describe("Platform Staging Cluster Add-ons workflow contract (#10045)", () => {
  const restoreInputs = {
    CONFIRM: CONFIRM_RESTORE,
    RELEASE_REF: "a".repeat(40),
    GITHUB_SHA: "a".repeat(40),
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ID: "300",
    PREFLIGHT_ONLY: "false",
    INGRESS_NGINX_ONLY: "true",
    EXPECTED_INGRESS_RELEASE: "",
    INGRESS_RESTORE_MODE: "true",
    RESTORE_SOURCE_RUN: "200",
    RESTORE_SOURCE_ATTEMPT: "2",
    RESTORE_SOURCE_COMMIT: "b".repeat(40),
    CAPTURE_MAINTENANCE_CANDIDATE: "false",
  };
  const clearSource = { RESTORE_SOURCE_RUN: "", RESTORE_SOURCE_ATTEMPT: "", RESTORE_SOURCE_COMMIT: "" };

  it.each([
    ["exact restore", {}, true],
    ["candidate capture cannot select restore", { CAPTURE_MAINTENANCE_CANDIDATE: "true" }, false],
    [
      "candidate capture cannot select a full add-on apply",
      {
        ...clearSource,
        CONFIRM,
        INGRESS_NGINX_ONLY: "false",
        INGRESS_RESTORE_MODE: "false",
        CAPTURE_MAINTENANCE_CANDIDATE: "true",
      },
      false,
    ],
    [
      "candidate capture cannot select preflight only",
      {
        ...clearSource,
        CONFIRM: CONFIRM_INGRESS,
        PREFLIGHT_ONLY: "true",
        INGRESS_RESTORE_MODE: "false",
        CAPTURE_MAINTENANCE_CANDIDATE: "true",
      },
      false,
    ],
    [
      "candidate capture accepts exact forward ingress apply",
      {
        ...clearSource,
        CONFIRM: CONFIRM_INGRESS,
        INGRESS_RESTORE_MODE: "false",
        EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.11.3,1.11.3",
        CAPTURE_MAINTENANCE_CANDIDATE: "true",
      },
      true,
    ],
    ["exact reconciled restore", { CONFIRM: CONFIRM_RECONCILED_RESTORE }, true],
    [
      "reconciliation cannot select the apply path",
      { ...clearSource, CONFIRM: CONFIRM_RECONCILED_RESTORE, INGRESS_RESTORE_MODE: "false", PREFLIGHT_ONLY: "true" },
      false,
    ],
    [
      "reconciliation cannot read a different branch",
      { CONFIRM: CONFIRM_RECONCILED_RESTORE, GITHUB_REF: "refs/heads/fix" },
      false,
    ],
    [
      "reconciliation cannot accept another revision tuple",
      { CONFIRM: CONFIRM_RECONCILED_RESTORE, EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.11.3,1.11.3" },
      false,
    ],
    [
      "standalone ingress apply",
      {
        ...clearSource,
        CONFIRM: CONFIRM_INGRESS,
        INGRESS_RESTORE_MODE: "false",
        EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.11.3,1.11.3",
      },
      true,
    ],
    [
      "full add-on preflight",
      {
        ...clearSource,
        CONFIRM,
        INGRESS_RESTORE_MODE: "false",
        INGRESS_NGINX_ONLY: "false",
        PREFLIGHT_ONLY: "true",
      },
      true,
    ],
    ["ordinary apply with extra restore source", { CONFIRM: CONFIRM_INGRESS, INGRESS_RESTORE_MODE: "false" }, false],
    ["restore with apply confirmation", { CONFIRM: CONFIRM_INGRESS }, false],
    ["restore with preflight", { PREFLIGHT_ONLY: "true" }, false],
    ["restore with full add-ons", { INGRESS_NGINX_ONLY: "false" }, false],
    ["restore with legacy apply tuple", { EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.11.3,1.11.3" }, false],
    ["restore from another main commit", { RELEASE_REF: "c".repeat(40) }, false],
    ["restore from a named branch", { GITHUB_REF: "refs/heads/codex/restore" }, false],
    ["restore points to itself", { RESTORE_SOURCE_RUN: "300" }, false],
    ["restore without attempt", { RESTORE_SOURCE_ATTEMPT: "" }, false],
    ["restore with non-canonical run id", { RESTORE_SOURCE_RUN: "0200" }, false],
    ["restore with null source SHA", { RESTORE_SOURCE_COMMIT: "0".repeat(40) }, false],
  ])("SYNTHETIC exact admission shell: %s", (_label, patch, accepted) => {
    const workflow = parseYaml(source);
    const { run } = workflow.jobs[REFUSE_JOB].steps[0];
    const result = spawnSync(bashLauncher, ["--noprofile", "--norc", "-s"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 15_000,
      input: run,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...restoreInputs, ...patch },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
  });

  it.each([
    ["active namespace", { phase: "Active" }, "018fb168-1dce-43ae-a520-027ee8f4b28e", false, true],
    ["terminating namespace", { phase: "Terminating" }, "018fb168-1dce-43ae-a520-027ee8f4b28e", true, false],
    ["untyped UID", { phase: "Active" }, ["018fb168-1dce-43ae-a520-027ee8f4b28e"], false, false],
  ])("SYNTHETIC exact staging cluster UID from %s", (_label, status, uid, deleting, accepted) => {
    const workflow = parseYaml(source);
    const { run } = stepNamed(workflow, STEP.identity);
    const prefix = `
      set -euo pipefail
      GITHUB_ENV="$1"
      namespace_json="$2"
      INGRESS_NGINX_ONLY=true
      kubectl() {
        case "$*" in
          "config current-context") echo do-nyc3-chase-sets-staging ;;
          "--context do-nyc3-chase-sets-staging get namespace kube-system --request-timeout=15s -o json")
            printf '%s' "$namespace_json" ;;
          *) return 9 ;;
        esac
      }
    `;
    const metadata = { name: "kube-system", uid, ...(deleting ? { deletionTimestamp: "2026-12-04T00:00:00Z" } : {}) };
    const directory = mkdtempSync(path.join(tmpdir(), "staging-ingress-uid-"));
    const envPath = path.join(directory, "env.txt");
    try {
      const result = spawnSync(
        bashLauncher,
        [
          "--noprofile",
          "--norc",
          "-s",
          "--",
          envPath.replaceAll("\\", "/"),
          JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata, status }),
        ],
        { input: prefix + run, cwd: repoRoot, encoding: "utf8", timeout: 15_000 },
      );
      expect(result.error).toBeUndefined();
      if (accepted) {
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(envPath, "utf8").trim()).toBe(
          `KUBE_SYSTEM_UID=${uid}\nKUBE_CONTEXT=do-nyc3-chase-sets-staging`,
        );
      } else {
        expect(result.status, result.stderr).not.toBe(0);
        expect(readdirSync(directory)).toEqual([]);
      }
    } finally {
      rmSync(envPath, { force: true });
      rmdirSync(directory);
    }
  });

  it("SYNTHETIC exact staging cluster identity of a full add-on run is the context alone, without a namespace read", () => {
    const { run } = stepNamed(parseYaml(source), STEP.identity);
    const prefix = `
      set -euo pipefail
      GITHUB_ENV="$1"
      INGRESS_NGINX_ONLY=false
      kubectl() {
        case "$*" in
          "config current-context") echo do-nyc3-chase-sets-staging ;;
          *) echo "unexpected kubectl $*" >&2; return 9 ;;
        esac
      }
    `;
    const directory = mkdtempSync(path.join(tmpdir(), "staging-addons-context-"));
    const envPath = path.join(directory, "env.txt");
    try {
      const result = spawnSync(bashLauncher, ["--noprofile", "--norc", "-s", "--", envPath.replaceAll("\\", "/")], {
        input: prefix + run,
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(readFileSync(envPath, "utf8").trim()).toBe("KUBE_CONTEXT=do-nyc3-chase-sets-staging");
    } finally {
      rmSync(envPath, { force: true });
      rmdirSync(directory);
    }
  });

  it("SYNTHETIC exact apply shell forwards its run marker and keeps a nonzero planner outcome", () =>
    ingressEvidenceFixture(({ apply, run }) => {
      const result = run(`node() { printf '%s\n' "$@"; return 27; }\n${apply}`);
      expect(result.error).toBeUndefined();
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([
        "./scripts/doks-cluster-addons.mjs",
        "--environment",
        "staging",
        "--component",
        "ingress-nginx",
        "--existing-ingress-only",
        "--ingress-apply-id",
        "staging-ingress-900000001-1",
      ]);
      expect(result.status).toBe(27);
    }));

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
        expect(result.status === 0, result.stderr).toBe(scenario === "exact");
      }),
  );

  it.each(["read failed", "empty manifest", "duplicate controller", "unsafe defaults"])(
    "SYNTHETIC before-apply %s does not reach the staging planner",
    (scenario) =>
      ingressEvidenceFixture(({ before, apply, run, manifest, readArtifact }) => {
        const baseline = manifest("baseline");
        const yaml = stringifyYaml(baseline);
        baseline.spec.template.spec.securityContext = false;
        const result = run(`${before}\nnode() { echo planner-unexpectedly-reached; }\n${apply}`, undefined, undefined, {
          BASELINE_MANIFEST_EXIT: scenario === "read failed" ? "19" : "0",
          BASELINE_MANIFEST_FIXTURE: {
            "read failed": yaml,
            "empty manifest": "",
            "duplicate controller": `${yaml}---\n${yaml}`,
            "unsafe defaults": stringifyYaml(baseline),
          }[scenario],
        });
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("Could not verify the exact baseline Helm payload");
        expect(result.stdout).not.toContain("planner-unexpectedly-reached");
        expect(() => readArtifact("template-before")).toThrow();
      }),
  );

  it.each([
    ["unchanged", "verified-template-rollback", 0],
    ["changed", "drifted", 1],
    ["changed targetPort only", "drifted", 1],
    ["changed with unreadable rollback manifest", "drifted", 1],
    ["missing IPv4", "drifted", 1],
    ["missing status", "drifted", 1],
    ["malformed status", "unverified", 1],
    ["malformed ingress", "unverified", 1],
    ["raw NUL", "unverified", 1],
    ["unavailable", "unverified", 1],
    ["unrelated selector", "unverified", 1],
  ])("SYNTHETIC failed ingress apply reads back the %s Service", (scenario, expected, status) =>
    ingressEvidenceFixture(({ before, after, run, rolledBackHelm, rollbackHistory, service, readReceipt }) => {
      expect(run(before).status).toBe(0);
      const unreadableRollback = scenario === "changed with unreadable rollback manifest";
      const serviceFixture =
        scenario === "unavailable"
          ? ""
          : JSON.stringify({
              ...service,
              spec:
                scenario === "unrelated selector"
                  ? { ...service.spec, selector: { app: "unrelated" } }
                  : scenario === "changed targetPort only"
                    ? {
                        ...service.spec,
                        ports: [{ ...service.spec.ports[0], targetPort: 8081 }, service.spec.ports[1]],
                      }
                    : service.spec,
              metadata: {
                ...service.metadata,
                uid:
                  scenario.startsWith("changed") && scenario !== "changed targetPort only"
                    ? "synthetic-changed-service"
                    : service.metadata.uid,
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
      const result = run(after, [rolledBackHelm], serviceFixture, {
        HISTORY_FIXTURE: JSON.stringify(rollbackHistory),
        ...(unreadableRollback && { RESTORED_MANIFEST_EXIT: "19" }),
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(readReceipt()).toEqual({
        result: expected,
        service: status === 0 ? "unchanged" : expected,
        release: unreadableRollback ? "unverified" : "verified-template-rollback",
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
          release: "unchanged-baseline",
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
        release: "unchanged-baseline",
        images: "unverified",
      });
    }));

  it.each(["an unrelated Deployment restart", "a new owner with the same template"])(
    "SYNTHETIC marked Helm template no-op cannot claim %s",
    (scenario) =>
      ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, ownedPod, workload, readArtifact }) => {
        const incumbent = structuredClone(appliedPods);
        ownedPod(incumbent.items[0], "pinned-incumbent");
        incumbent.items[0].metadata.uid = "synthetic-incumbent-pod";
        expect(
          run(before, [{ ...appliedHelm, revision: "3" }], undefined, {
            EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.15.1,1.15.1",
            PODS_FIXTURE: JSON.stringify(incumbent),
            WORKLOAD_STATE: "pinned-incumbent",
          }).status,
        ).toBe(0);
        const { deployment, replicaSet } = workload("applied", 1);
        if (scenario === "an unrelated Deployment restart") {
          for (const resource of [deployment, replicaSet]) {
            resource.spec.template.metadata.annotations = {
              "kubectl.kubernetes.io/restartedAt": "2026-12-03T01:02:03Z",
            };
          }
        }
        const result = run(after, [appliedHelm], undefined, {
          APPLY_OUTCOME: "success",
          DEPLOYMENT_FIXTURE: JSON.stringify(deployment),
          REPLICASETS_FIXTURE: JSON.stringify({ items: [replicaSet] }),
        });
        expect(result.status, result.stderr).toBe(1);
        expect(readArtifact("success-readback")).toEqual({
          result: "unverified",
          reason: "helm-template-unchanged",
          attemptedTemplate: {
            revision: 4,
            digest: readArtifact("template-before").digest,
            payloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        });
      }),
  );

  it("SYNTHETIC same-image template change proves rollout with only Kubernetes defaults added live", () =>
    ingressEvidenceFixture(
      ({ before, after, run, appliedHelm, appliedPods, ownedPod, manifest, workload, readArtifact }) => {
        const incumbent = structuredClone(appliedPods);
        ownedPod(incumbent.items[0], "pinned-incumbent");
        incumbent.items[0].metadata.uid = "synthetic-incumbent-pod";
        expect(
          run(before, [{ ...appliedHelm, revision: "3" }], undefined, {
            EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.15.1,1.15.1",
            PODS_FIXTURE: JSON.stringify(incumbent),
            WORKLOAD_STATE: "pinned-incumbent",
          }).status,
        ).toBe(0);
        const attempted = manifest("applied");
        attempted.spec.template.spec.containers[0].args = ["--synthetic-new-arg"];
        attempted.spec.template.spec.serviceAccountName = "synthetic-ingress";
        attempted.spec.template.spec.volumes = [{ name: "synthetic-cert", secret: { secretName: "synthetic-cert" } }];
        const { deployment, replicaSet } = workload("applied", 1);
        for (const resource of [deployment, replicaSet]) {
          const template = structuredClone(attempted.spec.template);
          template.metadata = { creationTimestamp: null, labels: resource.spec.template.metadata.labels };
          Object.assign(template.spec, {
            dnsPolicy: "ClusterFirst",
            restartPolicy: "Always",
            schedulerName: "default-scheduler",
            securityContext: {},
            terminationGracePeriodSeconds: 30,
            serviceAccount: "synthetic-ingress",
          });
          template.spec.volumes[0].secret.defaultMode = 420;
          Object.assign(template.spec.containers[0], {
            resources: {},
            terminationMessagePath: "/dev/termination-log",
            terminationMessagePolicy: "File",
          });
          resource.spec.template = template;
        }
        const result = run(after, [appliedHelm], undefined, {
          APPLY_OUTCOME: "success",
          ATTEMPT_MANIFEST_FIXTURE: stringifyYaml(attempted),
          DEPLOYMENT_FIXTURE: JSON.stringify(deployment),
          REPLICASETS_FIXTURE: JSON.stringify({ items: [replicaSet] }),
        });
        expect(result.status, result.stderr).toBe(0);
        const digest = readArtifact("controller-images").manifestComparableDigest;
        expect(readArtifact("template-before")).toEqual({
          revision: 3,
          digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          payloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        expect(digest).not.toBe(readArtifact("template-before").digest);
        expect(readArtifact("success-readback")).toEqual({
          result: "new-rollout",
          reason: "helm-template-changed-and-matched",
          attemptedTemplate: { revision: 4, digest, payloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
        });
        expect(JSON.stringify(readArtifact("controller-images"))).not.toContain("--synthetic-new-arg");
        expect(`${result.stdout}${result.stderr}`).not.toContain("--synthetic-new-arg");
      },
    ));

  it.each([
    "wrong revision document marker",
    "read failed after output",
    "missing Deployment",
    "wrong namespace",
    "duplicate Deployment",
    "missing template",
    "duplicate template key",
    "unsafe YAML alias",
    "unsafe numeric default",
    "unsafe string-map default",
  ])("SYNTHETIC new rollout refuses %s in the exact attempt manifest", (scenario) =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, manifest, readArtifact }) => {
      expect(run(before).status).toBe(0);
      const controller = manifest("applied");
      const yaml = stringifyYaml(controller);
      if (scenario === "wrong revision document marker")
        controller.metadata.annotations["chasesets.com/ingress-apply-id"] = "staging-ingress-900000001-2";
      if (scenario === "missing Deployment") controller.kind = "Service";
      if (scenario === "wrong namespace") controller.metadata.namespace = "synthetic-other";
      if (scenario === "missing template") delete controller.spec.template;
      if (scenario === "unsafe string-map default") controller.spec.template.metadata.annotations = { synthetic: 7 };
      const result = run(after, [appliedHelm], undefined, {
        APPLY_OUTCOME: "success",
        ATTEMPT_MANIFEST_EXIT: scenario === "read failed after output" ? "19" : "0",
        ATTEMPT_MANIFEST_FIXTURE:
          {
            "duplicate Deployment": `${yaml}---\n${yaml}`,
            "duplicate template key": `${yaml}  template: {synthetic-raw-value: 23}\n`,
            "unsafe YAML alias": yaml
              .replace("    metadata:\n", "    metadata: &synthetic-raw-value\n")
              .replace("    spec:\n", "    synthetic: *synthetic-raw-value\n    spec:\n"),
            "unsafe numeric default": yaml.replace(
              "    spec:\n",
              "    spec:\n      terminationGracePeriodSeconds: 9007199254740993\n",
            ),
          }[scenario] ?? stringifyYaml(controller),
      });
      expect(result.status, result.stderr).toBe(1);
      expect(readArtifact("success-readback")).toEqual({
        result: "unverified",
        reason: "helm-template-unverified",
        attemptedTemplate: null,
      });
      expect(`${result.stdout}${result.stderr}`).not.toContain("synthetic-raw-value");
    }),
  );

  it.each(["restart annotation", "args", "extra label", "nondefault scheduler", "duplicate JSON template key"])(
    "SYNTHETIC genuine Helm change refuses unrelated %s in the live template",
    (scenario) =>
      ingressEvidenceFixture(({ before, after, run, appliedHelm, workload, readArtifact }) => {
        expect(run(before).status).toBe(0);
        const { deployment, replicaSet } = workload("applied", 1);
        for (const {
          spec: { template },
        } of [deployment, replicaSet]) {
          if (scenario === "restart annotation")
            template.metadata.annotations = { "kubectl.kubernetes.io/restartedAt": "2026-12-03T01:02:03Z" };
          if (scenario === "args") template.spec.containers[0].args = ["--synthetic-arg"];
          if (scenario === "extra label")
            template.metadata.labels = { ...template.metadata.labels, synthetic: "drift" };
          if (scenario === "nondefault scheduler") template.spec.schedulerName = "synthetic-alternate-scheduler";
        }
        const json = JSON.stringify(deployment);
        const result = run(after, [appliedHelm], undefined, {
          APPLY_OUTCOME: "success",
          DEPLOYMENT_FIXTURE:
            scenario === "duplicate JSON template key"
              ? json.replace('"template":', '"template":{"synthetic-raw-value":23},"template":')
              : json,
          REPLICASETS_FIXTURE: JSON.stringify({ items: [replicaSet] }),
        });
        expect(result.status, result.stderr).toBe(1);
        expect(readArtifact("success-readback")).toEqual({
          result: "unverified",
          reason: scenario === "duplicate JSON template key" ? "rollout-evidence-unverified" : "live-template-mismatch",
          attemptedTemplate: {
            revision: 4,
            digest: expect.stringMatching(/^[0-9a-f]{64}$/),
            payloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        });
        expect(`${result.stdout}${result.stderr}`).not.toContain("synthetic-raw-value");
      }),
  );

  it.each(["same pinned Pod", "missing Pod identity", "missing Pod UID", "unrelated newer Helm revision"])(
    "SYNTHETIC review F1 rejects %s as new controller evidence",
    (scenario) =>
      ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, ownedPod, readSuccess }) => {
        const pinnedBaseline = scenario === "same pinned Pod";
        const baseline = { ...appliedHelm, revision: "3" };
        if (pinnedBaseline) ownedPod(appliedPods.items[0], "unchanged");
        expect(
          (pinnedBaseline
            ? run(before, [baseline], undefined, {
                EXPECTED_INGRESS_RELEASE: "3,ingress-nginx-4.15.1,1.15.1",
                PODS_FIXTURE: JSON.stringify(appliedPods),
                WORKLOAD_STATE: "pinned-incumbent",
              })
            : run(before)
          ).status,
        ).toBe(0);
        if (scenario === "missing Pod identity") delete appliedPods.items[0].metadata.name;
        if (scenario === "missing Pod UID") delete appliedPods.items[0].metadata.uid;
        const release = scenario === "unrelated newer Helm revision" ? { ...appliedHelm, revision: "9" } : appliedHelm;
        expect(
          run(after, [release], undefined, {
            APPLY_OUTCOME: "success",
            PODS_FIXTURE: JSON.stringify(appliedPods),
            ...(pinnedBaseline ? { WORKLOAD_STATE: "unchanged" } : {}),
          }).status,
        ).toBe(1);
        expect(readSuccess()).toBe(pinnedBaseline ? "unchanged-rollout" : "unverified");
      }),
  );

  it.each(["missing Helm revision", "older Helm revision", "reduced same-image count"])(
    "SYNTHETIC review F2 rejects %s as restored baseline evidence",
    (scenario) =>
      ingressEvidenceFixture(({ before, after, run, helm, pods }) => {
        if (scenario === "reduced same-image count") {
          const second = structuredClone(pods.items[0]);
          second.metadata.name = "synthetic-second-controller";
          second.metadata.uid = "synthetic-second-baseline-pod";
          pods.items.push(second);
        }
        expect(run(before).status).toBe(0);
        if (scenario === "reduced same-image count") pods.items.pop();
        const release = { ...helm, revision: scenario === "older Helm revision" ? "2" : helm.revision };
        if (scenario === "missing Helm revision") delete release.revision;
        expect(run(after, [release]).status).toBe(1);
      }),
  );

  it.each([
    "baseline Helm drift and unreadable revision 5",
    "baseline Helm drift alone",
    "unreadable revision 5 after valid partial stdout",
    "changed revision 5 manifest",
    "changed restored live template",
    "later deployed revision",
    "exact restoration",
  ])("SYNTHETIC exact rollback templates: %s", (scenario) =>
    ingressEvidenceFixture(
      ({ before, after, run, rolledBackHelm, rollbackHistory, manifest, workload, readArtifact, readReceipt }) => {
        const extraArg = "--synthetic-private-controller-arg";
        const drift = (resource) => (resource.spec.template.spec.containers[0].args = [extraArg]);
        const baseline = manifest("baseline");
        const restored = manifest("baseline");
        if (scenario.startsWith("baseline Helm drift")) drift(baseline);
        const capture = run(before, undefined, undefined, { BASELINE_MANIFEST_FIXTURE: stringifyYaml(baseline) });
        expect(capture.status, capture.stderr).toBe(0);

        const { deployment, replicaSet } = workload("baseline", 1);
        if (scenario === "changed restored live template") {
          drift(deployment);
          drift(replicaSet);
        }
        if (scenario === "changed revision 5 manifest") drift(restored);
        const result = run(after, [rolledBackHelm], undefined, {
          HISTORY_FIXTURE: JSON.stringify(rollbackHistory),
          ...(scenario === "later deployed revision" && {
            HISTORY_RECHECK_FIXTURE: JSON.stringify([
              rollbackHistory[1],
              { ...rollbackHistory[2], status: "superseded" },
              { ...rollbackHistory[2], revision: 6, description: "Synthetic later rollout" },
            ]),
          }),
          RESTORED_MANIFEST_FIXTURE:
            scenario === "baseline Helm drift and unreadable revision 5" ? "" : stringifyYaml(restored),
          RESTORED_MANIFEST_EXIT: scenario.includes("unreadable") ? "19" : "0",
          DEPLOYMENT_FIXTURE: JSON.stringify(deployment),
          REPLICASETS_FIXTURE: JSON.stringify({ items: [replicaSet] }),
        });

        const expected = scenario === "exact restoration" ? "verified-template-rollback" : "unverified";
        expect(readReceipt()).toMatchObject({ result: expected, release: expected, service: "unchanged" });
        expect(result.status, result.stderr).toBe(scenario === "exact restoration" ? 0 : 1);
        if (scenario === "exact restoration") {
          expect(readArtifact("release-transition")).toMatchObject({ result: expected, attempt: 4, revision: 5 });
        } else {
          expect(() => readArtifact("release-transition")).toThrow();
        }
        expect(`${capture.stdout}${capture.stderr}${result.stdout}${result.stderr}`).not.toContain(extraArg);
        expect(JSON.stringify(readArtifact("controller-images"))).not.toContain(extraArg);
      },
    ),
  );

  it("matches the ingress downward API default without ignoring explicit template changes", () =>
    ingressEvidenceFixture(({ manifest, workload }) => {
      const rendered = manifest("applied");
      const { deployment } = workload("applied", 1);
      const env = [
        { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
        { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
      ];
      rendered.spec.template.spec.containers[0].env = env;
      const digest = (mode, input) => {
        const result = spawnSync(process.execPath, ["./scripts/staging-ingress-controller-template.mjs", mode], {
          cwd: repoRoot,
          encoding: "utf8",
          input: mode === "manifest" ? stringifyYaml(input) : JSON.stringify(input),
        });
        expect(result.status, result.stderr).toBe(0);
        return mode === "manifest" ? result.stdout.trim() : JSON.parse(result.stdout).digest;
      };
      const baseline = digest("manifest", rendered);
      const container = deployment.spec.template.spec.containers[0];
      container.env = structuredClone(env);
      for (const entry of container.env) entry.valueFrom.fieldRef.apiVersion = "v1";
      expect(digest("live", deployment)).toBe(baseline);
      container.env[0].valueFrom.fieldRef.apiVersion = "v2";
      expect(digest("live", deployment)).not.toBe(baseline);
      container.env[0].valueFrom.fieldRef.apiVersion = "v1";
      container.env[0].valueFrom.fieldRef.fieldPath = "metadata.uid";
      expect(digest("live", deployment)).not.toBe(baseline);
      container.env[0].valueFrom.fieldRef.fieldPath = "metadata.name";
      deployment.spec.template.metadata.annotations = { "kubectl.kubernetes.io/restartedAt": "2026-12-02T00:00:00Z" };
      expect(digest("live", deployment)).not.toBe(baseline);
    }));

  it.each([
    "unchanged baseline",
    "unchanged baseline with pre-existing Helm drift",
    "incomplete history",
    "wrong rollback target",
    "unrelated Helm attempt",
    "unrelated Pod",
  ])("SYNTHETIC failed ingress apply distinguishes %s from a verified rollback", (scenario) =>
    ingressEvidenceFixture(({ before, after, run, pods, rolledBackHelm, rollbackHistory, manifest, readReceipt }) => {
      const baseline = manifest("baseline");
      if (scenario === "unchanged baseline with pre-existing Helm drift") {
        baseline.spec.template.spec.containers[0].args = ["--synthetic-pre-existing-drift"];
      }
      expect(run(before, undefined, undefined, { BASELINE_MANIFEST_FIXTURE: stringifyYaml(baseline) }).status).toBe(0);
      if (scenario.startsWith("unchanged baseline")) {
        expect(run(after).status).toBe(0);
        expect(readReceipt().result).toBe("unchanged-baseline");
        return;
      }
      if (scenario === "incomplete history") rollbackHistory.splice(1, 1);
      if (scenario === "wrong rollback target") rollbackHistory[2].description = "Rollback to 2";
      if (scenario === "unrelated Pod") pods.items[0].metadata.ownerReferences[0].uid = "synthetic-unrelated-rs";
      expect(
        run(after, [rolledBackHelm], undefined, {
          HISTORY_FIXTURE: JSON.stringify(rollbackHistory),
          ...(scenario === "unrelated Helm attempt" ? { VALUES_FIXTURE: "{}" } : {}),
        }).status,
      ).toBe(1);
      expect(readReceipt().result).toBe("unverified");
    }),
  );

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

  it.each(["different apply values", "unmarked Deployment", "unowned ReplicaSet", "stale ReplicaSet revision"])(
    "SYNTHETIC next Helm revision does not prove a rollout with %s",
    (scenario) =>
      ingressEvidenceFixture(({ before, after, run, appliedHelm, workload, readSuccess }) => {
        expect(run(before).status).toBe(0);
        const { deployment, replicaSet } = workload("applied", 1);
        if (scenario === "unmarked Deployment")
          delete deployment.metadata.annotations["chasesets.com/ingress-apply-id"];
        if (scenario === "unowned ReplicaSet")
          replicaSet.metadata.ownerReferences[0].uid = "synthetic-unrelated-deployment";
        if (scenario === "stale ReplicaSet revision")
          replicaSet.metadata.annotations["deployment.kubernetes.io/revision"] = "7";
        expect(
          run(after, [appliedHelm], undefined, {
            APPLY_OUTCOME: "success",
            DEPLOYMENT_FIXTURE: JSON.stringify(deployment),
            REPLICASETS_FIXTURE: JSON.stringify({ items: [replicaSet] }),
            ...(scenario === "different apply values"
              ? {
                  VALUES_FIXTURE:
                    '{"controller":{"annotations":{"chasesets.com/ingress-apply-id":"staging-ingress-900000001-2"}}}',
                }
              : {}),
          }).status,
        ).toBe(1);
        expect(readSuccess()).toBe("unverified");
      }),
  );
  it.each([
    ["normal", {}, 0],
    ["rollout timeout", { ROLLOUT_FIXTURE: "1" }, 1],
    ["version query", { VERSION_FIXTURE: "" }, 1],
  ])(
    "SYNTHETIC successful ingress planner retains controller evidence with %s readback",
    (_scenario, overrides, status) =>
      ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, readImages, readSuccess }) => {
        expect(run(before).status).toBe(0);
        expect(
          run(after, [appliedHelm], undefined, {
            APPLY_OUTCOME: "success",
            PODS_FIXTURE: JSON.stringify(appliedPods),
            ...overrides,
          }).status,
        ).toBe(status);
        expect(readImages()).toHaveLength(1);
        expect(readSuccess()).toBe(status === 0 ? "new-rollout" : "unverified");
      }),
  );

  it("SYNTHETIC new rollout counts ready owned Pods without counting a terminating incumbent", () =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, pods, readImages, readSuccess }) => {
      expect(run(before).status).toBe(0);
      const incumbent = structuredClone(pods.items[0]);
      incumbent.metadata.deletionTimestamp = "2026-12-03T01:02:03Z";
      appliedPods.items.push(incumbent);
      expect(run(after, [appliedHelm], undefined, { APPLY_OUTCOME: "success" }).status).toBe(0);
      expect(readImages().map(({ uid }) => uid)).toEqual(["synthetic-applied-pod"]);
      expect(readSuccess()).toBe("new-rollout");
    }));

  it.each([
    ["exact pinned runtime ID", "pinned", 0],
    ["docker-pullable exact pin", "docker-pullable", 0],
    ["different runtime digest", "different", 1],
    ["unqualified runtime digest", "unqualified", 1],
    ["different runtime repository", "other-repository", 1],
  ])("SYNTHETIC config-digest image requires %s", (_name, runtime, exit) =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, readSuccess }) => {
      expect(run(before).status).toBe(0);
      const pod = appliedPods.items[0];
      const pinned = pod.spec.containers[0].image.replace(/:[^/@]+(?=@sha256:)/u, "");
      const status = pod.status.containerStatuses[0];
      status.image = `sha256:${"c".repeat(64)}`;
      status.imageID = {
        pinned,
        "docker-pullable": `docker-pullable://${pinned}`,
        different: pinned.replace(/sha256:.+$/u, `sha256:${"d".repeat(64)}`),
        unqualified: pinned.split("@")[1],
        "other-repository": pinned.replace("registry.k8s.io", "synthetic.invalid"),
      }[runtime];
      expect(run(after, [appliedHelm], undefined, { APPLY_OUTCOME: "success" }).status).toBe(exit);
      expect(readSuccess()).toBe(exit === 0 ? "new-rollout" : "unverified");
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
    "pending active controller",
    "unrelated controller",
  ])("SYNTHETIC newer ingress Helm release refuses %s", (scenario) =>
    ingressEvidenceFixture(({ before, after, run, appliedHelm, appliedPods, readImages, readPodDiagnostics }) => {
      expect(run(before).status).toBe(0);
      const pod = structuredClone(appliedPods.items[0]);
      pod.metadata.name = "synthetic-second-controller";
      pod.metadata.uid = "synthetic-second-applied-pod";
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
      if (scenario === "pending active controller") pod.status.phase = "Pending";
      if (scenario === "unrelated controller") pod.metadata.ownerReferences[0].uid = "synthetic-unrelated-rs";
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

  it("prepares a requested candidate before the planner can mutate ingress", () => {
    const workflow = parseYaml(source);
    const prepare = stepNamed(workflow, STEP.candidatePreflight);
    expect(stepIndex(workflow, STEP.context)).toBeLessThan(stepIndex(workflow, STEP.candidatePreflight));
    expect(stepIndex(workflow, STEP.candidatePreflight)).toBeLessThan(stepIndex(workflow, STEP.apply));
    expect(prepare.if).toBe("inputs.capture_maintenance_candidate == true");
    expect(prepare["continue-on-error"]).toBeUndefined();
  });

  it.each(Object.entries(assertions))("holds the %s contract", (_label, assertion) => {
    assertion(source);
  });

  it.for([
    ["missing UID pin", { DOKS_CLUSTER_IDENTITY: "" }],
    ["wrong target UID", { KUBE_SYSTEM_UID: "11111111-2222-4333-8444-555555555556" }],
    ["missing rollout setting", { DOKS_ARGO_ROLLOUTS_ENABLED: "" }],
  ])("SYNTHETIC preflight refuses %s before requesting the archive", ([_label, overrides], { onTestFinished }) => {
    const f = candidateFixture(onTestFinished);
    const result = f.prepare(overrides);
    expect(result.status).toBe(1);
    expect(result.output).toBe("");
    expect(() => readFileSync(f.calls)).toThrow(/ENOENT/);
    expect(() => readFileSync(f.candidate)).toThrow(/ENOENT/);
    expect(f.scan("failure").status).toBe(0);
    expect(readFileSync(f.root, "utf8")).toBe(f.baseline);
  });

  it("SYNTHETIC missing root evidence cannot reach the collector after preparation", ({ onTestFinished }) => {
    const f = candidateFixture(onTestFinished, { rootEvidence: false });
    expect(f.collect().status).toBe(1);
    expect(readFileSync(f.calls, "utf8")).toBe("fetch\n");
    expect(() => readFileSync(f.candidate)).toThrow(/ENOENT/);
  });

  it.for(["wrong", "missing"])("SYNTHETIC %s archive cannot admit the apply", (pinCase, { onTestFinished }) => {
    const f = candidateFixture(onTestFinished);
    const result = f.prepare({ PIN_CASE: pinCase });
    expect(result.status).toBe(1);
    expect(result.output).toBe("");
    expect(result.stderr).toContain("pinned cert-manager archive unavailable or mismatched");
    expect(readFileSync(f.calls, "utf8")).toBe("fetch\n");
    expect(() => readFileSync(f.candidate)).toThrow(/ENOENT/);
    expect(f.scan("failure").status).toBe(0);
    expect(readFileSync(f.root, "utf8")).toBe(f.baseline);
  });

  it("SYNTHETIC failed collector output is discarded before unaffected evidence is scanned", ({ onTestFinished }) => {
    const f = candidateFixture(onTestFinished);
    expect(f.collect({ COLLECT_EXIT: "1" }).status).toBe(1);
    expect(readFileSync(f.calls, "utf8")).toBe("fetch\ncollect\n");
    expect(() => readFileSync(f.candidate)).toThrow(/ENOENT/);
    expect(f.scan("failure").status).toBe(0);
    expect(readFileSync(f.root, "utf8")).toBe(f.baseline);
  });

  it("SYNTHETIC candidate is staged separately and scanned before upload", ({ onTestFinished }) => {
    const f = candidateFixture(onTestFinished);
    expect(f.collect().status).toBe(0);
    expect(readFileSync(f.calls, "utf8")).toBe("fetch\ncollect\n");
    expect(JSON.parse(readFileSync(f.candidate, "utf8")).status).toBe("candidate");
    const scan = f.scan("success");
    expect(scan.uploads).toEqual({ standard: true, candidate: true });
    expect(scan.output).toBe("candidate_scan=approved");
    expect(readFileSync(f.root, "utf8")).toBe(f.baseline);
  });

  it("SYNTHETIC successful collection without a candidate keeps only standard evidence eligible", ({
    onTestFinished,
  }) => {
    const f = candidateFixture(onTestFinished);
    const scan = f.scan("success");
    expect(scan.uploads).toEqual({ standard: true, candidate: false });
    expect(scan.output).toBe("candidate_scan=refused");
  });

  it.for(["candidate", "standard"])(
    "SYNTHETIC %s contamination is refused without echoing matches",
    (target, { onTestFinished }) => {
      const f = candidateFixture(onTestFinished);
      expect(f.collect().status).toBe(0);
      for (const material of [SYNTHETIC_SCAN_TOKEN, "client-key-data"]) {
        writeFileSync(target === "candidate" ? f.candidate : f.root, material);
        const scan = f.scan("success");
        expect(scan.uploads).toEqual({ standard: target === "candidate", candidate: false });
        expect(scan.output).toBe(target === "candidate" ? "candidate_scan=refused" : "");
        expect(scan.stdout + scan.stderr + scan.output).not.toContain(material);
      }
    },
  );

  it.for(["failure", "skipped", "unknown"])(
    "SYNTHETIC %s collection outcome keeps only standard evidence eligible",
    (outcome, { onTestFinished }) => {
      const f = candidateFixture(onTestFinished);
      writeFileSync(f.candidate, SYNTHETIC_SCAN_TOKEN);
      const scan = f.scan(outcome);
      expect(scan.uploads).toEqual({ standard: true, candidate: false });
      expect(scan.output).toBe(outcome === "skipped" ? "candidate_scan=not-attempted" : "candidate_scan=refused");
      expect(scan.stderr).toBe("");
    },
  );

  it.for([
    ["candidate", "CANDIDATE_FILE", "-raqE", true],
    ["candidate", "CANDIDATE_FILE", "-raqF", true],
    ["standard", "EVIDENCE_DIR", "-raqE", false],
    ["standard", "EVIDENCE_DIR", "-raqF", false],
  ])("SYNTHETIC %s scan refuses a read error on %s (%s)", ([_target, variable, flag, standard], { onTestFinished }) => {
    const f = candidateFixture(onTestFinished);
    expect(f.collect().status).toBe(0);
    const scan = f.scan(
      "success",
      `
        grep() {
          if [[ "$1" == '${flag}' && "\${!#}" == "$${variable}" ]]; then
            printf '%s\\n' "$DIGITALOCEAN_ACCESS_TOKEN" >&2
            return 2
          fi
          command grep "$@"
        }
      `,
    );
    expect(scan.uploads).toEqual({ standard, candidate: false });
    expect(scan.output).toBe(standard ? "candidate_scan=refused" : "");
    expect(scan.stderr).toContain("could not be scanned");
    expect(scan.stdout + scan.stderr + scan.output).not.toContain(SYNTHETIC_SCAN_TOKEN);
  });

  it.each(["before", "after"])("collects every status with either Helm CLI %s the apply", (command) => {
    expect(runHelmInventory(command, "v3.19.0")).toEqual({ status: 0, stdout: "list -A --all --output json" });
    expect(runHelmInventory(command, "v4.2.3")).toEqual({ status: 0, stdout: "list -A --output json" });
    expect(runHelmInventory(command, "v5.0.0")).toEqual({ status: 1, stdout: "" });
    expect(runHelmInventory(command, "v4.2.3", 7)).toEqual({ status: 7, stdout: "" });
  });

  it.each([
    ["an unknown command", ["during", "."]],
    ["no release checkout", ["before"]],
  ])("refuses to record receipts with %s", (_name, args) => {
    const result = spawnSync(bashLauncher, [receiptsFile, ...args], { cwd: repoRoot, encoding: "utf8" });
    expect(result).toMatchObject({
      status: 64,
      stdout: "",
      stderr: "Usage: staging-addons-receipts.sh before|after <release checkout>\n",
    });
  });

  // Actionlint runs ShellCheck on inline workflow steps only, so this script runs it here. Hosted runners have it.
  it.skipIf(!process.env.CI && spawnSync("shellcheck", ["--version"]).status !== 0)("passes ShellCheck", () => {
    const result = spawnSync("shellcheck", ["--shell=bash", receiptsFile], { cwd: repoRoot, encoding: "utf8" });
    expect(result.status, result.stdout).toBe(0);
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
    // Only the receipts script names these, so the release scope cannot find them in a workflow.
    expect(releaseQualificationScopeRegistry.operationalScriptPaths).toEqual(
      expect.arrayContaining(receiptsSource.match(/scripts\/staging-ingress-[a-z-]+\.mjs/g)),
    );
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
      [
        "staging-only context",
        "a cluster lookup of its own",
        (raw) =>
          replaceOnce(
            raw,
            '"$lookup/scripts/use-staging-cluster.sh"',
            'doctl kubernetes cluster kubeconfig show another-cluster > "$KUBECONFIG"',
          ),
      ],
      [
        "staging-only context",
        "an inventory before the cluster identity is recorded",
        (raw) =>
          mutate(raw, (wf) => {
            const steps = wf.jobs[APPLY_JOB].steps;
            const [identity] = steps.splice(stepIndex(wf, STEP.identity), 1);
            steps.splice(stepIndex(wf, STEP.before) + 1, 0, identity);
          }),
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
        (raw) =>
          replaceOnce(
            raw,
            '(--component ingress-nginx --existing-ingress-only --ingress-apply-id "$INGRESS_APPLY_ID")',
            "()",
          ),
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
        "a planner invocation in readback",
        (raw) =>
          mutate(raw, (wf) => {
            const after = stepNamed(wf, STEP.after);
            after.run = `${after.run}${PLANNER} --environment staging\n`;
          }),
      ],
      [
        "scoped apply",
        "a mutation in the receipts",
        (raw) => `${raw}helm upgrade --install extra ./chart\n`,
        receiptsSource,
      ],
      [
        "scoped apply",
        "a planner invocation in the receipts",
        (raw) => `${raw}${PLANNER} --environment staging\n`,
        receiptsSource,
      ],
      [
        "scoped apply",
        "receipts that ignore a failed command",
        (raw) => replaceOnce(raw, "set -euo pipefail", "set -u"),
        receiptsSource,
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
        "an upload that skips ordinary evidence on apply failure",
        (raw) =>
          replaceOnce(raw, "if: always() && steps.scan.outcome == 'success'", "if: steps.scan.outcome == 'success'"),
      ],
      [
        "bounded evidence",
        "a candidate upload without explicit scan approval",
        (raw) => replaceOnce(raw, " &&\n          steps.scan.outputs.candidate_scan == 'approved'", ""),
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
        (raw) =>
          replaceOnce(raw, 'record_releases "$EVIDENCE_DIR/helm-releases-after.json"', "record_releases /dev/null"),
        receiptsSource,
      ],
      [
        "bounded evidence",
        "an ingress baseline that ignores the approved revision",
        (raw) => replaceOnce(raw, "[.revision, .chart, .app_version]", "[.chart, .app_version]"),
        receiptsSource,
      ],
      [
        "bounded evidence",
        "no failed ingress readback",
        (raw) => replaceOnce(raw, '> "$EVIDENCE_DIR/ingress-nginx-failed-apply-readback.json"', "> /dev/null"),
        receiptsSource,
      ],
      [
        "bounded evidence",
        "a verified rollback receipt without all matches",
        (raw) =>
          replaceOnce(
            raw,
            "unchanged/verified-template-rollback/unchanged) readback=verified-template-rollback",
            "*) readback=verified-template-rollback",
          ),
        receiptsSource,
      ],
      [
        "bounded evidence",
        "no load balancer comparison",
        (raw) => replaceOnce(raw, "cmp -s", "test -e"),
        receiptsSource,
      ],
      [
        "bounded evidence",
        "a baseline that accepts a drifted load balancer",
        (raw) => replaceOnce(raw, "load_balancer_receipt >", "load_balancer_receipt --argjson allowDrift true >"),
        receiptsSource,
      ],
      [
        "bounded evidence",
        "receipts from the release checkout",
        (raw) => replaceOnce(raw, 'cd "$receipts"\n', 'cd "$GITHUB_WORKSPACE"\n'),
      ],
    ];

    it.each(cases)("%s rejects %s", (label, _description, change, original = source) => {
      const mutated = change(original);
      expect(mutated).not.toBe(original);
      expect(() => assertions[label](...(original === source ? [mutated] : [source, mutated]))).toThrow();
    });
  });
});
