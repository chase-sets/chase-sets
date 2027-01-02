import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createBrowserE2eLifecycleRecorder, resolveBrowserE2eEvidencePaths } from "./browser-e2e-evidence.mjs";
import { primeBrowserE2eProjectionWakeRelayCursors } from "./browser-e2e-readiness.mjs";
import {
  acquireDevSystemHeavySlot,
  assertSandboxPostgresSettings,
  applyDevTargetEnvOverrides,
  browserE2eCortenAdminTarget,
  browserE2eCortenMarketplaceTarget,
  browserE2eCortenPublicTarget,
  buildPlatformBootstrapEnvironment,
  buildPlatformChildEnvironment,
  buildRepresentativeSnapshotCommandEnvironment,
  createBrowserE2eProductionIngressDefinitions,
  createAdminWebDevProcessDefinition,
  createMarketplaceDevProcessDefinition,
  createPlatformApiDevProcessDefinition,
  createPublicWebDevProcessDefinition,
  isBrowserE2eTarget,
  readSandboxPostgresCa,
  readSandboxPostgresSettings,
  devDiscoveryHostWorkerEnv,
  resolveDevDiscoveryHost,
} from "./dev-system-config.mjs";
import {
  putNativeApiInFront,
  readPlatformApiSettings,
  requireDevNativeApi,
  resolveDevNativeApi,
} from "./dev-native-api.mjs";
import {
  isNativeWorkerAlone,
  putNativeWorkerInPlace,
  readPlatformWorkerSettings,
  requirePictureFiles,
} from "./dev-native-worker.mjs";
import { readEnvFile } from "./lib/env.mjs";
import {
  buildPlatformBootstrapArguments,
  completeDevSystemStartupFailure,
  createDevSystemLauncher,
} from "./dev-system-launch.mjs";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { stopComposePostgresCleanly } from "./lib/postgres-compose-lifecycle.mjs";
import { buildPackageManagerInvocation, runCommand, terminateProcessTree } from "./lib/process.mjs";
import { runObservedBrowserE2eBootstrap } from "./browser-e2e-bootstrap-observation.mjs";
import {
  applySandboxEnv,
  buildDockerComposeArgs,
  ensureWorktreeSandboxEnvironment,
  getContextDatabaseEnvName,
  listSandboxDatabases,
} from "./lib/sandbox.mjs";

const mode = process.argv[2] ?? "dev";
const modeArguments = process.argv.slice(3);
const representativeRefresh = modeArguments.includes("--representative");
const replayRepresentativeRefresh = modeArguments.includes("--replay");
if (replayRepresentativeRefresh && (mode !== "refresh" || !representativeRefresh)) {
  throw new Error("--replay requires --representative and refresh mode.");
}
const target = modeArguments.find((argument) => !argument.startsWith("--")) ?? "all";
acquireDevSystemHeavySlot(mode, target, acquireHeavySlot);
const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { sandbox, env: sandboxEnv } = ensureWorktreeSandboxEnvironment({ rootDir });
applySandboxEnv(sandboxEnv);
const localEnvScript = fileURLToPath(new URL("./local-env.mjs", import.meta.url));
const platformComposeIngressScript = fileURLToPath(new URL("./platform-compose-ingress.mjs", import.meta.url));
const stripeCliScript = fileURLToPath(new URL("./stripe-cli.mjs", import.meta.url));
const dockerComposeInvocation = resolveDockerComposeInvocation(buildDockerComposeArgs(sandbox));
const localAdminDatabaseUrl =
  process.env.POSTGRES_DEV_ADMIN_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/postgres";
const devDatabaseUrl = process.env.POSTGRES_DEV_DATABASE_URL ?? sandbox.controlDatabaseUrl;
const requiredExtensions = ["vector", "pg_trgm"];
const extensionContextNames = new Set(["discovery"]);
const platformApiEnvExamplePath = path.join(rootDir, "deployables", "platform-api", ".env.example");
const platformApiEnvLocalPath = path.join(rootDir, "deployables", "platform-api", ".env.local");
const stripeReadyTimeoutMs = 20_000;
const postgresReadyTimeoutMs = 90_000;
const postgresReadyPollMs = 1_000;
const isolatedBrowserE2eProbe = process.env.CHASE_SETS_BROWSER_E2E_PROBE === "true";

