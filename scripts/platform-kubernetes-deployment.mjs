#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";
import { changeSeedOwnership } from "../infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs";
import { parse as parseYaml } from "yaml";
import { assertFloorAdmitsImage, floorArgs } from "./agent-grant-revocation-release.mjs";
import {
  buildDoksIngressValues,
  buildPlatformHelmValues,
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPreviewDoksIngressValues,
  chartPreviewValuesRelativePath,
  isDatabaseSecretKey,
  managedPostgresCaDigestAnnotation,
  managedPostgresCaItemPath,
  managedPostgresCaMountPath,
  managedPostgresCaSecretKey,
  managedPostgresCaVolumeName,
  nativeApiPreviewContexts,
  platformHelmPreviewPostgresName,
  previewWildcardTlsSecretName,
  previewWildcardTlsSecretNamespace,
} from "./render-platform-helm-values.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";
import { VERIFICATION_NAMESPACE_PATTERN } from "./ephemeral-verification-namespace.mjs";
import {
  ADMISSION_WEBHOOK_TRANSIENT_CODE,
  classifyAdmissionWebhookTransient,
  hasAdmissionWebhookTransientPair,
} from "./platform-deploy-incident.mjs";

export const PLATFORM_KUBERNETES_DEPLOYMENT_VERSION = "platform-kubernetes-deployment/v1";
export const PLATFORM_KUBERNETES_ROLLBACK_TARGET_VERSION = "platform-kubernetes-rollback-target/v2";
export const PLATFORM_KUBERNETES_DEPLOYMENT_TRANSITION_VERSION = "platform-kubernetes-deployment-transition/v1";
export const PLATFORM_KUBERNETES_STALE_PENDING_RECOVERY_VERSION = "platform-kubernetes-stale-pending-recovery/v1";
export const PLATFORM_KUBERNETES_STALE_PENDING_ADMISSION_VERSION =
  "platform-kubernetes-stale-pending-recovery-admission/v1";
export const PLATFORM_KUBERNETES_SCENARIO_SEED_VERSION = "platform-kubernetes-scenario-seed/v1";
export const PLATFORM_KUBERNETES_DEPLOY_ATTEMPTS_VERSION = "platform-kubernetes-deploy-attempts/v1";
export const managedRegistryPullSecretName = "chase-sets";
export const SCENARIO_SEED_BOOTSTRAP_ERROR_PREFIX = "Platform API bootstrap failed";
const SCENARIO_SEED_BOOTSTRAP_LOG_TAIL_LINES = 50;
// The bootstrap line reaches an incident comment, so keep it to one bounded sentence.
const SCENARIO_SEED_BOOTSTRAP_ERROR_MAX_LENGTH = 500;
const scenarioSeedReplicaObservation =
  /^ Last Deployment observation: desired=(?:[0-9]{1,16}|unknown), reported=(?:[0-9]{1,16}|unknown), available=(?:[0-9]{1,16}|unknown), generation=(?:[0-9]{1,16}|unknown), observedGeneration=(?:[0-9]{1,16}|unknown)\.$/;
export const scenarioSeedMaxActiveDeadlineSeconds = 3_300;
const scenarioSeedQuiesceTimeoutSeconds = 45;
// Leave more than four minutes inside the 55-minute Job deadline for worker
// drain, command termination, and KEDA resume if the seed reaches this bound.
const scenarioSeedCommandTimeoutSeconds = 3_000;
// Metadata fields cert-manager/the API server stamp onto the source Secret
// that must never travel to the copy: a namespace mismatch makes `kubectl
// apply -n <target>` refuse the object outright, and the rest are
// cluster/revision identity that must be assigned fresh in the destination
// namespace, not inherited from the cert-manager-owned original.
const copiedSecretMetadataFieldsToStrip = [
  "namespace",
  "resourceVersion",
  "uid",
  "creationTimestamp",
  "generation",
  "ownerReferences",
  "managedFields",
  "selfLink",
];

const chartName = "chase-sets-platform";
const chartPath = "infrastructure/helm/platform";
const stagingValuesPath = `${chartPath}/values.staging.yaml`;
const productionValuesPath = `${chartPath}/values.production.yaml`;
const previewValuesPath = chartPreviewValuesRelativePath;
const defaultRelease = "chase-sets-platform";
const defaultNamespace = "chase-sets-platform";
const defaultTimeout = "10m";
const productionImagePlatform = "linux/amd64";
// teardown only ever deletes disposable namespaces created outside Terraform
// by a Helm deploy (`--create-namespace`), so nothing else destroys them when
// their owning workflow ends. Two kinds exist, each with its own strict
// parser owned by the workflow that creates it:
//   - PR preview:            chase-sets-pr-<number>          (platform-pr.yml)
//   - ephemeral verification: anything under chase-sets-verify-
//                             (platform-ephemeral-verification.yml; the
//                              canonical parser lives in
//                              ephemeral-verification-namespace.mjs)
// The bare "chase-sets-platform" default above is the staging/production
// namespace, so teardown must never fall through to it: require an explicit
// disposable namespace matching exactly one of these prefixes and reject
// everything else (production, staging, system, empty, malformed).
const previewNamespacePattern = /^chase-sets-pr-\d+$/;

function isDisposableNamespace(namespace) {
  return previewNamespacePattern.test(namespace) || VERIFICATION_NAMESPACE_PATTERN.test(namespace);
}

// The Corten pilot apps: each is built as its own image and pinned by digest in the environments listed.
const cortenPilotImages = [
  {
    option: "cortenAdminImage",
    flag: "corten-admin-image",
    component: "admin-corten",
    repository: "chase-sets-corten-admin",
    environments: ["staging", "production"],
  },
  {
    option: "cortenMarketplaceImage",
    flag: "corten-marketplace-image",
    component: "marketplace-corten",
    repository: "chase-sets-corten-marketplace",
    environments: ["staging", "production"],
  },
  {
    option: "cortenPublicImage",
    flag: "corten-public-image",
    component: "public-corten",
    repository: "chase-sets-corten-public",
    environments: ["staging", "production"],
  },
];

// Corten pilots still served beside their React app. Staging deploys one of these disabled when its image
// is missing. A pilot leaves this list when it becomes the app that serves its host; from then on a missing
// image fails the deploy instead of removing what serves the host. admin-corten left it when it began
// serving admin.staging, marketplace-corten when it began serving marketplace.staging, and public-corten
// when it began serving www.staging, so none is advisory now.
export const ADVISORY_CORTEN_PILOT_COMPONENTS = Object.freeze([]);

// The advisory pilots a staging deploy drops because no image was given for them.
export function droppedAdvisoryCortenPilots(options = {}) {
  if (options.envOverrides?.DEPLOYMENT_ENVIRONMENT !== "staging") return [];
  const advisory = options.advisoryCortenPilotComponents ?? ADVISORY_CORTEN_PILOT_COMPONENTS;
  return cortenPilotImages
    .filter(({ option, component }) => !options[option] && advisory.includes(component))
    .map(({ component }) => component);
}

// A production deploy that refuses here changes nothing in production, but it holds every later production
// release until someone acts, so each refusal says how to recover.
const productionAdminImageRequired = [
  "corten-admin-image is required on production: admin-corten serves admin.chasesets.com, and Deploy Staging",
  "deployed no Corten admin image for this release (the image was not built). No production change was made,",
  "and production keeps serving the last release. To recover, fix the Corten admin image build and deploy again",
  "(docs/runbooks/production-admin-app.md).",
].join(" ");
const productionAdminProxiesRequired = [
  "PROXIES is required on production: the ingress pod CIDRs could not be read, and the Corten admin, which serves",
  "admin.chasesets.com, would take every request as coming from the ingress. No production change was made, and",
  "production keeps serving the last release. To recover, fix the ingress pod CIDR discovery and deploy again",
  "(docs/runbooks/production-admin-app.md).",
].join(" ");
const productionMarketplaceImageRequired = [
  "corten-marketplace-image is required on production: marketplace-corten serves marketplace.chasesets.com, and",
  "Deploy Staging deployed no Corten marketplace image for this release (the image was not built). No production",
  "change was made, and production keeps serving the last release. To recover, fix the Corten marketplace image",
  "build and deploy again (docs/runbooks/production-marketplace-app.md).",
].join(" ");
const productionMarketplaceProxiesRequired = [
  "PROXIES is required on production: the ingress pod CIDRs could not be read, and the Corten marketplace, which",
  "serves marketplace.chasesets.com, would take every request as coming from the ingress. No production change was",
  "made, and production keeps serving the last release. To recover, fix the ingress pod CIDR discovery and deploy",
  "again (docs/runbooks/production-marketplace-app.md).",
].join(" ");
const productionPublicImageRequired = [
  "corten-public-image is required on production: public-corten serves chasesets.com and www.chasesets.com, and",
  "Deploy Staging deployed no Corten public image for this release (the image was not built). No production change",
  "was made, and production keeps serving the last release. To recover, fix the Corten public image build and",
  "deploy again (docs/runbooks/production-public-app.md).",
].join(" ");
const productionPublicProxiesRequired = [
  "PROXIES is required on production: the ingress pod CIDRs could not be read, and the Corten public app, which",
  "serves chasesets.com and www.chasesets.com, would take every request as coming from the ingress. No production",
  "change was made, and production keeps serving the last release. To recover, fix the ingress pod CIDR discovery",
  "and deploy again (docs/runbooks/production-public-app.md).",
].join(" ");
const productionPilotRefusals = {
  "admin-corten": { image: productionAdminImageRequired, proxies: productionAdminProxiesRequired },
  "marketplace-corten": { image: productionMarketplaceImageRequired, proxies: productionMarketplaceProxiesRequired },
  "public-corten": { image: productionPublicImageRequired, proxies: productionPublicProxiesRequired },
};

export function platformKubernetesWorkloads(options = {}) {
  const values = options.values ?? buildPlatformHelmValues({ repoRoot: options.repoRoot });
  const environment = options.envOverrides?.DEPLOYMENT_ENVIRONMENT;
  const environmentComponents = options.values
    ? undefined
    : environment === "staging"
      ? buildPlatformHelmStagingValues({ repoRoot: options.repoRoot }).components
      : environment === "production"
        ? buildPlatformHelmProductionValues({ repoRoot: options.repoRoot }).components
        : undefined;
  const pilotComponents = environmentComponents
    ? Object.fromEntries(
        cortenPilotImages
          .filter(({ component }) => environmentComponents[component])
          .map(({ component }) => [component, environmentComponents[component]]),
      )
    : {};
  // A base component the environment's values disable is not deployed there, so the deploy must not wait
  // for it.
  const environmentDisabled = new Set(
    Object.entries(environmentComponents ?? {})
      .filter(([, component]) => component?.enabled === false)
      .map(([name]) => name),
  );
  const release = options.release ?? defaultRelease;
  const deployments = [];
  const rollouts = [];
  const jobs = [];

  for (const [name, component] of Object.entries({ ...values.components, ...pilotComponents })) {
    if (!component.enabled || environmentDisabled.has(name)) {
      continue;
    }

    const workloadName = kubernetesComponentName(release, name);
    if (component.kind === "service" || component.kind === "worker") {
      const rolloutEnabled =
        component.kind === "service" && component.rollout
          ? (options.rolloutsEnabled ??
            (options.envOverrides?.DEPLOYMENT_ENVIRONMENT === "staging" ? true : component.rollout.enabled))
          : false;
      if (rolloutEnabled) {
        rollouts.push(workloadName);
      } else {
        deployments.push(workloadName);
      }
    } else if (component.kind === "job") {
      jobs.push(workloadName);
    }
  }

  return { deployments, rollouts, jobs };
}

export function buildHelmUpgradeArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const timeout = requiredOption(options.timeout ?? defaultTimeout, "timeout");
  const image = parsePlatformImageRef(requiredOption(options.image, "image"));
  const imagePullSecret = managedRegistryPullSecret(options.imagePullSecret);
  const requestedEnvOverrides = normalizeEnvOverrides(options.envOverrides ?? {});
  const deploymentEnvironment = requestedEnvOverrides.DEPLOYMENT_ENVIRONMENT;
  const nativeApiAloneSetArgs = options.nativeApiAlone ? buildNativeApiAloneHelmSetArgs(deploymentEnvironment) : [];
  const cortenPilotSetArgs = [];
  const droppedPilots = droppedAdvisoryCortenPilots({ ...options, envOverrides: requestedEnvOverrides });
  for (const { option, flag, component, repository, environments } of cortenPilotImages) {
    const reference = options[option];
    if (!reference) {
      if (deploymentEnvironment === "production" && environments.includes("production")) {
        throw new Error(productionPilotRefusals[component].image);
      }
      if (deploymentEnvironment !== "staging") continue;
      if (!droppedPilots.includes(component)) {
        throw new Error(`${flag} is required on staging: ${component} is not an advisory pilot.`);
      }
      cortenPilotSetArgs.push("--set", `components.${component}.enabled=false`);
      continue;
    }
    if (!environments.includes(deploymentEnvironment)) {
      throw new Error(
        environments.length === 1 ? `${flag} is staging-only.` : `${flag} is staging and production only.`,
      );
    }
    if (deploymentEnvironment === "production" && !String(requestedEnvOverrides.PROXIES ?? "").trim()) {
      throw new Error(productionPilotRefusals[component].proxies);
    }
    const cortenImage = parsePlatformImageRef(reference);
    requiredSha256Digest(cortenImage.digest, `${flag} digest`);
    if (cortenImage.registryName !== image.registryName || cortenImage.repository !== repository) {
      throw new Error(`${flag} must use the platform registry and ${repository} repository.`);
    }
    cortenPilotSetArgs.push("--set-string", `components.${component}.image=${reference}`);
  }
  const stagingRuntimeRevisionArgs =
    deploymentEnvironment === "staging"
      ? [
          "--set-string",
          `components.platform-api.podAnnotations.chase-sets\\.com/staging-runtime-revision=${stagingRuntimeRevision(options.env ?? process.env)}`,
        ]
      : [];
  // Secret-backed environment variables are read at pod startup, including on a same-image redeploy.
  const productionRuntimeSecretRevision = (options.env ?? process.env).PRODUCTION_RUNTIME_SECRET_REVISION;
  const productionRuntimeRevisionArgs = [];
  if (deploymentEnvironment === "production" && productionRuntimeSecretRevision !== undefined) {
    if (!/^[1-9][0-9]*-[1-9][0-9]*$/.test(productionRuntimeSecretRevision)) {
      throw new Error("Production runtime Secret revision must be a GitHub run ID and attempt.");
    }
    productionRuntimeRevisionArgs.push(
      "--set-string",
      `components.platform-api.podAnnotations.chase-sets\\.com/production-runtime-secret-revision=${productionRuntimeSecretRevision}`,
    );
  }
  const managedPostgresCaSha256 =
    deploymentEnvironment === "staging" || deploymentEnvironment === "production"
      ? requiredLowercaseSha256(options.managedPostgresCaSha256, "managed-postgres-ca-sha256")
      : null;
  const observabilityEnabled =
    (deploymentEnvironment === "staging" || deploymentEnvironment === "production") &&
    requestedEnvOverrides.OBSERVABILITY_ENABLED !== "false";
  const observabilityServiceName = `${release}-${chartName}-observability-collector`.slice(0, 63).replace(/-$/, "");
  const observabilityExporterEndpoint = observabilityEnabled
    ? requiredOption(
        options.observabilityExporterEndpoint ??
          `https://otel.${deploymentEnvironment === "production" ? "chasesets.com" : "staging.chasesets.com"}`,
        "observability-exporter-endpoint",
      )
    : null;
  const envOverrides = observabilityEnabled
    ? {
        ...requestedEnvOverrides,
        OBSERVABILITY_ENABLED: "true",
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://${observabilityServiceName}:4318`,
        OTEL_RESOURCE_ATTRIBUTES: `cloud.provider=digitalocean,cloud.platform=kubernetes,chase_sets.environment_slug=${deploymentEnvironment}`,
      }
    : requestedEnvOverrides;
  const environmentValuesPath = platformValuesPathForEnvironment(envOverrides.DEPLOYMENT_ENVIRONMENT);
  const doksIngressSetArgs =
    envOverrides.DEPLOYMENT_ENVIRONMENT === "staging" || envOverrides.DEPLOYMENT_ENVIRONMENT === "production"
      ? buildDoksIngressHelmSetArgs(
          buildDoksIngressValues({
            env: options.env ?? {},
            environment: envOverrides.DEPLOYMENT_ENVIRONMENT,
          }),
        )
      : envOverrides.DEPLOYMENT_ENVIRONMENT === "preview"
        ? buildDoksIngressHelmSetArgs(
            buildPreviewDoksIngressValues({
              env: options.env ?? {},
              previewIdentifier: envOverrides.PREVIEW_IDENTIFIER ?? options.env?.PREVIEW_IDENTIFIER,
            }),
          )
        : [];
  const previewPostgresSetArgs =
    envOverrides.DEPLOYMENT_ENVIRONMENT === "preview" ? ["--set", "previewPostgres.enabled=true"] : [];
  // Preview workloads (including the in-cluster preview Postgres) schedule
  // exclusively onto the dedicated staging preview node pool: the
  // nodeSelector targets the pool label and the toleration matches its
  // preview-only NoSchedule taint. Staging and production releases never set
  // these, so their pods cannot land on preview nodes and previews cannot
  // land on the staging runtime node.
  const previewSchedulingSetArgs =
    envOverrides.DEPLOYMENT_ENVIRONMENT === "preview"
      ? [
          "--set-string",
          "global.nodeSelector.chase-sets\\.com/pool=preview",
          "--set-string",
          "global.tolerations[0].key=chase-sets.com/preview-only",
          "--set-string",
          "global.tolerations[0].operator=Equal",
          "--set-string",
          "global.tolerations[0].value=true",
          "--set-string",
          "global.tolerations[0].effect=NoSchedule",
        ]
      : [];
  const observabilitySetArgs = observabilityEnabled
    ? [
        "--set",
        "observability.enabled=true",
        "--set-string",
        `observability.environment=${deploymentEnvironment}`,
        "--set-string",
        `observability.clusterName=chase-sets-${deploymentEnvironment}-doks`,
        "--set-string",
        `observability.exporter.endpoint=${observabilityExporterEndpoint}`,
      ]
    : [];
  const rolloutSetArgs =
    typeof options.rolloutsEnabled === "boolean"
      ? Object.entries(buildPlatformHelmValues({ repoRoot: options.repoRoot }).components ?? {}).flatMap(
          ([name, component]) =>
            component.rollout
              ? [
                  "--set",
                  `components.${name}.rollout.enabled=${options.rolloutsEnabled ? "true" : "false"}`,
                  "--set",
                  `components.${name}.rollout.canary.trafficRouting.nginx.enabled=${options.rolloutsEnabled ? "true" : "false"}`,
                ]
              : [],
        )
      : [];
  const waveExposureSetArgs = buildWaveExposureHelmSetArgs(options);

  return [
    "upgrade",
    "--install",
    release,
    chartPath,
    "--namespace",
    namespace,
    "--create-namespace",
    "--wait",
    "--timeout",
    timeout,
    "--atomic",
    ...(environmentValuesPath ? ["--values", environmentValuesPath] : []),
    ...doksIngressSetArgs,
    ...previewPostgresSetArgs,
    ...nativeApiAloneSetArgs,
    ...observabilitySetArgs,
    ...rolloutSetArgs,
    ...waveExposureSetArgs,
    ...previewSchedulingSetArgs,
    ...stagingRuntimeRevisionArgs,
    ...productionRuntimeRevisionArgs,
    ...cortenPilotSetArgs,
    ...(managedPostgresCaSha256 ? ["--set-string", `global.managedPostgresCaSha256=${managedPostgresCaSha256}`] : []),
    "--set-string",
    `global.image.registry=${image.registry}`,
    "--set-string",
    `global.image.registryName=${image.registryName}`,
    "--set-string",
    `global.image.repository=${image.repository}`,
    "--set-string",
    `global.image.tag=${image.tag}`,
    "--set-string",
    `global.image.digest=${image.digest}`,
    "--set-string",
    `global.imagePullSecrets[0].name=${imagePullSecret}`,
    ...Object.entries(envOverrides).flatMap(([name, value]) => [
      "--set-string",
      `global.envOverrides.${name}=${escapeHelmSetStringValue(value)}`,
    ]),
  ];
}

export function stagingRuntimeRevision(env) {
  if (!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT ?? ""))
    throw new Error("Staging runtime replacement requires GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT.");
  return `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
}

export function buildManagedPostgresCaReconcileArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const timeout = requiredOption(options.timeout ?? defaultTimeout, "timeout");
  const digest = requiredLowercaseSha256(options.managedPostgresCaSha256, "managed-postgres-ca-sha256");
  return [
    "upgrade",
    release,
    chartPath,
    "--namespace",
    namespace,
    "--reuse-values",
    "--wait",
    "--timeout",
    timeout,
    "--atomic",
    "--no-hooks",
    "--set-string",
    `global.managedPostgresCaSha256=${digest}`,
  ];
}

export function buildWaveExposureHelmSetArgs(options = {}) {
  const inviteCount = options.betaWaveSize;
  const exposurePercent = options.betaWaveRolloutExposure;
  if (inviteCount == null && exposurePercent == null) return [];
  if (inviteCount == null || exposurePercent == null) {
    throw new Error("--beta-wave-size and --beta-wave-rollout-exposure must be supplied together.");
  }
  const parsedCount = Number(inviteCount);
  const parsedExposure = Number(exposurePercent);
  if (!Number.isInteger(parsedCount) || parsedCount < 1) {
    throw new Error("--beta-wave-size must be a positive whole number.");
  }
  if (![10, 25, 50].includes(parsedExposure)) {
    throw new Error("--beta-wave-rollout-exposure must be an analyzed Argo weight: 10, 25, or 50.");
  }
  const componentArgs = Object.entries(
    buildPlatformHelmValues({ repoRoot: options.repoRoot }).components ?? {},
  ).flatMap(([name, component]) =>
    component.rollout ? ["--set", `components.${name}.rollout.canary.pauseAfterWeight=${parsedExposure}`] : [],
  );
  return [
    "--set",
    `global.betaWave.inviteCount=${parsedCount}`,
    "--set",
    `global.betaWave.rolloutExposurePercent=${parsedExposure}`,
    ...componentArgs,
  ];
}

export function platformValuesPathForEnvironment(environmentName) {
  if (environmentName === "staging") return stagingValuesPath;
  if (environmentName === "production") return productionValuesPath;
  if (environmentName === "preview") return previewValuesPath;
  return null;
}

/** A preview whose API pod has the native host and nothing behind it. The host then says itself how the API is. */
function buildNativeApiAloneHelmSetArgs(deploymentEnvironment) {
  if (deploymentEnvironment !== "preview") throw new Error("--native-api-alone is for previews only.");
  const contexts = [...Object.keys(nativeApiPreviewContexts), "platform-health"].sort().join(",");
  const host = "components.platform-api.nativeHost";
  return [
    "--set",
    `${host}.alone=true`,
    "--set-string",
    `${host}.env.PLATFORM_API_NATIVE_CONTEXTS=${escapeHelmSetStringValue(contexts)}`,
  ];
}

function escapeHelmSetStringValue(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll(",", "\\,");
}

function buildDoksIngressHelmSetArgs(doksIngress) {
  if (!doksIngress.enabled) {
    return [];
  }

  return [
    ["--set", "doksIngress.enabled=true"],
    ["--set-string", `doksIngress.className=${escapeHelmSetStringValue(doksIngress.className)}`],
    ["--set-string", `doksIngress.clusterIssuer=${escapeHelmSetStringValue(doksIngress.clusterIssuer)}`],
    ["--set", `doksIngress.tls.enabled=${doksIngress.tls.enabled ? "true" : "false"}`],
    ["--set-string", `doksIngress.tls.secretName=${escapeHelmSetStringValue(doksIngress.tls.secretName)}`],
    ["--set", `doksIngress.tls.certificate.enabled=${doksIngress.tls.certificate.enabled ? "true" : "false"}`],
    [
      "--set-string",
      `doksIngress.tls.certificate.clusterIssuer=${escapeHelmSetStringValue(doksIngress.tls.certificate.clusterIssuer)}`,
    ],
    ...doksIngress.tls.certificate.dnsNames.map((dnsName, dnsNameIndex) => [
      "--set-string",
      `doksIngress.tls.certificate.dnsNames[${dnsNameIndex}]=${escapeHelmSetStringValue(dnsName)}`,
    ]),
    ...doksIngress.hosts.flatMap((host, hostIndex) => [
      ["--set-string", `doksIngress.hosts[${hostIndex}].host=${escapeHelmSetStringValue(host.host)}`],
      ...host.paths.flatMap((route, routeIndex) => [
        [
          "--set-string",
          `doksIngress.hosts[${hostIndex}].paths[${routeIndex}].path=${escapeHelmSetStringValue(route.path)}`,
        ],
        [
          "--set-string",
          `doksIngress.hosts[${hostIndex}].paths[${routeIndex}].service=${escapeHelmSetStringValue(route.service)}`,
        ],
      ]),
    ]),
  ].flat();
}

export function buildPreviewWildcardSecretGetArgs(options = {}) {
  const name = options.name ?? previewWildcardTlsSecretName;
  const namespace = options.sourceNamespace ?? previewWildcardTlsSecretNamespace;
  return ["get", "secret", name, "--namespace", namespace, "--output", "json"];
}

export function buildPreviewWildcardSecretApplyArgs(options = {}) {
  const namespace = requiredOption(options.namespace, "namespace");
  return ["apply", "--namespace", namespace, "-f", "-"];
}

// Strips cluster/revision identity so the object round-trips as a brand-new
// Secret in the destination namespace instead of `kubectl apply` rejecting it
// (namespace mismatch) or Kubernetes rejecting a stale resourceVersion.
export function sanitizeCopiedSecretManifest(rawSecret, options = {}) {
  const secret = typeof rawSecret === "string" ? JSON.parse(rawSecret) : rawSecret;
  if (!secret || secret.kind !== "Secret") {
    throw new Error("Expected a Kubernetes Secret manifest to copy.");
  }

  const metadata = { ...secret.metadata };
  for (const field of copiedSecretMetadataFieldsToStrip) {
    delete metadata[field];
  }
  const annotations = { ...(metadata.annotations ?? {}) };
  delete annotations["kubectl.kubernetes.io/last-applied-configuration"];
  metadata.annotations = annotations;
  metadata.name = options.name ?? metadata.name;

  return {
    apiVersion: secret.apiVersion,
    kind: secret.kind,
    metadata,
    type: secret.type,
    data: secret.data,
  };
}

// Copies the shared `*.preview.chasesets.com` wildcard TLS Secret (issued
// once by cert-manager into the stable `cert-manager` namespace; see
// infrastructure/helm/doks-ingress) into this preview's namespace so the
// preview Ingress can reference it without ever asking cert-manager to issue
// its own certificate. Runs before `helm upgrade --install` so the Ingress
// resolves a real secret on its first reconcile. A high-throughput PR day
// issuing one certificate per preview namespace exhausted Let's Encrypt's
// 50-certificates-per-168h quota and blocked every PR behind "PR Required"
// for three hours; this is the fix.
export async function copyPreviewWildcardTlsSecret(options = {}) {
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const namespace = requiredOption(options.namespace, "namespace");
  const name = options.name ?? previewWildcardTlsSecretName;

  let getResult;
  try {
    getResult = await runProcess({
      command: kubectlPath,
      args: buildPreviewWildcardSecretGetArgs({ name, sourceNamespace: options.sourceNamespace }),
      spawn: options.spawn,
      captureOutput: true,
    });
  } catch (error) {
    throw new Error(
      `Preview deploy could not read the shared preview wildcard TLS secret "${name}" from namespace ` +
        `"${options.sourceNamespace ?? previewWildcardTlsSecretNamespace}". Run the one-time bootstrap in ` +
        `docs/runbooks/doks-platform-operations.md (node ./scripts/doks-cluster-addons.mjs --environment staging) ` +
        `before deploying previews. Original error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const manifest = sanitizeCopiedSecretManifest(getResult.stdout, { name });

  await runProcess({
    command: kubectlPath,
    args: buildPreviewWildcardSecretApplyArgs({ namespace }),
    spawn: options.spawn,
    captureOutput: true,
    input: `${JSON.stringify(manifest)}\n`,
  });

  return { name: manifest.metadata.name, namespace };
}

