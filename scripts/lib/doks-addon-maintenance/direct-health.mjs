import { isDeepStrictEqual } from "node:util";

const doksKedaMetricsApi = Object.freeze({
  kind: "apiservice.apiregistration.k8s.io",
  name: "v1beta1.external.metrics.k8s.io",
});

const argo = {
  manifestSha256: "6d23b368a668065958124c5670d7c94d8656034fe1b48f6af73b7aecaceea674",
  deployments: [["argo-rollouts", "argo-rollouts", "argo-rollouts", "quay.io/argoproj/argo-rollouts:v1.9.0"]],
  crds: [
    ["analysisruns.argoproj.io", "AnalysisRun", "Namespaced"],
    ["analysistemplates.argoproj.io", "AnalysisTemplate", "Namespaced"],
    ["clusteranalysistemplates.argoproj.io", "ClusterAnalysisTemplate", "Cluster"],
    ["experiments.argoproj.io", "Experiment", "Namespaced"],
    ["rollouts.argoproj.io", "Rollout", "Namespaced"],
  ],
};

const keda = {
  manifestSha256: "1912c29059e41e80b6abe8b29a566e07337f85fc4bf4fd5698c637fe63ecbf35",
  apiService: doksKedaMetricsApi,
  deployments: [
    ["keda", "keda-admission", "keda-admission-webhooks", "ghcr.io/kedacore/keda-admission-webhooks:2.17.2"],
    ["keda", "keda-metrics-apiserver", "keda-metrics-apiserver", "ghcr.io/kedacore/keda-metrics-apiserver:2.17.2"],
    ["keda", "keda-operator", "keda-operator", "ghcr.io/kedacore/keda:2.17.2"],
  ],
  crds: [
    ["cloudeventsources.eventing.keda.sh", "CloudEventSource", "Namespaced"],
    ["clustercloudeventsources.eventing.keda.sh", "ClusterCloudEventSource", "Cluster"],
    ["clustertriggerauthentications.keda.sh", "ClusterTriggerAuthentication", "Cluster"],
    ["scaledjobs.keda.sh", "ScaledJob", "Namespaced"],
    ["scaledobjects.keda.sh", "ScaledObject", "Namespaced"],
    ["triggerauthentications.keda.sh", "TriggerAuthentication", "Namespaced"],
  ],
};

function readyCondition(conditions, type) {
  if (
    !Array.isArray(conditions) ||
    !conditions.every(
      (condition) =>
        typeof condition?.type === "string" &&
        condition.type.length > 0 &&
        ["True", "False", "Unknown"].includes(condition.status),
    )
  )
    return false;
  const matches = conditions.filter((condition) => condition.type === type);
  return matches.length === 1 && matches[0].status === "True";
}

function hasIdentity(metadata, name, namespace) {
  return (
    metadata?.name === name &&
    (metadata.namespace ?? undefined) === namespace &&
    typeof metadata.uid === "string" &&
    metadata.uid.length > 0
  );
}

export function deploymentReadback(resource, { namespace, name, container, image, replicas = 1 }) {
  if (resource.apiVersion !== "apps/v1" || resource.kind !== "Deployment") return "resource-type-mismatch";
  if (!hasIdentity(resource.metadata, name, namespace)) return "resource-identity-mismatch";

  const { spec, status, metadata } = resource;
  const pod = spec?.template?.spec;
  if (
    spec?.replicas !== replicas ||
    (spec.paused != null && spec.paused !== false) ||
    !Array.isArray(pod?.containers) ||
    pod.containers.length !== 1 ||
    pod.containers[0]?.name !== container ||
    pod.containers[0]?.image !== image ||
    (pod.initContainers !== undefined && (!Array.isArray(pod.initContainers) || pod.initContainers.length > 0))
  ) {
    return "deployment-spec-mismatch";
  }
  if (
    metadata.deletionTimestamp != null ||
    !Number.isSafeInteger(metadata.generation) ||
    metadata.generation < 1 ||
    status?.observedGeneration !== metadata.generation ||
    status.replicas !== replicas ||
    status.updatedReplicas !== replicas ||
    status.readyReplicas !== replicas ||
    status.availableReplicas !== replicas ||
    (status.unavailableReplicas != null && status.unavailableReplicas !== 0) ||
    !readyCondition(status.conditions, "Available") ||
    status.conditions.some(({ type, status: value }) => type === "ReplicaFailure" && value === "True")
  ) {
    return "deployment-not-ready";
  }
  return null;
}

export function helmOwns(resource, release, namespace) {
  return (
    resource.metadata?.labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
    resource.metadata?.annotations?.["meta.helm.sh/release-name"] === release &&
    resource.metadata?.annotations?.["meta.helm.sh/release-namespace"] === namespace
  );
}

function hasUnexpectedDirectOwner(resource) {
  // A directly applied, Helm-rendered manifest may retain the managed-by label.
  const annotations = resource.metadata?.annotations ?? {};
  const owners = resource.metadata?.ownerReferences;
  return (
    Object.hasOwn(annotations, "meta.helm.sh/release-name") ||
    Object.hasOwn(annotations, "meta.helm.sh/release-namespace") ||
    (owners !== undefined &&
      (!Array.isArray(owners) ||
        owners.some((owner) => !owner || typeof owner !== "object" || ![undefined, false].includes(owner.controller))))
  );
}

