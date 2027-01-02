#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import { publicSigningKeys, publicSigningKeysName } from "./lib/ucp-public-signing-keys.mjs";
import {
  buildPlatformHelmValues,
  managedPostgresCaDigestAnnotation,
  managedPostgresCaItemPath,
  managedPostgresCaMountPath,
  platformEnvironmentComponents,
  platformHelmPreviewPostgresName,
  platformWorkSignalScalerDatabaseUrlKey,
} from "./render-platform-helm-values.mjs";
import { managedPostgresConnectionUrl } from "./terraform-state-database-urls.mjs";

// Pods read the cluster CA from the managed Postgres CA Secret volume; every staging and
// production runtime URL names exactly this file as its verify-full sslrootcert.
export const managedPostgresPodCaPath = posix.join(managedPostgresCaMountPath, managedPostgresCaItemPath);

const defaultGeneratedBy = "node ./scripts/platform-kubernetes-secret.mjs";
const previewPostgresAdminUrlKey = "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL";
const previewPostgresSuperuserPasswordKey = "PREVIEW_POSTGRES_SUPERUSER_PASSWORD";
const previewPostgresApplicationPasswordKey = "PREVIEW_POSTGRES_APPLICATION_PASSWORD";
const platformRuntimeSecretFieldManager = "chase-sets-platform-runtime";
export const managedPostgresCaSecretName = "chase-sets-platform-runtime";
export const managedPostgresCaSecretKey = "managed-postgres-ca.crt";
export const managedPostgresCaFieldManager = "chase-sets-managed-postgres-ca";

// KEDA opens the staging worker scaler's Postgres connection from its own operator pod. That pod gets
// a copy of the public cluster CA only (never the runtime Secret), mounted read-only at a fixed path
// that the scaler connection value names.
export const kedaNamespace = "keda";
export const kedaOperatorDeploymentName = "keda-operator";
export const kedaOperatorContainerName = "keda-operator";
export const kedaManagedPostgresCaName = "chase-sets-managed-postgres-ca";
// Each CA lives in its own immutable ConfigMap named by its digest, so the mounted copy never changes
// in place: rotation publishes a new ConfigMap and one Deployment patch moves the reference.
export const kedaManagedPostgresCaConfigMapName = (digest) => `${kedaManagedPostgresCaName}-${digest}`;
export const kedaManagedPostgresCaMountPath = "/etc/chase-sets/managed-postgres";
export const kedaManagedPostgresCaPath = posix.join(kedaManagedPostgresCaMountPath, managedPostgresCaItemPath);
export const kedaManagedPostgresCaFieldManager = "chase-sets-keda-managed-postgres-ca";

// Without explicit values, the key set also covers the components only this environment deploys,
// so a key that no base component reads (the public app's Discord invite) is still written. A caller
// that passes its own values owns the whole component set, unless it passes environmentComponents too.
export function collectPlatformSecretKeys(values, options = {}) {
  const environmentComponents =
    options.environmentComponents ?? (values ? {} : platformEnvironmentComponents(options.deploymentEnvironment));
  values ??= buildPlatformHelmValues({ deploymentEnvironment: options.deploymentEnvironment });
  const env = options.env ?? process.env;
  const keys = new Set();
  const components = [
    ...Object.values(values.components ?? {}),
    ...Object.values(environmentComponents).filter((component) => component.enabled !== false),
  ];

  for (const component of components) {
    for (const entry of component.env ?? []) {
      if (!entry.secret) continue;
      const key = entry.secretKey ?? entry.name;
      // The production deploy owns the Payments overlap key only while rotating, and the staging deploy always
      // writes the digest of the connector drill's secret, empty where there is none, and the public signing keys.
      // Any other optional key is not the deploy's to write.
      if (
        !entry.optional ||
        (key === "STRIPE_WEBHOOK_SECRET_PREVIOUS" &&
          options.deploymentEnvironment === "production" &&
          env[key]?.trim()) ||
        (["CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256", publicSigningKeysName].includes(key) &&
          options.deploymentEnvironment === "staging")
      ) {
        keys.add(key);
      }
    }
  }

  if (
    options.observabilityEnabled !== false &&
    options.observabilityEnabled !== "false" &&
    (options.deploymentEnvironment === "staging" || options.deploymentEnvironment === "production")
  ) {
    const collectorTokenKey = values.observability?.exporter?.secretKey;
    if (collectorTokenKey) {
      keys.add(collectorTokenKey);
    }
  }

  return [...keys].sort((left, right) => left.localeCompare(right, "en"));
}