export function buildHelmRollbackArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const timeout = requiredOption(options.timeout ?? defaultTimeout, "timeout");
  const revision = positiveHelmRevision(options.revision, "revision");

  return ["rollback", release, String(revision), "--namespace", namespace, "--wait", "--timeout", timeout];
}

export function buildHelmHistoryArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");

  return ["history", release, "--namespace", namespace, "--output", "json"];
}

export function buildHelmValuesArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const revision = positiveHelmRevision(options.revision, "revision");

  return [
    "get",
    "values",
    release,
    "--namespace",
    namespace,
    "--revision",
    String(revision),
    "--all",
    "--output",
    "json",
  ];
}

export function buildApplicationWorkloadIdentityArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");

  return [
    "get",
    "deployments.apps,jobs.batch,rollouts.argoproj.io",
    "--namespace",
    namespace,
    "--selector",
    `app.kubernetes.io/instance=${release}`,
    "--output",
    "json",
  ];
}

export function buildHelmStatusArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");

  return ["status", release, "--namespace", namespace];
}

export function buildHelmUninstallArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const timeout = requiredOption(options.timeout ?? defaultTimeout, "timeout");

  return ["uninstall", release, "--namespace", namespace, "--wait", "--timeout", timeout];
}

export function buildNamespaceDeleteArgs(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const timeout = requiredOption(options.timeout ?? defaultTimeout, "timeout");

  return ["delete", "namespace", namespace, "--ignore-not-found", "--wait=true", `--timeout=${timeout}`];
}

export function buildNamespaceGetArgs(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");

  return ["get", "namespace", namespace, "--output", "name"];
}

export function buildRolloutStatusArgs(deployment, options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const timeout = requiredOption(options.timeout ?? defaultTimeout, "timeout");
  return ["rollout", "status", `deployment/${deployment}`, "--namespace", namespace, `--timeout=${timeout}`];
}

export function buildArgoRolloutGetArgs(rollout, options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  return ["get", `rollout/${rollout}`, "--namespace", namespace, "--output", "json"];
}

export function buildArgoRolloutPromoteArgs(rollout, options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  return ["argo", "rollouts", "promote", rollout, "--namespace", namespace];
}

export function buildArgoRolloutAbortArgs(rollout, options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  return ["argo", "rollouts", "abort", rollout, "--namespace", namespace];
}

export function buildDiagnosticsCommands(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const workloads = options.workloads ?? platformKubernetesWorkloads(options);
  const tailLines = String(options.tailLines ?? 300);
  const componentSelectors = [...workloads.deployments, ...(workloads.rollouts ?? []), ...workloads.jobs].map(
    (name) => ({
      name,
      selector: `app.kubernetes.io/instance=${options.release ?? defaultRelease},app.kubernetes.io/component=${componentFromWorkloadName(name, options.release ?? defaultRelease)}`,
    }),
  );

  return [
    ["kubectl", ["get", "pods", "--namespace", namespace, "--sort-by=.metadata.creationTimestamp", "--output", "wide"]],
    ["kubectl", ["get", "jobs", "--namespace", namespace, "--sort-by=.metadata.creationTimestamp"]],
    ["kubectl", ["get", "deployments", "--namespace", namespace, "--sort-by=.metadata.creationTimestamp"]],
    ["kubectl", ["get", "rollouts,analysisruns", "--namespace", namespace, "--sort-by=.metadata.creationTimestamp"]],
    ["kubectl", ["get", "events", "--namespace", namespace, "--sort-by=.lastTimestamp"]],
    ...workloads.deployments.map((deployment) => [
      "kubectl",
      ["describe", "deployment", deployment, "--namespace", namespace],
    ]),
    ...(workloads.rollouts ?? []).map((rollout) => [
      "kubectl",
      ["describe", "rollout", rollout, "--namespace", namespace],
    ]),
    ...workloads.jobs.map((job) => ["kubectl", ["describe", "job", job, "--namespace", namespace]]),
    ...componentSelectors.map((component) => [
      "kubectl",
      ["get", "pods", "--namespace", namespace, "--selector", component.selector, "--output", "wide"],
    ]),
    ...componentSelectors.map((component) => [
      "kubectl",
      ["describe", "pods", "--namespace", namespace, "--selector", component.selector],
    ]),
    ...componentSelectors.map((component) => [
      "kubectl",
      ["logs", "--namespace", namespace, "--selector", component.selector, "--all-containers", "--tail", tailLines],
    ]),
    ...componentSelectors.map((component) => [
      "kubectl",
      [
        "logs",
        "--namespace",
        namespace,
        "--selector",
        component.selector,
        "--all-containers",
        "--previous",
        "--tail",
        tailLines,
      ],
    ]),
    ...(options.previewPostgres ? buildPreviewPostgresDiagnosticsCommands(options) : []),
  ];
}

// Structural only: the connection ceiling, its reservations, and held client
// connections grouped by database, role and state. Never query text or client addresses.
export const previewPostgresConnectionSnapshotStatements = [
  "SHOW max_connections",
  "SHOW superuser_reserved_connections",
  "SHOW reserved_connections",
  "SELECT datname, usename, state, count(*) AS connections FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY datname, usename, state ORDER BY datname, usename, state",
  "SELECT count(*) AS held_client_connections FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()",
];

export function buildPreviewPostgresConnectionSnapshotCommands(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const deployment = platformHelmPreviewPostgresName({ releaseName: options.release ?? defaultRelease });
  return [
    [
      "kubectl",
      [
        "exec",
        "--namespace",
        namespace,
        `deployment/${deployment}`,
        "--container",
        "postgres",
        "--",
        "psql",
        "--no-psqlrc",
        "--username",
        "postgres",
        "--dbname",
        "postgres",
        "--set",
        "ON_ERROR_STOP=1",
        "--pset",
        "pager=off",
        ...previewPostgresConnectionSnapshotStatements.flatMap((statement) => ["--command", statement]),
      ],
    ],
  ];
}

function buildPreviewPostgresDiagnosticsCommands(options) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const release = options.release ?? defaultRelease;
  const deployment = platformHelmPreviewPostgresName({ releaseName: release });
  const selector = `app.kubernetes.io/instance=${release},app.kubernetes.io/component=preview-postgres`;
  const tailLines = String(options.tailLines ?? 300);
  const serverLog = { redact: "postgres-server-log" };
  return [
    ["kubectl", ["get", "deployment", deployment, "--namespace", namespace, "--output", "wide"]],
    ["kubectl", ["describe", "deployment", deployment, "--namespace", namespace]],
    ["kubectl", ["get", "pods", "--namespace", namespace, "--selector", selector, "--output", "wide"]],
    ["kubectl", ["describe", "pods", "--namespace", namespace, "--selector", selector]],
    [
      "kubectl",
      ["logs", "--namespace", namespace, "--selector", selector, "--all-containers", "--tail", tailLines],
      serverLog,
    ],
    [
      "kubectl",
      ["logs", "--namespace", namespace, "--selector", selector, "--all-containers", "--previous", "--tail", tailLines],
      serverLog,
    ],
    ...buildPreviewPostgresConnectionSnapshotCommands(options),
  ];
}

// PostgreSQL logs a failed statement's text (log_min_error_statement=error), and preview role
// DDL embeds its password literal, so server-log tails drop every statement before printing.
export function redactPostgresServerLog(output) {
  return redactDiagnosticOutput(output).replace(
    /\b(STATEMENT|QUERY|CONTEXT):[^\n]*(?:\n[ \t]+[^\n]*)*/g,
    "$1:  [REDACTED]",
  );
}

export function buildDeploymentEvidence(options = {}) {
  const release = options.release ?? defaultRelease;
  const namespace = options.namespace ?? defaultNamespace;
  const workloads = options.workloads ?? platformKubernetesWorkloads(options);

  return {
    schemaVersion: PLATFORM_KUBERNETES_DEPLOYMENT_VERSION,
    action: options.action ?? "deploy",
    release,
    namespace,
    image: options.image ?? null,
    startedAt: options.startedAt ?? null,
    completedAt: options.completedAt ?? null,
    result: options.result ?? "unknown",
    ...(options.reason ? { reason: options.reason } : {}),
    workloads,
    ...(options.rollbackIdentity ? { rollbackIdentity: options.rollbackIdentity } : {}),
  };
}