function crdReadback(resource, { name, customKind, scope }) {
  if (resource.apiVersion !== "apiextensions.k8s.io/v1" || resource.kind !== "CustomResourceDefinition") {
    return "resource-type-mismatch";
  }
  if (!hasIdentity(resource.metadata, name)) return "resource-identity-mismatch";
  const [plural, ...group] = name.split(".");
  // The pinned manifests omit conversion; the API server defaults it to None.
  const conversion = resource.spec?.conversion;
  const versions = Array.isArray(resource.spec?.versions)
    ? resource.spec.versions.map((version) => ({
        name: version?.name,
        served: version?.served,
        storage: version?.storage,
      }))
    : null;
  if (
    resource.spec?.group !== group.join(".") ||
    resource.spec?.names?.plural !== plural ||
    resource.spec?.names?.kind !== customKind ||
    resource.spec?.scope !== scope ||
    (conversion !== undefined && !isDeepStrictEqual(conversion, { strategy: "None" })) ||
    !isDeepStrictEqual(versions, [{ name: "v1alpha1", served: true, storage: true }])
  ) {
    return "crd-spec-mismatch";
  }
  if (
    resource.metadata.deletionTimestamp != null ||
    !readyCondition(resource.status?.conditions, "Established") ||
    !readyCondition(resource.status.conditions, "NamesAccepted") ||
    !isDeepStrictEqual(resource.status.storedVersions, ["v1alpha1"])
  ) {
    return "crd-not-ready";
  }
  return null;
}

function metricsApiReadback(resource, { name }) {
  if (resource.apiVersion !== "apiregistration.k8s.io/v1" || resource.kind !== "APIService") {
    return "resource-type-mismatch";
  }
  if (!hasIdentity(resource.metadata, name)) return "resource-identity-mismatch";
  const { spec, status, metadata } = resource;
  if (
    spec?.group !== "external.metrics.k8s.io" ||
    spec.version !== "v1beta1" ||
    spec.groupPriorityMinimum !== 100 ||
    spec.versionPriority !== 100 ||
    spec.service?.name !== "keda-metrics-apiserver" ||
    spec.service.namespace !== "keda" ||
    (spec.service.port !== undefined && spec.service.port !== 443) ||
    (spec.insecureSkipTLSVerify !== undefined && spec.insecureSkipTLSVerify !== false)
  ) {
    return "api-service-spec-mismatch";
  }
  return metadata.deletionTimestamp != null || !readyCondition(status?.conditions, "Available")
    ? "api-service-not-ready"
    : null;
}

function readPlan(environment, argoRolloutsEnabled) {
  // The current production release manages Argo through Helm, not its direct manifest.
  // Staging's worker ScaledObject is independent of its Argo rollout strategy.
  const manifests =
    environment === "staging" ? (argoRolloutsEnabled ? [argo, keda] : [keda]) : argoRolloutsEnabled ? [keda] : [];
  return manifests.flatMap(({ deployments, crds, apiService, manifestSha256 }) => [
    ...deployments.map(([namespace, name, container, image]) => ({
      kind: "deployment.apps",
      namespace,
      name,
      container,
      image,
      manifestSha256,
    })),
    ...crds.map(([name, customKind, scope]) => ({
      kind: "customresourcedefinition.apiextensions.k8s.io",
      name,
      customKind,
      scope,
      manifestSha256,
    })),
    ...(apiService ? [{ ...apiService, manifestSha256 }] : []),
  ]);
}

// This is a steady-state snapshot, not an upgrade, rollback, or runtime image-ID receipt.
export async function verifyDoksDirectAddons({ environment, argoRolloutsEnabled, kubeContext, readKubectl }) {
  if (!["staging", "production"].includes(environment) || typeof argoRolloutsEnabled !== "boolean") {
    return { status: "unknown", reason: "invalid-direct-add-on-target" };
  }
  const plan = readPlan(environment, argoRolloutsEnabled);
  if (plan.length === 0) return { status: "not-required", resources: [] };
  if (
    typeof kubeContext !== "string" ||
    !kubeContext.trim() ||
    /[\u0000-\u001f\u007f]/u.test(kubeContext) ||
    typeof readKubectl !== "function"
  ) {
    return { status: "unknown", reason: "missing-direct-add-on-reader" };
  }

  const resources = [];
  for (const expected of plan) {
    const { kind, name, namespace, manifestSha256 } = expected;
    const scope = [`--context=${kubeContext}`, "--request-timeout=15s", "--output=json"];
    if (namespace) scope.push("--namespace", namespace);
    const identity = { kind, name, ...(namespace ? { namespace } : {}), manifestSha256 };
    try {
      const output = await readKubectl(["get", kind, name, ...scope]);
      const resource = typeof output === "string" ? JSON.parse(output) : null;
      if (resource === null || typeof resource !== "object" || Array.isArray(resource)) {
        return { status: "unknown", reason: "resource-unavailable", resource: identity };
      }
      const mismatch =
        kind === doksKedaMetricsApi.kind
          ? metricsApiReadback(resource, expected)
          : namespace
            ? deploymentReadback(resource, expected)
            : crdReadback(resource, expected);
      if (mismatch) return { status: "drift", reason: mismatch, resource: identity };
      if (hasUnexpectedDirectOwner(resource))
        return { status: "drift", reason: "direct-ownership-mismatch", resource: identity };
    } catch {
      return { status: "unknown", reason: "resource-unavailable", resource: identity };
    }
    resources.push(identity);
  }
  return { status: "verified", resources };
}
