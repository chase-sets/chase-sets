#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readStagingIngressFailedReadback,
  readStagingIngressUpgradeEvidence,
} from "./staging-ingress-rollback-artifact.mjs";
import { captureIngressRollback, exactReducers } from "./staging-ingress-rollback-capture.mjs";
import {
  reconcileStagingIngressReadback,
  rollbackRevisionPair,
  rollbackTarget,
  verifyReconciledRestoration,
  verifyRestoration,
} from "./staging-ingress-rollback-evidence.mjs";
import { stagingIngressRollbackSubmitter } from "./staging-ingress-rollback-submit.mjs";

const repository = "chase-sets/chase-sets";
const workflowRef = `${repository}/.github/workflows/platform-staging-cluster-addons.yml@refs/heads/main`;
const release = "ingress-nginx";
const root = fileURLToPath(new URL("../", import.meta.url));
const sha = /^[0-9a-f]{40}$/u;
const decimalId = /^[1-9][0-9]{0,19}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const restoreConfirmation = "restore staging ingress nginx";
const reconcileConfirmation = "restore reconciled staging ingress nginx";

export function stagingIngressRollbackLaunch(env) {
  const id = (value) => typeof value === "string" && decimalId.test(value);
  const commit = (value) => typeof value === "string" && sha.test(value) && !/^0+$/u.test(value);
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !== workflowRef ||
    ![restoreConfirmation, reconcileConfirmation].includes(env.CONFIRM) ||
    env.INGRESS_RESTORE_MODE !== "true" ||
    env.INGRESS_NGINX_ONLY !== "true" ||
    env.PREFLIGHT_ONLY !== "false" ||
    !id(env.GITHUB_RUN_ID) ||
    !id(env.RESTORE_SOURCE_RUN) ||
    env.GITHUB_RUN_ID === env.RESTORE_SOURCE_RUN ||
    !id(env.RESTORE_SOURCE_ATTEMPT) ||
    !commit(env.GITHUB_SHA) ||
    env.RELEASE_REF !== env.GITHUB_SHA ||
    !commit(env.RESTORE_SOURCE_COMMIT) ||
    typeof env.KUBE_CONTEXT !== "string" ||
    env.KUBE_CONTEXT.length > 253 ||
    !/^[a-z0-9][a-z0-9._-]*$/iu.test(env.KUBE_CONTEXT) ||
    !env.KUBE_CONTEXT.includes("chase-sets-staging") ||
    /production/iu.test(env.KUBE_CONTEXT) ||
    typeof env.KUBE_SYSTEM_UID !== "string" ||
    !uuid.test(env.KUBE_SYSTEM_UID)
  ) {
    throw new Error("staging-ingress-rollback-launch-refused");
  }
  return {
    runId: env.RESTORE_SOURCE_RUN,
    runAttempt: env.RESTORE_SOURCE_ATTEMPT,
    commit: env.RESTORE_SOURCE_COMMIT,
    context: env.KUBE_CONTEXT,
    clusterUID: env.KUBE_SYSTEM_UID,
  };
}

async function restorePredecessor(binding, artifacts, { capture, submitOnce }, reconciled) {
  ({ binding, artifacts } = structuredClone({ binding, artifacts }));
  const { targetRevision, currentRevision } = rollbackRevisionPair(binding, artifacts);
  const stagedCapture = (revision, baselineRevision) =>
    capture({
      context: binding.context,
      clusterUID: binding.clusterUID,
      currentRevision: revision,
      ...(baselineRevision === undefined ? {} : { baselineRevision, ...(reconciled ? { reconciled: true } : {}) }),
    });
  const current = structuredClone(await stagedCapture(currentRevision, targetRevision));
  const target = reconciled
    ? reconcileStagingIngressReadback(binding, artifacts, current).target
    : rollbackTarget(binding, artifacts, current);
  // An unacknowledged submission must be reconciled, never retried.
  if (
    (await submitOnce({
      attempt: { clusterUID: binding.clusterUID, applyId: target.applyId },
      tool: "helm",
      args: [
        "rollback",
        release,
        String(target.targetRevision),
        "--namespace",
        release,
        "--kube-context",
        binding.context,
        "--wait",
        "--timeout",
        "5m",
      ],
    })) !== "acknowledged"
  ) {
    throw new Error("rollback-command-not-acknowledged");
  }
  const restored = await stagedCapture(target.expectedRestorationRevision);
  return reconciled
    ? verifyReconciledRestoration(binding, artifacts, current, restored)
    : verifyRestoration(binding, artifacts, current, restored);
}