function redactDiagnosticOutput(output) {
  return String(output ?? "")
    .replace(/(authorization\s*:\s*bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/(bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/(postgres(?:ql)?:\/\/)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/\b(?:gho_|ghp_|dop_v1_|sk_(?:live|test)_)[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]")
    .replace(/((?:password|secret|token|api[_-]?key|cookie|database[_-]?url)\s*[=:]\s*)([^\s,;]+)/gi, "$1[REDACTED]");
}

export function buildKubernetesDiagnosticsRecord(options = {}) {
  return {
    schemaVersion: "platform-kubernetes-diagnostics/v1",
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    action: "diagnostics",
    release: options.release ?? defaultRelease,
    namespace: options.namespace ?? defaultNamespace,
    workloads: options.workloads ?? platformKubernetesWorkloads(options),
    commandCount: options.commandCount ?? options.commands?.length ?? 0,
    commands: (options.commands ?? []).map((command) => ({
      command: command.command,
      args: command.args,
      code: command.code ?? null,
      stdout: redactDiagnosticOutput(command.stdout),
      stderr: redactDiagnosticOutput(command.stderr),
    })),
  };
}

export function buildKubernetesRollbackTarget(options = {}) {
  const registryName = requiredOption(options.registryName, "registryName");
  const repository = requiredOption(options.repository, "repository");
  const tag = options.tag ?? "";
  const digest = options.digest ?? "";
  const workloads = options.workloads ?? platformKubernetesWorkloads(options);

  return {
    schemaVersion: PLATFORM_KUBERNETES_ROLLBACK_TARGET_VERSION,
    capturedAt: options.checkedAt ?? new Date().toISOString(),
    release: options.release ?? defaultRelease,
    namespace: options.namespace ?? defaultNamespace,
    registryName,
    repository,
    tag,
    digest,
    imageRef: tag || digest ? platformImageReference({ registryName, repository, tag, digest }) : "",
    componentNames: [...workloads.deployments, ...(workloads.rollouts ?? []), ...workloads.jobs].sort(),
    lastKnownGoodCommit: options.lastKnownGoodCommit ?? "",
    releaseTag: options.releaseTag ?? "",
    sourceRevision: options.sourceRevision ?? null,
    sourceStatus: options.sourceStatus ?? null,
    sourceDescription: options.sourceDescription ?? null,
    observedTag: options.observedTag ?? tag,
    observedDigest: options.observedDigest ?? digest,
    ...(options.imageIdentityProof ? { imageIdentityProof: options.imageIdentityProof } : {}),
    workloadIdentities: options.workloadIdentities ?? [],
    ...(options.historyHeadRevision != null ? { historyHeadRevision: options.historyHeadRevision } : {}),
    ...(options.terminalFailedSuffix
      ? { terminalFailedSuffix: options.terminalFailedSuffix.map((entry) => ({ ...entry })) }
      : {}),
    ...(options.preDeployHistory ? { preDeployHistory: options.preDeployHistory.map((entry) => ({ ...entry })) } : {}),
    ...(options.failedRollbackRecovery
      ? {
          failedRollbackRecovery: {
            ...options.failedRollbackRecovery,
            preRecoveryHistory: options.failedRollbackRecovery.preRecoveryHistory.map((entry) => ({ ...entry })),
            failedRollbackRevisions: [...options.failedRollbackRecovery.failedRollbackRevisions],
          },
        }
      : {}),
  };
}

export function selectStableDeployedHelmSource(history) {
  const deployed = history.filter((entry) => entry.status === "deployed");
  if (deployed.length !== 1) {
    throw new Error(
      `Rollback target capture requires exactly one deployed Helm revision; observed ${deployed.length}.`,
    );
  }

  const source = deployed[0];
  const sourceIndex = history.indexOf(source);
  const terminalFailedSuffix = history.slice(sourceIndex + 1);
  const rejectedEntry = terminalFailedSuffix.find((entry) => entry.status !== "failed");
  if (rejectedEntry) {
    throw new Error(
      `Rollback target capture requires every Helm revision after deployed source ${source.revision} to have status "failed"; revision ${rejectedEntry.revision} has status ${JSON.stringify(rejectedEntry.status)}.`,
    );
  }

  return {
    source,
    historyHead: history.at(-1),
    terminalFailedSuffix,
  };
}

const helmRollbackDescriptionPattern = /^Rollback to (\d+)$/;
const helmFailedRollbackDescriptionPattern = /^Rollback "[^"]*" failed: /;

function parseHelmRollbackDescription(description) {
  const exact = helmRollbackDescriptionPattern.exec(description);
  if (exact) {
    return { targetRevision: Number(exact[1]) };
  }
  if (helmFailedRollbackDescriptionPattern.test(description)) {
    // Helm overwrites "Rollback to <T>" with `Rollback "<release>" failed: <err>`
    // when the resource patch fails, so the target must be recovered from the
    // values Helm copied verbatim from T into the failed revision.
    return { targetRevision: null };
  }
  return null;
}

function failedRollbackRecoveryShape(history) {
  if (!Array.isArray(history) || history.length === 0) {
    return null;
  }
  if (history.some((entry) => entry.status === "deployed" || String(entry.status).startsWith("pending-"))) {
    return null;
  }
  let tailStart = history.length;
  while (tailStart > 0 && history[tailStart - 1].status === "failed") {
    tailStart -= 1;
  }
  const tail = history.slice(tailStart).map((entry) => {
    const parsed = parseHelmRollbackDescription(entry.description);
    return parsed ? { revision: entry.revision, targetRevision: parsed.targetRevision } : null;
  });
  if (tail.length < 1 || tail.length > 3 || tail.some((entry) => entry === null)) {
    return null;
  }
  const candidates = history
    .slice(0, tailStart)
    .filter((entry) => entry.status === "superseded")
    .reverse();
  return { tail, candidates };
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function revisionValuesFor(revisionValues, revision) {
  if (revisionValues instanceof Map) {
    return revisionValues.get(revision);
  }
  return revisionValues && typeof revisionValues === "object" ? revisionValues[revision] : undefined;
}

// Resolves a failed rollback revision whose description lost its target to the
// newest superseded revision before the tail whose Helm values equal the failed
// revision's values. Returns null while any newer candidate's values are
// unknown so the answer never depends on how many values were read.
function matchFailedRollbackTargetByValues(failedRevision, candidates, revisionValues) {
  const failedValues = revisionValuesFor(revisionValues, failedRevision);
  if (failedValues === undefined) {
    return null;
  }
  const failedJson = canonicalJson(failedValues);
  for (const candidate of candidates) {
    const candidateValues = revisionValuesFor(revisionValues, candidate.revision);
    if (candidateValues === undefined) {
      return null;
    }
    if (canonicalJson(candidateValues) === failedJson) {
      return candidate.revision;
    }
  }
  return null;
}

export function selectFailedRollbackRecoveryTarget(history, options = {}) {
  const shape = failedRollbackRecoveryShape(history);
  if (!shape) {
    return null;
  }
  let targetRevision = null;
  for (const entry of shape.tail) {
    const entryTarget =
      entry.targetRevision ??
      matchFailedRollbackTargetByValues(entry.revision, shape.candidates, options.revisionValues);
    if (entryTarget === null || (targetRevision !== null && entryTarget !== targetRevision)) {
      return null;
    }
    targetRevision = entryTarget;
  }
  const target = history.find((entry) => entry.revision === targetRevision);
  return target && target.status === "superseded" ? targetRevision : null;
}

const stalePendingStatuses = ["pending-upgrade", "pending-rollback"];

// Helm patches resources only after the pre-upgrade hooks, so an upgrade with this description changed none.
function failedBeforeResourcePatch(entry, release) {
  return (
    entry?.status === "failed" &&
    entry.description.startsWith(`Upgrade ${JSON.stringify(release)} failed: pre-upgrade hooks failed: `)
  );
}

export function selectStableStalePendingUpgrade(history, options = {}) {
  const sourceRevision = positiveHelmRevision(options.sourceRevision, "sourceRevision");
  const pendingRevision = positiveHelmRevision(options.pendingRevision, "pendingRevision");
  const sourceDescription = requiredOption(options.sourceDescription, "sourceDescription");
  const pendingDescription = requiredOption(options.pendingDescription, "pendingDescription");
  const pendingStatus = options.pendingStatus ?? "pending-upgrade";
  if (!stalePendingStatuses.includes(pendingStatus)) {
    throw new Error(`pendingStatus must be ${stalePendingStatuses.join(" or ")}.`);
  }
  const label = `Stale ${pendingStatus} recovery`;
  const deployed = history.filter((entry) => entry.status === "deployed");
  if (deployed.length !== 1) {
    throw new Error(`${label} requires exactly one deployed Helm revision; observed ${deployed.length}.`);
  }

  const source = deployed[0];
  if (source.revision !== sourceRevision || source.description !== sourceDescription) {
    throw new Error(
      `${label} source must be revision ${sourceRevision} with description ${JSON.stringify(sourceDescription)}; observed ${source.revision}/${JSON.stringify(source.description)}.`,
    );
  }
  const sourceIndex = history.indexOf(source);
  const frontier = history.slice(sourceIndex + 1);
  let predecessor = source;
  if (pendingStatus === "pending-rollback") {
    // Helm compares a rollback with the newest release record, here the interrupted rollback's copy of the
    // source. It would leave behind anything the failed upgrade added, so that upgrade must have added nothing.
    predecessor = frontier.shift();
    if (
      predecessor?.revision !== sourceRevision + 1 ||
      !failedBeforeResourcePatch(predecessor, options.release ?? defaultRelease) ||
      pendingDescription !== `Rollback to ${sourceRevision}`
    ) {
      throw new Error(
        `${label} requires revision ${sourceRevision + 1} to have failed in its pre-upgrade hooks and an interrupted rollback to ${sourceRevision}; observed ${predecessor?.revision ?? "none"}/${JSON.stringify(predecessor?.status ?? "none")}.`,
      );
    }
  }
  if (frontier.length !== 1) {
    throw new Error(
      `${label} requires exactly one revision after revision ${predecessor.revision}; observed ${frontier.length}.`,
    );
  }
  const pending = frontier[0];
  if (
    pending.revision !== pendingRevision ||
    pendingRevision !== predecessor.revision + 1 ||
    pending.status !== pendingStatus ||
    pending.description !== pendingDescription
  ) {
    throw new Error(
      `${label} requires revision ${pendingRevision} status ${JSON.stringify(pendingStatus)} and description ${JSON.stringify(pendingDescription)} immediately after revision ${predecessor.revision}; observed ${pending.revision}/${JSON.stringify(pending.status)}/${JSON.stringify(pending.description)}.`,
    );
  }
  requiredOption(source.updated, `Helm revision ${sourceRevision} updated timestamp`);
  requiredOption(pending.updated, `Helm revision ${pendingRevision} updated timestamp`);
  return { source, pending };
}

const activeActionsRunStatuses = ["requested", "pending", "queued", "in_progress", "waiting"];
const releaseLaneConcurrency = { group: "platform-registry-mutation", "cancel-in-progress": false };
const serializedProductionWriterWorkflows = new Map([
  ["Platform Deploy", { path: ".github/workflows/platform-production.yml" }],
  [
    "Platform Production Stale Helm Recovery",
    { path: ".github/workflows/platform-production-stale-helm-recovery.yml" },
  ],
]);
// The workflow-name guard in platform-kubernetes-deployment.test.mjs reserves these names at these paths.
const productionWriterWorkflowFiles = [...serializedProductionWriterWorkflows.values()].map(({ path }) =>
  path.split("/").at(-1),
);

// GitHub evaluates workflow-level concurrency before it creates any job. A definition
// that names the release group literally therefore waits whatever its jobs, conditions
// or env say. Any other spelling, or an extra key, proves nothing here.
const holdsReleaseLane = (workflow, name) =>
  workflow?.name === name && isDeepStrictEqual(workflow.concurrency, releaseLaneConcurrency);

// Splits the other active runs into those proven to wait behind the current run and
// those that conflict. Reasons are fixed text: they never quote a run or its definition.
async function classifyOtherWriters(runs, currentRunId, readApi) {
  const queued = [];
  const conflicts = [];
  const conflict = (run, reason) => conflicts.push({ id: run.id, status: run.status, reason });
  const classified = () => ({ queued, conflicts: conflicts.sort((left, right) => left.id - right.id) });
  const current = runs.find((run) => String(run.id) === String(currentRunId));
  const others = runs.filter((run) => run !== current);
  const contract = serializedProductionWriterWorkflows.get(current?.name);
  const hasWorkflowIdentity = (run) =>
    run.path === contract.path &&
    Number.isSafeInteger(run.workflowId) &&
    run.workflowId > 0 &&
    Number.isSafeInteger(run.runAttempt) &&
    run.runAttempt > 0 &&
    /^[0-9a-f]{40}$/.test(run.headSha ?? "") &&
    run.headBranch === "main" &&
    run.event === "workflow_dispatch";
  if (!contract || current.status !== "in_progress" || !hasWorkflowIdentity(current)) {
    for (const run of others) conflict(run, "this run could not be confirmed as the running dispatch");
    return classified();
  }
  const candidates = [];
  for (const run of others) {
    if (run.name !== current.name) conflict(run, "it is a different production workflow");
    else if (!["pending", "queued"].includes(run.status)) conflict(run, "it is not waiting to start");
    else if (run.workflowId !== current.workflowId || !hasWorkflowIdentity(run))
      conflict(run, "it is not a verified dispatch of this workflow on main");
    else candidates.push(run);
  }
  if (candidates.length === 0) return classified();
  const refuseUnprovenCurrent = () => {
    for (const run of candidates) conflict(run, "this run's own workflow definition could not be confirmed");
    return classified();
  };

  const definitions = new Map();
  async function readWorkflowDefinition(run) {
    if (!definitions.has(run.headSha)) {
      const body = await readApi(`contents/${contract.path}?ref=${run.headSha}`, "workflow source");
      if (body?.type !== "file" || body.encoding !== "base64" || typeof body.content !== "string") {
        throw censusRefusal(
          "census-invalid-response",
          "GitHub Actions workflow source census returned an invalid response.",
        );
      }
      definitions.set(run.headSha, parseYaml(Buffer.from(body.content, "base64").toString("utf8")));
    }
    return definitions.get(run.headSha);
  }
  // GitHub runs a dispatch from the definition at its head commit, not from the release
  // commit this job checked out, so each run is proven from its own head. When both name
  // the group literally and neither cancels, the successor cannot start before this run
  // ends. No clock or run_started_at inference can prove this. Any other definition conflicts.
  if (!holdsReleaseLane(await readWorkflowDefinition(current), current.name)) return refuseUnprovenCurrent();
  for (const run of candidates) {
    if (!holdsReleaseLane(await readWorkflowDefinition(run), current.name)) {
      conflict(run, "its workflow definition does not name the constant release group");
      continue;
    }
    const body = await readApi(
      `actions/runs/${run.id}/attempts/${run.runAttempt}/jobs?per_page=100&page=1`,
      "job census",
    );
    if (
      !Array.isArray(body?.jobs) ||
      !Number.isSafeInteger(body.total_count) ||
      body.total_count < 0 ||
      body.jobs.length !== Math.min(body.total_count, 100)
    ) {
      throw censusRefusal("census-malformed", "GitHub Actions job census returned malformed or incomplete evidence.");
    }
    // Zero jobs is stronger than zero started jobs and needs no pagination.
    // Even queued/skipped job records remain conflicting, as do prior attempts.
    if (body.total_count > 0) conflict(run, "it already has job records");
    else if (run.runAttempt !== 1) conflict(run, "it is a rerun");
    else queued.push(run);
  }
  return classified();
}

export function assertExclusiveProductionHelmWriter(census, options = {}) {
  if (!census || census.schemaVersion !== "github-actions-production-writer-census/v1") {
    throw new Error("Production Helm recovery requires a complete GitHub Actions writer census.");
  }
  const currentRunId = requiredOption(options.currentRunId, "currentRunId");
  if (String(census.currentRunId) !== String(currentRunId)) {
    throw new Error(
      `Production Helm writer census run ${census.currentRunId ?? "absent"} does not match current run ${currentRunId}.`,
    );
  }
  if (!Array.isArray(census.writerRuns)) {
    throw new Error("Production Helm writer census must contain writerRuns.");
  }
  if (census.writerRuns.length !== 1) {
    throw new Error(
      `Production Helm recovery requires its run to be the only active writer; observed ${census.writerRuns.length}.`,
    );
  }
  const writer = census.writerRuns[0];
  if (
    String(writer.id) !== String(currentRunId) ||
    writer.name !== "Platform Production Stale Helm Recovery" ||
    writer.status !== "in_progress"
  ) {
    throw new Error(
      `Production Helm recovery writer must be current in-progress run ${currentRunId}; observed ${writer.id ?? "absent"}/${JSON.stringify(writer.name)}/${JSON.stringify(writer.status)}.`,
    );
  }
  return writer;
}

function activeHelmHookOperation(item) {
  if (!Object.hasOwn(item?.metadata?.annotations ?? {}, "helm.sh/hook")) {
    return false;
  }
  if (item.kind === "Job") {
    const terminal = (item.status?.conditions ?? []).some(
      (condition) => ["Complete", "Failed"].includes(condition.type) && condition.status === "True",
    );
    return !terminal;
  }
  if (item.kind === "Pod") {
    return ["Pending", "Running", "Unknown"].includes(item.status?.phase);
  }
  return true;
}

export async function readHelmOperationCensus(options = {}) {
  const release = options.release ?? defaultRelease;
  const namespace = options.namespace ?? defaultNamespace;
  const result = await runProcess({
    command: options.kubectlPath ?? "kubectl",
    args: [
      "get",
      "jobs,pods",
      "--namespace",
      namespace,
      "--selector",
      `app.kubernetes.io/instance=${release}`,
      "--output",
      "json",
    ],
    spawn: options.spawn,
    captureOutput: true,
  });
  const list = parseJsonCommandOutput(result.stdout, "Helm operation census");
  if (!list || !Array.isArray(list.items)) {
    throw new Error("Helm operation census must contain an items array.");
  }
  const hooks = list.items
    .filter((item) => Object.hasOwn(item?.metadata?.annotations ?? {}, "helm.sh/hook"))
    .map((item) => ({
      kind: requiredOption(item.kind, "Helm hook operation kind"),
      name: requiredOption(item.metadata?.name, "Helm hook operation name"),
      hooks: requiredOption(item.metadata?.annotations?.["helm.sh/hook"], "Helm hook operation annotation"),
      active: activeHelmHookOperation(item),
      phase: item.status?.phase ?? null,
      activeCount: item.status?.active ?? null,
      conditions: (item.status?.conditions ?? []).map(({ type, status }) => ({ type, status })),
      creationTimestamp: item.metadata?.creationTimestamp ?? null,
      deletionTimestamp: item.metadata?.deletionTimestamp ?? null,
    }))
    .sort((left, right) => `${left.kind}/${left.name}`.localeCompare(`${right.kind}/${right.name}`, "en"));
  return {
    schemaVersion: "platform-kubernetes-helm-operation-census/v1",
    capturedAt: options.checkedAt ?? new Date().toISOString(),
    release,
    namespace,
    hooks,
    activeOperations: hooks.filter((hook) => hook.active),
  };
}

export function assertNoActiveHelmOperation(census) {
  if (!census || census.schemaVersion !== "platform-kubernetes-helm-operation-census/v1") {
    throw new Error("Stale pending-upgrade recovery requires a complete Helm operation census.");
  }
  if (!Array.isArray(census.activeOperations)) {
    throw new Error("Helm operation census must contain activeOperations.");
  }
  if (census.activeOperations.length > 0) {
    throw new Error(
      `Stale pending-upgrade recovery requires no active Helm hook operation; observed ${census.activeOperations.map(({ kind, name }) => `${kind}/${name}`).join(", ")}.`,
    );
  }
}

// Runs start and finish while pages are read; a pass that observed that movement is unknown, never a census.
class MovingRunCensusError extends Error {}
const productionWriterCensusPassLimit = 5;
const productionWriterCensusRetryDelayMs = 1_000;
const productionWriterCensusServerErrorRereads = 2;
const productionWriterCensusServerErrorRetryBudget = 6;
const productionWriterCensusEvidencePrefix = "production-writer-census-evidence ";
const productionWriterCensusEvidenceMaxBytes = 65_536;
const productionWriterCensusMessageMaxLength = 512;

const isCensusTransportError = (error) =>
  error instanceof TypeError && ["fetch failed", "terminated"].includes(error.message);
const censusTransportFailure = (error) => {
  const code = error?.cause?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code)
    ? `transport error (${code})`
    : "transport error";
};

// Non-retried refusals carry their class from the throw site; moving passes are
// classified only after the bounded retry, from every pass's signature.
function censusRefusal(refusalClass, message) {
  return Object.assign(new Error(message), { refusalClass });
}

// Only the request ID and link page numbers leave a response; no other header or body does.
function censusResponseMetadata(path, response) {
  const header = (name) => response?.headers?.get?.(name) ?? null;
  const requestId = header("x-github-request-id");
  const link = header("link");
  return {
    path,
    httpStatus: Number.isSafeInteger(response?.status) ? response.status : null,
    requestId: requestId === null ? null : /^[0-9A-Za-z:._-]{1,128}$/.test(requestId) ? requestId : "unrecognized",
    linkPages:
      link === null
        ? null
        : Object.fromEntries(
            [...link.matchAll(/<([^>]*)>\s*;\s*rel="(first|prev|next|last)"/g)].flatMap(([, url, rel]) => {
              const page = Number(URL.canParse(url) ? new URL(url).searchParams.get("page") : NaN);
              return Number.isSafeInteger(page) && page > 0 ? [[rel, page]] : [];
            }),
          ),
  };
}

const censusRunIdentity = (run) => ({
  id: run.id,
  status: run.status,
  name: run.name,
  path: run.path ?? null,
  event: run.event ?? null,
  headSha: run.headSha ?? null,
  headBranch: run.headBranch ?? null,
  runAttempt: run.runAttempt ?? null,
  createdAt: run.createdAt ?? null,
  updatedAt: run.updatedAt ?? null,
});

const censusReadSignature = (read) => [read.totalCounts, [...read.runIds].sort((left, right) => left - right)];
// Same per-workflow/status total_count sequence and run-ID set in every pass means
// GitHub repeated one inconsistent answer; any difference means runs moved.
const censusPassSignature = (pass) =>
  JSON.stringify(Object.entries(pass.statuses).map(([scope, read]) => [scope, censusReadSignature(read)]));
const isStableCensusDrift = (passes) => new Set(passes.map(censusPassSignature)).size === 1;

// Classified reasons are this module's own text. Any other error (transport, YAML)
// may quote a response or file, so only its name and system code are kept.
function censusErrorReason(error) {
  if (error instanceof MovingRunCensusError || error?.refusalClass) return error.message;
  const code = error?.cause?.code ?? error?.code;
  const name = /^[A-Za-z]{1,64}$/.test(error?.name ?? "") ? error.name : "Error";
  return `${name}${typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? ` (${code})` : ""}.`;
}

function censusRefusalClass(error, passes) {
  if (error instanceof MovingRunCensusError) {
    return isStableCensusDrift(passes) ? "census-stable-count-list-drift" : "census-moving";
  }
  return error?.refusalClass ?? "census-unclassified";
}

function censusRefusalMessage(refusalClass, error, passes) {
  const finalPass = passes.at(-1);
  const counts = Object.entries(finalPass.statuses)
    .filter(([, read]) => read.totalCounts.length)
    .map(([scope, read]) => `${scope} ${read.totalCounts[0]}/${read.runIds.length}`);
  const message = `${refusalClass} after ${passes.length} pass${passes.length === 1 ? "" : "es"}: ${censusErrorReason(error)} Final pass per-status total/collected: ${counts.join(", ") || "none"}.`;
  return message.length <= productionWriterCensusMessageMaxLength
    ? message
    : `${message.slice(0, productionWriterCensusMessageMaxLength - 3)}...`;
}

function censusEvidenceRuns(passes) {
  const observations = new Map();
  for (const pass of passes) {
    for (const run of pass.runs.values()) {
      const identity = censusRunIdentity(run);
      const key = JSON.stringify(identity);
      const byIdentity = observations.get(run.id) ?? new Map();
      observations.set(run.id, byIdentity);
      byIdentity.set(key, { ...identity, passes: [...(byIdentity.get(key)?.passes ?? []), pass.pass] });
    }
  }
  return [...observations.values()]
    .flatMap((byIdentity) => [...byIdentity.values()])
    .sort((left, right) => left.id - right.id);
}

const countCensusRunIds = ({ runIds, ...read }) => ({ ...read, runIdCount: runIds.length });
const countStatusRunIds = (statuses) =>
  Object.fromEntries(Object.entries(statuses).map(([status, read]) => [status, countCensusRunIds(read)]));

// Each reduction drops detail in a fixed order until the line fits; the last always fits.
const censusEvidenceReductions = [
  (evidence) => evidence,
  (evidence) => ({ ...evidence, runs: evidence.runs.filter(({ id }) => String(id) === evidence.currentRunId) }),
  (evidence) => ({
    ...evidence,
    passes: evidence.passes.map((pass) => ({ ...pass, statuses: countStatusRunIds(pass.statuses) })),
  }),
  ({ schemaVersion, outcome, refusalClass, message, passes }) => ({
    schemaVersion,
    outcome,
    refusalClass,
    message,
    passCount: passes.length,
  }),
];

function writeCensusEvidence(sink, evidence) {
  let reduced = evidence;
  for (const [index, reduce] of censusEvidenceReductions.entries()) {
    reduced = reduce(reduced);
    const json = JSON.stringify({ ...reduced, truncated: index > 0 }).replace(
      /[\u2028\u2029]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16)}`,
    );
    if (Buffer.byteLength(json, "utf8") <= productionWriterCensusEvidenceMaxBytes) {
      sink.write(`${productionWriterCensusEvidencePrefix}${json}\n`);
      return;
    }
  }
}

function actionsRunRecord(run) {
  return {
    id: run.id,
    name: run.name,
    workflowId: run.workflow_id,
    path: run.path,
    status: run.status,
    event: run.event,
    headSha: run.head_sha,
    headBranch: run.head_branch,
    runAttempt: run.run_attempt,
    actor: run.actor?.login ?? null,
    createdAt: run.created_at,
    runStartedAt: run.run_started_at,
    updatedAt: run.updated_at,
    htmlUrl: run.html_url,
  };
}

const censusRead = () => ({
  readAt: new Date().toISOString(),
  totalCounts: [],
  pageLengths: [],
  runIds: [],
  requests: [],
});
const sortedCensusRuns = (runsById) => [...runsById.values()].sort((left, right) => Number(left.id) - Number(right.id));

// Collect evidence as pages arrive, including reads that refuse.
async function readRunStatus(readApi, workflow, status, read, runsById) {
  const label = `${workflow} ${status} run census`;
  let page = 1;
  let collected = 0;
  let totalCount = null;
  do {
    if (page > 10) {
      throw censusRefusal("census-page-limit", `GitHub Actions ${label} exceeded the bounded 10-page limit.`);
    }
    const body = await readApi(
      `actions/workflows/${encodeURIComponent(workflow)}/runs?status=${status}&per_page=100&page=${page}`,
      label,
      read.requests,
    );
    if (
      !Array.isArray(body?.workflow_runs) ||
      body.workflow_runs.length > 100 ||
      !Number.isSafeInteger(body.total_count) ||
      body.total_count < 0
    ) {
      throw censusRefusal("census-invalid-response", `GitHub Actions ${label} returned an invalid response.`);
    }
    read.totalCounts.push(body.total_count);
    read.pageLengths.push(body.workflow_runs.length);
    totalCount ??= body.total_count;
    if (body.total_count !== totalCount) {
      throw new MovingRunCensusError(`GitHub Actions ${label} total moved during pagination.`);
    }
    for (const run of body.workflow_runs) {
      if (
        !Number.isSafeInteger(run?.id) ||
        run.id <= 0 ||
        typeof run.name !== "string" ||
        !run.name ||
        run.path !== `.github/workflows/${workflow}`
      ) {
        throw censusRefusal("census-malformed", `GitHub Actions ${label} returned a malformed run identity.`);
      }
      read.runIds.push(run.id);
      if (run.status !== status || runsById.has(run.id)) {
        throw new MovingRunCensusError(`GitHub Actions ${label} returned duplicate or moving run ${run.id}.`);
      }
      runsById.set(run.id, actionsRunRecord(run));
    }
    collected += body.workflow_runs.length;
    page += 1;
    // An empty page before the total is reached means runs shifted between pages.
    if (body.workflow_runs.length === 0) break;
  } while (collected < totalCount);
  if (collected !== totalCount) {
    throw new MovingRunCensusError(
      `GitHub Actions ${label} pagination was incomplete; collected ${collected} of ${totalCount}.`,
    );
  }
}

// Fills `pass` as it reads, so a pass that throws still leaves its evidence.
async function readActiveRunCensusPass(readApi, workflowFiles, pass) {
  for (const workflow of workflowFiles) {
    for (const status of activeActionsRunStatuses) {
      const read = censusRead();
      pass.statuses[`${workflow}:${status}`] = read;
      await readRunStatus(readApi, workflow, status, read, pass.runs);
    }
  }
  return sortedCensusRuns(pass.runs);
}

// Retry the whole pass; a counted but unlisted run is still unknown.
async function readStableActiveRunCensus(readApi, sleep, workflowFiles, passes) {
  for (let pass = 1; ; pass += 1) {
    const evidence = { pass, reason: null, statuses: {}, runs: new Map() };
    passes.push(evidence);
    try {
      return await readActiveRunCensusPass(readApi, workflowFiles, evidence);
    } catch (error) {
      evidence.reason = censusErrorReason(error);
      if (!(error instanceof MovingRunCensusError) || pass >= productionWriterCensusPassLimit) throw error;
      await sleep(productionWriterCensusRetryDelayMs * pass);
    }
  }
}

export async function readGitHubProductionWriterCensus(options = {}) {
  return readActionsRunCensus(options, productionWriterWorkflowFiles, readProductionWriterCensus);
}

export async function readGitHubActiveWorkflowRuns(workflowFiles, options = {}) {
  return readActionsRunCensus(options, workflowFiles);
}

async function readActionsRunCensus(options, workflowFiles, finish = (runs) => runs) {
  const env = options.env ?? process.env;
  const token = requiredOption(env.GITHUB_TOKEN, "GITHUB_TOKEN");
  const repository = requiredOption(env.GITHUB_REPOSITORY, "GITHUB_REPOSITORY");
  const currentRunId = requiredOption(env.GITHUB_RUN_ID, "GITHUB_RUN_ID");
  const apiUrl = requiredOption(env.GITHUB_API_URL ?? "https://api.github.com", "GITHUB_API_URL").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const stderrSink = options.stderrSink ?? process.stderr;
  const passes = [];
  const reads = [];
  const serverErrorRetries = [];
  const transportRetries = [];
  // A server error or exact transport loss is re-read at most twice, within one
  // budget per call. Any other status, error or unreadable body refuses at once.
  async function readApi(path, label, requests = reads) {
    for (let reread = 0; ; reread += 1) {
      const retryTransport = async (error) => {
        const failure = censusTransportFailure(error);
        if (
          reread >= productionWriterCensusServerErrorRereads ||
          serverErrorRetries.length + transportRetries.length >= productionWriterCensusServerErrorRetryBudget
        ) {
          throw censusRefusal("census-transport", `GitHub Actions ${label} encountered ${failure}.`);
        }
        const delayMs = productionWriterCensusRetryDelayMs * (reread + 1);
        transportRetries.push({ path, failure, delayMs });
        await sleep(delayMs);
      };
      let response;
      try {
        response = await fetchImpl(`${apiUrl}/repos/${repository}/${path}`, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
      } catch (error) {
        if (!isCensusTransportError(error)) throw error;
        await retryTransport(error);
        continue;
      }
      const metadata = censusResponseMetadata(path, response);
      requests.push(metadata);
      if (response.ok) {
        try {
          return await response.json();
        } catch (error) {
          if (isCensusTransportError(error)) {
            await retryTransport(error);
            continue;
          }
          // A JSON parse message quotes the body; the class and label are enough.
          throw censusRefusal("census-invalid-response", `GitHub Actions ${label} returned an invalid response.`);
        }
      }
      if (
        !(Number.isSafeInteger(response.status) && response.status >= 500 && response.status <= 599) ||
        reread >= productionWriterCensusServerErrorRereads ||
        serverErrorRetries.length + transportRetries.length >= productionWriterCensusServerErrorRetryBudget
      ) {
        throw censusRefusal("census-http-status", `GitHub Actions ${label} failed with HTTP ${response.status}.`);
      }
      const delayMs = productionWriterCensusRetryDelayMs * (reread + 1);
      serverErrorRetries.push({ ...metadata, delayMs });
      await sleep(delayMs);
    }
  }
  // One bounded stderr line per call that discarded a pass or refused.
  const writeEvidence = (outcome, refusalClass = null, message = null) =>
    writeCensusEvidence(stderrSink, {
      schemaVersion: "production-writer-census-evidence/v1",
      repository,
      currentRunId: String(currentRunId),
      outcome,
      refusalClass,
      message,
      passes: passes.map(({ runs, ...pass }) => pass),
      reads,
      serverErrorRetries,
      transportRetries,
      runs: censusEvidenceRuns(passes),
    });

  let census;
  try {
    const runs = await readStableActiveRunCensus(readApi, sleep, workflowFiles, passes);
    census = await finish(runs, { env, currentRunId, repository, readApi, checkedAt: options.checkedAt });
  } catch (error) {
    const refusalClass = censusRefusalClass(error, passes);
    const message = censusRefusalMessage(refusalClass, error, passes);
    writeEvidence("refused", refusalClass, message);
    throw new Error(message, { cause: error });
  }
  if (passes.length > 1 || serverErrorRetries.length > 0 || transportRetries.length > 0) writeEvidence("admitted");
  return census;
}

async function readProductionWriterCensus(runs, { env, currentRunId, repository, readApi, checkedAt }) {
  if (!runs.some((run) => String(run.id) === String(currentRunId))) {
    const run = await readApi(`actions/runs/${currentRunId}`, "current run census");
    const contract = serializedProductionWriterWorkflows.get(env.GITHUB_WORKFLOW);
    if (
      !contract ||
      !Number.isSafeInteger(run?.id) ||
      run.id <= 0 ||
      String(run.id) !== String(currentRunId) ||
      run.name !== env.GITHUB_WORKFLOW ||
      run.path !== contract.path ||
      run.event !== "workflow_dispatch" ||
      !Number.isSafeInteger(run.workflow_id) ||
      run.workflow_id <= 0 ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt <= 0 ||
      run.run_attempt !== Number(env.GITHUB_RUN_ATTEMPT) ||
      typeof run.head_sha !== "string" ||
      !/^[0-9a-f]{40}$/.test(run.head_sha ?? "") ||
      run.head_branch !== "main" ||
      !activeActionsRunStatuses.includes(run.status)
    ) {
      throw censusRefusal(
        "census-invalid-response",
        "GitHub Actions current run census returned an unverified run identity.",
      );
    }
    runs.push(actionsRunRecord(run));
    runs.sort((left, right) => Number(left.id) - Number(right.id));
  }
  const { queued: concurrencyQueuedRuns, conflicts } = await classifyOtherWriters(runs, currentRunId, readApi);
  const queuedIds = new Set(concurrencyQueuedRuns.map((run) => run.id));
  return {
    schemaVersion: "github-actions-production-writer-census/v1",
    capturedAt: checkedAt ?? new Date().toISOString(),
    repository,
    currentRunId: String(currentRunId),
    statuses: [...activeActionsRunStatuses],
    runs,
    concurrencyQueuedRuns,
    writerRuns: runs.filter((run) => !queuedIds.has(run.id)),
    conflictingRuns: conflicts,
  };
}

export function verifyStalePendingRecoveryTransition(admissionHistory, observedHistory, options = {}) {
  const sourceRevision = positiveHelmRevision(options.sourceRevision, "sourceRevision");
  const pendingRevision = positiveHelmRevision(options.pendingRevision, "pendingRevision");
  const resultingRevision = pendingRevision + 1;
  const admissionByRevision = new Map(admissionHistory.map((entry) => [entry.revision, entry]));
  const label = `Stale ${admissionByRevision.get(pendingRevision)?.status ?? "pending"} recovery`;
  const observedByRevision = new Map(observedHistory.map((entry) => [entry.revision, entry]));
  const newEntries = observedHistory.filter((entry) => entry.revision > pendingRevision);
  if (newEntries.length !== 1 || newEntries[0].revision !== resultingRevision) {
    throw new Error(
      `${label} requires exactly resulting revision ${resultingRevision}; observed ${newEntries.map((entry) => entry.revision).join(", ") || "none"}.`,
    );
  }

  for (let requiredRevision = sourceRevision; requiredRevision <= pendingRevision; requiredRevision += 1) {
    if (!observedByRevision.has(requiredRevision)) {
      throw new Error(`${label} removed required revision ${requiredRevision}.`);
    }
  }

  for (const observed of observedHistory) {
    if (observed.revision > pendingRevision) {
      continue;
    }
    const admitted = admissionByRevision.get(observed.revision);
    if (!admitted) {
      throw new Error(`${label} observed unadmitted revision ${observed.revision}.`);
    }
    if (observed.description !== admitted.description) {
      throw new Error(`${label} moved revision ${admitted.revision}.`);
    }
    const expectedStatus =
      admitted.revision === sourceRevision && admitted.status === "deployed" ? "superseded" : admitted.status;
    if (observed.status !== expectedStatus) {
      throw new Error(
        `${label} revision ${admitted.revision} must have status ${JSON.stringify(expectedStatus)}; observed ${JSON.stringify(observed.status)}.`,
      );
    }
  }
  const resulting = newEntries[0];
  if (!resulting || resulting.status !== "deployed" || resulting.description !== `Rollback to ${sourceRevision}`) {
    throw new Error(
      `${label} resulting revision ${resultingRevision} must be deployed with description ${JSON.stringify(`Rollback to ${sourceRevision}`)}.`,
    );
  }
  return resulting;
}

// Runtime Secret URLs are verify-full with the pod CA mount path, and
// a Helm rollback restores workloads but not that Secret. A rollback target
// must therefore be a revision that mounts the CA into every database-bearing
// workload: the CA mount floor. Older revisions are refused, both when a
// rollback target is captured and inside rollbackPlatformOnKubernetes before
// any Helm rollback runs.
export function assertManagedPostgresCaMountFloor(values, label) {
  const digest = values?.global?.managedPostgresCaSha256;
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`${label} predates the managed Postgres CA mount floor and cannot serve verify-full runtime URLs.`);
  }
  for (const [name, component] of Object.entries(values?.components ?? {})) {
    const usesDatabase =
      component?.enabled !== false &&
      Array.isArray(component?.env) &&
      component.env.some((entry) => entry?.secret === true && isDatabaseSecretKey(entry.secretKey ?? entry.name));
    if (usesDatabase && component.managedPostgresCa !== true) {
      throw new Error(`${label} does not mount the managed Postgres CA into database-bearing component '${name}'.`);
    }
  }
}

// Every Helm rollback passes here: a deploy's recovery, the staging workflows and an operator's command. A policy that
// cannot be read refuses it, and one that does not exist allows it.
async function assertAgentGrantFloor(options, imageDigest, label) {
  const read = () =>
    runProcess({
      command: options.kubectlPath ?? "kubectl",
      args: floorArgs(requiredOption(options.namespace ?? defaultNamespace, "namespace")),
      spawn: options.spawn,
      captureOutput: true,
    });
  const policy = await read()
    .catch(async () => {
      // One failed answer of the cluster's API must not stop a deploy's recovery.
      await (options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(2_000);
      return read();
    })
    .catch(() => {
      throw new Error("revocation_status_unavailable: the Agent Grant admission policy could not be read.");
    });
  assertFloorAdmitsImage(policy.stdout, imageDigest, label);
}

export async function captureKubernetesRollbackTarget(options = {}) {
  const expectedIdentity = expectedRollbackImageIdentity(options);
  const lastKnownGoodCommit = requiredOption(options.lastKnownGoodCommit, "lastKnownGoodCommit");
  if (!/^[0-9a-f]{40}$/i.test(lastKnownGoodCommit)) {
    throw new Error("lastKnownGoodCommit must be a 40-character Git commit SHA.");
  }
  if (expectedIdentity.tag !== lastKnownGoodCommit) {
    throw new Error("Captured Helm image tag must equal lastKnownGoodCommit.");
  }
  requiredOption(options.releaseTag, "releaseTag");
  let initialHistory = await readHelmHistory(options);
  let failedRollbackRecovery;
  if (!initialHistory.some((entry) => entry.status === "deployed")) {
    const recovery = await healFailedRollbackTail(options, initialHistory, expectedIdentity);
    if (recovery?.repairPending) {
      return recovery;
    }
    if (recovery) {
      ({ history: initialHistory, failedRollbackRecovery } = recovery);
    }
  }
  const { source, historyHead, terminalFailedSuffix } = selectStableDeployedHelmSource(initialHistory);

  const values = await readHelmRevisionValues({ ...options, revision: source.revision });
  assertManagedPostgresCaMountFloor(values, `Helm revision ${source.revision}`);
  const observedIdentity = platformImageIdentityFromValues(values);
  const imageIdentityProof = assertCapturedRollbackImageIdentity(
    observedIdentity,
    expectedIdentity,
    `Helm revision ${source.revision}`,
    options,
  );
  const workloadIdentities = await readApplicationWorkloadIdentities({
    ...options,
    values,
    expectedImageRef: observedIdentity.imageRef,
  });
  const stableHistory = await readHelmHistory(options);
  assertHelmHistoryUnchanged(initialHistory, stableHistory, "rollback target capture");

  return buildKubernetesRollbackTarget({
    ...options,
    tag: observedIdentity.tag,
    digest: observedIdentity.digest,
    sourceRevision: source.revision,
    sourceStatus: source.status,
    sourceDescription: source.description,
    observedTag: observedIdentity.tag,
    observedDigest: observedIdentity.digest,
    imageIdentityProof,
    workloadIdentities,
    historyHeadRevision: historyHead.revision,
    terminalFailedSuffix,
    preDeployHistory: initialHistory,
    ...(failedRollbackRecovery ? { failedRollbackRecovery } : {}),
    values,
  });
}

// Heals the exact zero-deployed shape left behind by a failed Helm rollback
// (Helm marks the prior head superseded and the rollback revision failed) with
// one exact rollback to the failed rollback's own target. Returns null for
// every other zero-deployed history so the ordinary "observed 0" refusal stays.
async function healFailedRollbackTail(options, initialHistory, expectedIdentity) {
  const shape = failedRollbackRecoveryShape(initialHistory);
  if (!shape) {
    return null;
  }
  const revisionValues = new Map();
  const loadValues = async (revision) => {
    if (!revisionValues.has(revision)) {
      revisionValues.set(revision, await readHelmRevisionValues({ ...options, revision }));
    }
    return revisionValues.get(revision);
  };
  const unresolved = shape.tail.filter((entry) => entry.targetRevision === null);
  for (const entry of unresolved) {
    await loadValues(entry.revision);
  }
  let targetRevision = selectFailedRollbackRecoveryTarget(initialHistory, { revisionValues });
  for (const candidate of shape.candidates) {
    if (targetRevision !== null || unresolved.length === 0) {
      break;
    }
    await loadValues(candidate.revision);
    targetRevision = selectFailedRollbackRecoveryTarget(initialHistory, { revisionValues });
  }
  if (targetRevision === null) {
    return null;
  }

  const targetValues = await loadValues(targetRevision);
  assertManagedPostgresCaMountFloor(targetValues, `Helm revision ${targetRevision}`);
  const targetIdentity = platformImageIdentityFromValues(targetValues);
  assertCapturedRollbackImageIdentity(targetIdentity, expectedIdentity, `Helm revision ${targetRevision}`, options);
  await readApplicationWorkloadIdentities({
    ...options,
    values: targetValues,
    expectedImageRef: targetIdentity.imageRef,
  });
  assertNoActiveHelmOperation(await readHelmOperationCensus(options));
  const stableHistory = await readHelmHistory(options);
  assertHelmHistoryUnchanged(initialHistory, stableHistory, "failed-rollback recovery admission");
  // A check must not write. The capture directly before the release makes this repair.
  if (options.checkOnly) {
    return { repairPending: { targetRevision } };
  }

  const rollback = await rollbackPlatformOnKubernetes({
    ...options,
    revision: targetRevision,
    releaseExists: true,
    expectedPreRollbackHistory: stableHistory,
  });
  if (rollback.result !== "success") {
    throw new Error(
      `Failed-rollback recovery to revision ${targetRevision} failed: ${rollback.reason ?? "unknown failure"}`,
    );
  }
  const resultingRevision = positiveHelmRevision(
    rollback.rollbackIdentity?.resultingRevision,
    "failed-rollback recovery resultingRevision",
  );
  const recoveredHistory = await readHelmHistory(options);
  const newEntries = recoveredHistory.filter((entry) => entry.revision > initialHistory.at(-1).revision);
  const head = recoveredHistory.at(-1);
  if (
    newEntries.length !== 1 ||
    head.revision !== resultingRevision ||
    head.status !== "deployed" ||
    head.description !== `Rollback to ${targetRevision}`
  ) {
    throw new Error(
      `Failed-rollback recovery to revision ${targetRevision} must leave revision ${resultingRevision} deployed with description ${JSON.stringify(`Rollback to ${targetRevision}`)} as the only new head; observed ${JSON.stringify(compactHelmHistory(newEntries))}.`,
    );
  }
  return {
    history: recoveredHistory,
    failedRollbackRecovery: {
      preRecoveryHistory: initialHistory,
      targetRevision,
      failedRollbackRevisions: shape.tail.map((entry) => entry.revision),
      rollback,
      resultingRevision,
    },
  };
}

function compactHelmHistory(history) {
  return history.map(({ revision, status, description }) => ({ revision, status, description }));
}

const helmDescriptionFingerprintPattern = /^sha256:[0-9a-f]{64}$/;

function helmDescriptionFingerprint(description) {
  return `sha256:${createHash("sha256").update(description, "utf8").digest("hex")}`;
}

// A retained Helm description can carry any prior error text, so the attempts record keeps
// only an opaque fingerprint of each exact normalized description; the text stays in memory.
function fingerprintHelmHistory(history) {
  return history.map(({ revision, status, description }) => ({
    revision,
    status,
    descriptionSha256: helmDescriptionFingerprint(description),
  }));
}

export async function recoverStableStalePendingUpgrade(options = {}) {
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const sourceRevision = positiveHelmRevision(options.sourceRevision, "sourceRevision");
  const pendingRevision = positiveHelmRevision(options.pendingRevision, "pendingRevision");
  const sourceDescription = requiredOption(options.sourceDescription, "sourceDescription");
  const pendingDescription = requiredOption(options.pendingDescription, "pendingDescription");
  const pendingStatus = options.pendingStatus ?? "pending-upgrade";
  const label = `stale ${pendingStatus} recovery`;
  const issueNumber = positiveHelmRevision(options.issueNumber, "issueNumber");
  const env = options.env ?? process.env;
  const currentRunId = requiredOption(env.GITHUB_RUN_ID, "GITHUB_RUN_ID");
  const readWriterCensus = options.readWriterCensus ?? readGitHubProductionWriterCensus;
  const readOperationCensus = options.readOperationCensus ?? readHelmOperationCensus;
  const rollback = options.rollback ?? rollbackPlatformOnKubernetes;
  const observations = {
    writerCensuses: [],
    operationCensuses: [],
    preRecoveryHistories: [],
    postRecoveryHistories: [],
    postRecoveryReplicas: null,
  };
  let admission = null;
  let rollbackEvidence = null;
  let mutationAttempted = false;

  try {
    const expectedIdentity = expectedRollbackImageIdentity(options);
    const lastKnownGoodCommit = requiredOption(options.lastKnownGoodCommit, "lastKnownGoodCommit");
    if (!/^[0-9a-f]{40}$/i.test(lastKnownGoodCommit)) {
      throw new Error("lastKnownGoodCommit must be a 40-character Git commit SHA.");
    }
    if (expectedIdentity.tag !== lastKnownGoodCommit) {
      throw new Error(`The ${label} Helm image tag must equal lastKnownGoodCommit.`);
    }
    requiredOption(options.releaseTag, "releaseTag");

    const initialCensus = await readWriterCensus({ ...options, checkedAt });
    observations.writerCensuses.push(initialCensus);
    assertExclusiveProductionHelmWriter(initialCensus, { currentRunId });

    const initialOperationCensus = await readOperationCensus({ ...options, checkedAt });
    observations.operationCensuses.push(initialOperationCensus);
    assertNoActiveHelmOperation(initialOperationCensus);

    const initialHistory = await readHelmHistory({ ...options, includeHistoryMetadata: true });
    observations.preRecoveryHistories.push(initialHistory);
    const frontier = {
      release: options.release,
      sourceRevision,
      pendingRevision,
      sourceDescription,
      pendingDescription,
      pendingStatus,
    };
    const { source, pending } = selectStableStalePendingUpgrade(initialHistory, frontier);
    const values = await readHelmRevisionValues({ ...options, revision: sourceRevision });
    const observedIdentity = platformImageIdentityFromValues(values);
    const imageIdentityProof = assertCapturedRollbackImageIdentity(
      observedIdentity,
      expectedIdentity,
      `Helm revision ${sourceRevision}`,
      options,
    );
    // The reviewer approved this digest. The index check above admits any image the release tag contains.
    const reviewedDigest = requiredSha256Digest(options.platformDigest, "platformDigest");
    if (observedIdentity.digest !== reviewedDigest) {
      throw new Error(
        `Helm revision ${sourceRevision} has platform digest ${observedIdentity.digest}, not the reviewed ${reviewedDigest}.`,
      );
    }
    const workloadIdentities = await readApplicationWorkloadIdentities({
      ...options,
      values,
      expectedImageRef: observedIdentity.imageRef,
      refuseWorkloadsOutsideRevision: true,
    });
    const workloadReplicas = await readApplicationWorkloadReplicas({ ...options, values });

    const stableHistory = await readHelmHistory({ ...options, includeHistoryMetadata: true });
    observations.preRecoveryHistories.push(stableHistory);
    assertHelmHistoryUnchanged(initialHistory, stableHistory, `${label} admission`);
    selectStableStalePendingUpgrade(stableHistory, frontier);

    const stableOperationCensus = await readOperationCensus({ ...options, checkedAt });
    observations.operationCensuses.push(stableOperationCensus);
    assertNoActiveHelmOperation(stableOperationCensus);

    const stableCensus = await readWriterCensus({ ...options, checkedAt });
    observations.writerCensuses.push(stableCensus);
    assertExclusiveProductionHelmWriter(stableCensus, { currentRunId });

    const rollbackTarget = buildKubernetesRollbackTarget({
      ...options,
      values,
      tag: observedIdentity.tag,
      digest: observedIdentity.digest,
      sourceRevision: source.revision,
      sourceStatus: source.status,
      sourceDescription: source.description,
      observedTag: observedIdentity.tag,
      observedDigest: observedIdentity.digest,
      imageIdentityProof,
      workloadIdentities,
    });
    admission = {
      schemaVersion: PLATFORM_KUBERNETES_STALE_PENDING_ADMISSION_VERSION,
      result: "admitted",
      checkedAt,
      issueNumber,
      release: options.release ?? defaultRelease,
      namespace: options.namespace ?? defaultNamespace,
      sourceRevision,
      pendingRevision,
      pendingStatus,
      sourceUpdated: source.updated,
      pendingUpdated: pending.updated,
      writerCensuses: observations.writerCensuses,
      operationCensuses: observations.operationCensuses,
      histories: observations.preRecoveryHistories,
      workloadReplicas,
      rollbackTarget,
    };
    await options.onAdmission?.(admission);

    mutationAttempted = true;
    rollbackEvidence = await rollback({
      ...options,
      revision: sourceRevision,
      rollbackTarget,
      expectedPreRollbackHistory: compactHelmHistory(stableHistory),
    });
    if (rollbackEvidence.result !== "success") {
      throw new Error(`Exact Helm rollback failed: ${rollbackEvidence.reason ?? "unknown failure"}`);
    }

    const resultingHistory = await readHelmHistory({ ...options, includeHistoryMetadata: true });
    observations.postRecoveryHistories.push(resultingHistory);
    verifyStalePendingRecoveryTransition(stableHistory, resultingHistory, { sourceRevision, pendingRevision });
    observations.postRecoveryReplicas = await readApplicationWorkloadReplicas({ ...options, values });
    assertWorkloadReplicasRestored(observations.postRecoveryReplicas, sourceRevision);
    const stableResultingHistory = await readHelmHistory({ ...options, includeHistoryMetadata: true });
    observations.postRecoveryHistories.push(stableResultingHistory);
    assertHelmHistoryUnchanged(resultingHistory, stableResultingHistory, `${label} result`);
    verifyStalePendingRecoveryTransition(stableHistory, stableResultingHistory, { sourceRevision, pendingRevision });

    return {
      schemaVersion: PLATFORM_KUBERNETES_STALE_PENDING_RECOVERY_VERSION,
      result: "success",
      checkedAt,
      issueNumber,
      admission,
      rollback: rollbackEvidence,
      postRecoveryHistories: observations.postRecoveryHistories,
      postRecoveryReplicas: observations.postRecoveryReplicas,
    };
  } catch (error) {
    return {
      schemaVersion: PLATFORM_KUBERNETES_STALE_PENDING_RECOVERY_VERSION,
      result: mutationAttempted ? "failure" : "refused",
      checkedAt,
      issueNumber,
      reason: diagnosticFailureReason(error),
      ...(admission ? { admission } : {}),
      ...(rollbackEvidence ? { rollback: rollbackEvidence } : {}),
      observations,
    };
  }
}

function capturedTransitionHistory(rollbackTarget) {
  if (!rollbackTarget || typeof rollbackTarget !== "object" || Array.isArray(rollbackTarget)) {
    throw new Error("Deployment transition verification requires a rollback target record.");
  }
  if (rollbackTarget.schemaVersion !== PLATFORM_KUBERNETES_ROLLBACK_TARGET_VERSION) {
    throw new Error(
      `Deployment transition verification requires ${PLATFORM_KUBERNETES_ROLLBACK_TARGET_VERSION}; observed ${JSON.stringify(rollbackTarget.schemaVersion)}.`,
    );
  }
  const history = rollbackTarget.preDeployHistory;
  if (!Array.isArray(history) || history.length === 0) {
    throw new Error("Deployment transition rollback target must contain a non-empty preDeployHistory array.");
  }

  for (const [index, entry] of history.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Deployment transition preDeployHistory entry ${index} must be an object.`);
    }
    positiveHelmRevision(entry.revision, `Deployment transition preDeployHistory entry ${index} revision`);
    const status = requiredOption(entry.status, `Deployment transition preDeployHistory entry ${index} status`);
    if (status !== status.trim().toLowerCase()) {
      throw new Error(`Deployment transition preDeployHistory entry ${index} status must already be normalized.`);
    }
    if (typeof entry.description !== "string" || entry.description !== entry.description.trim()) {
      throw new Error(`Deployment transition preDeployHistory entry ${index} description must already be normalized.`);
    }
    if (index > 0 && history[index - 1].revision >= entry.revision) {
      throw new Error("Deployment transition preDeployHistory revisions must be strictly increasing.");
    }
  }

  const capturedHeadRevision = positiveHelmRevision(
    rollbackTarget.historyHeadRevision,
    "rollback target historyHeadRevision",
  );
  if (history.at(-1).revision !== capturedHeadRevision) {
    throw new Error(
      `Deployment transition rollback target history head ${history.at(-1).revision} does not match captured head ${capturedHeadRevision}.`,
    );
  }

  const { source, terminalFailedSuffix } = selectStableDeployedHelmSource(history);
  if (rollbackTarget.sourceRevision !== source.revision || rollbackTarget.sourceStatus !== source.status) {
    throw new Error(
      `Deployment transition rollback target source ${rollbackTarget.sourceRevision ?? "absent"}/${JSON.stringify(rollbackTarget.sourceStatus)} does not match captured history source ${source.revision}/${JSON.stringify(source.status)}.`,
    );
  }
  if (JSON.stringify(rollbackTarget.terminalFailedSuffix) !== JSON.stringify(terminalFailedSuffix)) {
    throw new Error("Deployment transition rollback target terminalFailedSuffix does not match captured history.");
  }
  return { history, capturedHeadRevision, source, terminalFailedSuffix };
}

