import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Composer, parseAllDocuments, Parser } from "yaml";
import { pinned, planClusterAddons, readDoksIngressChartVersion } from "../../doks-cluster-addons.mjs";
import { planDoksValuesRender, readDoksHelmUpgrade } from "./expected-values.mjs";

export const productionCertManager = Object.freeze({
  version: "v1.16.2",
  path: fileURLToPath(
    new URL("../../../infrastructure/helm/vendor/cert-manager/cert-manager-v1.16.2.tgz", import.meta.url),
  ),
  sha256: "0fa89dcaf2878a18a9aabd3c43d36394cc672e13c526dbd72f65a73c36b58cef",
});

export const productionKeda = Object.freeze({
  url: "https://github.com/kedacore/keda/releases/download/v2.17.2/keda-2.17.2.yaml",
  sha256: "1912c29059e41e80b6abe8b29a566e07337f85fc4bf4fd5698c637fe63ecbf35",
});

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}
export const valuesDigest = (values) => sha256(JSON.stringify(canonical(values)));

const minute = 60_000;
export const productionTiming = Object.freeze({
  jobMs: 55 * minute,
  credentialMs: 60 * minute,
  deadlineGuardMs: minute,
  kedaMs: 8 * minute,
  readbackMs: 4 * minute,
});

// Helm 4 applies --timeout to each wait, not to the whole command. The pinned
// ingress chart has six possible hooks in BOTH upgrade phases and two in one
// phase each. cert-manager's pinned hooks are install-only; Argo has none.
// Each hook can wait for prior deletion, readiness, and terminal deletion.
const upgradeHookEvents = [14, 0, 0, 0];
const nativeWaitSeconds = [45, 600, 600, 300];
export function productionHelmBudget(step, rollbackHookEvents) {
  const waitMs = step.nativeWaitSeconds * 1000;
  const upgradeMs = waitMs;
  const upgradeHooksMs = step.upgradeHookEvents * 3 * waitMs;
  const rollbackMs = (1 + rollbackHookEvents * 3) * waitMs;
  const apiOverheadMs = minute;
  return {
    upgradeMs,
    upgradeHooksMs,
    rollbackMs,
    apiOverheadMs,
    processMs: upgradeMs + upgradeHooksMs + rollbackMs + apiOverheadMs,
  };
}

// Bind the exact scoped hook output; only pre/post-rollback events cost rollback time.
export function rollbackHookEvidence(output) {
  if (!Buffer.isBuffer(output)) throw new Error();
  const content = new TextDecoder("utf-8", { fatal: true }).decode(output);
  const composer = new Composer();
  const documents = [];
  // The composer can finish a preceding document without diagnosing pending directives at EOF.
  let pendingDirective = false;
  for (const token of new Parser().parse(content)) {
    if (token.type === "directive") pendingDirective = true;
    if (token.type === "document") pendingDirective = false;
    if (pendingDirective && token.type === "doc-end") throw new Error();
    documents.push(...composer.next(token));
  }
  documents.push(...composer.end());
  const { errors, warnings } = composer.streamInfo();
  if (pendingDirective || errors.length || warnings.length) throw new Error();
  // Helm writes nothing when there are no hooks.
  if (output.length > 0 && documents.length === 0) throw new Error();
  let rollbackHookEvents = 0;
  for (const doc of documents) {
    if (doc.errors.length || doc.warnings.length) throw new Error();
    const hook = doc.toJS({ maxAliasCount: 0 });
    const events = hook?.metadata?.annotations?.["helm.sh/hook"];
    if (typeof events !== "string") throw new Error();
    rollbackHookEvents += events
      .toLowerCase()
      .split(",")
      .map((event) => event.trim())
      .filter((event) => event === "pre-rollback" || event === "post-rollback").length;
  }
  return { rollbackHookEvents, rollbackHooksSHA256: sha256(output) };
}

