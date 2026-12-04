import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAlias, isScalar, parseAllDocuments, visit } from "yaml";

const identity = "ingress-nginx-controller";
const isRecord = (value) => value != null && Object.getPrototypeOf(value) === Object.prototype;
const requireValid = (valid) => {
  if (!valid) throw new Error("Invalid controller template evidence");
};

function documents(source, options) {
  requireValid(!source.includes("\0"));
  const docs = parseAllDocuments(source, { ...options, intAsBigInt: true, merge: false });
  for (const doc of docs) {
    requireValid(!doc.errors.length && !doc.warnings.length && !doc.directives.yaml.explicit);
    visit(doc, (_key, node) => {
      requireValid(!isAlias(node) && !node.tag);
      if ("key" in node) {
        requireValid(isScalar(node.key) && typeof node.key.value === "string" && node.key.value !== "<<");
      }
    });
  }
  return docs;
}

function canonical(value, fromManifest = false) {
  // Manifest integers were parsed losslessly; floats aren't needed in the
  // controller template and may already have rounded during YAML parsing.
  requireValid(!fromManifest || typeof value !== "number");
  if (typeof value === "bigint") value = Number(value);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key], fromManifest)]),
    );
  }
  if (Array.isArray(value)) return value.map((item) => canonical(item, fromManifest));
  requireValid(value === null || ["string", "boolean"].includes(typeof value) || Number.isSafeInteger(value));
  return value;
}

function defaultFields(record, defaults) {
  requireValid(isRecord(record));
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!Object.hasOwn(record, key)) record[key] = fallback;
    const value = record[key];
    requireValid(
      fallback === null ? value === null : isRecord(fallback) ? isRecord(value) : typeof value === typeof fallback,
    );
  }
}

function templateDigest(deployment, fromManifest = false) {
  requireValid(deployment.apiVersion === "apps/v1" && isRecord(deployment.spec?.template));
  const template = canonical(deployment.spec.template, fromManifest);
  const { metadata, spec } = template;
  // Only default fields of the embedded Pod template. Keep all explicit nondefaults,
  // labels, annotations and list order, including restart annotations.
  defaultFields(metadata, { creationTimestamp: null });
  for (const key of ["labels", "annotations"]) {
    if (Object.hasOwn(metadata, key)) {
      requireValid(isRecord(metadata[key]) && Object.values(metadata[key]).every((value) => typeof value === "string"));
    }
  }
  defaultFields(spec, {
    dnsPolicy: "ClusterFirst",
    restartPolicy: "Always",
    schedulerName: "default-scheduler",
    securityContext: {},
    terminationGracePeriodSeconds: 30,
  });
  if (Object.hasOwn(spec, "serviceAccountName") || Object.hasOwn(spec, "serviceAccount")) {
    requireValid(typeof spec.serviceAccountName === "string" && spec.serviceAccountName.length > 0);
    defaultFields(spec, { serviceAccount: spec.serviceAccountName });
    requireValid(spec.serviceAccount === spec.serviceAccountName);
  }
  requireValid(Array.isArray(spec.containers) && spec.containers.filter((c) => c?.name === "controller").length === 1);
  for (const field of ["containers", "initContainers"]) {
    if (!Object.hasOwn(spec, field)) continue;
    requireValid(Array.isArray(spec[field]));
    const names = new Set();
    for (const container of spec[field]) {
      requireValid(
        isRecord(container) &&
          typeof container.name === "string" &&
          container.name.length > 0 &&
          typeof container.image === "string" &&
          container.image.length > 0 &&
          !names.has(container.name),
      );
      names.add(container.name);
      defaultFields(container, {
        resources: {},
        terminationMessagePath: "/dev/termination-log",
        terminationMessagePolicy: "File",
      });
      if (field === "containers" && container.name === "controller" && Array.isArray(container.env)) {
        for (const env of container.env) {
          const fieldRef = env?.valueFrom?.fieldRef;
          if (
            isRecord(fieldRef) &&
            ((env.name === "POD_NAME" && fieldRef.fieldPath === "metadata.name") ||
              (env.name === "POD_NAMESPACE" && fieldRef.fieldPath === "metadata.namespace")) &&
            !Object.hasOwn(fieldRef, "apiVersion")
          ) {
            fieldRef.apiVersion = "v1";
          }
        }
      }
    }
  }
  if (Object.hasOwn(spec, "volumes")) {
    requireValid(Array.isArray(spec.volumes));
    for (const volume of spec.volumes) {
      requireValid(isRecord(volume));
      for (const field of ["secret", "configMap", "downwardAPI", "projected"]) {
        if (Object.hasOwn(volume, field)) defaultFields(volume[field], { defaultMode: 420 });
      }
    }
  }
  return createHash("sha256")
    .update(JSON.stringify(canonical(template)))
    .digest("hex");
}