function reconcileCapturedTransitionHistory({
  capturedHistory,
  observedHistory,
  capturedHeadRevision,
  source,
  terminalFailedSuffix,
}) {
  const capturedByRevision = new Map(capturedHistory.map((entry) => [entry.revision, entry]));
  const observedByRevision = new Map(observedHistory.map((entry) => [entry.revision, entry]));

  for (const observedEntry of observedHistory) {
    if (observedEntry.revision > capturedHeadRevision) {
      continue;
    }
    const capturedEntry = capturedByRevision.get(observedEntry.revision);
    if (!capturedEntry) {
      throw new Error(
        `Observed Helm revision ${observedEntry.revision} was not present in the captured deployment transition history.`,
      );
    }
    const preservesStatus =
      observedEntry.status === capturedEntry.status ||
      (capturedEntry.revision === source.revision &&
        capturedEntry.status === "deployed" &&
        observedEntry.status === "superseded");
    if (!preservesStatus || observedEntry.description !== capturedEntry.description) {
      throw new Error(`Captured Helm revision ${capturedEntry.revision} moved during deployment transition.`);
    }
  }

  for (const failedEntry of terminalFailedSuffix) {
    const observedEntry = observedByRevision.get(failedEntry.revision);
    if (!observedEntry || observedEntry.status !== "failed" || observedEntry.description !== failedEntry.description) {
      throw new Error(`Captured terminal failed revision ${failedEntry.revision} moved or disappeared.`);
    }
  }
}

function performedRetryRecord(deployAttempts, options) {
  const record = assertDeployAttemptsRecord(deployAttempts);
  if (
    record.release !== (options.release ?? defaultRelease) ||
    record.namespace !== (options.namespace ?? defaultNamespace)
  ) {
    throw new Error("Deploy attempts record names another release or namespace.");
  }
  if (record.result !== "success") {
    throw new Error("Deployment transition requires a deploy attempts record whose deploy succeeded.");
  }
  return record.retry === "performed" ? record : null;
}

// A performed admission-webhook retry moves the transition's baseline from the captured
// head to the recorded pre-retry head; the record must chain from the captured target.
// Each recorded description is rebuilt from the observed history (or, for a captured
// revision pruned since, the captured target) and must match its recorded fingerprint;
// a redacted form is never compared, since different descriptions can redact alike.
function retriedDeploymentBaseline(record, captured, observedHistory) {
  const capturedByRevision = new Map(captured.history.map((entry) => [entry.revision, entry]));
  const observedByRevision = new Map(observedHistory.map((entry) => [entry.revision, entry]));
  const history = record.preRetryHistory.map(({ revision, status, descriptionSha256 }) => {
    const raw =
      observedByRevision.get(revision) ??
      (revision <= captured.capturedHeadRevision ? capturedByRevision.get(revision) : undefined);
    if (!raw || helmDescriptionFingerprint(raw.description) !== descriptionSha256) {
      throw new Error(
        `Deploy attempts record pre-retry revision ${revision} does not match an observed or captured Helm description.`,
      );
    }
    return { revision, status, description: raw.description };
  });
  const baseline = admissionRetryChain(captured, history, record.release, 3);
  if (
    !baseline?.recovered ||
    record.recovery.sourceRevision !== captured.source.revision ||
    record.recovery.resultingRevision !== baseline.recovered.revision
  ) {
    throw new Error("Deploy attempts record pre-retry history does not chain from the captured rollback target.");
  }
  return baseline;
}

// Retained captured revisions obey the retained-prefix rule, and exactly the recorded
// intermediates remain, unchanged except the pre-retry head moving deployed->superseded.
function reconcileRetriedTransitionHistory(captured, baseline, observedHistory) {
  if (!retainedCapturedHistoryIntact(captured, observedHistory)) {
    throw new Error("Captured Helm revisions moved during the retried deployment transition.");
  }
  const head = baseline.recovered.revision;
  const observed = observedHistory.filter(
    (entry) => entry.revision > captured.capturedHeadRevision && entry.revision <= head,
  );
  const unchanged =
    observed.length === baseline.intermediates.length &&
    baseline.intermediates.every((recorded, index) => {
      const entry = observed[index];
      return (
        entry.revision === recorded.revision &&
        entry.description === recorded.description &&
        (entry.status === recorded.status || (entry.revision === head && entry.status === "superseded"))
      );
    });
  if (!unchanged) {
    throw new Error("Recorded retry intermediate Helm revisions moved, disappeared, or were not recorded.");
  }
}

