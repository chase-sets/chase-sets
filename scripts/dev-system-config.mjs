import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { buildMinimalProcessEnvironment } from "./lib/process.mjs";
import { browserE2eLifecyclePathEnv } from "./browser-e2e-evidence.mjs";
import { doksProductionNativeProjectionGroups, listedNativeGroups } from "./render-platform-helm-values.mjs";

export function readSandboxPostgresSettings({ invocation, env, execute = spawnSync }) {
  const settings = ["max_connections", "superuser_reserved_connections", "reserved_connections"];
  const result = execute(
    invocation.command,
    [
      ...invocation.args,
      "exec",
      "-T",
      "postgres",
      "env",
      "-i",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "psql",
      "-X",
      "-h",
      "/var/run/postgresql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-c",
      settings.map((name) => `SHOW ${name};`).join(" "),
    ],
    { env: buildMinimalProcessEnvironment(env), encoding: "utf8", windowsHide: true },
  );
  if (result.error || result.status !== 0) {
    const composeDiagnostic = "docker: unknown command: docker compose";
    const diagnostic = result.stderr?.includes(composeDiagnostic) ? composeDiagnostic : "Diagnostic text omitted.";
    throw new Error(`Unable to SHOW owned sandbox Postgres settings. Exit status: ${result.status}. ${diagnostic}`, {
      cause: result.error,
    });
  }
  const values = result.stdout.trim().split(/\r?\n/);
  if (values.length !== settings.length || values.some((value) => !/^\d+$/.test(value)))
    throw new Error("Missing or invalid sandbox Postgres SHOW settings.");
  return Object.fromEntries(settings.map((name, index) => [name, Number(values[index])]));
}

export function assertSandboxPostgresSettings(effective, composeSource) {
  const configuredSettings = configuredSandboxPostgresSettings(composeSource);
  for (const name of ["max_connections", "superuser_reserved_connections", "reserved_connections"]) {
    const configured = configuredSettings[name];
    if (!Number.isSafeInteger(configured) || effective[name] !== configured)
      throw new Error(
        `Sandbox Postgres ${name}: configured=${configured}, effective=${effective[name]}. Recreate the owned Postgres container before client fan-out.`,
      );
  }
}

// The sandbox Postgres serves TLS from these files, which its entrypoint makes in the data volume.
const sandboxPostgresTlsSettings = Object.freeze({
  ssl: "on",
  ssl_cert_file: "/var/lib/postgresql/tls/server.crt",
  ssl_key_file: "/var/lib/postgresql/tls/server.key",
});
export const sandboxPostgresCaPath = "/var/lib/postgresql/tls/ca.crt";

export function configuredSandboxPostgresSettings(composeSource) {
  const command = parseYaml(composeSource)?.services?.postgres?.command;
  if (!Array.isArray(command) || command[0] !== "postgres") throw new Error("Missing sandbox Postgres command.");
  const settings = {};
  for (let index = 1; index < command.length; index += 2) {
    const match = /^([a-z_]+)=(\S+)$/.exec(command[index + 1]);
    if (command[index] !== "-c" || !match || Object.hasOwn(settings, match[1]))
      throw new Error("Invalid sandbox Postgres setting.");
    const [, name, value] = match;
    if (Object.hasOwn(sandboxPostgresTlsSettings, name)) {
      if (value !== sandboxPostgresTlsSettings[name]) throw new Error("Invalid sandbox Postgres setting.");
      continue;
    }
    if (!/^\d+$/.test(value)) throw new Error("Invalid sandbox Postgres setting.");
    settings[name] = Number(value);
  }
  return settings;
}

// The API calls its own Identity routes when it signs somebody in, so it needs its own address. Without one it
// would call the host the browser named, which need not serve them.
export function createPlatformApiDevProcessDefinition(sandbox, platformEnvironment) {
  return {
    name: "platform-api",
    workspace: "@chase-sets/app-platform-api",
    env: {
      ...platformEnvironment,
      CHASE_SETS_INTERNAL_API_ORIGIN: sandbox.urls.platformApi,
      PORT: String(sandbox.ports.platformApi),
    },
    port: sandbox.ports.platformApi,
  };
}

