#!/usr/bin/env node
// The checks and the record of the staging rollback drill. The workflow does the rollback and the smoke checks.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertFloorAdmitsImage, floorArgs } from "./agent-grant-revocation-release.mjs";
import {
  assertManagedPostgresCaMountFloor,
  buildApplicationWorkloadIdentityArgs,
  buildHelmHistoryArgs,
  buildHelmValuesArgs,
} from "./platform-kubernetes-deployment.mjs";
import { managedPostgresCaSecretName } from "./platform-kubernetes-secret.mjs";
import {
  managedPostgresCaDigestAnnotation,
  managedPostgresCaItemPath,
  managedPostgresCaMountPath,
  managedPostgresCaSecretKey,
  managedPostgresCaVolumeName,
} from "./render-platform-helm-values.mjs";

const drillDirectory = "artifacts/staging-rollback-drill";

function runCommand(command, args) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function releaseOptions(env) {
  return { release: env.CHASE_SETS_HELM_RELEASE, namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE };
}

function writeRecord(name, record) {
  mkdirSync(drillDirectory, { recursive: true });
  writeFileSync(join(drillDirectory, name), `${JSON.stringify(record, null, 2)}\n`);
}

function readRevisionValues(env, run, revision) {
  const values = JSON.parse(run("helm", buildHelmValuesArgs({ ...releaseOptions(env), revision })));
  assertManagedPostgresCaMountFloor(values, `Helm revision ${revision}`);
  return values;
}

// Both revisions must pass before anything changes: a rollback to a revision without the CA mount, or to an image
// that the Agent Grant admission policy denies, is refused, and the drill rolls back twice.
export function selectRevisions(env, history, run) {
  const original = history.findLast((entry) => entry.status === "deployed");
  if (!original) throw new Error("Staging has no deployed Helm revision to return to.");
  const target = history.find((entry) => String(entry.revision) === env.ROLLBACK_REVISION);
  if (!target) throw new Error(`Requested rollback revision ${env.ROLLBACK_REVISION} is not present in Helm history.`);
  if (target.revision === original.revision) {
    throw new Error("Requested rollback revision is already the current staging revision.");
  }
  if (target.status !== "superseded") {
    throw new Error(
      `Requested rollback revision ${target.revision} is ${target.status}, so it did not complete on staging.`,
    );
  }
  const policy = run("kubectl", floorArgs(env.CHASE_SETS_KUBERNETES_NAMESPACE));
  for (const { revision } of [original, target]) {
    const values = readRevisionValues(env, run, revision);
    assertFloorAdmitsImage(policy, values.global.image.digest, `Helm revision ${revision}`);
  }
  return { original_revision: original.revision, target_revision: target.revision };
}

// The revision's own values name the workloads that need the CA, so this follows the chart.
export function verifyManagedPostgresCa(env, revision, run) {
  const values = readRevisionValues(env, run, revision);
  const components = Object.entries(values.components)
    .filter(([, component]) => component.enabled && component.managedPostgresCa && component.kind !== "job")
    .map(([name]) => name);
  if (components.length === 0)
    throw new Error(`Helm revision ${revision} has no workload that mounts the managed Postgres CA.`);
  const { items } = JSON.parse(run("kubectl", buildApplicationWorkloadIdentityArgs(releaseOptions(env))));
  const expected = {
    digest: values.global.managedPostgresCaSha256,
    secret: managedPostgresCaSecretName,
    key: managedPostgresCaSecretKey,
    path: managedPostgresCaItemPath,
    mountPath: managedPostgresCaMountPath,
    readOnly: true,
  };
  for (const name of components) {
    const workloads = items.filter(
      ({ kind, metadata }) => kind !== "Job" && metadata.labels?.["app.kubernetes.io/component"] === name,
    );
    if (workloads.length !== 1) throw new Error(`Expected one ${name} workload, found ${workloads.length}.`);
    const { metadata, spec } = workloads[0].spec.template;
    const secret = spec.volumes?.find((volume) => volume.name === managedPostgresCaVolumeName)?.secret;
    const mount = spec.containers
      .find((container) => container.name === name)
      ?.volumeMounts?.find((volumeMount) => volumeMount.name === managedPostgresCaVolumeName);
    const observed = {
      digest: metadata?.annotations?.[managedPostgresCaDigestAnnotation],
      secret: secret?.secretName,
      key: secret?.items?.[0]?.key,
      path: secret?.items?.[0]?.path,
      mountPath: mount?.mountPath,
      readOnly: mount?.readOnly,
    };
    const wrong = Object.keys(expected).filter((field) => observed[field] !== expected[field]);
    if (wrong.length > 0) {
      throw new Error(
        `The managed Postgres CA of ${name} differs from Helm revision ${revision}: ${wrong.join(", ")}.`,
      );
    }
  }
  return { revision: Number(revision), components, ...expected };
}

