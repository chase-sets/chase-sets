import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { repoRoot } from "./lib/repo.mjs";

const workflow = parse(readFileSync(path.join(repoRoot, ".github/workflows/platform-production.yml"), "utf8"));
// Windows resolves a bare `bash` to the WSL launcher, which drops the child env.
const bashLauncher = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
const stagingValuesPath = "infrastructure/helm/platform/values.staging.yaml";
// The staging overlay before #11747: its scaler read the application URL and its checkout had no KEDA CA mode.
const olderReleaseScaler = `  platform-worker:
    autoscaling:
      enabled: true
      triggers:
        - type: "postgresql"
          metadata:
            connectionFromEnv: "PLATFORM_WORK_SIGNAL_DATABASE_URL"
`;

const steps = {
  "deploy-staging": {
    name: "Reconcile staging KEDA managed Postgres CA",
    trust: "Reconcile staging managed Postgres CA trust",
    helm: "Deploy staging Kubernetes release",
  },
  "reconcile-managed-postgres-ca-staging": {
    name: "Reconcile day-after staging KEDA managed Postgres CA",
    trust: "Reconcile day-after managed Postgres CA trust",
    helm: "Reconcile managed Postgres CA pod templates",
  },
};

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A release checkout holding only the staging values the step reads, plus stub kubectl and node
// that record their arguments.
function releaseCheckout({ olderRelease, operatorInstalled }) {
  const root = mkdtempSync(path.join(tmpdir(), "keda-ca-workflow-"));
  roots.push(root);
  mkdirSync(path.join(root, path.dirname(stagingValuesPath)), { recursive: true });
  if (olderRelease) writeFileSync(path.join(root, stagingValuesPath), olderReleaseScaler);
  else copyFileSync(path.join(repoRoot, stagingValuesPath), path.join(root, stagingValuesPath));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const log = path.join(root, "calls.log").replaceAll("\\", "/");
  writeFileSync(
    path.join(bin, "kubectl"),
    `#!/usr/bin/env bash\necho "kubectl $*" >> "${log}"\n` +
      `if [ "$3" = "get" ]; then ${operatorInstalled ? 'echo "deployment.apps/keda-operator"' : ":"}; fi\n`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, "node"), `#!/usr/bin/env bash\necho "node $*" >> "${log}"\n`, { mode: 0o755 });
  return { root, bin, log };
}

function runStep(jobId, checkout) {
  const step = workflow.jobs[jobId].steps.find((candidate) => candidate.name === steps[jobId].name);
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = [checkout.bin, process.platform === "win32" ? path.dirname(bashLauncher) : "", env[pathKey]]
    .filter(Boolean)
    .join(path.delimiter);
  if (jobId === "deploy-staging") {
    writeFileSync(path.join(checkout.root, "digitalocean-managed-postgres-ca.pem"), "synthetic-ca");
  }
  const result = spawnSync(bashLauncher, ["-c", step.run], {
    cwd: checkout.root,
    encoding: "utf8",
    env: {
      ...env,
      GITHUB_WORKSPACE: checkout.root,
      RUNNER_TEMP: checkout.root,
      MANAGED_POSTGRES_CA_SHA256: "a".repeat(64),
      CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform",
    },
  });
  let calls = [];
  try {
    calls = readFileSync(checkout.log, "utf8").trim().split("\n");
  } catch {}
  return { ...result, calls };
}

describe("staging KEDA managed Postgres CA workflow steps", () => {
  for (const [jobId, names] of Object.entries(steps)) {
    describe(jobId, () => {
      it("runs after CA trust and before Helm whenever Helm can run, in recovery and with Argo disabled", () => {
        const jobSteps = workflow.jobs[jobId].steps;
        const index = (name) => jobSteps.findIndex((candidate) => candidate.name === name);
        const step = jobSteps[index(names.name)];
        expect(index(names.trust)).toBeLessThan(index(names.name));
        expect(index(names.name)).toBeLessThan(index(names.helm));
        if (jobId === "deploy-staging") {
          expect(step.if).toBe(jobSteps[index(names.helm)].if);
        } else {
          expect(step.if).toBeUndefined();
        }
        expect(JSON.stringify(step)).not.toMatch(/staging_recovery_only|ARGO_ROLLOUTS_ENABLED/);
      });

      it("skips an older release whose scaler does not read the KEDA-mounted CA, without calling its CLI", () => {
        const result = runStep(jobId, releaseCheckout({ olderRelease: true, operatorInstalled: true }));
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("skipping KEDA CA reconciliation");
        expect(result.calls).toEqual(
          jobId === "deploy-staging" ? ["node ./scripts/postgres-writable-preflight.mjs"] : [],
        );
      });

      it("reconciles the KEDA copy for a release whose scaler reads it, then waits for the operator", () => {
        const result = runStep(jobId, releaseCheckout({ olderRelease: false, operatorInstalled: true }));
        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([
          ...(jobId === "deploy-staging" ? ["node ./scripts/postgres-writable-preflight.mjs"] : []),
          "kubectl -n keda get deployment keda-operator --ignore-not-found --output name",
          `node ./scripts/platform-kubernetes-secret.mjs --keda-managed-postgres-ca-sha256 ${"a".repeat(64)} --namespace chase-sets-platform`,
          "kubectl -n keda rollout status deployment/keda-operator --timeout=300s",
        ]);
      });

      it("fails before Helm with a named prerequisite when that release's scaler has no KEDA operator", () => {
        const result = runStep(jobId, releaseCheckout({ olderRelease: false, operatorInstalled: false }));
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Missing prerequisite");
        expect(result.stderr).toContain("keda/keda-operator is not installed");
        expect(result.calls).toEqual([
          ...(jobId === "deploy-staging" ? ["node ./scripts/postgres-writable-preflight.mjs"] : []),
          "kubectl -n keda get deployment keda-operator --ignore-not-found --output name",
        ]);
      });
    });
  }
});