export function deriveOtlpWriteToken(headers) {
  const expectedHeader = "X-Chase-Sets-Observability-Token";
  const entries = String(headers ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator < 1) {
      continue;
    }
    const name = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    if (name.toLowerCase() === expectedHeader.toLowerCase() && value) {
      return value;
    }
  }

  throw new Error(`${expectedHeader} is required in OTEL_EXPORTER_OTLP_HEADERS for Kubernetes collection.`);
}

export function buildManagedPostgresDatabaseEnv(options) {
  const environment = options.environment ?? "managed";
  const queryConnectionMode = options.queryConnectionMode ?? "direct";
  if (queryConnectionMode !== "direct" && queryConnectionMode !== "pooled") {
    throw new Error(`Unsupported ${environment} query connection mode '${queryConnectionMode}'.`);
  }

  const resources = Array.isArray(options.terraformState?.resources) ? options.terraformState.resources : [];
  const resource = (type, name) => resources.find((candidate) => candidate.type === type && candidate.name === name);
  const indexed = (item) =>
    new Map((item?.instances ?? []).map((instance) => [String(instance.index_key ?? ""), instance.attributes ?? {}]));
  const cluster = resource("digitalocean_database_cluster", "postgres");
  const databases = indexed(resource("digitalocean_database_db", "contexts"));
  const contextUsers = indexed(resource("digitalocean_database_user", "contexts"));
  const wakeUsers = indexed(resource("digitalocean_database_user", "wake_listeners"));
  const contextPools = indexed(resource("digitalocean_database_connection_pool", "contexts"));
  const clusterAttrs = cluster?.instances?.[0]?.attributes ?? {};

  if (!clusterAttrs.host || !clusterAttrs.port) {
    throw new Error(
      `${capitalize(environment)} Terraform state does not contain a usable DigitalOcean database cluster.`,
    );
  }

  const directUrlFor = (contextName, users, buildUrl = managedPostgresPodUrl) => {
    const database = databases.get(contextName);
    const user = users.get(contextName);
    if (!database?.name || !user?.name || !user?.password) {
      throw new Error(`${capitalize(environment)} Terraform state is missing database/user data for '${contextName}'.`);
    }
    return buildUrl({
      username: user.name,
      password: user.password,
      host: clusterAttrs.host,
      port: clusterAttrs.port,
      database: database.name,
    });
  };
  const pooledUrlFor = (contextName) => {
    const pool = contextPools.get(contextName);
    const contextUser = contextUsers.get(contextName);
    const username = pool?.user || contextUser?.name;
    const password = pool?.password || contextUser?.password;
    if (
      !pool?.name ||
      !pool?.host ||
      !pool?.port ||
      !username ||
      !password ||
      (pool.mode && pool.mode !== "transaction")
    ) {
      throw new Error(`${capitalize(environment)} Terraform state is missing a transaction pool for '${contextName}'.`);
    }
    return managedPostgresPodUrl({
      username,
      password,
      host: pool.host,
      port: pool.port,
      database: pool.name,
    });
  };
  const queryUrlFor = (contextName) =>
    queryConnectionMode === "pooled" ? pooledUrlFor(contextName) : directUrlFor(contextName, contextUsers);
  const result = {};

  for (const key of options.secretKeys ?? []) {
    let match = /^BOOTSTRAP_DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
    if (match) {
      result[key] = directUrlFor(contextNameFromEnvToken(match[1]), contextUsers);
      continue;
    }

    if (key === "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL") {
      result[key] = directUrlFor("control", contextUsers);
      continue;
    }

    match = /^DATABASE_URL_([A-Z0-9_]+)_WAITER$/.exec(key);
    if (match) {
      result[key] = directUrlFor(contextNameFromEnvToken(match[1]), wakeUsers);
      continue;
    }

    match = /^WORKER_LISTENER_DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
    if (match) {
      result[key] = directUrlFor(contextNameFromEnvToken(match[1]), wakeUsers);
      continue;
    }

    match = /^DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
    if (match) {
      result[key] = queryUrlFor(contextNameFromEnvToken(match[1]));
      continue;
    }

    if (key === "PLATFORM_CONTROL_DATABASE_URL") {
      result[key] = queryUrlFor("control");
      continue;
    }

    if (key === "PLATFORM_WORK_SIGNAL_DATABASE_URL") {
      result[key] = directUrlFor("control", contextUsers);
      continue;
    }

    if (key === platformWorkSignalScalerDatabaseUrlKey) {
      result[key] = directUrlFor("control", contextUsers, kedaScalerPostgresUrl);
    }
  }

  return result;
}