// The admin host's base definition. It names no workspace: admin is the Corten pilot's, and only the Corten
// admin browser target runs it, through the pilot binary that applyDevTargetEnvOverrides puts in its place.
export function createAdminWebDevProcessDefinition(sandbox, sandboxEnvironment) {
  return {
    name: "admin-web",
    env: {
      ...sandboxEnvironment,
      PLATFORM_API_URL: sandbox.urls.platformApi,
      VITE_PLATFORM_API_URL: sandbox.urls.platformApi,
      PORT: String(sandbox.ports.adminWeb),
    },
    port: sandbox.ports.adminWeb,
  };
}

/**
 * Reads the CA the sandbox Postgres entrypoint made, so a native client verifies this server as it
 * verifies a managed cluster. The certificate is public; the CA key never leaves the entrypoint.
 */
export function readSandboxPostgresCa({ invocation, env, execute = spawnSync }) {
  const result = execute(
    invocation.command,
    [...invocation.args, "exec", "-T", "postgres", "cat", sandboxPostgresCaPath],
    {
      env: buildMinimalProcessEnvironment(env),
      encoding: "utf8",
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(`Unable to read the sandbox Postgres CA. Exit status: ${result.status}.`, { cause: result.error });
  }
  const pem = String(result.stdout).replaceAll("\r\n", "\n");
  if (!/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/.test(pem)) {
    throw new Error("The sandbox Postgres CA is not a single PEM certificate. Recreate the owned Postgres container.");
  }
  return pem.endsWith("\n") ? pem : `${pem}\n`;
}

// The worker runs the native Discovery host (category and search projections), as every deployed
// environment does; the TypeScript projections are retired. The host serves Unix sockets, or
// owner-only named pipes on Windows.
export function discoveryHostBinaryPath(environment = process.env, platform = process.platform) {
  const configured = environment.WORKER_DISCOVERY_HOST_BINARY?.trim();
  if (configured) return path.resolve(configured);
  const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return path.join(
    repositoryRoot,
    "deployables",
    "platform-worker",
    "native",
    "target",
    "debug",
    platform === "win32" ? "discovery-projections.exe" : "discovery-projections",
  );
}

/** The built host the development worker runs. */
export function resolveDevDiscoveryHost(environment = process.env, platform = process.platform) {
  return { binary: discoveryHostBinaryPath(environment, platform) };
}

// Explicit development environment the child filter would otherwise read as a database selector:
// the native Discovery host's CA path. Its value must be the sandbox CA file, nothing else.
const devPostgresCaName = "CHASE_SETS_DEV_POSTGRES_CA";

/** One of the sandbox's own databases over verified TLS, as a native program asks for it. */
export function verifiedSandboxDatabaseUrl(databaseUrl, ca) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "localhost" || url.search !== "")
    throw new Error("Sandbox database URLs must be plain localhost URLs.");
  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.set("sslrootcert", ca);
  url.searchParams.set("uselibpqcompat", "true");
  return url.toString();
}

/**
 * Points the worker at the host it built and at the sandbox's own databases over verified TLS: the
 * control owner and those of the contexts it works on, each with its own role, as a deployed host binds
 * them.
 */