export function buildDrillRecord(env, readEvidence, checkedAt = new Date().toISOString()) {
  const phase = (outcome, evidenceName) => ({
    status: outcome === "success" || outcome === "skipped" ? outcome : "failure",
    evidence: evidenceName ? readEvidence(evidenceName) : null,
  });
  const phases = {
    rollback: phase(env.ROLLBACK_OUTCOME, "rollback.json"),
    rollbackSmoke: phase(env.ROLLBACK_SMOKE_OUTCOME),
    rollbackManagedPostgresCa: phase(env.ROLLBACK_CA_OUTCOME, "rollback-managed-postgres-ca.json"),
    rollForward: phase(env.ROLL_FORWARD_OUTCOME, "roll-forward.json"),
    rollForwardSmoke: phase(env.ROLL_FORWARD_SMOKE_OUTCOME),
    restoredManagedPostgresCa: phase(env.RESTORED_CA_OUTCOME, "restored-managed-postgres-ca.json"),
  };
  const errors = Object.entries(phases)
    .filter(([, { status }]) => status !== "success")
    .map(([name, { status }]) => `${name}: ${status}`);
  return {
    schemaVersion: "kubernetes-staging-rollback-drill/v1",
    checkedAt,
    environment: "staging",
    workflow: {
      runId: env.GITHUB_RUN_ID ?? null,
      runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
      commitSha: env.GITHUB_SHA ?? null,
    },
    release: env.CHASE_SETS_HELM_RELEASE,
    namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE,
    rollbackReference: env.ROLLBACK_REFERENCE,
    originalRevision: env.ORIGINAL_REVISION || null,
    targetRevision: env.TARGET_REVISION || null,
    phases,
    supportSafe: true,
    result: errors.length === 0 ? "success" : "failure",
    errors,
  };
}

function main([command, ...args], env) {
  if (command === "revisions" && args.length === 0) {
    const history = JSON.parse(runCommand("helm", buildHelmHistoryArgs(releaseOptions(env))));
    writeRecord("pre-drill-helm-history.json", history);
    for (const [name, value] of Object.entries(selectRevisions(env, history, runCommand))) {
      appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
    }
    return 0;
  }
  if (command === "verify-ca" && args.length === 2 && ["rollback", "restored"].includes(args[0])) {
    writeRecord(`${args[0]}-managed-postgres-ca.json`, verifyManagedPostgresCa(env, args[1], runCommand));
    return 0;
  }
  if (command === "record" && args.length === 0) {
    const record = buildDrillRecord(env, (name) => {
      const file = join(drillDirectory, name);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    });
    writeRecord("staging-rollback-drill.json", record);
    console.log(`Staging DOKS rollback drill result: ${[record.result, ...record.errors].join("; ")}`);
    return record.result === "success" ? 0 : 1;
  }
  console.error("Usage: staging-rollback-drill.mjs <revisions | verify-ca <rollback|restored> <revision> | record>");
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