export function exportManagedPostgresDatabaseEnv(options) {
  const databaseEnv = buildManagedPostgresDatabaseEnv(options);
  const githubEnvPath = options.githubEnvPath ?? process.env.GITHUB_ENV;
  if (!githubEnvPath) {
    throw new Error("GITHUB_ENV is required to export managed Postgres database URLs.");
  }

  const lines = Object.entries(databaseEnv).map(([name, value]) => {
    (options.log ?? console.log)(`::add-mask::${value}`);
    return `${name}=${value}`;
  });
  appendFileSync(githubEnvPath, `${lines.join("\n")}\n`);

  return { keyCount: lines.length, keys: Object.keys(databaseEnv) };
}

function environmentComponentsFor(options, deploymentEnvironment) {
  if (options.environmentComponents) return options.environmentComponents;
  return options.values ? {} : platformEnvironmentComponents(deploymentEnvironment, { repoRoot: options.repoRoot });
}

export function buildPlatformSecretManifest(options = {}) {
  return buildPlatformSecretBundle(options).runtimeSecret;
}

export function buildPlatformSecretBundle(options = {}) {
  const env = options.env ?? process.env;
  const deploymentEnvironment =
    options.deploymentEnvironment ?? options.env?.DEPLOYMENT_ENVIRONMENT ?? process.env.DEPLOYMENT_ENVIRONMENT;
  const values = options.values ?? buildPlatformHelmValues({ repoRoot: options.repoRoot, deploymentEnvironment });
  const environmentComponents = environmentComponentsFor(options, deploymentEnvironment);
  const secretName = options.secretName ?? values.global?.existingSecretName;
  const namespace = options.namespace;
  const observabilityEnabled = options.observabilityEnabled ?? env.OBSERVABILITY_ENABLED ?? true;
  const secretKeys =
    options.secretKeys ??
    collectPlatformSecretKeys(values, { deploymentEnvironment, observabilityEnabled, env, environmentComponents });
  const previewPostgres = buildPreviewPostgresSecretMaterial({ ...options, values, env, secretKeys });
  const collectorTokenKey = values.observability?.exporter?.secretKey;
  const collectorRuntimeEnv =
    collectorTokenKey && secretKeys.includes(collectorTokenKey) && !Object.hasOwn(env, collectorTokenKey)
      ? { [collectorTokenKey]: deriveOtlpWriteToken(env.OTEL_EXPORTER_OTLP_HEADERS) }
      : {};
  // Always worked out here, so nobody has to keep them in step with the private key.
  const signingKeysEnv = secretKeys.includes(publicSigningKeysName)
    ? { [publicSigningKeysName]: publicSigningKeys(env) }
    : {};
  const resolvedEnv = { ...env, ...(previewPostgres?.runtimeEnv ?? {}), ...collectorRuntimeEnv, ...signingKeysEnv };
  const requiredMissing = secretKeys.filter((key) => !Object.hasOwn(resolvedEnv, key));

  if (!secretName) {
    throw new Error("Platform Kubernetes secret name is required.");
  }

  if (requiredMissing.length > 0) {
    throw new Error(`Missing Kubernetes secret environment value(s): ${requiredMissing.join(", ")}.`);
  }

  refuseUnusableEbayApplicationKeys({ env: resolvedEnv, values, environmentComponents });

  const runtimeSecret = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: secretName,
      ...(namespace ? { namespace } : {}),
      labels: {
        "app.kubernetes.io/name": "chase-sets-platform",
        "app.kubernetes.io/component": "runtime-secrets",
        "app.kubernetes.io/managed-by": "github-actions",
      },
      annotations: {
        "chase-sets.com/generated-by": defaultGeneratedBy,
      },
    },
    type: "Opaque",
    data: Object.fromEntries(
      secretKeys.map((key) => [key, Buffer.from(String(resolvedEnv[key] ?? ""), "utf8").toString("base64")]),
    ),
  };

  return {
    runtimeSecret,
    previewPostgresSecret: previewPostgres?.secret ?? null,
  };
}