export async function verifyKubernetesDeploymentTransition(options = {}) {
  const captured = capturedTransitionHistory(options.rollbackTarget);
  const retryRecord = options.deployAttempts ? performedRetryRecord(options.deployAttempts, options) : null;
  const { history: capturedHistory, source, terminalFailedSuffix } = captured;
  const observedHistory = await readHelmHistory(options);
  const retried = retryRecord ? retriedDeploymentBaseline(retryRecord, captured, observedHistory) : null;
  const capturedHeadRevision = retried ? retried.recovered.revision : captured.capturedHeadRevision;
  const expectedRevision = capturedHeadRevision + 1;
  const newEntries = observedHistory.filter((entry) => entry.revision > capturedHeadRevision);
  if (newEntries.length !== 1 || newEntries[0].revision !== expectedRevision) {
    throw new Error(
      `Deployment transition expected only revision ${expectedRevision}; observed ${newEntries.map((entry) => entry.revision).join(", ") || "none"}.`,
    );
  }
  if (retried) {
    reconcileRetriedTransitionHistory(captured, retried, observedHistory);
  } else {
    reconcileCapturedTransitionHistory({
      capturedHistory,
      observedHistory,
      capturedHeadRevision,
      source,
      terminalFailedSuffix,
    });
  }

  const resultingHead = newEntries[0];
  if (resultingHead.status !== "deployed") {
    throw new Error(
      `Deployment transition requires resulting Helm revision ${resultingHead.revision} to have status "deployed"; observed ${JSON.stringify(resultingHead.status)}.`,
    );
  }

  return {
    schemaVersion: PLATFORM_KUBERNETES_DEPLOYMENT_TRANSITION_VERSION,
    checkedAt: options.checkedAt ?? new Date().toISOString(),
    release: options.release ?? defaultRelease,
    namespace: options.namespace ?? defaultNamespace,
    capturedHeadRevision,
    resultingHeadRevision: resultingHead.revision,
    capturedHistory: (retried ? retried.history : capturedHistory).map((entry) => ({ ...entry })),
    observedHistory,
  };
}

function expectedRollbackImageIdentity(options) {
  const registryName = requiredOption(options.registryName, "registryName");
  const repository = requiredOption(options.repository, "repository");
  const tag = requiredOption(options.tag, "tag");
  const digest = requiredSha256Digest(options.digest, "digest");
  return {
    registry: "registry.digitalocean.com",
    registryName,
    repository,
    tag,
    digest,
    imageRef: platformImageReference({ registryName, repository, tag, digest }),
  };
}

function platformImageIdentityFromValues(values) {
  const image = values?.global?.image;
  if (!image || typeof image !== "object") {
    throw new Error("Helm values do not contain global.image.");
  }
  const registry = requiredOption(image.registry, "global.image.registry");
  const registryName = requiredOption(image.registryName, "global.image.registryName");
  const repository = requiredOption(image.repository, "global.image.repository");
  const tag = requiredOption(image.tag, "global.image.tag");
  const digest = requiredSha256Digest(image.digest, "global.image.digest");
  return {
    registry,
    registryName,
    repository,
    tag,
    digest,
    imageRef: `${registry}/${registryName}/${repository}@${digest}`,
  };
}

function assertPlatformImageIdentity(observed, expected, label) {
  for (const field of ["registry", "registryName", "repository", "tag", "digest", "imageRef"]) {
    if (observed[field] !== expected[field]) {
      throw new Error(
        `${label} ${field} ${JSON.stringify(observed[field])} does not match captured rollback identity ${JSON.stringify(expected[field])}.`,
      );
    }
  }
}

function assertCapturedRollbackImageIdentity(observed, expected, label, options) {
  for (const field of ["registry", "registryName", "repository", "tag"]) {
    if (observed[field] !== expected[field]) {
      throw new Error(
        `${label} ${field} ${JSON.stringify(observed[field])} does not match captured rollback identity ${JSON.stringify(expected[field])}.`,
      );
    }
  }

  if (observed.digest === expected.digest) {
    if (observed.imageRef !== expected.imageRef) {
      throw new Error(
        `${label} imageRef ${JSON.stringify(observed.imageRef)} does not match captured rollback identity ${JSON.stringify(expected.imageRef)}.`,
      );
    }
    return {
      kind: "exact-digest",
      digest: observed.digest,
    };
  }

  const platform = requiredOption(options.platform, "platform");
  if (platform !== productionImagePlatform) {
    throw new Error(`platform must select the production image platform ${productionImagePlatform}.`);
  }
  const rawIndex = options.indexManifest ?? readFileSync(requiredOption(options.indexManifestPath, "index-manifest"));
  const indexBytes = Buffer.isBuffer(rawIndex) ? rawIndex : Buffer.from(String(rawIndex), "utf8");
  const actualIndexDigest = `sha256:${createHash("sha256").update(indexBytes).digest("hex")}`;
  if (actualIndexDigest !== expected.digest) {
    throw new Error(
      `Captured OCI index bytes digest ${JSON.stringify(actualIndexDigest)} does not match captured rollback identity ${JSON.stringify(expected.digest)}.`,
    );
  }

  const index = parseJsonCommandOutput(indexBytes.toString("utf8"), "captured OCI index manifest");
  return assertOciIndexPlatformManifestMembership({
    index,
    indexDigest: expected.digest,
    manifestDigest: observed.digest,
    platform,
    label,
  });
}

export function assertOciIndexPlatformManifestMembership(options = {}) {
  const indexDigest = requiredSha256Digest(options.indexDigest, "indexDigest");
  const manifestDigest = requiredSha256Digest(options.manifestDigest, "manifestDigest");
  const platform = parseOciPlatform(requiredOption(options.platform, "platform"));
  const index = options.index;
  if (!index || typeof index !== "object" || Array.isArray(index)) {
    throw new Error("Captured OCI index manifest must be a JSON object.");
  }
  if (index.schemaVersion !== 2) {
    throw new Error("Captured OCI index manifest schemaVersion must be 2.");
  }
  if (
    !["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"].includes(
      index.mediaType,
    )
  ) {
    throw new Error(`Captured OCI index manifest mediaType ${JSON.stringify(index.mediaType)} is not an image index.`);
  }
  if (!Array.isArray(index.manifests) || index.manifests.length === 0) {
    throw new Error("Captured OCI index manifest must contain manifest descriptors.");
  }

  const platformMembers = index.manifests.filter((descriptor, indexPosition) => {
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
      throw new Error(`Captured OCI index descriptor ${indexPosition} must be an object.`);
    }
    requiredSha256Digest(descriptor.digest, `captured OCI index descriptor ${indexPosition} digest`);
    const descriptorPlatform = descriptor.platform;
    if (!descriptorPlatform || typeof descriptorPlatform !== "object" || Array.isArray(descriptorPlatform)) {
      return false;
    }
    const descriptorVariant = String(descriptorPlatform.variant ?? "")
      .trim()
      .toLowerCase();
    return (
      String(descriptorPlatform.os ?? "")
        .trim()
        .toLowerCase() === platform.os &&
      String(descriptorPlatform.architecture ?? "")
        .trim()
        .toLowerCase() === platform.architecture &&
      descriptorVariant === platform.variant
    );
  });
  if (platformMembers.length !== 1) {
    throw new Error(
      `Captured OCI index ${indexDigest} must contain exactly one ${platform.value} manifest; observed ${platformMembers.length}.`,
    );
  }

  const selectedMember = platformMembers[0];
  if (
    !["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].includes(
      selectedMember.mediaType,
    )
  ) {
    throw new Error(
      `Captured OCI index ${indexDigest} ${platform.value} member mediaType ${JSON.stringify(selectedMember.mediaType)} is not an image manifest.`,
    );
  }
  const selectedDigest = requiredSha256Digest(selectedMember.digest, `${platform.value} manifest digest`);
  if (selectedDigest !== manifestDigest) {
    throw new Error(
      `${options.label ?? "Observed image"} digest ${JSON.stringify(manifestDigest)} is not the ${platform.value} manifest ${JSON.stringify(selectedDigest)} in captured OCI index ${JSON.stringify(indexDigest)}.`,
    );
  }
  return {
    kind: "oci-index-platform-member",
    indexDigest,
    platform: platform.value,
    manifestDigest,
  };
}

function parseOciPlatform(value) {
  const parts = String(value).trim().toLowerCase().split("/");
  if ((parts.length !== 2 && parts.length !== 3) || parts.some((part) => !/^[a-z0-9][a-z0-9._-]*$/.test(part))) {
    throw new Error("platform must use os/architecture or os/architecture/variant.");
  }
  const [os, architecture, variant = ""] = parts;
  return {
    os,
    architecture,
    variant,
    value: [os, architecture, variant].filter(Boolean).join("/"),
  };
}

async function readHelmHistory(options) {
  const result = await runProcess({
    command: options.helmPath ?? "helm",
    args: buildHelmHistoryArgs(options),
    spawn: options.spawn,
    captureOutput: true,
  });
  const history = parseJsonCommandOutput(result.stdout, "Helm history");
  if (!Array.isArray(history) || history.length === 0) {
    throw new Error("Helm history must contain at least one revision.");
  }
  const normalized = history
    .map((entry, index) => {
      if (!entry || typeof entry !== "object") {
        throw new Error(`Helm history entry ${index} must be an object.`);
      }
      if (options.includeHistoryMetadata && typeof entry.updated !== "string") {
        throw new Error(`Helm history entry ${index} updated must be a string.`);
      }
      return {
        revision: positiveHelmRevision(entry.revision, `Helm history entry ${index} revision`),
        status: requiredOption(
          String(entry.status ?? "")
            .trim()
            .toLowerCase(),
          `Helm history entry ${index} status`,
        ),
        description: String(entry.description ?? "").trim(),
        ...(options.includeHistoryMetadata
          ? {
              updated: requiredOption(String(entry.updated ?? "").trim(), `Helm history entry ${index} updated`),
              chart: String(entry.chart ?? "").trim(),
              appVersion: String(entry.app_version ?? "").trim(),
            }
          : {}),
      };
    })
    .sort((left, right) => left.revision - right.revision);
  const revisions = new Set(normalized.map((entry) => entry.revision));
  if (revisions.size !== normalized.length) {
    throw new Error("Helm history contains duplicate revisions.");
  }
  return normalized;
}

export function buildCurrentHelmValuesArgs(options = {}) {
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  return ["get", "values", release, "--namespace", namespace, "--all", "--output", "json"];
}

async function readCurrentHelmValues(options) {
  const result = await runProcess({
    command: options.helmPath ?? "helm",
    args: buildCurrentHelmValuesArgs(options),
    spawn: options.spawn,
    captureOutput: true,
  });
  const values = parseJsonCommandOutput(result.stdout, "Helm values for the current release");
  if (!values || typeof values !== "object" || Array.isArray(values) || !values.components) {
    throw new Error("Helm values for the current release must be a JSON object with components.");
  }
  return values;
}

async function readHelmRevisionValues(options) {
  const result = await runProcess({
    command: options.helmPath ?? "helm",
    args: buildHelmValuesArgs(options),
    spawn: options.spawn,
    captureOutput: true,
  });
  const values = parseJsonCommandOutput(result.stdout, `Helm values for revision ${options.revision}`);
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error(`Helm values for revision ${options.revision} must be a JSON object.`);
  }
  return values;
}