function createAdminCandidateUrls(databaseName = "postgres") {
  return [localAdminDatabaseUrl].map((baseAdminUrl) => {
    const url = new URL(baseAdminUrl);
    url.pathname = `/${databaseName}`;
    return url.toString();
  });
}

function escapeIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function escapeLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function parseOwnedDatabaseUrl(databaseUrl) {
  const url = new URL(databaseUrl);
  const roleName = url.username;
  const password = url.password;
  const databaseName = url.pathname.replace(/^\//, "");

  if (!roleName || !password || !databaseName) {
    throw new Error(`Owned database URL "${databaseUrl}" must include role, password, and database name.`);
  }

  return { roleName, password, databaseName, databaseUrl };
}

async function ensureOwnedDatabase(adminPool, spec) {
  const roleExists = await adminPool.query("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists", [
    spec.roleName,
  ]);

  if (roleExists.rows[0]?.exists) {
    await adminPool.query(
      `ALTER ROLE ${escapeIdentifier(spec.roleName)} WITH LOGIN PASSWORD ${escapeLiteral(spec.password)}`,
    );
  } else {
    await adminPool.query(
      `CREATE ROLE ${escapeIdentifier(spec.roleName)} WITH LOGIN PASSWORD ${escapeLiteral(spec.password)}`,
    );
  }

  const databaseExists = await adminPool.query(
    "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists",
    [spec.databaseName],
  );

  if (!databaseExists.rows[0]?.exists) {
    await adminPool.query(
      `CREATE DATABASE ${escapeIdentifier(spec.databaseName)} OWNER ${escapeIdentifier(spec.roleName)}`,
    );
  } else {
    await adminPool.query(
      `ALTER DATABASE ${escapeIdentifier(spec.databaseName)} OWNER TO ${escapeIdentifier(spec.roleName)}`,
    );
  }

  await adminPool.query(
    `GRANT ALL PRIVILEGES ON DATABASE ${escapeIdentifier(spec.databaseName)} TO ${escapeIdentifier(spec.roleName)}`,
  );
}

async function withAdminPool(action, databaseName = "postgres") {
  const adminUrls = createAdminCandidateUrls(databaseName);
  let lastError = null;
  const deadline = Date.now() + postgresReadyTimeoutMs;

  while (Date.now() < deadline) {
    for (const databaseUrl of adminUrls) {
      const pool = new pg.Pool({ connectionString: databaseUrl });

      try {
        await pool.query("SELECT 1");
        return await action(pool);
      } catch (error) {
        lastError = error;
      } finally {
        await pool.end().catch(() => undefined);
      }
    }

    await sleep(postgresReadyPollMs);
  }

  throw lastError ?? new Error("Unable to connect to the dev Postgres admin database.");
}

async function preparePlatformDatabase() {
  await withAdminPool(async (adminPool) => {
    for (const { databaseUrl } of listSandboxDatabases(sandbox)) {
      await ensureOwnedDatabase(adminPool, parseOwnedDatabaseUrl(databaseUrl));
    }
  });

  for (const [contextName, databaseUrl] of Object.entries(sandbox.contextDatabaseUrls)) {
    if (!extensionContextNames.has(contextName)) {
      continue;
    }

    const { databaseName } = parseOwnedDatabaseUrl(databaseUrl);
    await withAdminPool(async (adminPool) => {
      for (const extensionName of requiredExtensions) {
        await adminPool.query(`CREATE EXTENSION IF NOT EXISTS ${escapeIdentifier(extensionName)}`);
      }
    }, databaseName);
  }
}

const bootstrapWorkspaces = ["@chase-sets/app-platform-api", "@chase-sets/app-platform-worker"];

function buildContextDatabaseEnv() {
  return Object.fromEntries(
    Object.entries(sandbox.contextDatabaseUrls).map(([contextName, databaseUrl]) => [
      getContextDatabaseEnvName(contextName),
      databaseUrl,
    ]),
  );
}

const contextDatabaseEnv = buildContextDatabaseEnv();
const commonPlatformEnv = {
  ...sandboxEnv,
  DATABASE_URL: "",
  POSTGRES_DEV_DATABASE_URL: devDatabaseUrl,
  PLATFORM_CONTROL_DATABASE_URL: sandbox.controlDatabaseUrl,
  NOTIFICATION_EMAIL_PROVIDER: process.env.NOTIFICATION_EMAIL_PROVIDER ?? "noop",
  ...(process.env.PLATFORM_DATA_PROFILES ? { PLATFORM_DATA_PROFILES: process.env.PLATFORM_DATA_PROFILES } : {}),
  ...(process.env.REPRESENTATIVE_CATALOG_PACK_SOURCE
    ? { REPRESENTATIVE_CATALOG_PACK_SOURCE: process.env.REPRESENTATIVE_CATALOG_PACK_SOURCE }
    : {}),
  ...contextDatabaseEnv,
};

const processes = [
  createPlatformApiDevProcessDefinition(sandbox, commonPlatformEnv),
  {
    name: "platform-worker",
    workspace: "@chase-sets/app-platform-worker",
    env: {
      ...commonPlatformEnv,
      PORT: String(sandbox.ports.platformWorker),
    },
    port: sandbox.ports.platformWorker,
  },
  createAdminWebDevProcessDefinition(sandbox, sandboxEnv),
  createMarketplaceDevProcessDefinition(sandbox, sandboxEnv),
  createPublicWebDevProcessDefinition(sandbox, sandboxEnv),
];

// The admin, marketplace and public definitions have no workspace of their own; only the Corten admin,
// marketplace and public targets run them.
const devTargets = {
  all: ["platform-api", "platform-worker"],
  "platform-api": ["platform-api"],
  "platform-worker": ["platform-worker"],
  [browserE2eCortenMarketplaceTarget]: ["platform-api", "platform-worker", "marketplace"],
  [browserE2eCortenAdminTarget]: ["platform-api", "platform-worker", "admin-web"],
  [browserE2eCortenPublicTarget]: ["platform-api", "platform-worker", "public-web"],
};

function resolveProcessesForTarget(targetName) {
  const processNames = devTargets[targetName];

  if (!processNames) {
    throw new Error(`Unknown dev target "${targetName}". Use one of: ${Object.keys(devTargets).join(", ")}.`);
  }

  return processes.filter((definition) => processNames.includes(definition.name));
}

function prefixedConsole(prefix, message) {
  const lines = message.replace(/\r/g, "").split("\n");

  for (const line of lines) {
    if (!line) {
      continue;
    }

    console.log(`[${prefix}] ${line}`);
  }
}

function resolveMarketplaceStripeConfig() {
  if (isolatedBrowserE2eProbe) {
    return { secretKey: "", publishableKey: "" };
  }

  const envExample = readEnvFile(platformApiEnvExamplePath);
  const envLocal = readEnvFile(platformApiEnvLocalPath);

  return {
    secretKey: process.env.STRIPE_SECRET_KEY ?? envLocal.STRIPE_SECRET_KEY ?? envExample.STRIPE_SECRET_KEY ?? "",
    publishableKey:
      process.env.STRIPE_PUBLISHABLE_KEY ?? envLocal.STRIPE_PUBLISHABLE_KEY ?? envExample.STRIPE_PUBLISHABLE_KEY ?? "",
  };
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForStripeReady(readyFilePath, child) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < stripeReadyTimeoutMs) {
    if (child.exitCode !== null) {
      throw new Error("Stripe listener exited before it reported a webhook secret.");
    }

    if (existsSync(readyFilePath)) {
      const secret = readFileSync(readyFilePath, "utf8").trim();
      if (secret.startsWith("whsec_")) {
        return secret;
      }
    }

    await sleep(200);
  }

  throw new Error(`Stripe listener did not report a webhook secret within ${stripeReadyTimeoutMs / 1000} seconds.`);
}