// platform-api refuses to start on an eBay application key it cannot send, and a rolled back release would
// read the same Secret, so a malformed or half-set pair stops here. The rule is that of
// parseEbayApplicationKeyAuthorityConfiguration, applied to the Secret keys each component reads.
// Where real seller accounts are on, parseEbayOAuthConfiguration also refuses to start without all three
// production values, so none of them may be missing there.
function refuseUnusableEbayApplicationKeys({ env, values, environmentComponents }) {
  const components = values.components ?? {};
  for (const id of new Set([...Object.keys(components), ...Object.keys(environmentComponents)])) {
    const entries = environmentComponents[id]?.env ?? components[id]?.env ?? [];
    const keyFor = (name) => {
      const entry = entries.find((candidate) => candidate.name === name && candidate.secret);
      return entry && (entry.secretKey ?? entry.name);
    };
    const idKey = keyFor("EBAY_APPLICATION_CLIENT_ID");
    const secretKey = keyFor("EBAY_APPLICATION_CLIENT_SECRET");
    const usable = (value) => /^[\x21-\x7e]{1,2048}$/.test(value ?? "");
    const connectsRealAccounts = entries.some(
      (entry) => entry.name === "EBAY_PRODUCTION_CONNECTION_ENABLED" && entry.value === "true",
    );
    if (connectsRealAccounts) {
      const ruNameKey = keyFor("EBAY_OAUTH_RUNAME");
      const complete = [idKey, secretKey, ruNameKey].every((key) => key && usable(env[key]));
      if (!complete || env[secretKey].startsWith("SBX-")) {
        throw new Error(
          `${id} connects real eBay accounts, so ${[idKey, secretKey, ruNameKey].filter(Boolean).join(", ")} must all be set to production values. The Kubernetes Secret was not changed.`,
        );
      }
    }
    if (!idKey || !secretKey || (!env[idKey] && !env[secretKey])) continue;
    if (!usable(env[idKey]) || env[idKey].includes(":") || !usable(env[secretKey])) {
      throw new Error(
        `${idKey} and ${secretKey} are not a usable eBay application key pair. The Kubernetes Secret was not changed.`,
      );
    }
  }
}
export function buildNamespaceManifest(namespace) {
  if (!namespace) {
    return null;
  }

  return {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name: namespace,
      labels: {
        "app.kubernetes.io/name": "chase-sets-platform",
        "app.kubernetes.io/managed-by": "github-actions",
      },
      annotations: {
        "chase-sets.com/generated-by": defaultGeneratedBy,
      },
    },
  };
}

export async function applyPlatformSecretManifest(options = {}) {
  const bundle =
    options.bundle ??
    (options.manifest
      ? { runtimeSecret: options.manifest, previewPostgresSecret: null }
      : buildPlatformSecretBundle(options));
  const manifest = bundle.runtimeSecret;
  const kubectlPath = options.kubectlPath ?? "kubectl";
  const namespace = manifest.metadata.namespace;
  const namespaceManifest = buildNamespaceManifest(namespace);

  if (namespaceManifest) {
    await applyManifest({ manifest: namespaceManifest, kubectlPath, spawn: options.spawn });
  }

  if (bundle.previewPostgresSecret) {
    await applyManifest({ manifest: bundle.previewPostgresSecret, kubectlPath, spawn: options.spawn });
  }

  await applyManifest({
    manifest,
    kubectlPath,
    spawn: options.spawn,
    args: [
      "apply",
      "--server-side",
      "--force-conflicts",
      "--field-manager",
      platformRuntimeSecretFieldManager,
      "-f",
      "-",
    ],
  });

  return {
    name: manifest.metadata.name,
    namespace: namespace ?? null,
    keyCount: Object.keys(manifest.data ?? {}).length,
    ...(bundle.previewPostgresSecret ? { previewPostgresSecretName: bundle.previewPostgresSecret.metadata.name } : {}),
  };
}

export function buildManagedPostgresCaSecretManifest(options = {}) {
  const namespace = options.namespace;
  const certificate = options.certificate;
  if (!namespace) {
    throw new Error("Managed Postgres CA Secret namespace is required.");
  }
  if (!Buffer.isBuffer(certificate) || certificate.length === 0) {
    throw new Error("Managed Postgres CA certificate bytes are required.");
  }
  if (!options.resourceVersion) {
    throw new Error("Existing managed Postgres CA Secret resourceVersion is required.");
  }

  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: managedPostgresCaSecretName,
      namespace,
      resourceVersion: String(options.resourceVersion),
    },
    data: {
      [managedPostgresCaSecretKey]: certificate.toString("base64"),
    },
  };
}