async function readApplicationWorkloadIdentities(options) {
  const result = await runProcess({
    command: options.kubectlPath ?? "kubectl",
    args: buildApplicationWorkloadIdentityArgs(options),
    spawn: options.spawn,
    captureOutput: true,
  });
  const list = parseJsonCommandOutput(result.stdout, "application workload inventory");
  if (!list || !Array.isArray(list.items)) {
    throw new Error("Application workload inventory must contain an items array.");
  }

  const expected = expectedPersistentApplicationWorkloads(options.values, options.release ?? defaultRelease);
  if (options.refuseWorkloadsOutsideRevision) {
    assertNoWorkloadsOutsideRevision(list.items, expected, options);
  }
  const declaredComponents = new Set(
    Object.entries(options.values?.components ?? {})
      .filter(([, component]) => component?.enabled)
      .map(([component]) => component),
  );
  const observed = list.items
    .filter((item) => !Object.hasOwn(item?.metadata?.annotations ?? {}, "helm.sh/hook"))
    .filter((item) => declaredComponents.has(item?.metadata?.labels?.["app.kubernetes.io/component"]))
    .map(normalizeWorkloadIdentity)
    .sort(compareWorkloadIdentity);
  const expectedKeys = expected.map(workloadIdentityKey).sort();
  const observedKeys = observed.map(workloadIdentityKey).sort();
  if (JSON.stringify(observedKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error(
      `Application workload inventory does not match the Helm revision; expected ${expectedKeys.join(", ") || "none"}, observed ${observedKeys.join(", ") || "none"}.`,
    );
  }
  if (observed.length === 0) {
    throw new Error("Application workload inventory is empty.");
  }

  for (const workload of observed) {
    if (workload.images.length === 0) {
      throw new Error(`${workload.kind}/${workload.name} has no container image identities.`);
    }
    const primaryImages = workload.images.filter(
      (image) => image.containerType === "application" && image.container === workload.component,
    );
    if (primaryImages.length !== 1) {
      throw new Error(
        `${workload.kind}/${workload.name} must expose exactly one canonical ${workload.component} application container; observed ${primaryImages.length}.`,
      );
    }
    const component = options.values.components[workload.component];
    const expectedImageRef = Object.hasOwn(component, "image")
      ? requiredOption(component.image, `components.${workload.component}.image`)
      : options.expectedImageRef;
    if (Object.hasOwn(component, "image")) {
      requiredSha256Digest(
        parsePlatformImageRef(expectedImageRef).digest,
        `components.${workload.component}.image digest`,
      );
    }
    if (primaryImages[0].image !== expectedImageRef) {
      throw new Error(
        `${workload.kind}/${workload.name} container ${primaryImages[0].container} image ${primaryImages[0].image} does not match ${expectedImageRef}.`,
      );
    }
  }
  return observed;
}

// The bootstrap hook scales platform-worker to 0 and leaves the next resource patch to scale it back, and
// `kubectl rollout status` accepts a Deployment that asks for 0 replicas. Read both sides explicitly.
async function readApplicationWorkloadReplicas(options) {
  const result = await runProcess({
    command: options.kubectlPath ?? "kubectl",
    args: buildApplicationWorkloadIdentityArgs(options),
    spawn: options.spawn,
    captureOutput: true,
  });
  const list = parseJsonCommandOutput(result.stdout, "application workload replicas");
  if (!list || !Array.isArray(list.items)) {
    throw new Error("Application workload replicas must contain an items array.");
  }
  return Object.entries(options.values?.components ?? {})
    .filter(([, component]) => component?.enabled && ["service", "worker"].includes(component.kind))
    .map(([component, { autoscaling, replicas }]) => {
      if (autoscaling?.enabled) {
        throw new Error(`Component '${component}' is autoscaled, so its release does not fix a replica count.`);
      }
      if (!Number.isInteger(replicas) || replicas < 0) {
        throw new Error(`Component '${component}' has no fixed replica count in its Helm revision.`);
      }
      const name = kubernetesComponentName(options.release ?? defaultRelease, component);
      const item = list.items.find(
        (candidate) => ["Deployment", "Rollout"].includes(candidate?.kind) && candidate.metadata?.name === name,
      );
      if (!item) {
        throw new Error(`Application workload ${name} is absent from the replica inventory.`);
      }
      return {
        kind: item.kind,
        name,
        releaseReplicas: replicas,
        desiredReplicas: item.spec?.replicas ?? null,
        readyReplicas: item.status?.readyReplicas ?? 0,
      };
    });
}

// A workload that the source revision does not have shows that a later release already changed the cluster,
// even when every workload the source does have still runs its image.
function assertNoWorkloadsOutsideRevision(items, expected, options) {
  const known = new Set(expected.map(workloadIdentityKey));
  if (options.values?.observability?.enabled) {
    known.add(`Deployment/${kubernetesComponentName(options.release ?? defaultRelease, "observability-cluster")}`);
  }
  const outside = items
    .filter((item) => !Object.hasOwn(item?.metadata?.annotations ?? {}, "helm.sh/hook"))
    .map((item) => `${item?.kind}/${item?.metadata?.name}`)
    .filter((key) => !known.has(key))
    .sort();
  if (outside.length > 0) {
    throw new Error(`Live workloads do not exist in Helm revision ${options.sourceRevision}: ${outside.join(", ")}.`);
  }
}

function assertWorkloadReplicasRestored(workloads, sourceRevision) {
  const unrestored = workloads.filter(
    ({ releaseReplicas, desiredReplicas, readyReplicas }) =>
      desiredReplicas !== releaseReplicas || readyReplicas < releaseReplicas,
  );
  if (unrestored.length > 0) {
    throw new Error(
      `Workloads do not have the replicas of Helm revision ${sourceRevision}: ${unrestored
        .map(
          ({ name, releaseReplicas, desiredReplicas, readyReplicas }) =>
            `${name} needs ${releaseReplicas}, asks for ${desiredReplicas} and has ${readyReplicas} ready`,
        )
        .join("; ")}.`,
    );
  }
}

function expectedPersistentApplicationWorkloads(values, release) {
  const workloads = [];
  for (const [componentName, component] of Object.entries(values?.components ?? {})) {
    if (!component?.enabled) {
      continue;
    }
    const name = kubernetesComponentName(release, componentName);
    if (component.kind === "service" || component.kind === "worker") {
      workloads.push({
        kind: component.kind === "service" && component.rollout?.enabled ? "Rollout" : "Deployment",
        name,
      });
    } else if (component.kind === "job" && !component.job?.hook?.enabled) {
      workloads.push({ kind: "Job", name });
    }
  }
  return workloads.sort(compareWorkloadIdentity);
}

function normalizeWorkloadIdentity(item) {
  const kind = requiredOption(item?.kind, "workload kind");
  const name = requiredOption(item?.metadata?.name, "workload name");
  const podSpec = item?.spec?.template?.spec;
  if (!podSpec || typeof podSpec !== "object") {
    throw new Error(`${kind}/${name} does not contain spec.template.spec.`);
  }
  const images = [
    ...(podSpec.initContainers ?? []).map((container) => ({
      container: requiredOption(container?.name, `${kind}/${name} init container name`),
      containerType: "init",
      image: requiredOption(container?.image, `${kind}/${name} init container image`),
    })),
    ...(podSpec.containers ?? []).map((container) => ({
      container: requiredOption(container?.name, `${kind}/${name} container name`),
      containerType: "application",
      image: requiredOption(container?.image, `${kind}/${name} container image`),
    })),
  ].sort((left, right) =>
    `${left.containerType}/${left.container}`.localeCompare(`${right.containerType}/${right.container}`, "en"),
  );
  return {
    kind,
    name,
    component: requiredOption(
      item?.metadata?.labels?.["app.kubernetes.io/component"],
      `${kind}/${name} component label`,
    ),
    images,
  };
}

function compareWorkloadIdentity(left, right) {
  return workloadIdentityKey(left).localeCompare(workloadIdentityKey(right), "en");
}

function workloadIdentityKey(workload) {
  return `${workload.kind}/${workload.name}`;
}

function parseJsonCommandOutput(stdout, label) {
  try {
    return JSON.parse(String(stdout ?? ""));
  } catch (error) {
    throw new Error(`${label} did not return valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertHelmHistoryUnchanged(before, after, phase) {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error(`Helm history moved during ${phase}; refusing ambiguous rollback evidence.`);
  }
}

function withoutWorkloads(workloads, names) {
  return Object.fromEntries(
    Object.entries(workloads).map(([kind, items]) => [kind, items.filter((name) => !names.has(name))]),
  );
}

export async function deployPlatformToKubernetes(options = {}) {
  const helmPath = options.helmPath ?? "helm";
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const droppedPilots = droppedAdvisoryCortenPilots(options);
  for (const component of droppedPilots) {
    console.error(`Warning: no image was given for the advisory Corten pilot ${component}; deploying it disabled.`);
  }
  const release = options.release ?? defaultRelease;
  const droppedWorkloads = new Set(droppedPilots.map((component) => kubernetesComponentName(release, component)));
  const workloads = options.workloads ?? withoutWorkloads(platformKubernetesWorkloads(options), droppedWorkloads);

  // Previews reference the shared *.preview.chasesets.com wildcard secret, so
  // it must exist in this namespace before the Helm deploy creates the
  // Ingress that points at it. Staging/production keep their existing
  // per-environment cert-manager-issued certificate and never copy anything
  // here.
  if ((options.envOverrides ?? {}).DEPLOYMENT_ENVIRONMENT === "preview") {
    await copyPreviewWildcardTlsSecret({
      namespace: options.namespace ?? defaultNamespace,
      kubectlPath,
      spawn: options.spawn,
    });
  }

  const upgradeArgs = buildHelmUpgradeArgs(options);
  if (options.onAttempts || options.admissionRetryRollbackTarget) {
    await upgradeWithAdmissionRetry({ ...options, helmPath, kubectlPath }, upgradeArgs);
  } else {
    await runProcess({ command: helmPath, args: upgradeArgs, spawn: options.spawn });
  }
  await waitForPlatformWorkloads({ ...options, kubectlPath, workloads, acceptedRolloutPhases: ["Paused", "Healthy"] });

  return buildDeploymentEvidence({
    ...options,
    action: "deploy",
    result: "success",
    workloads,
  });
}

const nativeSchemaLookMark = "[native-schema-look] ";
const nativeSeedMark = "[native-seed] ";
const nativeBootstrapMark = "[bootstrap] ";
const nativeSchemaMarks = [nativeSchemaLookMark, "[native-schema-apply] ", nativeSeedMark, nativeBootstrapMark];
const nativeSchemaLookMaxLines = 100;
const nativeSchemaLookMaxLineLength = 500;

/**
 * Says what the native schema bootstrap found beside the TypeScript one, and what it applied before it where a setting
 * asks for that (native-schema-look.ts in platform-api), and what the native seed still missed after it
 * (native-seed.ts). Where the Job runs without TypeScript, there is nothing to compare, and it says what it did.
 * The Job's log is all there is of it, and the log is public, so only its own lines are repeated.
 * Nothing that goes wrong here is a reason to fail a release that is already serving.
 */
export async function tellNativeSchemaLook(options = {}) {
  const say = options.say ?? ((line) => console.error(line));
  const warn = (text, title = "Native schema look") => say(`::warning title=${title}::${text.replaceAll("%", "%25")}`);
  const job = kubernetesComponentName(options.release ?? defaultRelease, "platform-bootstrap");
  const read = await runProcess({
    command: options.kubectlPath ?? "kubectl",
    args: ["logs", `job/${job}`, "--namespace", options.namespace ?? defaultNamespace, "--request-timeout=30s"],
    spawn: options.spawn,
    captureOutput: true,
    allowFailure: true,
  });
  const lines = (read.stdout ?? "")
    .split(/\r?\n/)
    .filter((line) => nativeSchemaMarks.some((mark) => line.startsWith(mark)))
    .map((line) => line.slice(0, nativeSchemaLookMaxLineLength));
  for (const line of lines.slice(0, nativeSchemaLookMaxLines)) say(line);
  const whole = lines.filter((line) => line.startsWith(nativeBootstrapMark)).at(-1);
  if (whole) {
    if (!/^\[bootstrap\] done after \d+ ms\.$/u.test(whole))
      warn(`the log of ${job} does not say that it ended well. ${whole}`);
    return;
  }
  const seeds = lines.filter((line) => line.startsWith(nativeSeedMark));
  const problems = lines.filter((line) => / problem: /.test(line) && !seeds.includes(line));
  const unfinished = ["before", "after"].filter(
    (moment) => !lines.some((line) => line.startsWith(`${nativeSchemaLookMark}${moment} done: `)),
  );
  if (problems.length > 0) warn(`${problems.length} problems. The first: ${problems[0]}`);
  const seeded = seeds.at(-1) ?? `the log of ${job} has no line of it.`;
  if (![`${nativeSeedMark}done: nothing was missing.`, `${nativeSeedMark}off.`].includes(seeded))
    warn(`it missed something after the TypeScript seeds, or did not finish. ${seeded}`, "Native seed");
  if (lines.includes(`${nativeSchemaLookMark}off.`)) return;
  if (unfinished.length > 0) warn(`the log of ${job} has no finished look ${unfinished.join(" and ")} the bootstrap.`);
}

// The DOKS control plane can briefly lose its konnectivity bridge to an admission
// webhook mid-upgrade. Production then restores the captured source with the exact
// workflow rollback, waits for two consecutive server dry-run admissions inside one
// fixed monotonic window, and retries the identical upgrade once.
const admissionProbeIntervalMs = 10_000;
const admissionProbeWindowMs = 180_000;
const admissionProbeRequiredSuccesses = 2;
const helmUpgradeStderrTailBytes = 64 * 1024;
const admissionRetryRefusals = new Set([
  "not-transient",
  "retry-not-eligible",
  "history-unexpected",
  "probe-deadline",
  "recovery-failed",
  "helm-operation-active",
  "baseline-unexpected",
]);
const systemClock = {
  now: () => performance.now(),
  isoNow: () => new Date().toISOString(),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (timer) => clearTimeout(timer),
};

export function buildAdmissionProbeArgs(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const certificate = buildDoksIngressValues({ env: options.env ?? {}, environment: "production" }).tls.secretName;
  return [
    "annotate",
    `certificate/${certificate}`,
    `chasesets.com/admission-probe=${requiredOption(options.probedAt, "probedAt")}`,
    "--namespace",
    namespace,
    "--overwrite",
    "--dry-run=server",
    "--request-timeout=10s",
  ];
}

async function upgradeWithAdmissionRetry(options, args) {
  const record = {
    schemaVersion: PLATFORM_KUBERNETES_DEPLOY_ATTEMPTS_VERSION,
    release: options.release ?? defaultRelease,
    namespace: options.namespace ?? defaultNamespace,
    result: "failure",
    retry: "not-needed",
    refusal: null,
    attempts: [],
    probeSamples: [],
    recovery: null,
    preRetryHistory: null,
  };
  const finish = async (result) => {
    record.result = result;
    await options.onAttempts?.(assertDeployAttemptsRecord(structuredClone(record)));
  };

  let originalError;
  try {
    await runHelmUpgradeAttempt(options, args, record);
  } catch (error) {
    originalError = error;
  }
  if (!originalError) {
    return finish("success");
  }
  record.refusal = await admitAdmissionRetry(options, record);
  if (record.refusal) {
    record.retry = "refused";
    await finish("failure");
    throw originalError;
  }

  record.retry = "performed";
  try {
    await runHelmUpgradeAttempt(options, args, record);
  } catch (error) {
    await finish("failure");
    throw error;
  }
  return finish("success");
}

async function runHelmUpgradeAttempt(options, args, record) {
  const attempt = {
    attempt: record.attempts.length + 1,
    result: "failure",
    admissionWebhookTransient: null,
    admissionWebhookTransientCode: null,
  };
  record.attempts.push(attempt);
  try {
    // Helm's stderr still reaches the job log; only a bounded tail stays in memory.
    await runProcess({
      command: options.helmPath,
      args,
      spawn: options.spawn,
      teeStderr: options.stderrSink ?? process.stderr,
      stderrTailBytes: helmUpgradeStderrTailBytes,
    });
  } catch (error) {
    // Recognized once, on the complete original error, before any retry decision; the
    // code keeps that recognition when the bounded line loses its `No agent available`.
    attempt.admissionWebhookTransient = classifyAdmissionWebhookTransient(error?.stderr);
    attempt.admissionWebhookTransientCode =
      attempt.admissionWebhookTransient === null ? null : ADMISSION_WEBHOOK_TRANSIENT_CODE;
    throw error;
  }
  attempt.result = "success";
}

// Returns the refusal code, or null once the retry is admitted. Nothing here retries a
// stage; any unexpected state refuses and the caller rethrows the original error.
async function admitAdmissionRetry(options, record) {
  if (record.attempts[0].admissionWebhookTransientCode === null) {
    return "not-transient";
  }
  const rollbackTarget = options.admissionRetryRollbackTarget;
  if (!rollbackTarget) {
    return "retry-not-eligible";
  }
  let captured;
  let admitted;
  try {
    captured = capturedTransitionHistory(rollbackTarget);
    admitted = admissionRetryChain(captured, await readHelmHistory(options), record.release, 2);
  } catch {
    return "history-unexpected";
  }
  if (!admitted) {
    return "history-unexpected";
  }
  if (!(await awaitAdmissionWebhookReachable(options, record))) {
    return "probe-deadline";
  }

  const sourceRevision = captured.source.revision;
  if (admitted.recovered) {
    record.recovery = { sourceRevision, resultingRevision: admitted.recovered.revision, rolledBack: false };
  } else {
    // Helm's atomic rollback targets the newest deployed or superseded revision, which is
    // the failed candidate here, so the source is restored exactly first.
    const rollback = await rollbackPlatformOnKubernetes({
      ...options,
      revision: sourceRevision,
      rollbackTarget,
      releaseExists: true,
      expectedPreRollbackHistory: admitted.history,
    });
    record.recovery = {
      sourceRevision,
      resultingRevision: rollback.rollbackIdentity?.resultingRevision ?? null,
      rolledBack: true,
    };
    if (rollback.result !== "success") {
      return "recovery-failed";
    }
  }
  try {
    assertNoActiveHelmOperation(await readHelmOperationCensus(options));
  } catch {
    return "helm-operation-active";
  }

  const expectedIntermediates = admitted.recovered
    ? admitted.intermediates
    : [
        ...admitted.intermediates,
        {
          revision: record.recovery.resultingRevision,
          status: "deployed",
          description: `Rollback to ${sourceRevision}`,
        },
      ];
  let baseline;
  try {
    baseline = admissionRetryChain(captured, await readHelmHistory(options), record.release, 3);
  } catch {
    return "baseline-unexpected";
  }
  if (
    !baseline?.recovered ||
    canonicalJson(compactHelmHistory(baseline.intermediates)) !==
      canonicalJson(compactHelmHistory(expectedIntermediates))
  ) {
    return "baseline-unexpected";
  }
  record.preRetryHistory = fingerprintHelmHistory(baseline.history);
  return null;
}

// Two consecutive successful server dry-run admissions of the release's own Certificate,
// both completing before one monotonic deadline that also bounds every child and sleep.
async function awaitAdmissionWebhookReachable(options, record) {
  const clock = options.clock ?? systemClock;
  const startedAt = clock.now();
  const deadline = startedAt + admissionProbeWindowMs;
  let consecutiveSuccesses = 0;
  while (clock.now() < deadline) {
    let outcome;
    try {
      await runProcess({
        command: options.kubectlPath ?? "kubectl",
        args: buildAdmissionProbeArgs({ ...options, probedAt: clock.isoNow() }),
        spawn: options.spawn,
        captureOutput: true,
        deadline: { clock, at: deadline },
      });
      outcome = "success";
    } catch (error) {
      outcome = error instanceof ProcessDeadlineError ? "timeout" : "failure";
    }
    if (clock.now() >= deadline) {
      outcome = "timeout";
    }
    record.probeSamples.push({ outcome, elapsedMs: Math.round(clock.now() - startedAt) });
    if (outcome === "timeout") {
      return false;
    }
    consecutiveSuccesses = outcome === "success" ? consecutiveSuccesses + 1 : 0;
    if (consecutiveSuccesses === admissionProbeRequiredSuccesses) {
      return true;
    }
    await new Promise((resolve) =>
      clock.setTimeout(resolve, Math.min(admissionProbeIntervalMs, deadline - clock.now())),
    );
  }
  return false;
}

// Retained-prefix rule: Helm's history limit may prune only a contiguous oldest prefix of
// the captured history, never the source (and so never the terminal failed suffix after
// it); every retained captured revision keeps its description and status, except that
// the source may move from deployed to superseded.
function retainedCapturedHistoryIntact(captured, history) {
  const retained = history.filter((entry) => entry.revision <= captured.capturedHeadRevision);
  const pruned = captured.history.length - retained.length;
  if (pruned < 0 || captured.history.slice(0, pruned).some((entry) => entry.revision >= captured.source.revision)) {
    return false;
  }
  return captured.history.slice(pruned).every((entry, index) => {
    const observed = retained[index];
    return (
      observed.revision === entry.revision &&
      observed.description === entry.description &&
      (observed.status === entry.status ||
        (entry.revision === captured.source.revision &&
          entry.status === "deployed" &&
          observed.status === "superseded"))
    );
  });
}

// The intact retained history plus, after the captured head H, the failed upgrade H+1,
// an optional failed atomic rollback, and an optional deployed `Rollback to <source>`
// that ends the chain. Returns null for any other history.
function admissionRetryChain(captured, history, release, maxIntermediates) {
  if (
    history.some((entry) => entry.status.startsWith("pending-")) ||
    !retainedCapturedHistoryIntact(captured, history)
  ) {
    return null;
  }
  const intermediates = history.filter((entry) => entry.revision > captured.capturedHeadRevision);
  if (
    intermediates.length < 1 ||
    intermediates.length > maxIntermediates ||
    intermediates.some((entry, index) => entry.revision !== captured.capturedHeadRevision + 1 + index)
  ) {
    return null;
  }
  const [upgrade, ...rest] = intermediates;
  if (
    !upgrade.description.startsWith(`Upgrade "${release}" failed`) ||
    !["failed", "superseded"].includes(upgrade.status)
  ) {
    return null;
  }
  const last = rest.at(-1);
  const recovered =
    last?.status === "deployed" && last.description === `Rollback to ${captured.source.revision}` ? last : null;
  const failedRollbacks = recovered ? rest.slice(0, -1) : rest;
  if (
    failedRollbacks.length > 1 ||
    failedRollbacks.some(
      (entry) => entry.status !== "failed" || !entry.description.startsWith(`Rollback "${release}" failed: `),
    )
  ) {
    return null;
  }
  return { history, intermediates, recovered };
}

const deployAttemptsKeys = [
  "attempts",
  "namespace",
  "preRetryHistory",
  "probeSamples",
  "recovery",
  "refusal",
  "release",
  "result",
  "retry",
  "schemaVersion",
];

function assertDeployAttemptsShape(condition, reason) {
  if (!condition) {
    throw new Error(`Deploy attempts record ${reason}.`);
  }
}

function hasExactKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())
  );
}

// Closed platform-kubernetes-deploy-attempts/v1: one terminal result, at most two
// attempts, and no text except each attempt's bounded admission transient line, paired
// with its closed recognition code; the pre-retry history keeps descriptions only as
// fingerprints.
export function assertDeployAttemptsRecord(record) {
  assertDeployAttemptsShape(hasExactKeys(record, deployAttemptsKeys), "must contain exactly its v1 fields");
  assertDeployAttemptsShape(
    record.schemaVersion === PLATFORM_KUBERNETES_DEPLOY_ATTEMPTS_VERSION,
    `schemaVersion must be ${PLATFORM_KUBERNETES_DEPLOY_ATTEMPTS_VERSION}`,
  );
  assertDeployAttemptsShape(
    [record.release, record.namespace].every((value) => typeof value === "string" && value !== ""),
    "must name its release and namespace",
  );
  const { attempts } = record;
  assertDeployAttemptsShape(
    Array.isArray(attempts) &&
      attempts.length >= 1 &&
      attempts.length <= 2 &&
      attempts.every(
        (attempt, index) =>
          hasExactKeys(attempt, ["admissionWebhookTransient", "admissionWebhookTransientCode", "attempt", "result"]) &&
          attempt.attempt === index + 1 &&
          ["success", "failure"].includes(attempt.result) &&
          hasAdmissionWebhookTransientPair(attempt) &&
          (index === attempts.length - 1 || attempt.result === "failure"),
      ),
    "must contain one or two closed attempts that end at the first success",
  );
  assertDeployAttemptsShape(record.result === attempts.at(-1).result, "result must be its last attempt's result");
  assertDeployAttemptsShape(
    Array.isArray(record.probeSamples) &&
      record.probeSamples.length <= Math.ceil(admissionProbeWindowMs / admissionProbeIntervalMs) + 1 &&
      record.probeSamples.every(
        (sample) =>
          hasExactKeys(sample, ["elapsedMs", "outcome"]) &&
          ["success", "failure", "timeout"].includes(sample.outcome) &&
          Number.isSafeInteger(sample.elapsedMs) &&
          sample.elapsedMs >= 0,
      ),
    "probeSamples must be bounded closed outcomes",
  );
  assertDeployAttemptsShape(
    record.recovery === null ||
      (hasExactKeys(record.recovery, ["resultingRevision", "rolledBack", "sourceRevision"]) &&
        Number.isSafeInteger(record.recovery.sourceRevision) &&
        record.recovery.sourceRevision > 0 &&
        (record.recovery.resultingRevision === null ||
          (Number.isSafeInteger(record.recovery.resultingRevision) &&
            record.recovery.resultingRevision > record.recovery.sourceRevision)) &&
        typeof record.recovery.rolledBack === "boolean"),
    "recovery must be null or closed revisions",
  );
  assertDeployAttemptsShape(
    record.preRetryHistory === null ||
      (Array.isArray(record.preRetryHistory) &&
        record.preRetryHistory.length > 0 &&
        record.preRetryHistory.every(
          (entry, index) =>
            hasExactKeys(entry, ["descriptionSha256", "revision", "status"]) &&
            Number.isSafeInteger(entry.revision) &&
            entry.revision > (index === 0 ? 0 : record.preRetryHistory[index - 1].revision) &&
            typeof entry.status === "string" &&
            entry.status !== "" &&
            entry.status === entry.status.trim().toLowerCase() &&
            typeof entry.descriptionSha256 === "string" &&
            helmDescriptionFingerprintPattern.test(entry.descriptionSha256),
        )),
    "preRetryHistory must be null or closed, strictly increasing revisions with normalized statuses and description fingerprints",
  );
  const performed = record.retry === "performed";
  assertDeployAttemptsShape(
    (record.retry === "not-needed" &&
      attempts.length === 1 &&
      record.result === "success" &&
      record.refusal === null &&
      record.probeSamples.length === 0 &&
      record.recovery === null &&
      record.preRetryHistory === null) ||
      (record.retry === "refused" &&
        attempts.length === 1 &&
        record.result === "failure" &&
        admissionRetryRefusals.has(record.refusal) &&
        (record.refusal === "not-transient") === (attempts[0].admissionWebhookTransientCode === null) &&
        record.preRetryHistory === null) ||
      (performed &&
        attempts.length === 2 &&
        attempts[0].admissionWebhookTransientCode === ADMISSION_WEBHOOK_TRANSIENT_CODE &&
        record.refusal === null &&
        record.recovery?.resultingRevision != null &&
        record.preRetryHistory !== null),
    "retry, refusal, recovery and preRetryHistory must agree",
  );
  return record;
}

export async function reconcileManagedPostgresCaOnKubernetes(options = {}) {
  const helmPath = options.helmPath ?? "helm";
  const kubectlPath = options.kubectlPath ?? "kubectl";
  // The upgrade reuses the live release's values, so wait for that release's workloads, not the values
  // files': a component the last deploy rendered disabled has no workload.
  const workloads =
    options.workloads ??
    platformKubernetesWorkloads({ ...options, values: await readCurrentHelmValues({ ...options, helmPath }) });
  await runProcess({
    command: helmPath,
    args: buildManagedPostgresCaReconcileArgs(options),
    spawn: options.spawn,
  });
  await waitForPlatformWorkloads({
    ...options,
    kubectlPath,
    workloads,
    acceptedRolloutPhases: ["Paused", "Healthy"],
  });
  return buildDeploymentEvidence({
    ...options,
    action: "managed-postgres-ca-reconcile",
    result: "success",
    workloads,
  });
}

export function buildScenarioSeedJobManifest(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const image = platformImageReference(parsePlatformImageRef(requiredOption(options.image, "image")));
  const imagePullSecret = managedRegistryPullSecret(options.imagePullSecret);
  const envOverrides = normalizeEnvOverrides(options.envOverrides ?? {});
  if (envOverrides.DEPLOYMENT_ENVIRONMENT !== "staging") {
    throw new Error("The post-deploy scenario seed Job is staging-only; DEPLOYMENT_ENVIRONMENT must be staging.");
  }
  const managedPostgresCaSha256 = requiredLowercaseSha256(
    options.managedPostgresCaSha256,
    "managed-postgres-ca-sha256",
  );

  const values = options.values ?? buildPlatformHelmValues({ repoRoot: options.repoRoot });
  const component = values.components?.["platform-bootstrap"];
  if (!component || component.kind !== "job" || component.managedPostgresCa !== true) {
    throw new Error("The platform-bootstrap Job definition is required to build the post-deploy scenario seed Job.");
  }

  const timeoutMs = durationToMilliseconds(options.timeout ?? "60m");
  const activeDeadlineSeconds = Math.min(scenarioSeedMaxActiveDeadlineSeconds, Math.floor(timeoutMs / 1_000) - 60);
  if (activeDeadlineSeconds < 60) {
    throw new Error("The post-deploy scenario seed timeout must leave at least 60 seconds for the Job to run.");
  }

  const secretName = requiredOption(values.global?.existingSecretName, "global.existingSecretName");
  const jobName = trimKubernetesName(
    options.jobName ??
      `${release}-scenario-seed-${options.env?.GITHUB_RUN_ID ?? Date.now()}-${options.env?.GITHUB_RUN_ATTEMPT ?? "1"}`,
  );
  const accessName = scenarioSeedAccessName(jobName);
  const workerDeployment = kubernetesComponentName(release, "platform-worker");
  const quiesceWorkers = options.quiesceWorkers !== false;
  const env = component.env.map((entry) => {
    if (entry.secret) {
      return {
        name: entry.name,
        valueFrom: {
          secretKeyRef: {
            name: entry.secretName ?? secretName,
            key: entry.secretKey ?? entry.name,
          },
        },
      };
    }

    return {
      name: entry.name,
      value:
        entry.name === "PLATFORM_DATA_PROFILES"
          ? "scenario-seed"
          : String(envOverrides[entry.name] ?? entry.value ?? ""),
    };
  });
  if (quiesceWorkers) {
    env.push(
      { name: "CHASE_SETS_QUIESCE_MODE", value: "scenario-seed" },
      { name: "CHASE_SETS_QUIESCE_OWNER", value: `scenario-seed:${jobName}` },
      { name: "CHASE_SETS_KUBERNETES_NAMESPACE", value: namespace },
      { name: "CHASE_SETS_QUIESCE_DEPLOYMENTS", value: workerDeployment },
      { name: "CHASE_SETS_QUIESCE_TIMEOUT_SECONDS", value: String(scenarioSeedQuiesceTimeoutSeconds) },
      { name: "CHASE_SETS_BOOTSTRAP_COMMAND_TIMEOUT_SECONDS", value: String(scenarioSeedCommandTimeoutSeconds) },
      { name: "CHASE_SETS_QUIESCE_POLL_INTERVAL_MS", value: "2000" },
      { name: "CHASE_SETS_QUIESCE_RESTORE_ON_FAILURE", value: "true" },
      { name: "CHASE_SETS_QUIESCE_RESTORE_ON_SUCCESS", value: "true" },
      { name: "CHASE_SETS_QUIESCE_IGNORE_MISSING_DEPLOYMENTS", value: "false" },
    );
  }

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: jobName,
      namespace,
      labels: {
        "app.kubernetes.io/name": chartName,
        "app.kubernetes.io/instance": release,
        "app.kubernetes.io/component": "scenario-seed",
        "app.kubernetes.io/managed-by": "github-actions",
      },
      annotations: {
        "chase-sets.com/generated-by": "node ./scripts/platform-kubernetes-deployment.mjs scenario-seed",
      },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds,
      ttlSecondsAfterFinished: 3_600,
      template: {
        metadata: {
          labels: {
            "app.kubernetes.io/name": chartName,
            "app.kubernetes.io/instance": release,
            "app.kubernetes.io/component": "scenario-seed",
          },
          annotations: {
            [managedPostgresCaDigestAnnotation]: managedPostgresCaSha256,
          },
        },
        spec: {
          restartPolicy: "Never",
          ...(quiesceWorkers ? { serviceAccountName: accessName } : {}),
          imagePullSecrets: [{ name: imagePullSecret }],
          containers: [
            {
              name: "scenario-seed",
              image,
              imagePullPolicy: values.global?.image?.pullPolicy ?? "IfNotPresent",
              command: ["sh", "-lc"],
              args: [
                quiesceWorkers
                  ? `node ./infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs -- ${component.command}`
                  : component.command,
              ],
              env,
              volumeMounts: [
                {
                  name: managedPostgresCaVolumeName,
                  mountPath: managedPostgresCaMountPath,
                  readOnly: true,
                },
              ],
              ...(component.resources && Object.keys(component.resources).length > 0
                ? { resources: component.resources }
                : {}),
            },
          ],
          volumes: [
            {
              name: managedPostgresCaVolumeName,
              secret: {
                secretName,
                items: [{ key: managedPostgresCaSecretKey, path: managedPostgresCaItemPath }],
              },
            },
          ],
        },
      },
    },
  };
}

export function buildScenarioSeedAccessManifest(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const jobName = requiredOption(options.jobName, "job-name");
  const name = scenarioSeedAccessName(jobName);
  const workerDeployment = kubernetesComponentName(release, "platform-worker");
  const labels = {
    "app.kubernetes.io/name": chartName,
    "app.kubernetes.io/instance": release,
    "app.kubernetes.io/component": "scenario-seed-quiesce",
    "app.kubernetes.io/managed-by": "github-actions",
    "chase-sets.com/scenario-seed-job": jobName,
  };

  return {
    apiVersion: "v1",
    kind: "List",
    items: [
      {
        apiVersion: "v1",
        kind: "ServiceAccount",
        metadata: { name, namespace, labels },
        imagePullSecrets: [{ name: managedRegistryPullSecretName }],
      },
      {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "Role",
        metadata: { name, namespace, labels },
        rules: [
          {
            apiGroups: ["apps"],
            resources: ["deployments", "deployments/scale"],
            resourceNames: [workerDeployment],
            verbs: ["get", "patch"],
          },
          {
            apiGroups: [""],
            resources: ["pods"],
            verbs: ["list"],
          },
          {
            apiGroups: ["keda.sh"],
            resources: ["scaledobjects"],
            resourceNames: [workerDeployment],
            verbs: ["get", "patch"],
          },
        ],
      },
      {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: { name, namespace, labels },
        subjects: [{ kind: "ServiceAccount", name, namespace }],
        roleRef: {
          apiGroup: "rbac.authorization.k8s.io",
          kind: "Role",
          name,
        },
      },
    ],
  };
}

export async function runScenarioSeedOnKubernetes(options = {}) {
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const release = options.release ?? defaultRelease;
  const manifest = buildScenarioSeedJobManifest(options);
  const quiesceWorkers = options.quiesceWorkers !== false;
  const accessManifest = quiesceWorkers
    ? buildScenarioSeedAccessManifest({ ...options, jobName: manifest.metadata.name })
    : undefined;
  const namespace = manifest.metadata.namespace;
  const jobName = manifest.metadata.name;
  const accessName = accessManifest?.items[0].metadata.name;
  let jobTerminated = false;

  if (accessManifest) {
    await runProcess({
      command: kubectlPath,
      args: ["apply", "--namespace", namespace, "-f", "-"],
      input: `${JSON.stringify(accessManifest)}\n`,
      spawn: options.spawn,
    });
  }

  try {
    await runProcess({
      command: kubectlPath,
      args: ["apply", "--namespace", namespace, "-f", "-"],
      input: `${JSON.stringify(manifest)}\n`,
      spawn: options.spawn,
    });
    await runProcess({
      command: kubectlPath,
      args: ["logs", "--follow", `job/${jobName}`, "--namespace", namespace, "--pod-running-timeout=5m"],
      spawn: options.spawn,
      allowFailure: true,
    });

    const timeoutMs = durationToMilliseconds(options.timeout ?? "60m");
    const startedAt = (options.now ?? Date.now)();
    const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    while (true) {
      const result = await runProcess({
        command: kubectlPath,
        args: ["get", `job/${jobName}`, "--namespace", namespace, "--output", "json"],
        spawn: options.spawn,
        captureOutput: true,
      });
      const job = JSON.parse(result.stdout);
      const conditions = job.status?.conditions ?? [];
      if (
        job.status?.succeeded === 1 ||
        conditions.some((condition) => condition.type === "Complete" && condition.status === "True")
      ) {
        jobTerminated = true;
        return {
          schemaVersion: PLATFORM_KUBERNETES_SCENARIO_SEED_VERSION,
          action: "scenario-seed",
          result: "success",
          release,
          namespace,
          jobName,
        };
      }
      const failed = conditions.find((condition) => condition.type === "Failed" && condition.status === "True");
      if (job.status?.failed > 0 || failed) {
        jobTerminated = true;
        const { reason, message } = scenarioSeedJobFailureCause(job, (options.now ?? Date.now)());
        throw scenarioSeedFailure({
          release,
          namespace,
          jobName,
          reason,
          message,
          bootstrapError: await readScenarioSeedBootstrapError({
            kubectlPath,
            namespace,
            jobName,
            workerDeployment: quiesceWorkers ? kubernetesComponentName(release, "platform-worker") : undefined,
            spawn: options.spawn,
          }),
        });
      }
      if ((options.now ?? Date.now)() - startedAt >= timeoutMs) {
        throw new Error(
          `Timed out after ${options.timeout ?? "60m"} waiting for post-deploy scenario seed Job ${jobName}.`,
        );
      }
      await sleep(options.pollIntervalMs ?? 2_000);
    }
  } finally {
    if (accessName && jobTerminated) {
      await runProcess({
        command: kubectlPath,
        args: [
          "delete",
          `rolebinding/${accessName}`,
          `role/${accessName}`,
          `serviceaccount/${accessName}`,
          "--namespace",
          namespace,
          "--ignore-not-found=true",
        ],
        spawn: options.spawn,
        allowFailure: true,
      });
    }
  }
}

/**
 * Only the Job's own Failed or FailureTarget condition names a termination cause. A Job can count its failed
 * pod before either is visible; an elapsed active deadline is then noted as unconfirmed, because this runner's
 * observation time is neither the pod's failure time nor the cluster's clock.
 */
function scenarioSeedJobFailureCause(job, now) {
  const conditions = job.status?.conditions ?? [];
  const condition = (type) => conditions.find((entry) => entry.type === type && entry.status === "True");
  const recorded = condition("Failed") ?? condition("FailureTarget");
  if (recorded?.reason) return { reason: recorded.reason, message: recorded.message ?? "" };
  const startedAt = Date.parse(job.status?.startTime ?? "");
  const deadlineSeconds = job.spec?.activeDeadlineSeconds;
  const deadlineElapsed =
    Number.isFinite(startedAt) && Number.isSafeInteger(deadlineSeconds) && now >= startedAt + deadlineSeconds * 1000;
  return {
    reason: "container-exited",
    message: deadlineElapsed
      ? `(active deadline of ${deadlineSeconds}s had elapsed when observed; termination cause not confirmed)`
      : "",
  };
}

/**
 * `backoffLimit: 0` leaves a Failed pod whose bootstrap error only shows up in a pod listing, so
 * the advisory lane reads the tail once the Job is known failed and carries the cause forward.
 */
async function readScenarioSeedBootstrapError({ kubectlPath, namespace, jobName, workerDeployment, spawn }) {
  const logs = await runProcess({
    command: kubectlPath,
    args: ["logs", `job/${jobName}`, "--namespace", namespace, `--tail=${SCENARIO_SEED_BOOTSTRAP_LOG_TAIL_LINES}`],
    spawn,
    captureOutput: true,
    allowFailure: true,
  });

  return extractScenarioSeedBootstrapError(`${logs.stdout ?? ""}\n${logs.stderr ?? ""}`, workerDeployment);
}

export function extractScenarioSeedBootstrapError(logText, workerDeployment) {
  const lines = String(logText ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim());
  const workerTimeout = workerDeployment
    ? `[bootstrap-quiesce] Error: Timed out waiting for ${workerDeployment} to reach 0 replicas.`
    : null;
  const bootstrapFailure = lines.find((line) => line.startsWith(SCENARIO_SEED_BOOTSTRAP_ERROR_PREFIX));
  return (
    lines.find((line) => /^\[bootstrap-quiesce\] scenario-seed result=(refused|preempted)$/.test(line)) ??
    lines.find(
      (line) =>
        workerTimeout &&
        (line === workerTimeout ||
          (line.startsWith(workerTimeout) && scenarioSeedReplicaObservation.test(line.slice(workerTimeout.length)))),
    ) ??
    (bootstrapFailure === undefined
      ? null
      : bootstrapFailure.length <= SCENARIO_SEED_BOOTSTRAP_ERROR_MAX_LENGTH
        ? bootstrapFailure
        : `${bootstrapFailure.slice(0, SCENARIO_SEED_BOOTSTRAP_ERROR_MAX_LENGTH)} [truncated]`)
  );
}

function scenarioSeedFailure({ release, namespace, jobName, reason, message, bootstrapError }) {
  const detail = [reason, message, bootstrapError].filter((part) => Boolean(part)).join(" ");
  const failure = new Error(`Post-deploy scenario seed Job ${jobName} failed: ${detail}`.trim());
  failure.evidence = {
    schemaVersion: PLATFORM_KUBERNETES_SCENARIO_SEED_VERSION,
    action: "scenario-seed",
    result: bootstrapError?.match(/^\[bootstrap-quiesce\] scenario-seed result=(refused|preempted)$/)?.[1] ?? "failure",
    release,
    namespace,
    jobName,
    reason,
    bootstrapError,
  };
  return failure;
}

export async function releaseScenarioSeedQuiesce(options = {}) {
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const release = requiredOption(options.release ?? defaultRelease, "release");
  const jobName = requiredOption(options.jobName, "job-name");
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(jobName)) throw new Error("Invalid scenario seed Job name.");
  const owner = `scenario-seed:${jobName}`;
  const worker = kubernetesComponentName(release, "platform-worker");
  const kubectl = async (args) => {
    const result = await runProcess({
      command: options.kubectlPath ?? "kubectl",
      args: [...args, "--namespace", namespace, "--request-timeout=2s", "--output", "json"],
      spawn: options.spawn,
      captureOutput: true,
      allowFailure: true,
    });
    if (result.code !== 0) {
      throw Object.assign(new Error("Cannot establish scenario seed cleanup authority."), {
        statusCode: /\(Conflict\)/.test(result.stderr ?? "") ? 409 : undefined,
      });
    }
    return JSON.parse(result.stdout);
  };
  const kubernetes = {
    readScaledObject: (name) => kubectl(["get", `scaledobject/${name}`]),
    patchScaledObject: (name, patch) =>
      kubectl(["patch", `scaledobject/${name}`, "--type=merge", "--patch", JSON.stringify(patch)]),
  };
  const authorize = async () => {
    if (!options.reclaim) return true;
    const job = await kubectl(["get", `job/${jobName}`]);
    if (
      job.metadata?.name !== jobName ||
      !job.metadata?.uid ||
      job.status?.active > 0 ||
      !job.status?.conditions?.some(
        (condition) => ["Complete", "Failed"].includes(condition.type) && condition.status === "True",
      )
    )
      return false;
    const pods = await kubectl(["get", "pods", "--selector", `job-name=${jobName}`]);
    return (
      Array.isArray(pods.items) &&
      pods.items.every(
        (pod) =>
          pod.metadata?.ownerReferences?.some((ref) => ref.kind === "Job" && ref.uid === job.metadata.uid) &&
          ["Succeeded", "Failed"].includes(pod.status?.phase),
      )
    );
  };
  let released = false;
  try {
    released = await changeSeedOwnership(kubernetes, worker, owner, "release", authorize);
  } catch {
    // Unknown or missing authority is not permission to remove a pause.
  }
  return { action: "scenario-seed-release", result: released ? "released" : "refused", namespace, jobName };
}

export async function rollbackPlatformOnKubernetes(options = {}) {
  const helmPath = options.helmPath ?? "helm";
  const kubectlPath = options.kubectlPath ?? "kubectl";
  let workloads = options.workloads ?? platformKubernetesWorkloads(options);
  const rollbackIdentity = {
    sourceRevision: null,
    resultingRevision: null,
    observedTag: null,
    observedDigest: null,
    workloadIdentities: [],
  };
  let releaseExists;
  try {
    releaseExists = options.releaseExists ?? (await helmReleaseExists({ ...options, helmPath }));
  } catch (error) {
    return buildDeploymentEvidence({
      ...options,
      action: "rollback",
      result: "failure",
      reason: diagnosticFailureReason(error),
      workloads,
      rollbackIdentity,
    });
  }

  if (!releaseExists) {
    return buildDeploymentEvidence({
      ...options,
      action: "rollback",
      result: "skipped",
      reason: "helm-release-not-found",
      workloads,
      rollbackIdentity,
    });
  }

  try {
    const sourceRevision = positiveHelmRevision(options.revision, "revision");
    rollbackIdentity.sourceRevision = sourceRevision;
    const initialHistory = await readHelmHistory({ ...options, helmPath });
    if (options.expectedPreRollbackHistory) {
      assertHelmHistoryUnchanged(options.expectedPreRollbackHistory, initialHistory, "exact pre-rollback compare");
    }
    const source = initialHistory.find((entry) => entry.revision === sourceRevision);
    if (!source) {
      throw new Error(`Requested rollback revision ${sourceRevision} is absent from Helm history.`);
    }
    if (!["deployed", "superseded"].includes(source.status)) {
      throw new Error(
        `Requested rollback revision ${sourceRevision} is ${source.status}, not a successful deployed or superseded revision.`,
      );
    }
    const beforeHead = initialHistory.at(-1);
    if (!beforeHead) {
      throw new Error("Helm history has no current head revision.");
    }

    const sourceValues = await readHelmRevisionValues({ ...options, helmPath, revision: sourceRevision });
    // Every rollback caller (staging recovery and drill, production deploy recovery) targets a managed
    // release, so the source revision must clear the CA mount floor before Helm runs.
    assertManagedPostgresCaMountFloor(sourceValues, `Helm revision ${sourceRevision}`);
    workloads = options.workloads ?? platformKubernetesWorkloads({ ...options, values: sourceValues });
    const sourceIdentity = platformImageIdentityFromValues(sourceValues);
    const expected = rollbackExpectation(options.rollbackTarget, sourceRevision, sourceIdentity);
    assertPlatformImageIdentity(sourceIdentity, expected.imageIdentity, `Helm revision ${sourceRevision}`);
    await assertAgentGrantFloor({ ...options, kubectlPath }, sourceIdentity.digest, `Helm revision ${sourceRevision}`);
    const stablePreRollbackHistory = await readHelmHistory({ ...options, helmPath });
    assertHelmHistoryUnchanged(initialHistory, stablePreRollbackHistory, "pre-rollback validation");

    await runProcess({
      command: helmPath,
      args: buildHelmRollbackArgs({ ...options, revision: sourceRevision }),
      spawn: options.spawn,
    });
    await waitForPlatformWorkloads({
      ...options,
      kubectlPath,
      workloads,
      acceptedRolloutPhases: ["Healthy"],
      detectRollbackKinds: true,
    });

    const resultingHistory = await readHelmHistory({ ...options, helmPath });
    const newEntries = resultingHistory.filter((entry) => entry.revision > beforeHead.revision);
    if (newEntries.length !== 1 || newEntries[0].revision !== beforeHead.revision + 1) {
      throw new Error(
        `Helm history moved ambiguously during rollback; expected only revision ${beforeHead.revision + 1}, observed ${newEntries.map((entry) => entry.revision).join(", ") || "none"}.`,
      );
    }
    const resulting = newEntries[0];
    rollbackIdentity.resultingRevision = resulting.revision;
    const retainedSource = resultingHistory.find((entry) => entry.revision === sourceRevision);
    if (
      !retainedSource ||
      !["deployed", "superseded"].includes(retainedSource.status) ||
      retainedSource.description !== source.description
    ) {
      throw new Error(`Captured source revision ${sourceRevision} moved or disappeared during rollback.`);
    }
    if (resulting.status !== "deployed") {
      throw new Error(`Resulting Helm revision ${resulting.revision} is ${resulting.status}, not deployed.`);
    }
    if (resulting.description !== `Rollback to ${sourceRevision}`) {
      throw new Error(
        `Resulting Helm revision ${resulting.revision} description ${JSON.stringify(resulting.description)} does not identify source revision ${sourceRevision}.`,
      );
    }

    const resultingValues = await readHelmRevisionValues({
      ...options,
      helmPath,
      revision: resulting.revision,
    });
    const observedIdentity = platformImageIdentityFromValues(resultingValues);
    assertPlatformImageIdentity(
      observedIdentity,
      expected.imageIdentity,
      `Resulting Helm revision ${resulting.revision}`,
    );
    const workloadIdentities = await readApplicationWorkloadIdentities({
      ...options,
      kubectlPath,
      values: resultingValues,
      expectedImageRef: observedIdentity.imageRef,
    });
    if (
      expected.workloadIdentities &&
      JSON.stringify(workloadIdentities) !== JSON.stringify(expected.workloadIdentities)
    ) {
      throw new Error("Observed application workload identities do not match the pre-mutation rollback capture.");
    }
    rollbackIdentity.observedTag = observedIdentity.tag;
    rollbackIdentity.observedDigest = observedIdentity.digest;
    rollbackIdentity.workloadIdentities = workloadIdentities;

    const stableResultingHistory = await readHelmHistory({ ...options, helmPath });
    assertHelmHistoryUnchanged(resultingHistory, stableResultingHistory, "post-rollback identity validation");
  } catch (error) {
    return buildDeploymentEvidence({
      ...options,
      action: "rollback",
      result: "failure",
      reason: diagnosticFailureReason(error),
      workloads,
      rollbackIdentity,
    });
  }

  return buildDeploymentEvidence({
    ...options,
    action: "rollback",
    result: "success",
    workloads,
    rollbackIdentity,
  });
}

function rollbackExpectation(target, sourceRevision, sourceIdentity) {
  if (!target) {
    return { imageIdentity: sourceIdentity, workloadIdentities: null };
  }
  if (target.schemaVersion !== PLATFORM_KUBERNETES_ROLLBACK_TARGET_VERSION) {
    throw new Error(`Rollback target schemaVersion must be ${PLATFORM_KUBERNETES_ROLLBACK_TARGET_VERSION}.`);
  }
  if (positiveHelmRevision(target.sourceRevision, "rollback target sourceRevision") !== sourceRevision) {
    throw new Error(
      `Requested rollback revision ${sourceRevision} does not match captured source revision ${target.sourceRevision}.`,
    );
  }
  if (target.sourceStatus !== "deployed") {
    throw new Error(`Captured rollback source revision was ${target.sourceStatus ?? "absent"}, not deployed.`);
  }
  if (!Array.isArray(target.workloadIdentities) || target.workloadIdentities.length === 0) {
    throw new Error("Captured rollback target workload identities are absent.");
  }
  const imageIdentity = {
    registry: "registry.digitalocean.com",
    registryName: requiredOption(target.registryName, "rollback target registryName"),
    repository: requiredOption(target.repository, "rollback target repository"),
    tag: requiredOption(target.observedTag, "rollback target observedTag"),
    digest: requiredSha256Digest(target.observedDigest, "rollback target observedDigest"),
    imageRef: requiredOption(target.imageRef, "rollback target imageRef"),
  };
  if (target.tag !== imageIdentity.tag || target.digest !== imageIdentity.digest) {
    throw new Error("Captured rollback target top-level tag/digest disagree with its observed Helm identity.");
  }
  if (target.lastKnownGoodCommit !== imageIdentity.tag || !/^[0-9a-f]{40}$/i.test(target.lastKnownGoodCommit ?? "")) {
    throw new Error("Captured rollback target commit disagrees with its observed Helm tag.");
  }
  requiredOption(target.releaseTag, "rollback target releaseTag");
  assertPlatformImageIdentity(sourceIdentity, imageIdentity, `Captured source revision ${sourceRevision}`);
  return { imageIdentity, workloadIdentities: target.workloadIdentities };
}

function diagnosticFailureReason(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 500) || "rollback-command-failed";
}

// Preview namespaces are created by the Helm deploy (`helm upgrade --install
// --create-namespace`), never by Terraform, so nothing destroys them when a
// preview PR closes. `helm uninstall` alone can leave the in-cluster Postgres
// PVC, Secrets, and the namespace itself behind, so this always finishes with
// an unconditional `kubectl delete namespace` (which removes everything in
// it regardless of Helm tracking) and then verifies the namespace is
// actually gone. A namespace that survives throws rather than returning a
// "success" record, so a cleanup run reports failure instead of a false
// green when the delete silently no-ops or times out.
export async function teardownPlatformKubernetesNamespace(options = {}) {
  const helmPath = options.helmPath ?? "helm";
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const namespace = requiredOption(options.namespace ?? defaultNamespace, "namespace");
  const release = options.release ?? defaultRelease;
  if (!isDisposableNamespace(namespace)) {
    throw new Error(
      `Refusing to tear down non-disposable namespace "${namespace}"; expected a preview ` +
        `(chase-sets-pr-<number>) or ephemeral verification (chase-sets-verify-*) namespace.`,
    );
  }
  const releaseExists = options.releaseExists ?? (await helmReleaseExists({ ...options, helmPath }));

  if (releaseExists) {
    await runProcess({
      command: helmPath,
      args: buildHelmUninstallArgs(options),
      spawn: options.spawn,
      captureOutput: true,
      allowFailure: true,
    });
  }

  await runProcess({
    command: kubectlPath,
    args: buildNamespaceDeleteArgs(options),
    spawn: options.spawn,
  });

  const namespaceStillExists = await namespaceExists({ ...options, kubectlPath });
  if (namespaceStillExists) {
    throw new Error(
      `Namespace ${namespace} still exists after kubectl delete namespace completed; refusing to report cleanup success.`,
    );
  }

  return {
    schemaVersion: PLATFORM_KUBERNETES_DEPLOYMENT_VERSION,
    action: "teardown",
    release,
    namespace,
    result: "success",
    releaseUninstalled: releaseExists,
  };
}

async function namespaceExists(options) {
  const kubectlPath = options.kubectlPath ?? "kubectl";

  try {
    await runProcess({
      command: kubectlPath,
      args: buildNamespaceGetArgs(options),
      spawn: options.spawn,
      captureOutput: true,
    });
    return true;
  } catch (error) {
    if (isNamespaceNotFound(error)) {
      return false;
    }
    throw error;
  }
}

export async function helmReleaseExists(options = {}) {
  const helmPath = options.helmPath ?? "helm";

  try {
    await runProcess({
      command: helmPath,
      args: buildHelmStatusArgs(options),
      spawn: options.spawn,
      captureOutput: true,
    });
    return true;
  } catch (error) {
    if (isHelmReleaseNotFound(error)) {
      return false;
    }
    throw error;
  }
}

// One hung diagnostics command (a stuck exec or log stream) is killed instead of consuming the step budget.
export const diagnosticsCommandDeadlineMs = 60_000;

async function runDiagnosticsCommand(options, command, args, captureOutput) {
  const clock = options.clock ?? systemClock;
  try {
    return await runProcess({
      command: command === "kubectl" ? (options.kubectlPath ?? "kubectl") : command,
      args,
      spawn: options.spawn,
      captureOutput,
      allowFailure: true,
      deadline: { clock, at: clock.now() + diagnosticsCommandDeadlineMs },
    });
  } catch (error) {
    if (!(error instanceof ProcessDeadlineError)) throw error;
    console.error(error.message);
    return { stdout: "", stderr: error.message, code: null };
  }
}

export async function capturePlatformKubernetesDiagnostics(options = {}) {
  const commands = buildDiagnosticsCommands(options);
  const results = [];

  for (const [command, args, output] of commands) {
    const serverLog = output?.redact === "postgres-server-log";
    const result = await runDiagnosticsCommand(options, command, args, Boolean(options.captureOutput) || serverLog);
    if (serverLog) {
      result.stdout = redactPostgresServerLog(result.stdout);
      result.stderr = redactPostgresServerLog(result.stderr);
      if (!options.captureOutput) {
        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);
      }
    }
    if (options.captureOutput) {
      results.push({ command, args, ...result });
    }
  }

  return { commandCount: commands.length, commands: results };
}

// Prints the D4 snapshot to the job log; the exit code reports a failed probe without retrying it.
export async function capturePreviewPostgresConnectionSnapshot(options = {}) {
  let failed = 0;
  for (const [command, args] of buildPreviewPostgresConnectionSnapshotCommands(options)) {
    const result = await runDiagnosticsCommand(options, command, args, false);
    if (result.code !== 0) failed += 1;
  }
  if (failed > 0) {
    console.error(`Preview Postgres connection snapshot failed (${failed} command(s)); no snapshot was recorded.`);
    return 1;
  }
  return 0;
}

export async function promotePlatformRollouts(options = {}) {
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const workloads = options.workloads ?? platformKubernetesWorkloads(options);
  if ((workloads.rollouts ?? []).length === 0) {
    return buildDeploymentEvidence({
      ...options,
      action: "promote",
      result: "skipped",
      reason: "rollouts-disabled",
      workloads,
    });
  }

  for (const rollout of workloads.rollouts) {
    await runProcess({
      command: kubectlPath,
      args: buildArgoRolloutPromoteArgs(rollout, options),
      spawn: options.spawn,
    });
  }
  await waitForPlatformWorkloads({
    ...options,
    kubectlPath,
    workloads: { deployments: [], rollouts: workloads.rollouts, jobs: [] },
    acceptedRolloutPhases: ["Healthy"],
  });

  return buildDeploymentEvidence({ ...options, action: "promote", result: "success", workloads });
}

export async function abortPlatformRollouts(options = {}) {
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const workloads = options.workloads ?? platformKubernetesWorkloads(options);
  if ((workloads.rollouts ?? []).length === 0) {
    return buildDeploymentEvidence({
      ...options,
      action: "abort",
      result: "skipped",
      reason: "rollouts-disabled",
      workloads,
    });
  }

  for (const rollout of workloads.rollouts) {
    await runProcess({
      command: kubectlPath,
      args: buildArgoRolloutAbortArgs(rollout, options),
      spawn: options.spawn,
    });
  }

  return buildDeploymentEvidence({ ...options, action: "abort", result: "success", workloads });
}

async function waitForPlatformWorkloads(options) {
  for (const deployment of options.workloads.deployments) {
    await runProcess({
      command: options.kubectlPath,
      args: buildRolloutStatusArgs(deployment, options),
      spawn: options.spawn,
    });
  }

  for (const rollout of options.workloads.rollouts ?? []) {
    if (options.detectRollbackKinds && !(await argoRolloutExists(rollout, options))) {
      await runProcess({
        command: options.kubectlPath,
        args: buildRolloutStatusArgs(rollout, options),
        spawn: options.spawn,
      });
      continue;
    }
    await waitForArgoRolloutPhase(rollout, options);
  }
}

async function argoRolloutExists(rollout, options) {
  try {
    await runProcess({
      command: options.kubectlPath,
      args: buildArgoRolloutGetArgs(rollout, options),
      spawn: options.spawn,
      captureOutput: true,
    });
    return true;
  } catch (error) {
    if (isKubernetesResourceNotFound(error)) {
      return false;
    }
    throw error;
  }
}

async function waitForArgoRolloutPhase(rollout, options) {
  const acceptedPhases = new Set(options.acceptedRolloutPhases ?? ["Healthy"]);
  const timeoutMs = durationToMilliseconds(options.timeout ?? defaultTimeout);
  const startedAt = Date.now();
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;

  while (true) {
    const result = await runProcess({
      command: options.kubectlPath,
      args: buildArgoRolloutGetArgs(rollout, options),
      spawn: options.spawn,
      captureOutput: true,
    });
    if (!result.stdout.trim()) {
      throw new Error(`kubectl returned no output for Argo Rollout ${rollout}, so its phase is unknown.`);
    }
    const resource = JSON.parse(result.stdout);
    const phase = resource.status?.phase ?? "Progressing";
    if (acceptedPhases.has(phase)) {
      return phase;
    }
    if (["Degraded", "Error"].includes(phase)) {
      throw new Error(`Argo Rollout ${rollout} entered ${phase}: ${rolloutStatusMessage(resource)}`);
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(
        `Timed out after ${options.timeout ?? defaultTimeout} waiting for Argo Rollout ${rollout}; last phase ${phase}.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

function rolloutStatusMessage(resource) {
  const message = [...(resource.status?.conditions ?? [])].reverse().find((condition) => condition.message)?.message;
  return String(message ?? "no controller condition message")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}

function durationToMilliseconds(duration) {
  const match = /^(\d+)(ms|s|m|h)$/.exec(String(duration));
  if (!match) {
    throw new Error(`timeout must be a Kubernetes duration using ms, s, m, or h: ${duration}`);
  }
  const multipliers = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
  return Number(match[1]) * multipliers[match[2]];
}

export function parsePlatformImageRef(imageRef) {
  const digestSeparatorIndex = imageRef.indexOf("@");
  const imageWithoutDigest = digestSeparatorIndex === -1 ? imageRef : imageRef.slice(0, digestSeparatorIndex);
  const digest = digestSeparatorIndex === -1 ? "" : imageRef.slice(digestSeparatorIndex + 1);
  const tagSeparatorIndex = imageWithoutDigest.lastIndexOf(":");
  const imageWithoutTag =
    tagSeparatorIndex === -1 ? imageWithoutDigest : imageWithoutDigest.slice(0, tagSeparatorIndex);
  const tag = tagSeparatorIndex === -1 ? "latest" : imageWithoutDigest.slice(tagSeparatorIndex + 1);
  const parts = imageWithoutTag.split("/");

  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new Error(
      "Platform image must look like registry.digitalocean.com/<registry>/<repository>:<tag> or @<digest>.",
    );
  }

  return {
    registry: parts[0],
    registryName: parts[1],
    repository: parts[2],
    tag,
    digest,
  };
}

function platformImageReference({ registryName, repository, tag, digest }) {
  if (digest) {
    return `registry.digitalocean.com/${registryName}/${repository}@${digest}`;
  }

  return `registry.digitalocean.com/${registryName}/${repository}:${tag}`;
}

function kubernetesComponentName(release, name) {
  return trimKubernetesName(`${release}-${chartName}-${name}`);
}

function scenarioSeedAccessName(jobName) {
  const suffix = `-quiesce-${createHash("sha256").update(jobName).digest("hex").slice(0, 12)}`;
  return `${trimKubernetesName(jobName.slice(0, 63 - suffix.length))}${suffix}`;
}

function componentFromWorkloadName(workloadName, release) {
  return workloadName.replace(`${trimKubernetesName(`${release}-${chartName}`)}-`, "");
}

function trimKubernetesName(name) {
  return name.slice(0, 63).replace(/-+$/g, "");
}

function managedRegistryPullSecret(value = managedRegistryPullSecretName) {
  const name = requiredOption(value, "image-pull-secret");
  if (name !== managedRegistryPullSecretName) {
    throw new Error(
      `image-pull-secret must select the provider-managed '${managedRegistryPullSecretName}' authority (received '${name}').`,
    );
  }
  return name;
}

function requiredOption(value, name) {
  if (value == null || value === "") {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function positiveHelmRevision(value, name) {
  const normalized = typeof value === "number" ? value : Number(String(value ?? ""));
  if (!Number.isInteger(normalized) || normalized < 1) {
    throw new Error(`${name} must be a positive Helm revision.`);
  }
  return normalized;
}

function requiredSha256Digest(value, name) {
  const normalized = requiredOption(value, name);
  if (!/^sha256:[0-9a-f]{64}$/i.test(String(normalized))) {
    throw new Error(`${name} must be a sha256 digest.`);
  }
  return String(normalized).toLowerCase();
}

function requiredLowercaseSha256(value, name) {
  const normalized = requiredOption(value, name);
  if (!/^[0-9a-f]{64}$/.test(String(normalized))) {
    throw new Error(`${name} must be a lowercase SHA-256 digest.`);
  }
  return String(normalized);
}

function runProcess(options) {
  const spawnImpl = options.spawn ?? spawn;

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    // teeStderr forwards stderr unchanged and keeps only its last stderrTailBytes.
    let stderrTail = Buffer.alloc(0);
    const hasInput = options.input != null;
    const stdin = hasInput ? "pipe" : options.captureOutput ? "ignore" : "inherit";
    const stdout_ = options.captureOutput ? "pipe" : "inherit";
    const stderr_ = options.captureOutput || options.teeStderr ? "pipe" : "inherit";
    const child = spawnImpl(options.command, options.args, {
      stdio: [stdin, stdout_, stderr_],
      windowsHide: true,
    });
    // A deadline settles the call at its instant even when the child never closes.
    const deadlineTimer = options.deadline
      ? options.deadline.clock.setTimeout(
          () => {
            child.kill("SIGKILL");
            reject(new ProcessDeadlineError(`${options.command} ${options.args[0] ?? ""} exceeded its deadline.`));
          },
          Math.max(0, options.deadline.at - options.deadline.clock.now()),
        )
      : undefined;
    const clearDeadline = () => {
      if (deadlineTimer !== undefined) options.deadline.clock.clearTimeout(deadlineTimer);
    };

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (options.teeStderr) {
        options.teeStderr.write(chunk);
        stderrTail = Buffer.concat([stderrTail, Buffer.from(chunk)]).subarray(-options.stderrTailBytes);
        stderr = stderrTail.toString("utf8");
        return;
      }
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearDeadline();
      if (options.allowFailure) {
        resolve({ stdout, stderr, error });
        return;
      }
      reject(error);
    });
    child.on("close", (code) => {
      clearDeadline();
      if (code === 0 || options.allowFailure) {
        resolve({ stdout, stderr, code });
        return;
      }
      reject(
        new ProcessExitError(`${options.command} ${options.args.join(" ")} exited with code ${code ?? "unknown"}.`, {
          command: options.command,
          args: options.args,
          code,
          stdout,
          stderr,
        }),
      );
    });

    if (hasInput) {
      child.stdin.end(options.input);
    }
  });
}

class ProcessExitError extends Error {
  constructor(message, options) {
    super(message);
    this.name = "ProcessExitError";
    this.command = options.command;
    this.args = options.args;
    this.code = options.code;
    this.stdout = options.stdout;
    this.stderr = options.stderr;
  }
}

class ProcessDeadlineError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProcessDeadlineError";
  }
}

function isHelmReleaseNotFound(error) {
  const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error instanceof Error ? error.message : String(error)}`;
  return /release:\s*not found/i.test(output) || /release [^\n]+ not found/i.test(output);
}

function isNamespaceNotFound(error) {
  const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error instanceof Error ? error.message : String(error)}`;
  return /\(NotFound\)/i.test(output) || /namespaces?\s+"[^"]+"\s+not found/i.test(output);
}

function isKubernetesResourceNotFound(error) {
  const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error instanceof Error ? error.message : String(error)}`;
  return /\(NotFound\)/i.test(output) || /rollouts?\.argoproj\.io\s+"[^"]+"\s+not found/i.test(output);
}

// Exported so the deploy-artifact guard can drive the EXACT workflow argv
// end-to-end (CLI parse -> helm arg construction).
export function parseArgs(argv, env = process.env) {
  const command = argv.find((arg) => arg !== "--");
  if (
    !command ||
    ![
      "deploy",
      "reconcile-managed-postgres-ca",
      "scenario-seed",
      "scenario-seed-release",
      "promote",
      "abort",
      "rollback",
      "diagnostics",
      "preview-postgres-snapshot",
      "plan",
      "capture-rollback-target",
      "verify-deployment-transition",
      "recover-stale-pending-upgrade",
      "teardown",
    ].includes(command)
  ) {
    throw new Error(
      "Usage: node ./scripts/platform-kubernetes-deployment.mjs <deploy|reconcile-managed-postgres-ca|scenario-seed|promote|abort|rollback|diagnostics|preview-postgres-snapshot|plan|capture-rollback-target|verify-deployment-transition|recover-stale-pending-upgrade|teardown> [--image <ref>] [--namespace <name>] [--release <name>] [--timeout <duration>] [--revision <n>] [--pending-revision <n>] [--pending-status <status>] [--platform-digest <digest>] [--source-description <text>] [--pending-description <text>] [--issue-number <n>] [--admission-out <path>] [--rollback-target <path>] [--attempts-out <path>] [--admission-retry-rollback-target <path>] [--deploy-attempts <path>] [--index-manifest <path>] [--platform <os/architecture>] [--check-only] [--rollouts-enabled true|false] [--quiesce-workers true|false] [--preview-postgres true|false] [--native-api-alone true|false] [--beta-wave-size <n>] [--beta-wave-rollout-exposure <10|25|50>] [--observability-exporter-endpoint <url>] [--managed-postgres-ca-sha256 <digest>] [--runtime-env NAME=VALUE] [--out <path>] [--github-output <path>] [--github-summary <path>]",
    );
  }

  const rest = argv.slice(argv.indexOf(command) + 1);
  return {
    command,
    image: readOption(rest, "--image", env.PLATFORM_IMAGE_REF),
    cortenAdminImage: readOption(rest, "--corten-admin-image"),
    cortenMarketplaceImage: readOption(rest, "--corten-marketplace-image"),
    cortenPublicImage: readOption(rest, "--corten-public-image"),
    imagePullSecret: readOption(rest, "--image-pull-secret", managedRegistryPullSecretName),
    observabilityExporterEndpoint: readOption(
      rest,
      "--observability-exporter-endpoint",
      env.CHASE_SETS_OBSERVABILITY_EXPORTER_ENDPOINT,
    ),
    envOverrides: readEnvOverrides(rest),
    namespace: readOption(rest, "--namespace", env.CHASE_SETS_KUBERNETES_NAMESPACE ?? defaultNamespace),
    release: readOption(rest, "--release", env.CHASE_SETS_HELM_RELEASE ?? defaultRelease),
    timeout: readOption(rest, "--timeout", env.CHASE_SETS_KUBERNETES_ROLLOUT_TIMEOUT ?? defaultTimeout),
    rolloutsEnabled: readBooleanOption(rest, "--rollouts-enabled", env.ARGO_ROLLOUTS_ENABLED),
    quiesceWorkers: readBooleanOption(rest, "--quiesce-workers", env.CHASE_SETS_SCENARIO_SEED_QUIESCE_WORKERS),
    reclaim: readBooleanOption(rest, "--reclaim", "false"),
    previewPostgres: readBooleanOption(rest, "--preview-postgres"),
    nativeApiAlone: readBooleanOption(rest, "--native-api-alone"),
    betaWaveSize: readOption(rest, "--beta-wave-size", env.BETA_WAVE_SIZE),
    betaWaveRolloutExposure: readOption(rest, "--beta-wave-rollout-exposure", env.BETA_WAVE_ROLLOUT_EXPOSURE_PERCENT),
    managedPostgresCaSha256: readOption(rest, "--managed-postgres-ca-sha256", env.MANAGED_POSTGRES_CA_SHA256),
    revision: readOption(rest, "--revision", env.CHASE_SETS_HELM_ROLLBACK_REVISION),
    sourceRevision: readOption(rest, "--revision", env.CHASE_SETS_HELM_ROLLBACK_REVISION),
    pendingRevision: readOption(rest, "--pending-revision", env.CHASE_SETS_HELM_PENDING_REVISION),
    sourceDescription: readOption(rest, "--source-description", env.CHASE_SETS_HELM_SOURCE_DESCRIPTION),
    pendingDescription: readOption(rest, "--pending-description", env.CHASE_SETS_HELM_PENDING_DESCRIPTION),
    pendingStatus: readOption(rest, "--pending-status"),
    platformDigest: readOption(rest, "--platform-digest"),
    issueNumber: readOption(rest, "--issue-number", env.RECOVERY_ISSUE_NUMBER),
    helmPath: readOption(rest, "--helm", env.HELM_PATH ?? "helm"),
    kubectlPath: readOption(rest, "--kubectl", env.KUBECTL_PATH ?? "kubectl"),
    registryName: readOption(rest, "--registry-name", env.DIGITALOCEAN_CONTAINER_REGISTRY_NAME),
    repository: readOption(rest, "--repository", env.PLATFORM_IMAGE_REPOSITORY),
    tag: readOption(rest, "--tag", env.ROLLBACK_IMAGE_TAG),
    digest: readOption(rest, "--digest", env.ROLLBACK_IMAGE_DIGEST),
    indexManifestPath: readOption(rest, "--index-manifest", env.ROLLBACK_IMAGE_INDEX_MANIFEST),
    platform: readOption(rest, "--platform", env.ROLLBACK_IMAGE_PLATFORM),
    lastKnownGoodCommit: readOption(rest, "--last-known-good-commit", env.LAST_KNOWN_GOOD_COMMIT ?? ""),
    releaseTag: readOption(rest, "--release-tag", env.ROLLBACK_RELEASE_TAG ?? ""),
    rollbackTargetPath: readOption(rest, "--rollback-target", env.PLATFORM_KUBERNETES_ROLLBACK_TARGET),
    outPath: readOption(rest, "--out", env.PLATFORM_KUBERNETES_ROLLBACK_TARGET_OUT),
    admissionOutPath: readOption(rest, "--admission-out", env.PLATFORM_KUBERNETES_RECOVERY_ADMISSION_OUT),
    // The production-only admission-retry flags have no environment fallback, so no other deploy inherits them.
    attemptsOutPath: readOption(rest, "--attempts-out"),
    admissionRetryRollbackTargetPath: readOption(rest, "--admission-retry-rollback-target"),
    deployAttemptsPath: readOption(rest, "--deploy-attempts"),
    checkOnly: rest.includes("--check-only"),
    jobName: readOption(rest, "--job-name", env.PLATFORM_KUBERNETES_SCENARIO_SEED_JOB_NAME),
    githubOutputPath: readOption(rest, "--github-output", env.GITHUB_OUTPUT),
    githubSummaryPath: readOption(rest, "--github-summary"),
    env,
  };
}

function readOption(argv, name, defaultValue = undefined) {
  const separateIndex = argv.indexOf(name);
  if (separateIndex !== -1) {
    return requiredOption(argv[separateIndex + 1], name);
  }

  const prefix = `${name}=`;
  return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? defaultValue;
}

function readBooleanOption(argv, name, defaultValue = undefined) {
  const value = readOption(argv, name, defaultValue);
  if (value == null || value === "") {
    return undefined;
  }
  if (!["true", "false"].includes(String(value).toLowerCase())) {
    throw new Error(`${name} must be true or false.`);
  }
  return String(value).toLowerCase() === "true";
}

function readOptions(argv, name) {
  const values = [];
  const prefix = `${name}=`;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === name) {
      values.push(requiredOption(argv[index + 1], name));
      index += 1;
    } else if (arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length));
    }
  }

  return values;
}