export function devDiscoveryHostWorkerEnv({ binary, ca, sandbox }) {
  if (!path.isAbsolute(binary) || !path.isAbsolute(ca))
    throw new Error("The Discovery host binary and CA must be absolute.");
  const verified = (databaseUrl) => verifiedSandboxDatabaseUrl(databaseUrl, ca);
  // The owners of the groups and jobs named below.
  const owners = [
    "auth",
    "authenticity",
    "catalog",
    "channels",
    "checkout",
    "collections",
    "commercial-terms",
    "customer-feedback",
    "discovery",
    "fulfillment",
    "identity",
    "inventory",
    "marketplace",
    "notifications",
    "ordering",
    "payments",
    "platform-operations",
    "pricing",
    "public-presence",
    "settlement",
  ].map((owner) => {
    const databaseUrl = sandbox.contextDatabaseUrls[owner];
    if (!databaseUrl) throw new Error(`The sandbox has no ${owner} database.`);
    return [`BOOTSTRAP_DATABASE_URL_${owner.toUpperCase().replaceAll("-", "_")}`, verified(databaseUrl)];
  });
  return {
    WORKER_DISCOVERY_CATEGORY_HOST: "native",
    WORKER_DISCOVERY_SEARCH_HOST: "native",
    WORKER_DISCOVERY_PICKER_HOST: "native",
    // The groups production runs natively, so browser tests exercise the runners its users get.
    WORKER_NATIVE_PROJECTION_GROUPS: listedNativeGroups(doksProductionNativeProjectionGroups),
    WORKER_NATIVE_JOBS:
      "marketplace.seller-availability-restore-sweep,marketplace.seller-away-window-start-sweep,marketplace.review-window-sweep,marketplace.review-opportunity-reminder-sweep,marketplace.review-opportunity-publication,marketplace.review-opportunity-backfill,marketplace.managed-offer-work,marketplace.managed-offer-recovery,settlement.spend-hold-sweep,settlement.seller-funds-release,settlement.account-linkage-closer,pricing.market-rollups-closer,pricing.repricing-drift-sweep,pricing.repricing-activity-digest,pricing.forecast-grading,pricing.market-estimates-closer,pricing.demand-curve-closer,pricing.evaluated-decision-recovery,customer-feedback.attention-digest,platform-operations.support-request-deadline-sweep,platform-operations.gmv-reconciliation,platform-operations.seller-compliance-cohort-sweep,channels.connector-liveness-sweep,channels.ebay-account-deletion-receipt-expiry,inventory.channel-sku-rematch,channels-order-fulfillment-observations,channels-tcgplayer-orders,channels-live-export-snapshots,channels-drift-reconciliation,durable-jobs.retention,work-signals.cleanup,auth.agent-grant-revocation-recovery",
    WORKER_DISCOVERY_HOST_BINARY: binary,
    CHASE_SETS_DEV_POSTGRES_CA: ca,
    ...Object.fromEntries(owners),
    BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: verified(sandbox.controlDatabaseUrl),
  };
}

// The marketplace host's base definition. It names no workspace: the marketplace is the Corten pilot's,
// and only the Corten marketplace browser target runs it, through the pilot binary that
// applyDevTargetEnvOverrides puts in its place.
export function createMarketplaceDevProcessDefinition(sandbox, sandboxEnvironment) {
  return {
    name: "marketplace",
    env: {
      ...sandboxEnvironment,
      PLATFORM_API_URL: sandbox.urls.platformApi,
      VITE_PLATFORM_API_URL: sandbox.urls.platformApi,
      CHASE_SETS_INTERNAL_API_ORIGIN: sandbox.urls.platformApi,
      PORT: String(sandbox.ports.marketplaceWeb),
    },
    port: sandbox.ports.marketplaceWeb,
  };
}

// The public host's base definition. It names no workspace: the public site is the Corten pilot's, and only
// the Corten public browser target runs it, through the pilot binary that applyDevTargetEnvOverrides puts in
// its place.
export function createPublicWebDevProcessDefinition(sandbox, sandboxEnvironment) {
  return {
    name: "public-web",
    env: {
      ...sandboxEnvironment,
      PLATFORM_API_URL: sandbox.urls.platformApi,
      VITE_PLATFORM_API_URL: sandbox.urls.platformApi,
      CHASE_SETS_INTERNAL_API_ORIGIN: sandbox.urls.platformApi,
      CHASE_SETS_MARKETPLACE_ORIGIN: sandbox.urls.marketplaceWeb,
      PORT: String(sandbox.ports.publicWeb),
    },
    port: sandbox.ports.publicWeb,
  };
}

const representativeSnapshotEnvironmentNames = Object.freeze([
  "CATALOG_ASSET_LOCAL_ROOT",
  "REPRESENTATIVE_CATALOG_PACK_MANIFEST_KEYS",
  "REPRESENTATIVE_CATALOG_PACK_SOURCE",
  "REPRESENTATIVE_SNAPSHOT_CACHE_DIR",
  "REPRESENTATIVE_SNAPSHOT_STORAGE_DIR",
  "REPRESENTATIVE_SNAPSHOT_TARGET",
  "SEED_PACKS_SPACES_ACCESS_ID",
  "SEED_PACKS_SPACES_BUCKET",
  "SEED_PACKS_SPACES_ENDPOINT",
  "SEED_PACKS_SPACES_REGION",
  "SEED_PACKS_SPACES_SECRET_KEY",
]);

const representativeSandboxEnvironmentNames = Object.freeze([
  "CHASE_SETS_SANDBOX_BASE_PORT",
  "CHASE_SETS_SANDBOX_ENV_FILE",
  "CHASE_SETS_SANDBOX_ID",
]);