export async function applyManagedPostgresCaSecret(options = {}) {
  const resourceVersion =
    options.resourceVersion ??
    (await readManagedPostgresCaSecretResourceVersion({
      namespace: options.namespace,
      kubectlPath: options.kubectlPath ?? "kubectl",
      spawn: options.spawn,
    }));
  const manifest = buildManagedPostgresCaSecretManifest({ ...options, resourceVersion });
  if (
    manifest?.kind !== "Secret" ||
    manifest?.metadata?.name !== managedPostgresCaSecretName ||
    !manifest?.metadata?.namespace ||
    !manifest?.metadata?.resourceVersion ||
    typeof manifest?.data?.[managedPostgresCaSecretKey] !== "string"
  ) {
    throw new Error("Managed Postgres CA reconciliation must target only the canonical Secret key.");
  }

  await applyManifest({
    manifest,
    kubectlPath: options.kubectlPath ?? "kubectl",
    spawn: options.spawn,
    args: ["apply", "--server-side", "--field-manager", managedPostgresCaFieldManager, "-f", "-"],
  });

  return {
    name: managedPostgresCaSecretName,
    namespace: manifest.metadata.namespace,
    key: managedPostgresCaSecretKey,
  };
}

async function readManagedPostgresCaSecretResourceVersion(options) {
  const spawnImpl = options.spawn ?? spawn;
  const args = [
    "get",
    "secret",
    managedPostgresCaSecretName,
    "--namespace",
    options.namespace,
    "--output",
    "jsonpath={.metadata.resourceVersion}",
  ];
  const resourceVersion = await new Promise((resolve, reject) => {
    const child = spawnImpl(options.kubectlPath, args, {
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 && stdout.trim()) {
        resolve(stdout.trim());
        return;
      }
      reject(new Error("The existing managed Postgres CA Secret resourceVersion could not be read."));
    });
  });
  if (!/^[A-Za-z0-9._-]+$/.test(resourceVersion)) {
    throw new Error("The existing managed Postgres CA Secret resourceVersion was invalid.");
  }
  return resourceVersion;
}

export function buildKedaManagedPostgresCaManifests(options = {}) {
  const certificate = options.certificate;
  const digest = options.managedPostgresCaSha256;
  if (!Buffer.isBuffer(certificate) || certificate.length === 0) {
    throw new Error("Managed Postgres CA certificate bytes are required.");
  }
  if (!/^[0-9a-f]{64}$/.test(digest ?? "")) {
    throw new Error("The managed Postgres CA digest must be a lowercase SHA-256 digest.");
  }
  if (createHash("sha256").update(certificate).digest("hex") !== digest) {
    throw new Error("The managed Postgres CA certificate does not match the reconciled digest.");
  }

  const configMapName = kedaManagedPostgresCaConfigMapName(digest);
  const configMap = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: configMapName,
      namespace: kedaNamespace,
      labels: { "app.kubernetes.io/name": kedaManagedPostgresCaName, "app.kubernetes.io/managed-by": "github-actions" },
      annotations: { [managedPostgresCaDigestAnnotation]: digest },
    },
    immutable: true,
    data: { [managedPostgresCaItemPath]: certificate.toString("utf8") },
  };
  // A partial server-side apply under its own field manager: it owns only this volume, mount and
  // digest annotation, so re-applying the pinned KEDA manifest leaves them in place. The volume's
  // ConfigMap reference and the digest annotation change in this one patch, so a rejected patch
  // leaves the operator on its previous, unchanged CA, and an accepted one rolls it onto the new CA.
  const operatorPatch = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: kedaOperatorDeploymentName, namespace: kedaNamespace },
    spec: {
      template: {
        metadata: { annotations: { [managedPostgresCaDigestAnnotation]: digest } },
        spec: {
          containers: [
            {
              name: kedaOperatorContainerName,
              volumeMounts: [
                { name: kedaManagedPostgresCaName, mountPath: kedaManagedPostgresCaMountPath, readOnly: true },
              ],
            },
          ],
          volumes: [
            {
              name: kedaManagedPostgresCaName,
              configMap: {
                name: configMapName,
                items: [{ key: managedPostgresCaItemPath, path: managedPostgresCaItemPath }],
              },
            },
          ],
        },
      },
    },
  };
  return { configMap, operatorPatch };
}

