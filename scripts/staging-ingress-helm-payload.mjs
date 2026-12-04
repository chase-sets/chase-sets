import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseDocument } from "yaml";
import { ingressManifestReceipt } from "./staging-ingress-controller-template.mjs";

const name = "ingress-nginx";
const utf8 = new TextDecoder("utf-8", { fatal: true });
const maxEnvelopeBytes = 2 * 1024 * 1024;
const systemLabels = new Set(["name", "owner", "status", "version", "createdAt", "modifiedAt"]);
const releaseKeys = new Set([
  "name",
  "info",
  "chart",
  "config",
  "manifest",
  "hooks",
  "version",
  "namespace",
  "apply_method",
]);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = () => {
  throw new Error("unverified staging ingress Helm payload");
};

export function stagingIngressHelmSecretName(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= 2_147_483_647) fail();
  return `sh.helm.release.v1.${name}.v${revision}`;
}

function decodeBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxEnvelopeBytes) fail();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) fail();
  return bytes;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  return isRecord(value)
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical(value[key])]),
      )
    : value;
}

export function stagingIngressHelmReceipt(
  wire,
  revision,
  expectedMarker,
  { supportsServerSideApply = true, includeRolloutPolicy = false } = {},
) {
  const secretName = stagingIngressHelmSecretName(revision);
  if (typeof wire !== "string" || Buffer.byteLength(wire) > maxEnvelopeBytes) fail();
  const envelope = JSON.parse(wire);
  const labels = envelope?.metadata?.labels;
  if (
    envelope?.apiVersion !== "v1" ||
    envelope.kind !== "Secret" ||
    envelope.type !== "helm.sh/release.v1" ||
    envelope.metadata?.name !== secretName ||
    envelope.metadata.namespace !== name ||
    envelope.metadata.deletionTimestamp != null ||
    !isRecord(labels) ||
    !Object.values(labels).every((value) => typeof value === "string") ||
    labels?.owner !== "helm" ||
    labels.name !== name ||
    labels.version !== String(revision) ||
    !["deployed", "superseded"].includes(labels.status)
  )
    fail();
  // Helm wraps gzip/base64 release JSON in Kubernetes' base64 Secret field.
  const gzip = decodeBase64(utf8.decode(decodeBase64(envelope.data?.release)));
  const source = utf8.decode(gunzipSync(gzip, { maxOutputLength: 16 * 1024 * 1024 }));
  // Go's reader can merge duplicate object fields or accept case aliases.
  // Do not authenticate a malformed record with different parser semantics.
  if (parseDocument(source, { schema: "json", prettyErrors: false, uniqueKeys: true }).errors.length) fail();
  const stored = JSON.parse(source, (_key, value, context) => {
    if (typeof value === "number" && (!Number.isFinite(value) || context.source !== JSON.stringify(value))) fail();
    return value;
  });
  if (
    stored?.name !== name ||
    !Object.keys(stored).every((key) => releaseKeys.has(key)) ||
    stored.namespace !== name ||
    stored.version !== revision ||
    stored.info?.status !== labels.status ||
    (stored.apply_method !== undefined && !["csa", "ssa"].includes(stored.apply_method)) ||
    (stored.apply_method === "ssa" && !supportsServerSideApply) ||
    !isRecord(stored.chart) ||
    stored.chart.metadata?.name !== name ||
    typeof stored.manifest !== "string" ||
    (stored.config != null && !isRecord(stored.config)) ||
    (stored.hooks != null && (!Array.isArray(stored.hooks) || !stored.hooks.every(isRecord)))
  )
    fail();

  // Helm 4 writes Go's zero schema time when it re-encodes a Helm 3 chart.
  // Keep every other value, including a nonzero time and the schema itself.
  const chart = { ...stored.chart };
  if (chart.schemamodtime === "0001-01-01T00:00:00Z") delete chart.schemamodtime;
  // Ignore hook execution bookkeeping, which is updated during rollback.
  const payload = {
    // Helm 4 auto uses client-side apply for Helm 3 (missing) and CSA records.
    applyMethod: stored.apply_method ?? "csa",
    labels: Object.fromEntries(Object.entries(labels).filter(([key]) => !systemLabels.has(key))),
    chart,
    config: stored.config ?? null,
    manifest: stored.manifest,
    hooks: (stored.hooks ?? []).map(({ last_run: _lastRun, ...hook }) => hook),
  };
  return {
    revision,
    ...ingressManifestReceipt(stored.manifest, expectedMarker, includeRolloutPolicy),
    payloadDigest: createHash("sha256")
      .update(JSON.stringify(canonical(payload)))
      .digest("hex"),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [rawRevision, marker] = process.argv.slice(2);
    if (!/^[1-9][0-9]*$/u.test(rawRevision)) fail();
    const wire = utf8.decode(readFileSync(0));
    process.stdout.write(`${JSON.stringify(stagingIngressHelmReceipt(wire, Number(rawRevision), marker))}\n`);
  } catch {
    // Parsing failures can contain parts of the release Secret.
    process.stderr.write("Could not verify the exact staging ingress Helm release payload.\n");
    process.exitCode = 1;
  }
}