const kedaKinds = new Map([
  ["v1/Namespace", ["namespace"]],
  ["v1/ServiceAccount", ["serviceaccount", true]],
  ["v1/Service", ["service", true]],
  ["apps/v1/Deployment", ["deployment.apps", true]],
  ["rbac.authorization.k8s.io/v1/Role", ["role.rbac.authorization.k8s.io", true]],
  ["rbac.authorization.k8s.io/v1/RoleBinding", ["rolebinding.rbac.authorization.k8s.io", true]],
  ["rbac.authorization.k8s.io/v1/ClusterRole", ["clusterrole.rbac.authorization.k8s.io"]],
  ["rbac.authorization.k8s.io/v1/ClusterRoleBinding", ["clusterrolebinding.rbac.authorization.k8s.io"]],
  ["apiextensions.k8s.io/v1/CustomResourceDefinition", ["customresourcedefinition.apiextensions.k8s.io"]],
  ["apiregistration.k8s.io/v1/APIService", ["apiservice.apiregistration.k8s.io"]],
  [
    "admissionregistration.k8s.io/v1/ValidatingWebhookConfiguration",
    ["validatingwebhookconfiguration.admissionregistration.k8s.io"],
  ],
]);

export function planDirectKedaObjects(bytes) {
  const targets = [];
  const seen = new Set();
  for (const doc of parseAllDocuments(bytes.toString("utf8"))) {
    if (doc.errors.length || doc.warnings.length) throw new Error();
    const desired = doc.toJS({ maxAliasCount: 0 });
    if (desired === null) continue;
    const { apiVersion, kind, metadata, ...fields } = desired;
    const [resource, namespaced] = kedaKinds.get(`${apiVersion}/${kind}`) ?? [];
    const { name, namespace = "", ...declaredMetadata } = metadata ?? {};
    const inKedaScope =
      namespace === "keda" || (kind === "RoleBinding" && namespace === "kube-system" && name === "keda-auth-reader");
    if (
      !resource ||
      !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(name ?? "") ||
      (namespaced ? !inKedaScope : namespace !== "") ||
      (kind === "Namespace" && name !== "keda") ||
      Object.keys(declaredMetadata).some((key) => !["labels", "annotations"].includes(key)) ||
      typeof declaredMetadata.labels?.["app.kubernetes.io/part-of"] !== "string" ||
      !declaredMetadata.labels["app.kubernetes.io/part-of"] ||
      Object.hasOwn(fields, "status")
    )
      throw new Error();
    const key = `${resource}/${namespace}/${name}`;
    if (seen.has(key)) throw new Error();
    seen.add(key);
    targets.push({
      resource,
      identity: { apiVersion, kind, namespace, name },
      desired: { ...fields, ...(Object.keys(declaredMetadata).length && { metadata: declaredMetadata }) },
    });
  }
  if (targets.length === 0 || targets.length > 48) throw new Error();
  return targets;
}