export async function applyKedaManagedPostgresCa(options = {}) {
  const kubectlPath = options.kubectlPath ?? "kubectl";
  if (!options.namespace) {
    throw new Error("The namespace holding the managed Postgres CA Secret is required.");
  }
  const certificate =
    options.certificate ??
    (await readManagedPostgresCaCertificate({ namespace: options.namespace, kubectlPath, spawn: options.spawn }));
  const { configMap, operatorPatch } = buildKedaManagedPostgresCaManifests({
    certificate,
    managedPostgresCaSha256: options.managedPostgresCaSha256,
  });
  const args = ["apply", "--server-side", "--field-manager", kedaManagedPostgresCaFieldManager, "-f", "-"];
  // Publishing the new immutable ConfigMap cannot affect the running operator; only the Deployment
  // patch below switches to it.
  await applyManifest({ manifest: configMap, kubectlPath, spawn: options.spawn, args });
  await applyManifest({ manifest: operatorPatch, kubectlPath, spawn: options.spawn, args });
  return {
    namespace: kedaNamespace,
    configMap: configMap.metadata.name,
    deployment: kedaOperatorDeploymentName,
    caPath: kedaManagedPostgresCaPath,
    managedPostgresCaSha256: options.managedPostgresCaSha256,
  };
}

// The JSONPath limits what kubectl prints to this process to the CA key; kubectl itself still
// receives the whole Secret from the API server.
async function readManagedPostgresCaCertificate(options) {
  const spawnImpl = options.spawn ?? spawn;
  const jsonPathKey = managedPostgresCaSecretKey.replaceAll(".", "\\.");
  const args = [
    "get",
    "secret",
    managedPostgresCaSecretName,
    "--namespace",
    options.namespace,
    "--output",
    `jsonpath={.data.${jsonPathKey}}`,
  ];
  const encoded = await new Promise((resolve, reject) => {
    const child = spawnImpl(options.kubectlPath, args, {
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 && stdout.trim()) {
        resolve(stdout.trim());
        return;
      }
      reject(new Error("The managed Postgres CA could not be read from its Secret."));
    });
  });
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error("The managed Postgres CA Secret value was not base64.");
  }
  return Buffer.from(encoded, "base64");
}

function buildPreviewPostgresSecretMaterial(options) {
  const environment = options.deploymentEnvironment ?? options.env.DEPLOYMENT_ENVIRONMENT;
  if (environment !== "preview") {
    return {
      secret: null,
      runtimeEnv: {
        [previewPostgresAdminUrlKey]: "",
      },
    };
  }

  const values = options.values;
  const previewPostgres = values.previewPostgres ?? {};
  const secretName = previewPostgres.secretName;
  const namespace = options.namespace;
  const serviceName =
    options.previewPostgresServiceName ??
    platformHelmPreviewPostgresName({ releaseName: options.release ?? options.env.CHASE_SETS_HELM_RELEASE });
  const port = previewPostgres.service?.port ?? 5432;
  const superuserPassword =
    options.env[previewPostgresSuperuserPasswordKey] ?? options.superuserPassword ?? generateSecretToken(options);
  const applicationPassword =
    options.env[previewPostgresApplicationPasswordKey] ?? options.applicationPassword ?? generateSecretToken(options);
  const runtimeEnv = {
    [previewPostgresAdminUrlKey]: postgresUrl({
      username: "postgres",
      password: superuserPassword,
      host: serviceName,
      port,
      database: "postgres",
    }),
  };

  for (const key of options.secretKeys) {
    if (Object.hasOwn(options.env, key)) {
      continue;
    }
    const contextName = contextNameForDatabaseSecretKey(key);
    if (!contextName) {
      continue;
    }

    runtimeEnv[key] = postgresUrl({
      username: previewDatabaseUser(contextName),
      password: applicationPassword,
      host: serviceName,
      port,
      database: previewDatabaseName(contextName),
    });
  }

  if (!secretName) {
    throw new Error("Preview Postgres secret name is required.");
  }

  return {
    runtimeEnv,
    secret: {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: secretName,
        ...(namespace ? { namespace } : {}),
        labels: {
          "app.kubernetes.io/name": "chase-sets-platform",
          "app.kubernetes.io/component": "preview-postgres",
          "app.kubernetes.io/managed-by": "github-actions",
        },
        annotations: {
          "chase-sets.com/generated-by": defaultGeneratedBy,
        },
      },
      type: "Opaque",
      data: {
        [previewPostgres.superuserSecretKey ?? "POSTGRES_PASSWORD"]: Buffer.from(superuserPassword, "utf8").toString(
          "base64",
        ),
        [previewPostgres.applicationSecretKey ?? "APP_DATABASE_PASSWORD"]: Buffer.from(
          applicationPassword,
          "utf8",
        ).toString("base64"),
      },
    },
  };
}