describe("day-after staging CA no-op confirmation", () => {
  const job = workflow.jobs["reconcile-managed-postgres-ca-staging"];
  const step = (name) => job.steps.find((candidate) => candidate.name === name);
  const index = (name) => job.steps.findIndex((candidate) => candidate.name === name);
  const before = "Read staging CA state before reconciliation";
  const after = "Read staging CA state after reconciliation";
  const confirm = "Confirm the staging CA reconciliation changed nothing";

  // Runs a state step with a stub kubectl that reports the given versions, or fails for one resource.
  function readState(
    name,
    { secret = "100", configMaps = "chase-sets-managed-postgres-ca-aa=200,", operatorVersion = "500", fail, env = {} },
  ) {
    const root = mkdtempSync(path.join(tmpdir(), "ca-state-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "kubectl"),
      "#!/usr/bin/env bash\n" +
        'case "$*" in\n' +
        `  *"get secret"*) ${fail === "secret" ? "exit 1" : `printf '%s' '${secret}'`} ;;\n` +
        `  *"get configmap"*) ${fail === "configmap" ? "exit 1" : `printf '%s' '${configMaps}'`} ;;\n` +
        // Only the resourceVersion projection reports the operator's version; its generation never changes here,
        // so reading generation instead would miss a write that only took field ownership.
        `  *"get deployment keda-operator --ignore-not-found --output jsonpath={.metadata.resourceVersion}"*) ${fail === "deployment" ? "exit 1" : `printf '%s' '${operatorVersion}'`} ;;\n` +
        `  *"get deployment keda-operator --ignore-not-found --output jsonpath={.metadata.generation}"*) printf '%s' '2' ;;\n` +
        `  *) exit 1 ;;\n` +
        "esac\n",
      { mode: 0o755 },
    );
    const output = path.join(root, "github-output");
    writeFileSync(output, "");
    const processEnv = { ...process.env };
    const pathKey = Object.keys(processEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    processEnv[pathKey] = [bin, process.platform === "win32" ? path.dirname(bashLauncher) : "", processEnv[pathKey]]
      .filter(Boolean)
      .join(path.delimiter);
    const result = spawnSync(bashLauncher, ["-c", step(name).run], {
      cwd: root,
      encoding: "utf8",
      env: { ...processEnv, CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform", GITHUB_OUTPUT: output, ...env },
    });
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(output, "utf8");
  }
  const stateBefore = (overrides = {}) =>
    readState(before, overrides)
      .replace(/^state=/u, "")
      .trim();
  const unchanged = (beforeState, afterOverrides = {}, podTemplatesChanged = "false") =>
    readState(after, {
      ...afterOverrides,
      env: { STATE_BEFORE: beforeState, POD_TEMPLATES_CHANGED: podTemplatesChanged },
    });

  it("reads state before every write, and confirms only after the last write when nothing changed", () => {
    expect(index(before)).toBeLessThan(index("Reconcile day-after managed Postgres CA trust"));
    expect(index(after)).toBeGreaterThan(index("Reconcile day-after staging KEDA managed Postgres CA"));
    expect(index(after)).toBeGreaterThan(index("Reconcile managed Postgres CA pod templates"));
    expect(index(confirm)).toBe(index(after) + 1);
    expect(step(before).if).toBeUndefined();
    expect(step(after).if).toBeUndefined();
    expect(step(confirm).if).toBe("steps.ca_state_after.outputs.unchanged == 'true'");
    expect(step(confirm).run).toBe("true");
    expect(step(after).env).toEqual({
      STATE_BEFORE: "${{ steps.ca_state_before.outputs.state }}",
      POD_TEMPLATES_CHANGED: "${{ steps.managed_postgres_ca_rollout.outputs.changed }}",
    });
  });

  it("records unchanged only when every written object kept its version and no pod template was reconciled", () => {
    const state = stateBefore();
    expect(state).toBe("secret:100;configmaps:chase-sets-managed-postgres-ca-aa=200,;operator:500");
    expect(unchanged(state)).toBe("unchanged=true\n");
    for (const [label, overrides, podTemplatesChanged] of [
      ["Secret rewritten", { secret: "101" }],
      ["ConfigMap rewritten", { configMaps: "chase-sets-managed-postgres-ca-aa=201," }],
      [
        "new CA ConfigMap",
        { configMaps: "chase-sets-managed-postgres-ca-aa=200,chase-sets-managed-postgres-ca-bb=300," },
      ],
      ["operator rewritten at the same generation", { operatorVersion: "501" }],
      ["pod templates reconciled", {}, "true"],
      ["pod-template decision missing", {}, ""],
      ["Secret unreadable", { fail: "secret" }],
      ["ConfigMaps unreadable", { fail: "configmap" }],
      ["operator unreadable", { fail: "deployment" }],
    ]) {
      expect(unchanged(state, overrides, podTemplatesChanged), label).toBe("unchanged=false\n");
    }
    expect(unchanged(""), "no state before").toBe("unchanged=false\n");
    expect(unchanged(stateBefore({ fail: "secret" })), "unreadable before").toBe("unchanged=false\n");
    expect(unchanged(stateBefore({ fail: "secret" }), { fail: "secret" }), "unreadable both times").toBe(
      "unchanged=false\n",
    );
  });
});