const pointer = (parent, key) => `${parent}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
const millicores = (quantity) => {
  if (typeof quantity !== "string") return null;
  if (/^\d+m$/u.test(quantity)) return BigInt(quantity.slice(0, -1));
  const match = /^(\d+)(?:\.(\d{1,3}))?$/u.exec(quantity);
  return match ? BigInt(match[1]) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0")) : null;
};

function overlayIntent(current, desired, at) {
  if (Array.isArray(desired) && Array.isArray(current)) {
    return desired.map((entry, index) => {
      // Match named entries before retaining fields not declared by the pin,
      // such as the injected CA bundle on a validating webhook.
      const live =
        record(entry) && typeof entry.name === "string"
          ? current.find(
              (item) =>
                item?.name === entry.name &&
                ["kind", "namespace"].every((key) => !Object.hasOwn(entry, key) || item[key] === entry[key]),
            )
          : current.length === desired.length
            ? current[index]
            : undefined;
      return overlayIntent(live, entry, pointer(at, index));
    });
  }
  if (record(desired) && record(current)) {
    return {
      ...current,
      ...Object.fromEntries(
        Object.entries(desired).map(([key, value]) => [
          key,
          overlayIntent(Object.hasOwn(current, key) ? current[key] : undefined, value, pointer(at, key)),
        ]),
      ),
    };
  }
  // The API normalizes e.g. the pinned CPU limit 1000m to 1.
  if (/\/resources\/(?:requests|limits)\/cpu$/u.test(at)) {
    const requested = millicores(desired);
    if (requested !== null && requested === millicores(current)) return current;
  }
  return desired;
}

// Own the explicit manifest fields, not server defaults, status, or unrelated
// map entries. A changed declarative list is replaced as a unit.
export function kedaIntentPatch(current, desired, prefix = "") {
  return Object.entries(desired).flatMap(([key, value]) => {
    const at = pointer(prefix, key);
    const prior = Object.hasOwn(current, key) ? current[key] : undefined;
    if (record(prior) && record(value)) return kedaIntentPatch(prior, value, at);
    const intended = overlayIntent(prior, value, at);
    if (isDeepStrictEqual(prior, intended)) return [];
    return [{ op: "add", path: at, value: intended }];
  });
}

// Reuse the incumbent's values and precedence, but never its repo steps or
// install fallback. Validate the entire plan before returning any commands.
export function planProductionMaintenance(steps = planClusterAddons({ environment: "production" })) {
  const { ingressNginx, certManager, argoRollouts, clusterIssuers } = pinned;
  const pins = [ingressNginx, certManager, argoRollouts, clusterIssuers];
  const unsupported = () => {
    throw new Error("Unsupported production add-on upgrade plan.");
  };
  if (
    steps.length !== pins.length + 2 ||
    !isDeepStrictEqual(steps[0].command, [
      "helm",
      "repo",
      "add",
      certManager.repoName,
      certManager.repoUrl,
      "--force-update",
    ]) ||
    !isDeepStrictEqual(steps[1].command, ["helm", "repo", "update", certManager.repoName]) ||
    certManager.version !== productionCertManager.version
  )
    unsupported();

  for (const [file, digest] of [
    [ingressNginx.chartPath, ingressNginx.sha256],
    [productionCertManager.path, productionCertManager.sha256],
    [argoRollouts.chartPath, argoRollouts.sha256],
  ]) {
    if (sha256(readFileSync(file)) !== digest) throw new Error("Production chart archive digest mismatch.");
  }

  return pins.map((pin, i) => {
    const { command } = steps[i + 2];
    const { release, reference, optionStart } = readDoksHelmUpgrade(command);
    const flags = (name) =>
      command.slice(optionStart).flatMap((arg, index) => (arg === name ? [command[optionStart + index + 1]] : []));
    const [namespace] = flags("--namespace");
    const versions = flags("--version");
    if (
      release !== pin.releaseName ||
      reference !== (pin.chartPath ?? pin.chart) ||
      namespace !== pin.namespace ||
      flags("--namespace").length !== 1 ||
      !isDeepStrictEqual(versions, pin.version ? [pin.version] : []) ||
      !isDeepStrictEqual(flags("--values"), pin.valuesFile ? [pin.valuesFile] : []) ||
      !isDeepStrictEqual(
        flags("--set"),
        pin === ingressNginx
          ? ["defaultBackend.enabled=true"]
          : pin === clusterIssuers
            ? ["clusterIssuers.production.dns01.enabled=true"]
            : [],
      ) ||
      !isDeepStrictEqual(
        flags("--set-string"),
        pin === ingressNginx
          ? [
              "controller.service.annotations.service\\.beta\\.kubernetes\\.io/do-loadbalancer-name=chase-sets-production-doks-ingress",
            ]
          : pin === clusterIssuers
            ? ["clusterIssuers.production.dns01.dnsZones[0]=chasesets.com"]
            : [],
      )
    )
      unsupported();
    const chart = pin === certManager ? productionCertManager.path : reference;
    const nativeWait = nativeWaitSeconds[i];
    const args = command.slice(optionStart).filter((arg) => arg !== "--create-namespace" && arg !== "--atomic");
    args[args.indexOf("--timeout") + 1] = `${nativeWait}s`;
    const upgrade = ["upgrade", release, chart, ...args];
    // Derive the upgrade's input merge before adding fixed write controls; preserve incumbent validation.
    const renderArgs = planDoksValuesRender(["helm", ...upgrade], clusterIssuers.chartPath);
    if (!isDeepStrictEqual(renderArgs, planDoksValuesRender(command, clusterIssuers.chartPath))) unsupported();
    return {
      release,
      namespace,
      version: pin.version ?? readDoksIngressChartVersion(),
      renderArgs,
      nativeWaitSeconds: nativeWait,
      upgradeHookEvents: upgradeHookEvents[i],
      args: [...upgrade, "--rollback-on-failure", "--reset-values"],
    };
  });
}