const platformBootstrapSelectorNames = Object.freeze([
  "PLATFORM_DATA_PROFILES",
  "REPRESENTATIVE_CATALOG_PACK_SOURCE",
  "REPRESENTATIVE_CATALOG_REPLAY_EVIDENCE_OUT",
]);

function isSpaceCredentialName(name) {
  return name.startsWith("RELEASE_EVIDENCE_SPACES_") || name.startsWith("SEED_PACKS_SPACES_");
}

function isDatabaseUrlName(name) {
  return (
    name === "DATABASE_URL" ||
    name === "TEST_DATABASE_URL" ||
    name.startsWith("DATABASE_URL_") ||
    name.startsWith("BOOTSTRAP_DATABASE_URL_") ||
    name.endsWith("_DATABASE_URL")
  );
}

function isPotentialDatabaseSelectorName(name) {
  return name.startsWith("PG") || isDatabaseUrlName(name) || /(?:^|_)(?:DATABASE|DB|POSTGRES)(?:_|$)/.test(name);
}

function requireLocalExplicitDatabaseUrl(name, value) {
  if (!isDatabaseUrlName(name) || value === "") {
    return;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a local sandbox PostgreSQL URL.`);
  }
  if (url.protocol !== "postgresql:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${name} must be a local sandbox PostgreSQL URL.`);
  }
}

function shouldRemovePlatformChildValue(name) {
  const normalized = name.toUpperCase();
  return isSpaceCredentialName(normalized) || isPotentialDatabaseSelectorName(normalized);
}

export function buildPlatformChildEnvironment(baseEnvironment, explicitEnvironment, { minimalBase = false } = {}) {
  const base = minimalBase
    ? buildMinimalProcessEnvironment(baseEnvironment)
    : Object.fromEntries(Object.entries(baseEnvironment).filter(([name]) => !shouldRemovePlatformChildValue(name)));
  const explicit = {};
  for (const [name, value] of Object.entries(explicitEnvironment)) {
    const normalized = name.toUpperCase();
    if (isSpaceCredentialName(normalized)) {
      continue;
    }
    if (isDatabaseUrlName(normalized)) {
      requireLocalExplicitDatabaseUrl(normalized, value);
    } else if (normalized === devPostgresCaName) {
      if (!path.isAbsolute(value) || !value.endsWith(`${path.sep}ca.crt`)) continue;
    } else if (isPotentialDatabaseSelectorName(normalized)) {
      continue;
    }
    explicit[name] = value;
  }
  return { ...base, ...explicit };
}

export function applyCurrentPlatformBootstrapSelectors(explicitEnvironment, currentEnvironment) {
  const result = { ...explicitEnvironment };
  for (const name of platformBootstrapSelectorNames) {
    if (currentEnvironment[name] !== undefined) {
      result[name] = currentEnvironment[name];
    }
  }
  return result;
}

export function buildPlatformBootstrapEnvironment(
  workspace,
  baseEnvironment,
  explicitEnvironment,
  { sandbox, disposableRepresentativeCatalogReplay = false } = {},
) {
  const environment = buildPlatformChildEnvironment(
    baseEnvironment,
    applyCurrentPlatformBootstrapSelectors(explicitEnvironment, baseEnvironment),
    { minimalBase: true },
  );
  if (disposableRepresentativeCatalogReplay && workspace === "@chase-sets/app-platform-api") {
    environment.POSTGRES_DEV_HOST_PORT = String(sandbox.ports.postgres);
  }
  return environment;
}

export function buildRepresentativeSnapshotCommandEnvironment(baseEnvironment, sandboxEnvironment) {
  const explicit = {};
  for (const name of representativeSandboxEnvironmentNames) {
    if (sandboxEnvironment[name] !== undefined) {
      explicit[name] = sandboxEnvironment[name];
    }
  }
  for (const name of representativeSnapshotEnvironmentNames) {
    if (baseEnvironment[name] !== undefined) {
      explicit[name] = baseEnvironment[name];
    }
  }
  return buildMinimalProcessEnvironment(baseEnvironment, explicit);
}

export const browserE2eRateLimitEnv = Object.freeze({
  CHASE_SETS_RATE_LIMITS_DISABLED: "true",
});