function isPortInUseError(error) {
  return (
    error && typeof error === "object" && "code" in error && (error.code === "EADDRINUSE" || error.code === "EACCES")
  );
}

function isConnectionRefusedError(error) {
  return (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error.code === "ECONNREFUSED" || error.code === "EHOSTUNREACH" || error.code === "ETIMEDOUT")
  );
}

function canConnectToPort(port, host) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();

    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });

    socket.once("error", (error) => {
      socket.destroy();

      if (isConnectionRefusedError(error)) {
        resolve(false);
        return;
      }

      reject(error);
    });

    socket.setTimeout(500, () => {
      socket.destroy();
      resolve(false);
    });

    socket.connect(port, host);
  });
}

async function hasExistingListener(port) {
  const hosts = ["127.0.0.1", "::1", "localhost"];

  for (const host of hosts) {
    if (await canConnectToPort(port, host)) {
      return true;
    }
  }

  return false;
}

function isPortAvailable(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once("error", (error) => {
      if (isPortInUseError(error)) {
        resolve(false);
        return;
      }

      reject(error);
    });

    server.once("listening", () => {
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }

        resolve(true);
      });
    });

    server.listen(port);
  });
}

function listListeningProcessIds(port) {
  if (!Number.isInteger(port) || port <= 0) {
    return [];
  }

  if (process.platform === "win32") {
    const command = [
      "$connections = Get-NetTCPConnection -State Listen -LocalPort",
      `${port}`,
      "-ErrorAction SilentlyContinue;",
      "if ($connections) {",
      "  $connections | Select-Object -ExpandProperty OwningProcess -Unique",
      "}",
    ].join(" ");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
      cwd: rootDir,
      encoding: "utf8",
      windowsHide: true,
    });

    if (result.error) {
      throw result.error;
    }

    if (result.status !== 0 && result.status !== 1) {
      throw new Error(`Unable to inspect listeners on port ${port}: ${result.stderr?.trim() || "unknown error"}`);
    }

    return String(result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  }

  const result = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
    cwd: rootDir,
    encoding: "utf8",
    windowsHide: true,
  });

  if (result.error) {
    if (result.error.code === "ENOENT") {
      return [];
    }

    throw result.error;
  }

  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`Unable to inspect listeners on port ${port}: ${result.stderr?.trim() || "unknown error"}`);
  }

  return String(result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function assertSandboxPortAvailable(port, label) {
  const hasListener = (await hasExistingListener(port)) || !(await isPortAvailable(port));
  if (!hasListener) {
    return false;
  }

  const pids = listListeningProcessIds(port);
  const ownerHint = pids.length > 0 ? ` PID${pids.length === 1 ? "" : "s"} ${pids.join(", ")}` : " an unknown listener";
  throw new Error(
    `${label} cannot start because sandbox port ${port} is already in use by${ownerHint}. ` +
      "Run pnpm run sandbox:doctor to inspect this worktree sandbox, or override CHASE_SETS_SANDBOX_BASE_PORT.",
  );
}

async function ensureDevDatabase() {
  prefixedConsole("dev", `Starting sandbox Postgres for ${sandbox.id}...`);
  await runCommand(dockerComposeInvocation.command, [...dockerComposeInvocation.args, "up", "-d"], {
    env: sandboxEnv,
    prefix: "docker",
  });
  await withAdminPool(async () => {
    const effective = readSandboxPostgresSettings({
      invocation: dockerComposeInvocation,
      env: { ...process.env, ...sandboxEnv },
    });
    assertSandboxPostgresSettings(effective, readFileSync(path.join(rootDir, "docker-compose.dev.yml"), "utf8"));
    for (const [name, value] of Object.entries(effective)) {
      prefixedConsole("postgres", `SHOW ${name} = ${value} (configured = effective; before client fan-out)`);
    }
  });
  prefixedConsole("dev", `Provisioning sandbox databases for ${sandbox.id}...`);
  await preparePlatformDatabase();
}

async function runBootstrap(
  targetName = "all",
  lifecycleRecorder = null,
  disposableRepresentativeCatalogReplay = false,
) {
  if (isolatedBrowserE2eProbe) {
    prefixedConsole("env", "Skipping local secret-file sync for the isolated browser-e2e probe.");
  } else {
    await runCommand("node", [localEnvScript, "sync"], {
      prefix: "env",
    });
  }
  ensureWorktreeSandboxEnvironment({ rootDir });
  await ensureDevDatabase();

  const bootstrapProcesses = applyDevTargetEnvOverrides(targetName, processes);
  for (const workspace of bootstrapWorkspaces) {
    prefixedConsole("bootstrap", `Running ${workspace} bootstrap...`);
    const processDefinition = bootstrapProcesses.find((definition) => definition.workspace === workspace);
    const invocation = buildPackageManagerInvocation(
      buildPlatformBootstrapArguments(workspace, { disposableRepresentativeCatalogReplay }),
    );
    const environment = buildPlatformBootstrapEnvironment(workspace, process.env, processDefinition?.env ?? {}, {
      sandbox,
      disposableRepresentativeCatalogReplay,
    });
    if (lifecycleRecorder) {
      await runObservedBrowserE2eBootstrap(invocation.command, invocation.args, {
        name: `bootstrap-${workspace.replace("@chase-sets/", "")}`,
        prefix: workspace.replace("@chase-sets/", ""),
        recorder: lifecycleRecorder,
        environment,
      });
    } else {
      await runCommand(invocation.command, invocation.args, {
        env: environment,
        inheritEnv: false,
        prefix: workspace.replace("@chase-sets/", ""),
      });
    }
  }
}

function printDevUrls(targetName, selectedProcesses, includePortal = false) {
  console.log("");
  console.log(
    targetName === "all" ? `Local dev system (${sandbox.id})` : `Local dev stack: ${targetName} (${sandbox.id})`,
  );

  if (includePortal) {
    console.log(`  Dev Portal:      ${sandbox.urls.portal}`);
  }

  for (const definition of selectedProcesses) {
    console.log(`  ${definition.name.padEnd(16)} http://localhost:${definition.publicPort ?? definition.port}`);
  }

  console.log(`  Sandbox env:     ${path.relative(rootDir, sandbox.envFilePath)}`);
  console.log(`  Compose project: ${sandbox.composeProjectName}`);
  console.log("");
}

// The sandbox Postgres CA, for the native Discovery host's verified connections. The file is public.
function writeSandboxPostgresCa() {
  const pem = readSandboxPostgresCa({ invocation: dockerComposeInvocation, env: { ...process.env, ...sandboxEnv } });
  const directory = path.join(rootDir, "artifacts", "dev-postgres", sandbox.id);
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "ca.crt");
  writeFileSync(file, pem);
  return file;
}