function contextNameForDatabaseSecretKey(key) {
  if (key === "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL") {
    return "control";
  }

  let match = /^BOOTSTRAP_DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
  if (match) {
    return contextNameFromEnvToken(match[1]);
  }

  if (
    key === "PLATFORM_CONTROL_DATABASE_URL" ||
    key === "PLATFORM_WORK_SIGNAL_DATABASE_URL" ||
    key === platformWorkSignalScalerDatabaseUrlKey
  ) {
    return "control";
  }

  match = /^DATABASE_URL_([A-Z0-9_]+)_WAITER$/.exec(key);
  if (match) {
    return contextNameFromEnvToken(match[1]);
  }

  match = /^DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
  if (match) {
    return contextNameFromEnvToken(match[1]);
  }

  match = /^WORKER_LISTENER_DATABASE_URL_([A-Z0-9_]+)$/.exec(key);
  if (match) {
    return contextNameFromEnvToken(match[1]);
  }

  return null;
}

function contextNameFromEnvToken(token) {
  return token.toLowerCase().replaceAll("_", "-");
}

function previewDatabaseName(contextName) {
  return `chase_sets_preview_${contextName.replaceAll("-", "_")}`;
}

function previewDatabaseUser(contextName) {
  return `cs_preview_${contextName.replaceAll("-", "_")}`;
}

function postgresUrl({ username, password, host, port, database }) {
  // The disposable in-cluster preview Postgres serves TLS only to the native
  // Discovery host, which the worker hands a verify-full form of these URLs. The runtime
  // pool admits sslmode=disable only for this release's preview Service, which
  // the chart also renders into each pod, under DEPLOYMENT_ENVIRONMENT=preview,
  // and refuses a missing mode for non-loopback hosts.
  return `postgresql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}?sslmode=disable`;
}

function managedPostgresPodUrl({ username, password, host, port, database }) {
  return managedPostgresConnectionUrl(
    `postgresql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`,
    managedPostgresPodCaPath,
  );
}

// KEDA's pgx client verifies the same host against the same CA, but it reads the copy mounted into the
// KEDA operator and must not receive uselibpqcompat: pgx forwards unknown URL parameters to Postgres
// as startup runtime parameters, which the server rejects.
export function kedaScalerPostgresUrl({ username, password, host, port, database }) {
  const url = new URL(
    `postgresql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`,
  );
  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.set("sslrootcert", kedaManagedPostgresCaPath);
  return url.toString();
}

function capitalize(value) {
  return value.length > 0 ? `${value[0].toUpperCase()}${value.slice(1)}` : value;
}

function generateSecretToken(options) {
  const bytes = options.randomBytes?.(24) ?? randomBytes(24);
  return Buffer.from(bytes).toString("base64url");
}