export const browserE2ePlatformAdminEnv = Object.freeze({
  PLATFORM_ADMIN_EMAIL: "browser-e2e-platform-admin@chasesets.test",
  PLATFORM_ADMIN_PASSWORD: "browser-e2e-platform-admin-password",
});

// The same read settings as staging.
const browserE2eReadConsistencyEnv = Object.freeze({
  READ_CONSISTENCY_HANDLED_EVENTS_ENABLED: "true",
  READ_CONSISTENCY_WAKE_BEFORE_WAIT_ENABLED: "true",
});

export const browserE2eProductionIngressEnv = Object.freeze({
  CHASE_SETS_TRUST_FORWARDED_HEADERS: "true",
});

export const browserE2ePlatformWorkerEnv = Object.freeze({
  // At worker startup this refresh fetches every provider's set list from the internet and proposes a
  // mapping for each set. The tests seed the mappings they read, and would wait for all of them to project.
  CATALOG_PROVIDER_SCOPE_REFRESH_INTERVAL_MS: "0",
  // The support shard invokes this sweep explicitly and asserts its result.
  // Running the scheduled copy at worker startup consumes the fixtures first.
  SUPPORT_REQUEST_DEADLINE_SWEEP_INTERVAL_MS: "0",
});

const browserE2ePlatformWorkerLogFileName = "platform-worker.jsonl";

function resolveBrowserE2ePlatformWorkerLogPath(environment, configuredLogFilePath) {
  const lifecyclePath = environment[browserE2eLifecyclePathEnv];
  if (lifecyclePath === undefined || lifecyclePath === "") {
    return undefined;
  }
  if (!path.isAbsolute(lifecyclePath) || path.resolve(lifecyclePath) !== lifecyclePath) {
    throw new Error(`${browserE2eLifecyclePathEnv} must be an absolute resolved path.`);
  }

  const lifecycleDirectory = path.dirname(lifecyclePath);
  const logFilePath = path.resolve(lifecycleDirectory, browserE2ePlatformWorkerLogFileName);
  const relativeLogFilePath = path.relative(lifecycleDirectory, logFilePath);
  if (
    relativeLogFilePath === "" ||
    relativeLogFilePath === ".." ||
    relativeLogFilePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeLogFilePath)
  ) {
    throw new Error(`${browserE2ePlatformWorkerLogFileName} must resolve inside the lifecycle evidence directory.`);
  }
  if (configuredLogFilePath !== undefined && path.resolve(configuredLogFilePath) !== logFilePath) {
    throw new Error(`${browserE2ePlatformWorkerLogFileName} must resolve inside the lifecycle evidence directory.`);
  }

  return logFilePath;
}

function resolveBrowserE2ePlatformWorkerCiCommand(platform) {
  return platform === "win32"
    ? { command: undefined, args: undefined, script: "dev:ci" }
    : { command: "pnpm", args: Object.freeze(["--filter", "@chase-sets/app-platform-worker", "run", "dev:ci"]) };
}

export const browserE2ePlatformWorkerCiCommand = Object.freeze(
  resolveBrowserE2ePlatformWorkerCiCommand(process.platform),
);

// The browser e2e sandbox with the marketplace served by the Corten pilot's marketplace binary, against
// the same platform API and seed. As in production, an ingress on the marketplace port sends /api to the
// platform API and everything else to the pilot, which listens on its own origin port. The binary is
// built before the system starts (cargo build -p corten-pilot-marketplace in deployables/corten-pilot);
// this target does not build it.
export const browserE2eCortenMarketplaceTarget = "browser-e2e-corten-marketplace";
// The browser e2e sandbox with admin served by the Corten pilot's admin binary, against the same
// platform API and seed. As in production, an ingress on the admin port sends /api to the platform API
// and everything else to the pilot, which listens on its own origin port. The binary is built before the
// system starts (cargo build -p corten-pilot-admin in deployables/corten-pilot); this target does not
// build it.
export const browserE2eCortenAdminTarget = "browser-e2e-corten-admin";
// The browser e2e sandbox with public-web served by the Corten pilot's public binary, against the same
// platform API and seed. As in production, an ingress on the public port sends /api to the platform API
// and everything else to the pilot, which listens on its own origin port. The binary is built before the
// system starts (cargo build -p corten-pilot-public in deployables/corten-pilot); this target does not
// build it.
export const browserE2eCortenPublicTarget = "browser-e2e-corten-public";
// A fixed value both the platform API and the pilot read: the pilot has no development default for
// the internal capability, and the API's default is not visible to a Rust process.
const browserE2eCortenInternalAuthSecret = "browser-e2e-corten-marketplace-internal-auth";
const browserE2eCortenTargets = new Set([
  browserE2eCortenMarketplaceTarget,
  browserE2eCortenAdminTarget,
  browserE2eCortenPublicTarget,
]);