async function runDev(targetName = "all") {
  // Only a target that starts the worker needs the host; check before bootstrap so a missing build fails fast.
  const startsWorker = resolveProcessesForTarget(targetName).some(({ name }) => name === "platform-worker");
  const discoveryHost = startsWorker ? resolveDevDiscoveryHost() : undefined;
  if (discoveryHost && !existsSync(discoveryHost.binary)) {
    throw new Error(
      `The native Discovery host is not built at ${discoveryHost.binary}. Build it with cargo build --features discovery-projections --bin discovery-projections in deployables/platform-worker/native, or name another build with WORKER_DISCOVERY_HOST_BINARY.`,
    );
  }
  const isWorkerAlone = startsWorker && isNativeWorkerAlone();
  if (isWorkerAlone) requirePictureFiles();
  const startsApi = resolveProcessesForTarget(targetName).some(({ name }) => name === "platform-api");
  const nativeApi = startsApi ? resolveDevNativeApi() : undefined;
  requireDevNativeApi(nativeApi);
  const lifecycleRecorder = isBrowserE2eTarget(targetName)
    ? createBrowserE2eLifecycleRecorder({
        filePath: resolveBrowserE2eEvidencePaths(sandbox).lifecyclePath,
        sandboxId: sandbox.id,
        target: targetName,
      })
    : null;
  await runBootstrap(targetName, lifecycleRecorder);
  if (isBrowserE2eTarget(targetName) && Boolean(process.env.CI)) {
    const primedCount = await primeBrowserE2eProjectionWakeRelayCursors({ sandbox });
    prefixedConsole("bootstrap", `Primed projection wake relay cursors at ${primedCount} seeded context event heads.`);
  }
  const selectedProcesses = applyDevTargetEnvOverrides(targetName, resolveProcessesForTarget(targetName));
  const worker = selectedProcesses.find(({ name }) => name === "platform-worker");
  if (worker && !isWorkerAlone) {
    if (!discoveryHost) throw new Error("The platform worker started without the native Discovery host it requires.");
    // In place, so later env refreshes on these same definitions keep it.
    worker.env = {
      ...worker.env,
      ...devDiscoveryHostWorkerEnv({ binary: discoveryHost.binary, ca: writeSandboxPostgresCa(), sandbox }),
    };
    prefixedConsole("dev", "platform-worker runs the native Discovery category and search projections.");
  }

  if (isBrowserE2eTarget(targetName)) {
    selectedProcesses.push(
      ...createBrowserE2eProductionIngressDefinitions(selectedProcesses, {
        apiUrl: sandbox.urls.platformApi,
        ingressScriptPath: platformComposeIngressScript,
      }),
    );
  }

  printDevUrls(targetName, selectedProcesses, targetName === "all");

  const children = [];
  let shuttingDown = false;
  const launcher = createDevSystemLauncher({
    children,
    onFailure: () => {
      shuttingDown = true;
      completeDevSystemStartupFailure();
    },
  });

  const shutdown = (signal, exitCode = 0) => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    prefixedConsole("dev", `Stopping child processes${signal ? ` after ${signal}` : ""}...`);

    for (const child of children) {
      terminateProcessTree(child, "SIGTERM");
    }

    setTimeout(() => {
      for (const child of children) {
        terminateProcessTree(child, "SIGKILL");
      }
    }, 3_000).unref();

    setTimeout(() => process.exit(exitCode), 100).unref();
  };

  process.once("SIGINT", () => shutdown("SIGINT", 0));
  process.once("SIGTERM", () => shutdown("SIGTERM", 0));
  process.once("message", (message) => {
    if (message && typeof message === "object" && message.type === "browser-e2e-probe-shutdown") {
      shutdown("probe", 0);
    }
  });

  const platformApiDefinition = selectedProcesses.find((definition) => definition.name === "platform-api");

  if (platformApiDefinition) {
    await assertSandboxPortAvailable(platformApiDefinition.port, platformApiDefinition.name);

    const stripeConfig = resolveMarketplaceStripeConfig();

    if (stripeConfig.secretKey && stripeConfig.publishableKey) {
      const readyFilePath = path.join(os.tmpdir(), `chase-sets-stripe-ready-${process.pid}-${Date.now()}.txt`);
      const stripeListener = launcher.launch(
        { name: "stripe", command: "node", args: [stripeCliScript, "listen"] },
        {
          env: {
            STRIPE_READY_FILE: readyFilePath,
          },
          prefix: "stripe",
        },
      );
      if (!stripeListener) return;

      stripeListener.on("error", (error) => {
        if (!shuttingDown) {
          console.error(`[stripe] Failed to start: ${error.message}`);
          shutdown("stripe", 1);
        }
      });

      stripeListener.on("exit", (code) => {
        if (!shuttingDown && code !== 0) {
          console.error(`[stripe] exited unexpectedly with code ${code ?? "unknown"}.`);
          shutdown("stripe", code ?? 1);
        }
      });

      children.push(stripeListener);

      try {
        await waitForStripeReady(readyFilePath, stripeListener);
        const updatedSandboxEnv = readEnvFile(sandbox.envFilePath);
        for (const definition of processes) {
          definition.env = {
            ...definition.env,
            STRIPE_WEBHOOK_SECRET: updatedSandboxEnv.STRIPE_WEBHOOK_SECRET ?? definition.env.STRIPE_WEBHOOK_SECRET,
          };
        }
        prefixedConsole("dev", "Stripe listener is ready. platform-api will start with the current webhook secret.");
      } catch (error) {
        if (!stripeListener.killed) {
          stripeListener.kill("SIGTERM");
        }
        throw error;
      }
    } else {
      prefixedConsole(
        "dev",
        "Stripe keys are incomplete in deployables/platform-api/.env.local, so platform-api will use the fake payment processor.",
      );
    }
  }

  if (targetName === "all") {
    await assertSandboxPortAvailable(sandbox.ports.portal, "portal");
    const portalScript = fileURLToPath(new URL("./dev-portal.mjs", import.meta.url));
    const portal = launcher.launch(
      { name: "portal", command: "node", args: [portalScript] },
      {
        env: {
          ...sandboxEnv,
          PORT: String(sandbox.ports.portal),
        },
        prefix: "portal",
      },
    );
    if (!portal) return;
    children.push(portal);
  }

  let launchedProcesses = nativeApi
    ? putNativeApiInFront(selectedProcesses, {
        host: nativeApi,
        ca: writeSandboxPostgresCa(),
        sandbox,
        settings: readPlatformApiSettings(),
      })
    : selectedProcesses;
  if (nativeApi) {
    prefixedConsole("dev", `platform-api answers through its native host: ${nativeApi.contexts.join(", ")}.`);
    if (nativeApi.isAlone) prefixedConsole("dev", "The TypeScript API is not started.");
  }
  if (isWorkerAlone) {
    launchedProcesses = putNativeWorkerInPlace(launchedProcesses, {
      binary: discoveryHost.binary,
      ca: writeSandboxPostgresCa(),
      sandbox,
      settings: readPlatformWorkerSettings(),
    });
    prefixedConsole("dev", "platform-worker runs without Node, with every projection group and job.");
  }

  for (const definition of launchedProcesses) {
    if (definition.port) {
      await assertSandboxPortAvailable(definition.port, definition.name);
    }

    const child = launcher.launch(definition, {
      cwd: definition.cwd ? path.resolve(rootDir, definition.cwd) : undefined,
      env: buildPlatformChildEnvironment(process.env, definition.env),
      inheritEnv: false,
      prefix: definition.name,
    });
    if (!child) return;
    lifecycleRecorder?.observe(definition.name, child);

    child.on("error", (error) => {
      if (!shuttingDown) {
        console.error(`[${definition.name}] Failed to start: ${error.message}`);
        shutdown(definition.name, 1);
      }
    });

    child.on("exit", (code) => {
      if (!shuttingDown) {
        console.error(`[${definition.name}] exited unexpectedly with code ${code ?? "unknown"}.`);
        shutdown(definition.name, code && code > 0 ? code : 1);
      }
    });

    children.push(child);
  }
}

