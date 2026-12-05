import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { parseDocument } from "yaml";
import { stagingIngressHelmReceipt } from "../../staging-ingress-helm-payload.mjs";
import { helmChartDigest } from "./chart-content.mjs";

const label = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const sha256 = /^[0-9a-f]{64}$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const maxEnvelopeBytes = 2 * 1024 * 1024;
const releaseKeys = new Set([
  "name",
  "namespace",
  "version",
  "info",
  "chart",
  "config",
  "manifest",
  "hooks",
  "apply_method",
]);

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

function decodeBase64(value) {
  if (typeof value !== "string" || !value || value.length > maxEnvelopeBytes) throw new Error();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error();
  return bytes;
}

async function readStorage(readSecret, { release, namespace }, revision, status) {
  try {
    const name = `sh.helm.release.v1.${release}.v${revision}`;
    const wire = await readSecret(name, namespace);
    if (typeof wire !== "string" || Buffer.byteLength(wire) > maxEnvelopeBytes) return undefined;
    const envelope = JSON.parse(wire);
    const { metadata } = envelope;
    const labels = metadata?.labels;
    if (
      envelope.apiVersion !== "v1" ||
      envelope.kind !== "Secret" ||
      envelope.type !== "helm.sh/release.v1" ||
      metadata?.name !== name ||
      metadata.namespace !== namespace ||
      metadata.deletionTimestamp != null ||
      labels?.owner !== "helm" ||
      labels.name !== release ||
      labels.version !== String(revision) ||
      labels.status !== status
    )
      return undefined;
    const compressed = decodeBase64(utf8.decode(decodeBase64(envelope.data?.release)));
    const source = utf8.decode(gunzipSync(compressed, { maxOutputLength: 16 * 1024 * 1024 }));
    if (parseDocument(source, { schema: "json", prettyErrors: false, uniqueKeys: true }).errors.length)
      return undefined;
    const stored = JSON.parse(source);
    if (
      stored.name !== release ||
      !Object.keys(stored).every((key) => releaseKeys.has(key)) ||
      stored.namespace !== namespace ||
      stored.version !== revision ||
      stored.info?.status !== status ||
      !isRecord(stored.chart) ||
      !isRecord(stored.config)
    )
      return undefined;
    return { wire, stored };
  } catch {
    return undefined;
  }
}

function stagingPayloadMatches(wire, revision, { payloadDigest, manifestDigest }) {
  try {
    const receipt = stagingIngressHelmReceipt(wire, revision);
    return receipt.payloadDigest === payloadDigest && receipt.digest === manifestDigest;
  } catch {
    return false;
  }
}

// The host binds kubeContext to the intended cluster and owns read deadlines.
// This port supplies only read-only Helm arguments and has no repair path.
export async function verifyDoksHelmRelease({ kubeContext, expected, readHelm, readSecret }) {
  const transition = expected?.transition;
  const restore = transition?.kind === "restore";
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
    (restore
      ? !isRevision(transition.baselineRevision) || transition.baselineRevision >= expected.revision
      : !sha256.test(expected.chartDigest ?? "")) ||
    (transition !== undefined &&
      (!["apply", "restore"].includes(transition?.kind) ||
        !isRevision(expected.revision) ||
        !sha256.test(transition.payloadDigest ?? "") ||
        !sha256.test(transition.manifestDigest ?? ""))) ||
    typeof readHelm !== "function" ||
    typeof readSecret !== "function"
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
  if (transition) {
    if (!isText(latest.description)) return unknown("history-unavailable");
    const rollbackTo = /^Rollback to ([1-9][0-9]*)$/u.exec(latest.description);
    if (restore ? Number(rollbackTo?.[1]) !== transition.baselineRevision : rollbackTo !== null) {
      return drift("rollback-target-mismatch");
    }
  }

  const current = await readStorage(readSecret, expected, revision, "deployed");
  if (!current) return unknown("stored-release-unavailable");
  const chartMetadata = current.stored.chart.metadata;
  if (chartMetadata?.name !== chart || chartMetadata.version !== version || chartMetadata.appVersion !== appVersion) {
    return drift("stored-chart-mismatch");
  }
  if (transition && !stagingPayloadMatches(current.wire, revision, transition)) {
    return drift("stored-payload-mismatch");
  }
  if (restore) {
    const predecessor = await readStorage(readSecret, expected, transition.baselineRevision, "superseded");
    if (!predecessor) return unknown("stored-predecessor-unavailable");
    if (!stagingPayloadMatches(predecessor.wire, transition.baselineRevision, transition)) {
      return drift("predecessor-payload-mismatch");
    }
    if (!isDeepStrictEqual(predecessor.stored.config, values)) return drift("predecessor-values-mismatch");
  } else {
    try {
      if (helmChartDigest(current.stored.chart) !== expected.chartDigest) return drift("stored-chart-mismatch");
    } catch {
      return drift("stored-chart-mismatch");
    }
  }
  if (!isDeepStrictEqual(current.stored.config, values)) return drift("stored-values-mismatch");

  return { status: "verified", revision, deployedAt: metadata.deployedAt };
}