export function cortenMarketplaceBinaryPath(environment = process.env, platform = process.platform) {
  const configured = environment.CORTEN_MARKETPLACE_BINARY?.trim();
  if (configured) return configured;
  const name = platform === "win32" ? "corten-pilot-marketplace.exe" : "corten-pilot-marketplace";
  const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return path.join(repositoryRoot, "deployables", "corten-pilot", "target", "debug", name);
}

export function cortenAdminBinaryPath(environment = process.env, platform = process.platform) {
  const configured = environment.CORTEN_ADMIN_BINARY?.trim();
  if (configured) return configured;
  const name = platform === "win32" ? "corten-pilot-admin.exe" : "corten-pilot-admin";
  const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return path.join(repositoryRoot, "deployables", "corten-pilot", "target", "debug", name);
}

export function cortenPublicBinaryPath(environment = process.env, platform = process.platform) {
  const configured = environment.CORTEN_PUBLIC_BINARY?.trim();
  if (configured) return configured;
  const name = platform === "win32" ? "corten-pilot-public.exe" : "corten-pilot-public";
  const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return path.join(repositoryRoot, "deployables", "corten-pilot", "target", "debug", name);
}

const browserE2eProductionWebOriginPortOffset = 4;
// The web hosts a Corten browser e2e target serves behind an ingress on their public port.
const browserE2eIngressHostNames = new Set(["admin-web", "marketplace", "public-web"]);

export const browserE2eDirectCiCommands = Object.freeze({
  "platform-worker": browserE2ePlatformWorkerCiCommand,
});

export function resolveBrowserE2eSystemTarget(environment = process.env) {
  // Admin is the default: every browser target serves a Corten app, and the Corten admin hosts most kept specs.
  const mode = environment.CHASE_SETS_BROWSER_E2E_SYSTEM ?? "corten-admin";
  if (mode === "corten-marketplace") {
    return browserE2eCortenMarketplaceTarget;
  }
  if (mode === "corten-admin") {
    return browserE2eCortenAdminTarget;
  }
  if (mode === "corten-public") {
    return browserE2eCortenPublicTarget;
  }
  throw new Error(
    `CHASE_SETS_BROWSER_E2E_SYSTEM must be "corten-marketplace", "corten-admin" or "corten-public"; received "${mode}".`,
  );
}

export function isBrowserE2eTarget(targetName) {
  return browserE2eCortenTargets.has(targetName);
}

export function acquireDevSystemHeavySlot(mode, targetName, acquireSlot) {
  if (mode !== "dev" || !isBrowserE2eTarget(targetName)) return false;
  return acquireSlot("script-battery");
}

export function createBrowserE2eProductionIngressDefinitions(processDefinitions, { apiUrl, ingressScriptPath }) {
  return processDefinitions
    .filter((definition) => browserE2eIngressHostNames.has(definition.name) && definition.publicPort !== undefined)
    .map((definition) => ({
      name: `${definition.name}-ingress`,
      command: "node",
      args: [
        ingressScriptPath,
        "--port",
        String(definition.publicPort),
        "--label",
        definition.name,
        "--web-target",
        `http://127.0.0.1:${definition.port}`,
        "--api-target",
        apiUrl,
      ],
      env: {},
      port: definition.publicPort,
    }));
}