function readEnvOverrides(argv) {
  return normalizeEnvOverrides(Object.fromEntries(readOptions(argv, "--runtime-env").map(parseEnvOverride)));
}

function parseEnvOverride(raw) {
  const separatorIndex = raw.indexOf("=");
  if (separatorIndex <= 0) {
    throw new Error(`Runtime env override must look like NAME=VALUE: ${raw}`);
  }

  return [raw.slice(0, separatorIndex), requiredOption(raw.slice(separatorIndex + 1), raw.slice(0, separatorIndex))];
}

function normalizeEnvOverrides(overrides) {
  return Object.fromEntries(
    Object.entries(overrides)
      .map(([name, value]) => {
        if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
          throw new Error(`Runtime env override name must be an environment variable token: ${name}`);
        }
        return [name, requiredOption(value, name)];
      })
      .sort(([left], [right]) => left.localeCompare(right, "en")),
  );
}

async function main(argv, env = process.env, overrides = {}) {
  const options = { ...parseArgs(argv, env), ...overrides };

  if (options.command === "plan") {
    console.log(JSON.stringify(buildDeploymentEvidence({ ...options, action: "deploy" }), null, 2));
    return 0;
  }

  if (options.command === "deploy") {
    const admissionRetryRollbackTarget = options.admissionRetryRollbackTargetPath
      ? parseJsonCommandOutput(readFileSync(options.admissionRetryRollbackTargetPath, "utf8"), "rollback target file")
      : undefined;
    let evidence;
    try {
      evidence = await deployPlatformToKubernetes({
        ...options,
        admissionRetryRollbackTarget,
        onAttempts: options.attemptsOutPath ? (record) => writeJsonRecord(options.attemptsOutPath, record) : undefined,
      });
    } catch (error) {
      // A recorded production deploy never echoes the helm upgrade argv, which carries
      // --set-string values and runtime env overrides; the attempts record names the cause.
      if (options.attemptsOutPath && error instanceof ProcessExitError && error.args?.[0] === "upgrade") {
        throw new Error(`${error.command} upgrade exited with code ${error.code ?? "unknown"}.`);
      }
      throw error;
    }
    recordDeployedCortenAdminImage(options);
    recordDeployedCortenMarketplaceImage(options);
    recordDeployedCortenPublicImage(options);
    console.log(JSON.stringify(evidence, null, 2));
    if (["staging", "production"].includes(options.envOverrides?.DEPLOYMENT_ENVIRONMENT))
      await tellNativeSchemaLook(options);
    return 0;
  }

  if (options.command === "reconcile-managed-postgres-ca") {
    console.log(JSON.stringify(await reconcileManagedPostgresCaOnKubernetes(options), null, 2));
    return 0;
  }

  if (options.command === "scenario-seed") {
    let evidence;
    try {
      evidence = await runScenarioSeedOnKubernetes(options);
    } catch (error) {
      // The advisory lane reads this record after a continue-on-error seed step, so a failed Job
      // has to leave the same file a successful one does.
      if (options.outPath && error?.evidence) {
        const { writeJsonRecord } = await import("./lib/output-file.mjs");
        await writeJsonRecord(options.outPath, error.evidence);
      }
      throw error;
    }
    if (options.outPath) {
      const { writeJsonRecord } = await import("./lib/output-file.mjs");
      await writeJsonRecord(options.outPath, evidence);
    }
    console.log(JSON.stringify(evidence, null, 2));
    return 0;
  }

  if (options.command === "scenario-seed-release") {
    const evidence = await releaseScenarioSeedQuiesce(options);
    if (options.outPath) await writeJsonRecord(options.outPath, evidence);
    console.log(JSON.stringify(evidence, null, 2));
    return evidence.result === "released" ? 0 : 1;
  }

  if (options.command === "promote") {
    console.log(JSON.stringify(await promotePlatformRollouts(options), null, 2));
    return 0;
  }

  if (options.command === "abort") {
    console.log(JSON.stringify(await abortPlatformRollouts(options), null, 2));
    return 0;
  }

  if (options.command === "rollback") {
    const rollbackTarget = options.rollbackTargetPath
      ? parseJsonCommandOutput(readFileSync(options.rollbackTargetPath, "utf8"), "rollback target file")
      : undefined;
    const evidence = await rollbackPlatformOnKubernetes({ ...options, rollbackTarget });
    if (options.outPath) {
      const { writeJsonRecord } = await import("./lib/output-file.mjs");
      await writeJsonRecord(options.outPath, evidence);
    }
    writeGithubOutput(options.githubOutputPath, {
      result: evidence.result,
      rollback_skip_reason: evidence.reason ?? "",
      rollback_source_revision: evidence.rollbackIdentity?.sourceRevision ?? "",
      rollback_resulting_revision: evidence.rollbackIdentity?.resultingRevision ?? "",
      rollback_observed_tag: evidence.rollbackIdentity?.observedTag ?? "",
      rollback_observed_digest: evidence.rollbackIdentity?.observedDigest ?? "",
      rollback_workload_identities: JSON.stringify(evidence.rollbackIdentity?.workloadIdentities ?? []),
    });
    console.log(JSON.stringify(evidence, null, 2));
    return evidence.result === "failure" ? 1 : 0;
  }

  if (options.command === "capture-rollback-target") {
    const target = await captureKubernetesRollbackTarget(options);
    if (options.checkOnly) {
      console.log(JSON.stringify(target, null, 2));
      return 0;
    }
    if (options.outPath) {
      const { writeJsonRecord } = await import("./lib/output-file.mjs");
      await writeJsonRecord(options.outPath, target);
    }
    writeGithubOutput(options.githubOutputPath, {
      rollback_image_ref: target.imageRef,
      rollback_image_digest: target.digest,
      rollback_image_tag: target.tag,
      rollback_repository: target.repository,
      rollback_components: target.componentNames.join(","),
      rollback_registry_name: target.registryName,
      rollback_source_revision: target.sourceRevision,
      rollback_target_commit: target.lastKnownGoodCommit,
      rollback_release_tag: target.releaseTag,
      last_known_good_commit: target.lastKnownGoodCommit,
    });
    console.log(JSON.stringify(target, null, 2));
    return 0;
  }

  if (options.command === "verify-deployment-transition") {
    const rollbackTargetPath = requiredOption(options.rollbackTargetPath, "rollback-target");
    const rollbackTarget = parseJsonCommandOutput(readFileSync(rollbackTargetPath, "utf8"), "rollback target file");
    const deployAttempts = options.deployAttemptsPath
      ? parseJsonCommandOutput(readFileSync(options.deployAttemptsPath, "utf8"), "deploy attempts file")
      : undefined;
    const transition = await verifyKubernetesDeploymentTransition({ ...options, rollbackTarget, deployAttempts });
    if (options.outPath) {
      await writeJsonRecord(options.outPath, transition);
    }
    console.log(JSON.stringify(transition, null, 2));
    return 0;
  }

  if (options.command === "recover-stale-pending-upgrade") {
    const recovery = await recoverStableStalePendingUpgrade({
      ...options,
      onAdmission: options.admissionOutPath
        ? (admission) => writeJsonRecord(options.admissionOutPath, admission)
        : undefined,
    });
    if (options.outPath) {
      await writeJsonRecord(options.outPath, recovery);
    }
    writeGithubOutput(options.githubOutputPath, {
      result: recovery.result,
      recovery_source_revision: recovery.admission?.sourceRevision ?? "",
      recovery_pending_revision: recovery.admission?.pendingRevision ?? "",
      recovery_resulting_revision: recovery.rollback?.rollbackIdentity?.resultingRevision ?? "",
      recovery_observed_tag: recovery.rollback?.rollbackIdentity?.observedTag ?? "",
      recovery_observed_digest: recovery.rollback?.rollbackIdentity?.observedDigest ?? "",
    });
    console.log(JSON.stringify(recovery, null, 2));
    return recovery.result === "success" ? 0 : 1;
  }

  if (options.command === "teardown") {
    const evidence = await teardownPlatformKubernetesNamespace(options);
    if (options.outPath) {
      const { writeJsonRecord } = await import("./lib/output-file.mjs");
      await writeJsonRecord(options.outPath, evidence);
    }
    writeGithubOutput(options.githubOutputPath, {
      result: evidence.result,
      release_uninstalled: String(evidence.releaseUninstalled),
    });
    console.log(JSON.stringify(evidence, null, 2));
    return 0;
  }

  if (options.command === "preview-postgres-snapshot") {
    return capturePreviewPostgresConnectionSnapshot(options);
  }

  const diagnostics = await capturePlatformKubernetesDiagnostics({
    ...options,
    captureOutput: Boolean(options.outPath),
  });
  if (options.outPath) {
    await writeJsonRecord(options.outPath, buildKubernetesDiagnosticsRecord({ ...options, ...diagnostics }));
  }
  return 0;
}

