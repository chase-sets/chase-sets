import assert from "node:assert/strict";

export const deployments = new Map([
  ["argo-rollouts", ["argo-rollouts", "argo-rollouts", "quay.io/argoproj/argo-rollouts:v1.9.0"]],
  ["keda-admission", ["keda", "keda-admission-webhooks", "ghcr.io/kedacore/keda-admission-webhooks:2.17.2"]],
  ["keda-metrics-apiserver", ["keda", "keda-metrics-apiserver", "ghcr.io/kedacore/keda-metrics-apiserver:2.17.2"]],
  ["keda-operator", ["keda", "keda-operator", "ghcr.io/kedacore/keda:2.17.2"]],
]);
const certManagerDeployments = new Map([
  ["cert-manager", ["cert-manager", "cert-manager-controller", "quay.io/jetstack/cert-manager-controller:v1.16.2"]],
  [
    "cert-manager-cainjector",
    ["cert-manager", "cert-manager-cainjector", "quay.io/jetstack/cert-manager-cainjector:v1.16.2"],
  ],
  ["cert-manager-webhook", ["cert-manager", "cert-manager-webhook", "quay.io/jetstack/cert-manager-webhook:v1.16.2"]],
]);
export const certManagerDeploymentNames = [...certManagerDeployments.keys()];
const stagingArgoDefinitions = {
  "analysisruns.argoproj.io": ["AnalysisRun", "Namespaced"],
  "analysistemplates.argoproj.io": ["AnalysisTemplate", "Namespaced"],
  "clusteranalysistemplates.argoproj.io": ["ClusterAnalysisTemplate", "Cluster"],
  "experiments.argoproj.io": ["Experiment", "Namespaced"],
  "rollouts.argoproj.io": ["Rollout", "Namespaced"],
};
const kedaDefinitions = {
  "cloudeventsources.eventing.keda.sh": ["CloudEventSource", "Namespaced"],
  "clustercloudeventsources.eventing.keda.sh": ["ClusterCloudEventSource", "Cluster"],
  "clustertriggerauthentications.keda.sh": ["ClusterTriggerAuthentication", "Cluster"],
  "scaledjobs.keda.sh": ["ScaledJob", "Namespaced"],
  "scaledobjects.keda.sh": ["ScaledObject", "Namespaced"],
  "triggerauthentications.keda.sh": ["TriggerAuthentication", "Namespaced"],
};
export const stagingArgoCrds = Object.keys(stagingArgoDefinitions);
export const kedaCrds = Object.keys(kedaDefinitions);
export const kedaMetricsApi = "v1beta1.external.metrics.k8s.io";
export const apiServiceKind = "apiservice.apiregistration.k8s.io";

export function syntheticObject(kind, name) {
  const metadata = { name, uid: `fixture-${name}` };
  if (kind === apiServiceKind) {
    assert.equal(name, kedaMetricsApi);
    return {
      apiVersion: "apiregistration.k8s.io/v1",
      kind: "APIService",
      metadata,
      spec: {
        group: "external.metrics.k8s.io",
        version: "v1beta1",
        groupPriorityMinimum: 100,
        versionPriority: 100,
        service: { name: "keda-metrics-apiserver", namespace: "keda", port: 443 },
      },
      status: { conditions: [{ type: "Available", status: "True" }] },
    };
  }
  if (kind === "deployment.apps") {
    const [namespace, container, image] = deployments.get(name) ?? certManagerDeployments.get(name);
    return {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        ...metadata,
        namespace,
        generation: 5,
        ...(certManagerDeployments.has(name) && {
          labels: { "app.kubernetes.io/managed-by": "Helm" },
          annotations: {
            "meta.helm.sh/release-name": "cert-manager",
            "meta.helm.sh/release-namespace": "cert-manager",
          },
        }),
      },
      spec: { replicas: 1, template: { spec: { containers: [{ name: container, image }] } } },
      status: {
        observedGeneration: 5,
        replicas: 1,
        updatedReplicas: 1,
        readyReplicas: 1,
        availableReplicas: 1,
        conditions: [{ type: "Available", status: "True" }],
      },
    };
  }
  assert.equal(kind, "customresourcedefinition.apiextensions.k8s.io");
  const [plural, ...group] = name.split(".");
  const [customKind, scope] = stagingArgoDefinitions[name] ?? kedaDefinitions[name];
  return {
    apiVersion: "apiextensions.k8s.io/v1",
    kind: "CustomResourceDefinition",
    metadata,
    spec: {
      group: group.join("."),
      names: { plural, kind: customKind },
      scope,
      versions: [{ name: "v1alpha1", served: true, storage: true }],
    },
    status: {
      conditions: [
        { type: "Established", status: "True" },
        { type: "NamesAccepted", status: "True" },
      ],
      storedVersions: ["v1alpha1"],
    },
  };
}

export function syntheticProductionArgoDeployment() {
  const deployment = syntheticObject("deployment.apps", "argo-rollouts");
  deployment.metadata.labels = { "app.kubernetes.io/managed-by": "Helm" };
  deployment.metadata.annotations = {
    "meta.helm.sh/release-name": "argo-rollouts",
    "meta.helm.sh/release-namespace": "argo-rollouts",
  };
  deployment.spec.replicas = 2;
  for (const field of ["replicas", "updatedReplicas", "readyReplicas", "availableReplicas"]) {
    deployment.status[field] = 2;
  }
  return deployment;
}