export function applyDevTargetEnvOverrides(
  targetName,
  processDefinitions,
  { ci = Boolean(process.env.CI), environment = process.env, platform = process.platform } = {},
) {
  if (!isBrowserE2eTarget(targetName)) {
    return processDefinitions;
  }

  return processDefinitions.map((definition) => {
    if (definition.name === "platform-api") {
      return {
        ...definition,
        env: {
          ...definition.env,
          ...browserE2eRateLimitEnv,
          ...browserE2ePlatformAdminEnv,
          ...browserE2eReadConsistencyEnv,
          ...browserE2eProductionIngressEnv,
          PLATFORM_INTERNAL_AUTH_SECRET: browserE2eCortenInternalAuthSecret,
        },
        ...(ci ? browserE2eDirectCiCommands[definition.name] : {}),
      };
    }

    if (definition.name === "platform-worker") {
      const logFilePath = resolveBrowserE2ePlatformWorkerLogPath(environment, definition.env?.LOG_FILE_PATH);
      return {
        ...definition,
        env: {
          ...definition.env,
          ...browserE2ePlatformWorkerEnv,
          ...(logFilePath === undefined ? {} : { LOG_FILE_PATH: logFilePath }),
        },
        ...(ci ? resolveBrowserE2ePlatformWorkerCiCommand(platform) : {}),
      };
    }

    if (definition.name === "admin-web" && targetName === browserE2eCortenAdminTarget) {
      const internalApiOrigin = definition.env.CHASE_SETS_INTERNAL_API_ORIGIN ?? definition.env.PLATFORM_API_URL;
      if (!internalApiOrigin) throw new Error("admin-web requires PLATFORM_API_URL for the Corten admin.");
      const originPort = definition.port + browserE2eProductionWebOriginPortOffset;
      return {
        name: definition.name,
        command: cortenAdminBinaryPath(environment, platform),
        args: [],
        env: {
          ...definition.env,
          CHASE_SETS_INTERNAL_API_ORIGIN: internalApiOrigin,
          PLATFORM_INTERNAL_AUTH_SECRET: browserE2eCortenInternalAuthSecret,
          // The admin's own public origin, as staging and production set it: the pilot links to,
          // signs in at and allows forms to post to the host that serves it.
          ADMIN_WEB_ORIGIN: `http://localhost:${definition.port}`,
          HOST: "127.0.0.1",
          PORT: String(originPort),
        },
        port: originPort,
        publicPort: definition.port,
      };
    }

    if (definition.name === "public-web" && targetName === browserE2eCortenPublicTarget) {
      const internalApiOrigin = definition.env.CHASE_SETS_INTERNAL_API_ORIGIN ?? definition.env.PLATFORM_API_URL;
      if (!internalApiOrigin) throw new Error("public-web requires PLATFORM_API_URL for the Corten public app.");
      const originPort = definition.port + browserE2eProductionWebOriginPortOffset;
      const publicOrigin = `http://localhost:${definition.port}`;
      return {
        name: definition.name,
        command: cortenPublicBinaryPath(environment, platform),
        args: [],
        env: {
          ...definition.env,
          CHASE_SETS_INTERNAL_API_ORIGIN: internalApiOrigin,
          PLATFORM_INTERNAL_AUTH_SECRET: browserE2eCortenInternalAuthSecret,
          // The site's own public origin, as staging and production set it: its canonical links and
          // sitemap name the host that serves it.
          CHASE_SETS_PUBLIC_ORIGIN: publicOrigin,
          PUBLIC_WEB_ORIGIN: publicOrigin,
          HOST: "127.0.0.1",
          PORT: String(originPort),
        },
        port: originPort,
        publicPort: definition.port,
      };
    }

    if (definition.name === "marketplace" && targetName === browserE2eCortenMarketplaceTarget) {
      const internalApiOrigin = definition.env.CHASE_SETS_INTERNAL_API_ORIGIN ?? definition.env.PLATFORM_API_URL;
      if (!internalApiOrigin) throw new Error("marketplace requires PLATFORM_API_URL for the Corten marketplace.");
      const originPort = definition.port + browserE2eProductionWebOriginPortOffset;
      return {
        name: definition.name,
        command: cortenMarketplaceBinaryPath(environment, platform),
        args: [],
        env: {
          ...definition.env,
          CHASE_SETS_INTERNAL_API_ORIGIN: internalApiOrigin,
          PLATFORM_INTERNAL_AUTH_SECRET: browserE2eCortenInternalAuthSecret,
          MARKETPLACE_WEB_ORIGIN: `http://localhost:${definition.port}`,
          HOST: "127.0.0.1",
          PORT: String(originPort),
          CHASE_SETS_MARKETPLACE_INDEXING: "off",
        },
        port: originPort,
        publicPort: definition.port,
      };
    }

    if (ci && browserE2eDirectCiCommands[definition.name]) {
      return {
        ...definition,
        ...browserE2eDirectCiCommands[definition.name],
      };
    }

    return definition;
  });
}