// After a successful staging deploy, names the Corten admin image it deployed as the step's corten_admin_image
// output. Every staging deploy deploys the Corten admin, and production takes the image only from there, so the
// digest production runs is the one staging's Smoke check smoked.
export function recordDeployedCortenAdminImage(options = {}) {
  if (options.envOverrides?.DEPLOYMENT_ENVIRONMENT !== "staging") return null;
  writeGithubOutput(options.githubOutputPath, { corten_admin_image: options.cortenAdminImage });
  return options.cortenAdminImage;
}

// The same for the Corten marketplace, which every staging deploy deploys: the step's corten_marketplace_image
// output, written only after a successful staging deploy, is the only image production's marketplace-corten takes.
export function recordDeployedCortenMarketplaceImage(options = {}) {
  if (options.envOverrides?.DEPLOYMENT_ENVIRONMENT !== "staging") return null;
  writeGithubOutput(options.githubOutputPath, { corten_marketplace_image: options.cortenMarketplaceImage });
  return options.cortenMarketplaceImage;
}

// The same for the Corten public app, which every staging deploy deploys: the step's corten_public_image output,
// written only after a successful staging deploy, is the only image production's public-corten takes.
export function recordDeployedCortenPublicImage(options = {}) {
  if (options.envOverrides?.DEPLOYMENT_ENVIRONMENT !== "staging") return null;
  writeGithubOutput(options.githubOutputPath, { corten_public_image: options.cortenPublicImage });
  return options.cortenPublicImage;
}

function writeGithubOutput(filePath, values) {
  if (!filePath) {
    return;
  }

  appendFileSync(
    filePath,
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value ?? ""}`)
      .join("\n")}\n`,
  );
}

// Exported so tests drive the exact CLI output path with injected spawn and clock doubles.
export async function runPlatformKubernetesDeploymentCli(argv, env = process.env, overrides = {}) {
  try {
    return await main(argv, env, overrides);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1]?.endsWith("platform-kubernetes-deployment.mjs")) {
  runPlatformKubernetesDeploymentCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
