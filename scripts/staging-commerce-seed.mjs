#!/usr/bin/env node
// Seeds representative commerce state from the platform API pod that runs the release just deployed to
// staging, then ties the evidence it returns to that release. It imports only Node built-ins because
// Platform Deploy extracts this one file from the workflow's commit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EVIDENCE_DIRECTORY = "artifacts/release-health/staging-representative-commerce-state";
const REMOTE_EVIDENCE = "/tmp/representative-commerce-state.json";
const DATA_PROFILES = ["critical-bootstrap", "catalog-integration-bootstrap", "representative-commerce-state"];

class SeedRefusal extends Error {}

function refuse(message) {
  throw new SeedRefusal(message);
}

function runKubectl(args, { capture = false } = {}) {
  const result = spawnSync("kubectl", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) refuse(`kubectl ${args[0]} failed (exit ${result.status ?? result.signal}).`);
  return result.stdout;
}

function isNonEmptyFile(path) {
  return Boolean(path) && (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function readSettings(env) {
  if (!isNonEmptyFile(env.KUBECONFIG)) {
    refuse("Representative commerce state requires the staging Kubernetes credential configured by this job.");
  }
  if (!/^[0-9a-f]{40}$/.test(env.EXPECTED_RELEASE_COMMIT ?? "")) {
    refuse("Representative commerce state requires the exact 40-character deployed release commit.");
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(env.EXPECTED_IMAGE_DIGEST ?? "")) {
    refuse("Representative commerce state requires the exact deployed image digest.");
  }
  for (const name of ["CHASE_SETS_KUBERNETES_NAMESPACE", "REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS"]) {
    if (!env[name]) refuse(`Representative commerce state requires ${name}.`);
  }
  return {
    namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE,
    releaseCommit: env.EXPECTED_RELEASE_COMMIT,
    imageDigest: env.EXPECTED_IMAGE_DIGEST,
    recoveryTimeoutMs: env.REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS,
  };
}

// During a rollout an old pod can still be ready, so readiness alone does not identify the release.
function selectReleasePod(pods, imageDigest) {
  const candidates = pods.items.flatMap((pod) => {
    if (pod.status.phase !== "Running") return [];
    const containers = (pod.status.containerStatuses ?? []).filter(
      ({ name, ready, imageID }) => name === "platform-api" && ready === true && imageID.endsWith(imageDigest),
    );
    return containers.length === 1 ? [{ podName: pod.metadata.name, imageID: containers[0].imageID }] : [];
  });
  candidates.sort((left, right) => (left.podName < right.podName ? -1 : 1));
  return candidates[0] ?? refuse("No ready platform-api pod runs the exact deployed image digest.");
}

function requireCompleteEvidence(bytes) {
  let evidence;
  try {
    evidence = JSON.parse(bytes.toString("utf8"));
  } catch {
    refuse("Representative commerce state returned no readable evidence.");
  }
  const complete =
    evidence?.schemaVersion === "representative-commerce-state.evidence/v2" &&
    evidence.type === "representative-commerce-state.complete" &&
    evidence.environmentName === "staging" &&
    typeof evidence.checkedAt === "string" &&
    evidence.checkedAt.length > 0 &&
    JSON.stringify(evidence.dataProfiles) === JSON.stringify(DATA_PROFILES);
  if (!complete) refuse("Representative commerce state evidence is not a complete staging result.");
}

export function seedStagingCommerce(env, { kubectl = runKubectl, root, io = process } = {}) {
  // The script runs from the folder it was extracted to, which the evidence upload does not read.
  if (!root) refuse("Representative commerce state requires the workspace that keeps its evidence.");
  const { namespace, releaseCommit, imageDigest, recoveryTimeoutMs } = readSettings(env);
  const evidencePath = join(root, EVIDENCE_DIRECTORY, "representative-commerce-state.json");
  mkdirSync(join(root, EVIDENCE_DIRECTORY), { recursive: true });

  const { podName, imageID } = selectReleasePod(
    JSON.parse(
      kubectl(
        ["get", "pods", "--namespace", namespace, "-l", "app.kubernetes.io/component=platform-api", "-o", "json"],
        { capture: true },
      ),
    ),
    imageDigest,
  );
  const container = ["--namespace", namespace, "--container", "platform-api"];
  // An earlier run in the same pod must not leave evidence that this run could copy.
  kubectl(["exec", ...container, podName, "--", "rm", "-f", REMOTE_EVIDENCE]);
  kubectl([
    "exec",
    ...container,
    podName,
    "--",
    "env",
    "DEPLOYMENT_ENVIRONMENT=staging",
    `REPRESENTATIVE_COMMERCE_STATE_CATALOG_RECOVERY_TIMEOUT_MS=${recoveryTimeoutMs}`,
    "REPRESENTATIVE_COMMERCE_STATE_CONFIRM=seed staging commerce",
    `REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT=${REMOTE_EVIDENCE}`,
    "pnpm",
    "--filter",
    "@chase-sets/app-platform-api",
    "run",
    "representative-commerce-state:production",
  ]);
  kubectl(["cp", ...container, `${podName}:${REMOTE_EVIDENCE}`, evidencePath]);

  if (!isNonEmptyFile(evidencePath)) refuse("Representative commerce state returned no evidence.");
  const evidence = readFileSync(evidencePath);
  requireCompleteEvidence(evidence);
  const binding = {
    schemaVersion: "staging-representative-commerce-state-release-binding/v1",
    environment: "staging",
    releaseCommit,
    imageDigest,
    podName,
    imageID,
    evidenceSha256: createHash("sha256").update(evidence).digest("hex"),
  };
  writeFileSync(join(root, EVIDENCE_DIRECTORY, "release-binding.json"), `${JSON.stringify(binding, null, 2)}\n`);
  io.stdout.write(`Representative commerce state completed in ${podName} for ${releaseCommit}@${imageDigest}.\n`);
}

export function runStagingCommerceSeedCli(env = process.env, options = {}) {
  try {
    seedStagingCommerce(env, options);
    return 0;
  } catch (error) {
    if (!(error instanceof SeedRefusal)) throw error;
    (options.io ?? process).stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = runStagingCommerceSeedCli(process.env, { root: process.argv[2] });
}
