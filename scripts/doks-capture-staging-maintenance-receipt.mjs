#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDoksStagingIngressReceipt } from "./lib/doks-addon-maintenance/staging-ingress-receipt.mjs";
import { captureIngressRollback, exactReducers } from "./staging-ingress-rollback-capture.mjs";
import {
  stagingIngressEvidenceFiles,
  stagingIngressEvidenceMaxBytes,
  stagingIngressRepository,
  stagingIngressWorkflowRef,
  validateStagingIngressBinding,
  verifyStagingIngressForwardEvidence,
} from "./staging-ingress-rollback-evidence.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const execFileAsync = promisify(execFile);
const maxBuffer = 4 * 1024 * 1024;
const launcherEnv = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
]);
const unavailable = (reason) => ({ status: "unknown", check: "maintenance", reason });

function absoluteLocalPath(value) {
  return (
    typeof value === "string" &&
    path.isAbsolute(value) &&
    !/^[\\/]{2}|[\u0000-\u001f\u007f]/u.test(value) &&
    !value.includes(path.delimiter)
  );
}

function launch(env) {
  const binding = {
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    commit: env.GITHUB_SHA,
    context: env.KUBE_CONTEXT,
    clusterUID: env.DOKS_CLUSTER_IDENTITY,
  };
  validateStagingIngressBinding(binding);
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== stagingIngressRepository ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !== stagingIngressWorkflowRef ||
    env.GITHUB_WORKFLOW_SHA !== binding.commit ||
    env.RELEASE_REF !== binding.commit ||
    env.INGRESS_NGINX_ONLY !== "true" ||
    env.PREFLIGHT_ONLY !== "false" ||
    env.INGRESS_RESTORE_MODE !== "false" ||
    binding.runId.length > 20 ||
    binding.runAttempt.length > 20 ||
    env.INGRESS_APPLY_ID !== `staging-ingress-${binding.runId}-${binding.runAttempt}` ||
    env.KUBE_SYSTEM_UID !== binding.clusterUID ||
    !["true", "false"].includes(env.DOKS_ARGO_ROLLOUTS_ENABLED) ||
    ![env.EVIDENCE_DIR, env.KUBECONFIG, env.DOKS_CERT_MANAGER_ARCHIVE].every(absoluteLocalPath)
  )
    throw new Error();
  return {
    binding,
    kubeconfig: env.KUBECONFIG,
    argoRolloutsEnabled: env.DOKS_ARGO_ROLLOUTS_ENABLED === "true",
    evidenceDir: env.EVIDENCE_DIR,
    certManagerArchive: env.DOKS_CERT_MANAGER_ARCHIVE,
  };
}

async function readEvidence(dir) {
  if (path.relative(dir, await realpath(dir)) !== "") throw new Error();
  const entries = [];
  for (const [key, name] of Object.entries(stagingIngressEvidenceFiles)) {
    const file = path.join(dir, name);
    if (!(await lstat(file)).isFile()) throw new Error();
    const input = await open(file, "r");
    try {
      const stats = await input.stat();
      if (!stats.isFile() || stats.size < 1 || stats.size > stagingIngressEvidenceMaxBytes) throw new Error();
      const bytes = Buffer.alloc(stats.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await input.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stats.size) throw new Error();
      entries.push([key, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)))]);
    } finally {
      await input.close();
    }
  }
  return Object.fromEntries(entries);
}

// Run after the protected job's successful capture and evidence steps. The job
// owns the evidence directory and immutable kubeconfig snapshot, independently
// supplies DOKS_CLUSTER_IDENTITY, and provides the pinned local cert-manager archive.
// This command neither authenticates a GitHub artifact nor publishes or authorizes anything.
export async function captureStagingIngressMaintenanceCommand({
  env = process.env,
  executeSync = execFileSync,
  execute = execFileAsync,
  readLocalChart,
} = {}) {
  let config;
  try {
    config = launch(env);
  } catch {
    return unavailable("receipt-capture-config-invalid");
  }
  const { binding, kubeconfig, argoRolloutsEnabled, evidenceDir, certManagerArchive } = config;
  const local = Object.fromEntries(Object.entries(env).filter(([name]) => launcherEnv.has(name.toUpperCase())));
  const processOptions = { cwd: root, env: { ...local, HELM_NO_PLUGINS: "1" }, encoding: "utf8", windowsHide: true };
  const runSync = (tool, args, input, timeout = 20_000) => {
    const output = executeSync(tool, args, {
      ...processOptions,
      stdio: ["pipe", "pipe", "pipe"],
      input,
      timeout,
      maxBuffer,
    });
    if (typeof output !== "string" || Buffer.byteLength(output) > maxBuffer) throw new Error();
    return output;
  };
  try {
    if (runSync("git", ["rev-parse", "HEAD"]).trim() !== binding.commit) throw new Error();
  } catch {
    return unavailable("receipt-capture-checkout-mismatch");
  }

  let artifacts, revisions;
  try {
    artifacts = await readEvidence(evidenceDir);
    revisions = verifyStagingIngressForwardEvidence(binding, artifacts);
  } catch {
    return unavailable("receipt-capture-evidence-unverified");
  }

  try {
    if (!(await lstat(kubeconfig)).isFile() || path.relative(kubeconfig, await realpath(kubeconfig)) !== "") {
      throw new Error();
    }
    const deadline = performance.now() + 120_000;
    const captureRead = (tool, args, input) => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) throw new Error();
      return runSync(tool, args, input, Math.min(remaining, 20_000));
    };
    const applied = captureIngressRollback({
      context: binding.context,
      clusterUID: binding.clusterUID,
      ...revisions,
      run: (tool, args) => captureRead(tool, [...args, `--kubeconfig=${kubeconfig}`]),
      reduce: exactReducers(root, captureRead),
    });

    const run = async (tool, args, limits) => (await execute(tool, args, { ...processOptions, ...limits })).stdout;
    const capture = createDoksStagingIngressReceipt(
      {
        kubeContext: binding.context,
        clusterUID: binding.clusterUID,
        kubeconfig,
        certManagerArchive,
        run,
        // Readback supplies only the local values probe and the client-only chart loader.
        renderHelm: (args, limits) => run("helm", args, limits),
        readLocalChart,
      },
      binding.commit,
    );
    return await capture({
      environment: "staging",
      kubeContext: binding.context,
      clusterUID: binding.clusterUID,
      argoRolloutsEnabled,
      stagingIngress: { binding, artifacts, applied },
    });
  } catch {
    return unavailable("receipt-capture-readback-unverified");
  }
}

if (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === "") {
  const result =
    process.argv.length === 2
      ? await captureStagingIngressMaintenanceCommand()
      : unavailable("receipt-capture-config-invalid");
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== "candidate") process.exitCode = 1;
}
