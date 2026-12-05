import { isDeepStrictEqual } from "node:util";

const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function isText(value) {
  return typeof value === "string" && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isLabel(value) {
  return isText(value) && label.test(value);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function isRevision(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isDoksHelmDeploymentTime(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function unknown(reason) {
  return { status: "unknown", reason };
}

function drift(reason) {
  return { status: "drift", reason };
}

async function readJson(readHelm, args) {
  try {
    const output = await readHelm(args);
    if (typeof output === "string") return JSON.parse(output);
  } catch {
    // Provider output and errors can carry values that must not enter a receipt.
  }
  return undefined;
}

// The host binds kubeContext to the intended cluster and owns read deadlines.
// This port supplies only read-only Helm arguments and has no repair path.
export async function verifyDoksHelmRelease({ kubeContext, expected, readHelm }) {
  if (
    !isText(kubeContext) ||
    !isRecord(expected) ||
    !isLabel(expected.release) ||
    !isLabel(expected.namespace) ||
    !isLabel(expected.chart) ||
    !isText(expected.version) ||
    !isText(expected.appVersion) ||
    !isRecord(expected.values) ||
    (expected.revision !== undefined && !isRevision(expected.revision)) ||
    typeof readHelm !== "function"
  ) {
    return unknown("invalid-expectation");
  }

  const { release, namespace, chart, version, appVersion, values } = expected;
  const scope = ["--namespace", namespace, `--kube-context=${kubeContext}`, "--output", "json"];
  const metadata = await readJson(readHelm, ["get", "metadata", release, ...scope]);
  if (
    !isRecord(metadata) ||
    !isRevision(metadata.revision) ||
    !isDoksHelmDeploymentTime(metadata.deployedAt) ||
    ![metadata.name, metadata.namespace, metadata.chart, metadata.version, metadata.appVersion, metadata.status].every(
      isText,
    )
  ) {
    return unknown("metadata-unavailable");
  }
  if (
    metadata.name !== release ||
    metadata.namespace !== namespace ||
    metadata.chart !== chart ||
    metadata.version !== version ||
    metadata.appVersion !== appVersion ||
    metadata.status !== "deployed"
  ) {
    return drift("metadata-mismatch");
  }

  const revision = metadata.revision;
  if (expected.revision !== undefined && revision !== expected.revision) return drift("transition-revision-mismatch");
  const installed = await readJson(readHelm, ["get", "values", release, "--revision", String(revision), ...scope]);
  if (!isRecord(installed)) return unknown("values-unavailable");
  if (!isDeepStrictEqual(installed, values)) return drift("values-mismatch");

  const history = await readJson(readHelm, ["history", release, "--max", "1", ...scope]);
  const latest = Array.isArray(history) && history.length === 1 ? history[0] : undefined;
  if (
    !isRecord(latest) ||
    !isRevision(latest.revision) ||
    !isText(latest.updated) ||
    !Number.isFinite(Date.parse(latest.updated)) ||
    ![latest.status, latest.chart, latest.app_version].every(isText)
  ) {
    return unknown("history-unavailable");
  }
  if (latest.revision !== revision) return unknown("revision-changed");
  if (Math.floor(Date.parse(latest.updated) / 1000) !== Date.parse(metadata.deployedAt) / 1000) {
    return unknown("deployment-time-changed");
  }
  if (latest.status !== "deployed" || latest.chart !== `${chart}-${version}` || latest.app_version !== appVersion) {
    return drift("history-mismatch");
  }

  return { status: "verified", revision, deployedAt: metadata.deployedAt };
}