async function applyManifest(options) {
  const spawnImpl = options.spawn ?? spawn;
  const input = `${JSON.stringify(options.manifest)}\n`;
  const kubectlPath = options.kubectlPath;

  await new Promise((resolve, reject) => {
    const args = options.args ?? ["apply", "-f", "-"];
    const child = spawnImpl(kubectlPath, args, {
      stdio: ["pipe", "inherit", "inherit"],
      windowsHide: true,
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${kubectlPath} ${args.join(" ")} exited with code ${code ?? "unknown"}.`));
    });
    child.stdin.end(input);
  });
}

export function summarizePlatformSecret(options = {}) {
  const deploymentEnvironment = options.deploymentEnvironment ?? options.env?.DEPLOYMENT_ENVIRONMENT;
  const values = options.values ?? buildPlatformHelmValues({ repoRoot: options.repoRoot, deploymentEnvironment });
  const environmentComponents = environmentComponentsFor(options, deploymentEnvironment);
  const observabilityEnabled = options.observabilityEnabled ?? options.env?.OBSERVABILITY_ENABLED ?? true;
  const secretKeys =
    options.secretKeys ??
    collectPlatformSecretKeys(values, {
      deploymentEnvironment,
      observabilityEnabled,
      env: options.env,
      environmentComponents,
    });
  const previewPostgres = buildPreviewPostgresSecretMaterial({
    ...options,
    values,
    env: options.env ?? process.env,
    secretKeys,
  });
  return {
    name: options.secretName ?? values.global?.existingSecretName,
    namespace: options.namespace ?? null,
    keyCount: secretKeys.length,
    keys: secretKeys,
    ...(previewPostgres?.secret ? { previewPostgresSecretName: previewPostgres.secret.metadata.name } : {}),
  };
}

function parseArgs(argv, env = process.env) {
  const options = {
    namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE,
    secretName: env.CHASE_SETS_PLATFORM_SECRET_NAME,
    release: env.CHASE_SETS_HELM_RELEASE,
    deploymentEnvironment: env.DEPLOYMENT_ENVIRONMENT,
    observabilityEnabled: env.OBSERVABILITY_ENABLED,
    dryRun: false,
    exportDatabaseUrls: false,
    terraformStatePath: undefined,
    databaseEnvironment: env.DEPLOYMENT_ENVIRONMENT,
    queryConnectionMode: "direct",
    kubectlPath: env.KUBECTL_PATH ?? "kubectl",
    kedaManagedPostgresCaSha256: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--export-database-urls") {
      options.exportDatabaseUrls = true;
      options.terraformStatePath = readNextArg(argv, ++index, arg);
    } else if (arg === "--keda-managed-postgres-ca-sha256") {
      options.kedaManagedPostgresCaSha256 = readNextArg(argv, ++index, arg);
    } else if (arg === "--database-environment") {
      options.databaseEnvironment = readNextArg(argv, ++index, arg);
    } else if (arg === "--query-connection-mode") {
      options.queryConnectionMode = readNextArg(argv, ++index, arg);
    } else if (arg === "--namespace") {
      options.namespace = readNextArg(argv, ++index, arg);
    } else if (arg === "--deployment-environment") {
      options.deploymentEnvironment = readNextArg(argv, ++index, arg);
    } else if (arg === "--observability-enabled") {
      options.observabilityEnabled = readNextArg(argv, ++index, arg);
    } else if (arg === "--secret-name") {
      options.secretName = readNextArg(argv, ++index, arg);
    } else if (arg === "--kubectl") {
      options.kubectlPath = readNextArg(argv, ++index, arg);
    } else {
      throw new Error(
        "Usage: node ./scripts/platform-kubernetes-secret.mjs [--dry-run] [--namespace <name>] [--secret-name <name>] [--kubectl <path>] [--export-database-urls <terraform-state-path> --database-environment <name> --query-connection-mode <direct|pooled>] [--keda-managed-postgres-ca-sha256 <digest> --namespace <ca-secret-namespace>]",
      );
    }
  }

  return options;
}

function readNextArg(argv, index, name) {
  const value = argv[index];
  if (!value) {
    throw new Error(`${name} requires a value.`);
  }
  return value;
}

// A GitHub secret that is not set arrives as an empty text, which the Secret would hold and the pods find out only
// when a picture is stored.
function refuseMissingStorageKeys(env) {
  const missing = ["CATALOG_ASSET_S3_ACCESS_KEY_ID", "CATALOG_ASSET_S3_SECRET_ACCESS_KEY"].filter((key) => !env[key]);
  if (missing.length > 0) {
    throw new Error(`${missing.join(" and ")} must be set. The Kubernetes Secret was not changed.`);
  }
}

async function main(argv, env = process.env) {
  const options = parseArgs(argv, env);
  if (options.kedaManagedPostgresCaSha256 !== undefined) {
    if (options.dryRun || options.exportDatabaseUrls) {
      throw new Error("--keda-managed-postgres-ca-sha256 cannot be combined with --dry-run or --export-database-urls.");
    }
    await applyKedaManagedPostgresCa({
      namespace: options.namespace,
      managedPostgresCaSha256: options.kedaManagedPostgresCaSha256,
      kubectlPath: options.kubectlPath,
    });
    return 0;
  }
  if (options.exportDatabaseUrls) {
    if (options.dryRun) {
      throw new Error("--dry-run and --export-database-urls cannot be combined.");
    }
    const secretSummary = summarizePlatformSecret(options);
    const result = exportManagedPostgresDatabaseEnv({
      terraformState: JSON.parse(readFileSync(options.terraformStatePath, "utf8")),
      secretKeys: secretSummary.keys,
      environment: options.databaseEnvironment,
      queryConnectionMode: options.queryConnectionMode,
      githubEnvPath: env.GITHUB_ENV,
    });
    console.log(
      `Exported ${result.keyCount} ${options.databaseEnvironment ?? "managed"} Kubernetes database URL values.`,
    );
    return 0;
  }
  if (options.dryRun) {
    console.log(JSON.stringify(summarizePlatformSecret(options), null, 2));
    return 0;
  }

  refuseMissingStorageKeys(env);
  const result = await applyPlatformSecretManifest({ ...options, env });
  console.log(
    `Applied Kubernetes Secret ${result.namespace ? `${result.namespace}/` : ""}${result.name} with ${result.keyCount} keys.`,
  );
  return 0;
}

if (process.argv[1]?.endsWith("platform-kubernetes-secret.mjs")) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