async function runDown() {
  prefixedConsole("dev", `Stopping sandbox ${sandbox.id}...`);
  await stopComposePostgresCleanly({
    invocation: dockerComposeInvocation,
    env: sandboxEnv,
    run: runCommand,
    observe: (observation) => prefixedConsole("postgres", observation),
  });
}

async function runRefresh(targetName = "all") {
  prefixedConsole("dev", `Destroying sandbox ${sandbox.id} Postgres data...`);
  await runCommand(dockerComposeInvocation.command, [...dockerComposeInvocation.args, "down", "-v"], {
    env: sandboxEnv,
    prefix: "docker",
  });

  if (representativeRefresh) {
    if (replayRepresentativeRefresh) {
      process.env.PLATFORM_DATA_PROFILES = "critical-bootstrap,catalog-integration-bootstrap,representative-catalog";
      await runBootstrap(targetName, null, true);
      return;
    }

    process.env.PLATFORM_DATA_PROFILES = "critical-bootstrap,catalog-integration-bootstrap";
    await runBootstrap(targetName);
    prefixedConsole("dev", "Restoring a compatible representative Catalog snapshot set...");
    await runCommand("node", [fileURLToPath(new URL("./representative-snapshot.mjs", import.meta.url)), "restore"], {
      env: buildRepresentativeSnapshotCommandEnvironment(process.env, sandboxEnv),
      inheritEnv: false,
      prefix: "representative-snapshot",
    });
    return;
  }

  await runBootstrap(targetName);
}

function resolveDockerComposeInvocation(dockerComposeArgs) {
  const standaloneComposeArgs = dockerComposeArgs[0] === "compose" ? dockerComposeArgs.slice(1) : dockerComposeArgs;

  if (spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0) {
    return { command: "docker", args: dockerComposeArgs };
  }

  if (spawnSync("docker-compose", ["--version"], { stdio: "ignore" }).status === 0) {
    return { command: "docker-compose", args: standaloneComposeArgs };
  }

  return { command: "docker", args: dockerComposeArgs };
}

try {
  if (mode === "dev") {
    await runDev(target);
  } else if (mode === "bootstrap") {
    await runBootstrap(target);
  } else if (mode === "down") {
    await runDown();
  } else if (mode === "refresh") {
    await runRefresh(target);
  } else {
    console.error(`Unknown mode "${mode}". Use dev, bootstrap, down, or refresh.`);
    process.exitCode = 1;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
}