export function restoreStagingIngress(binding, artifacts, ports) {
  return restorePredecessor(binding, artifacts, ports, false);
}

export function restoreReconciledStagingIngress(binding, artifacts, ports) {
  return restorePredecessor(binding, artifacts, ports, true);
}

export async function executeStagingIngressRollback(env, ports) {
  const binding = stagingIngressRollbackLaunch(env);
  if (ports.head() !== env.GITHUB_SHA || !ports.isAncestor(binding.commit)) {
    throw new Error("staging-ingress-rollback-checkout-refused");
  }
  const reconciled = env.CONFIRM === reconcileConfirmation;
  const readEvidence = reconciled ? readStagingIngressFailedReadback : readStagingIngressUpgradeEvidence;
  const { artifacts, native } = await readEvidence(binding, ports);
  const reduce = exactReducers(ports.root, ports.reduce);
  const capture = (options) => captureIngressRollback({ ...options, run: ports.cluster, reduce });
  const applyId = `staging-ingress-${binding.runId}-${binding.runAttempt}`;
  const submitOnce = stagingIngressRollbackSubmitter({ ...binding, applyId, run: ports.cluster });
  return { ...(await restorePredecessor(binding, artifacts, { capture, submitOnce }, reconciled)), native };
}

function protectedPorts(env) {
  if (
    typeof env.GITHUB_TOKEN !== "string" ||
    !env.GITHUB_TOKEN ||
    !path.isAbsolute(env.RUNNER_TEMP ?? "") ||
    env.KUBECONFIG !== path.join(env.RUNNER_TEMP, "chase-sets-staging.kubeconfig") ||
    !lstatSync(env.KUBECONFIG).isFile() ||
    realpathSync(env.KUBECONFIG) !== env.KUBECONFIG
  ) {
    throw new Error("staging-ingress-protected-context-missing");
  }
  const local = Object.fromEntries(
    ["PATH", "HOME", "SystemRoot", "TMPDIR", "TMP", "TEMP"].filter((key) => env[key]).map((key) => [key, env[key]]),
  );
  const run = (tool, args, options) =>
    execFileSync(tool, args, {
      cwd: root,
      env: local,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      ...options,
    });
  const gh = (relativePath, maxBuffer) =>
    run("gh", ["api", "--method", "GET", `repos/${repository}/${relativePath}`], {
      env: { ...local, GH_TOKEN: env.GITHUB_TOKEN, GH_PROMPT_DISABLED: "1" },
      maxBuffer,
    });
  return {
    root,
    head: () => run("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    isAncestor: (commit) => {
      try {
        run("git", ["merge-base", "--is-ancestor", commit, "HEAD"]);
        return true;
      } catch {
        return false;
      }
    },
    api: (relativePath) => JSON.parse(gh(relativePath, 4 * 1024 * 1024)),
    download: gh,
    reduce: (tool, args, input) => run(tool, args, { encoding: "utf8", input }),
    cluster: (tool, args, input) =>
      run(tool, ["--kubeconfig", env.KUBECONFIG, ...args], {
        encoding: "utf8",
        input,
        timeout: tool === "helm" && args[0] === "rollback" ? 6 * 60_000 : 30_000,
      }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    stagingIngressRollbackLaunch(process.env);
    const result = await executeStagingIngressRollback(process.env, protectedPorts(process.env));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write(
      "Staging ingress restore did not produce verified readback. Reconcile this attempt; do not retry.\n",
    );
    process.exitCode = 1;
  }
}