function isController(deployment) {
  return deployment?.kind === "Deployment" && deployment.metadata?.name === identity;
}

function manifestRolloutPolicy(spec) {
  // Keep these Kubernetes defaults aligned with rollout_policy in the live
  // controller receipt. Do not include policy in the historical template hash.
  const strategy = spec.strategy ?? {};
  requireValid(isRecord(strategy));
  const type = strategy.type ?? "RollingUpdate";
  const limit = (value, fallback, minimum) => {
    if (value == null) return fallback;
    requireValid(typeof value === "bigint" && value >= minimum && value <= 2_147_483_647n);
    return Number(value);
  };
  const surge = (value) => {
    if (value == null) return "25%";
    if (typeof value === "string" && /^[0-9]{1,10}%$/u.test(value)) return value;
    return limit(value, 0, 0n);
  };
  let rollingUpdate = null;
  if (type === "RollingUpdate") {
    const rolling = strategy.rollingUpdate ?? {};
    requireValid(isRecord(rolling));
    rollingUpdate = { maxSurge: surge(rolling.maxSurge), maxUnavailable: surge(rolling.maxUnavailable) };
  } else {
    requireValid(type === "Recreate" && strategy.rollingUpdate == null);
  }
  const paused = spec.paused ?? false;
  requireValid(typeof paused === "boolean");
  return {
    type,
    rollingUpdate,
    paused,
    minReadySeconds: limit(spec.minReadySeconds, 0, 0n),
    progressDeadlineSeconds: limit(spec.progressDeadlineSeconds, 600, 1n),
    revisionHistoryLimit: limit(spec.revisionHistoryLimit, 10, 0n),
  };
}

export function ingressManifestReceipt(source, expectedMarker, includeRolloutPolicy = false) {
  // Kubernetes manifests use YAML 1.1 scalar resolution. An omitted namespace
  // resolves to the namespace of the exact Helm release read by the caller.
  const resources = documents(source, { version: "1.1" }).map((doc) => doc.toJS({ maxAliasCount: 0 }));
  requireValid(
    resources.every(
      (value) => value === null || (isRecord(value) && typeof value.kind === "string" && !value.kind.endsWith("List")),
    ),
  );
  const [controller, ...duplicates] = resources.filter(isController);
  requireValid(
    controller &&
      duplicates.length === 0 &&
      (!Object.hasOwn(controller.metadata, "namespace") || controller.metadata.namespace === "ingress-nginx"),
  );
  requireValid(
    expectedMarker === undefined ||
      controller.metadata.annotations?.["chasesets.com/ingress-apply-id"] === expectedMarker,
  );
  return {
    digest: templateDigest(controller, true),
    ...(includeRolloutPolicy ? { rolloutPolicy: manifestRolloutPolicy(controller.spec) } : {}),
  };
}

export function ingressManifestTemplateDigest(source, expectedMarker) {
  return ingressManifestReceipt(source, expectedMarker).digest;
}

function cli() {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
  const mode = process.argv[2];
  if (mode === "manifest") {
    process.stdout.write(`${ingressManifestTemplateDigest(source, process.argv[3])}\n`);
  } else {
    requireValid(mode === "live" && documents(source, { schema: "json" }).length === 1);
    const deployment = JSON.parse(source, (_key, value, context) => {
      if (typeof value === "number") requireValid(Number.isSafeInteger(value) && /^-?[0-9]+$/.test(context.source));
      return value;
    });
    requireValid(isController(deployment) && deployment.metadata.namespace === "ingress-nginx");
    // Internal pipe only: the receipt filter consumes this very Deployment for
    // the ownership checks. Only the template digest may reach artifacts.
    process.stdout.write(`${JSON.stringify({ deployment, digest: templateDigest(deployment) })}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    cli();
  } catch {
    // Parser diagnostics can quote manifest values. Never relay them.
    console.error("Could not verify a unique controller Deployment Pod template.");
    process.exitCode = 1;
  }
}
