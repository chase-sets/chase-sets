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
    name: "Evaluate day-after staging KEDA managed Postgres CA",
    apply: "Reconcile day-after staging KEDA managed Postgres CA",
    trust: "Reconcile day-after managed Postgres CA trust",
    helm: "Reconcile managed Postgres CA pod templates",
  },
};
const digest = "a".repeat(64);
const configMap = `chase-sets-managed-postgres-ca-${digest}`;

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A release checkout holding only the staging values the step reads, plus stub kubectl and node
// that record their arguments.
function releaseCheckout({ olderRelease, operatorInstalled, mounted = "", published = false }) {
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
      `case "$*" in\n` +
      `  *"get deployment keda-operator --ignore-not-found"*) ${operatorInstalled ? 'echo "deployment.apps/keda-operator"' : ":"} ;;\n` +
      `  *"get deployment keda-operator --output jsonpath"*) printf '%s' ${JSON.stringify(mounted)} ;;\n` +
      `  *"get configmap"*) ${published ? `echo "configmap/${configMap}"` : ":"} ;;\n` +
      `esac\n`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, "node"), `#!/usr/bin/env bash\necho "node $*" >> "${log}"\n`, { mode: 0o755 });
  return { root, bin, log };
}

function runStep(jobId, checkout, stepName = steps[jobId].name) {
  const step = workflow.jobs[jobId].steps.find((candidate) => candidate.name === stepName);
  const githubOutput = path.join(checkout.root, "github-output");
  writeFileSync(githubOutput, "");
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = [checkout.bin, process.platform === "win32" ? path.dirname(bashLauncher) : "", env[pathKey]]
    .filter(Boolean)
    .join(path.delimiter);
  const result = spawnSync(bashLauncher, ["-c", step.run], {
    cwd: checkout.root,
    encoding: "utf8",
    env: {
      ...env,
      MANAGED_POSTGRES_CA_SHA256: digest,
      CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform",
      GITHUB_OUTPUT: githubOutput,
    },
  });
  let calls = [];
  try {
    calls = readFileSync(checkout.log, "utf8").trim().split("\n");
  } catch {}
  return { ...result, calls, githubOutput: readFileSync(githubOutput, "utf8") };
}

const operatorProbe = "kubectl -n keda get deployment keda-operator --ignore-not-found --output name";
const mountProbe =
  'kubectl -n keda get deployment keda-operator --output jsonpath={.spec.template.metadata.annotations.chase-sets\\.com/managed-postgres-ca-sha256}{" "}{.spec.template.spec.volumes[?(@.name=="chase-sets-managed-postgres-ca")].configMap.name}';
const configMapProbe = `kubectl -n keda get configmap ${configMap} --ignore-not-found --output name`;
const applyCall = `node ./scripts/platform-kubernetes-secret.mjs --keda-managed-postgres-ca-sha256 ${digest} --namespace chase-sets-platform`;
const rolloutCall = "kubectl -n keda rollout status deployment/keda-operator --timeout=300s";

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
          const apply = jobSteps[index(names.apply)];
          expect(index(names.name)).toBeLessThan(index(names.apply));
          expect(index(names.apply)).toBeLessThan(index(names.helm));
          expect(apply.if).toBe(`steps.${step.id}.outputs.changed == 'true'`);
          expect(JSON.stringify(apply)).not.toMatch(/staging_recovery_only|ARGO_ROLLOUTS_ENABLED/);
        }
        expect(JSON.stringify(step)).not.toMatch(/staging_recovery_only|ARGO_ROLLOUTS_ENABLED/);
      });

      it("skips an older release whose scaler does not read the KEDA-mounted CA, without calling its CLI", () => {
        const result = runStep(jobId, releaseCheckout({ olderRelease: true, operatorInstalled: true }));
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("skipping KEDA CA reconciliation");
        expect(result.calls).toEqual([]);
        if (names.apply) expect(result.githubOutput).toBe("changed=false\n");
      });

      if (!names.apply) {
        it("reconciles the KEDA copy for a release whose scaler reads it, then waits for the operator", () => {
          const result = runStep(jobId, releaseCheckout({ olderRelease: false, operatorInstalled: true }));
          expect(result.status, result.stderr).toBe(0);
          expect(result.calls).toEqual([operatorProbe, applyCall, rolloutCall]);
        });
      } else {
        it("marks a differing KEDA mount changed without writing, and the write step reconciles it", () => {
          for (const [mounted, published] of [
            ["", false],
            [`${"b".repeat(64)} chase-sets-managed-postgres-ca-${"b".repeat(64)}`, false],
            [`${digest} chase-sets-managed-postgres-ca-${"b".repeat(64)}`, true],
            [`${digest} ${configMap}`, false],
          ]) {
            const checkout = releaseCheckout({ olderRelease: false, operatorInstalled: true, mounted, published });
            const evaluated = runStep(jobId, checkout);
            expect(evaluated.status, evaluated.stderr).toBe(0);
            expect(evaluated.githubOutput).toBe("changed=true\n");
            expect(evaluated.calls).toEqual([operatorProbe, mountProbe, configMapProbe]);
          }
          const checkout = releaseCheckout({ olderRelease: false, operatorInstalled: true });
          const applied = runStep(jobId, checkout, names.apply);
          expect(applied.status, applied.stderr).toBe(0);
          expect(applied.calls).toEqual([applyCall, rolloutCall]);
        });

        it("marks an operator already on this digest unchanged and only waits for it", () => {
          const checkout = releaseCheckout({
            olderRelease: false,
            operatorInstalled: true,
            mounted: `${digest} ${configMap}`,
            published: true,
          });
          const result = runStep(jobId, checkout);
          expect(result.status, result.stderr).toBe(0);
          expect(result.githubOutput).toBe("changed=false\n");
          expect(result.calls).toEqual([operatorProbe, mountProbe, configMapProbe, rolloutCall]);
          expect(result.calls.join("\n")).not.toContain("platform-kubernetes-secret.mjs");
        });
      }

      it("fails before Helm with a named prerequisite when that release's scaler has no KEDA operator", () => {
        const result = runStep(jobId, releaseCheckout({ olderRelease: false, operatorInstalled: false }));
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Missing prerequisite");
        expect(result.stderr).toContain("keda/keda-operator is not installed");
        expect(result.calls).toEqual([operatorProbe]);
      });
    });
  }
});
