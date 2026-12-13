import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createProjectionLeaseProbe,
  createProjectionReceiptPublisher,
} from "@chase-sets/platform-runtime/control-plane";
import {
  createCategoryProjectionSocket,
  createProjectionDispatch,
  createProjectionGroupRunnerName,
  type CategoryHostDatabase,
  type ProjectionBinding,
  type ProjectionDispatch,
  type ProjectionPort,
} from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, type WorkerLeasePort } from "@chase-sets/platform-runtime/worker-lease";

/** Where the platform image installs the native host and its build id (see the root Dockerfile). */
export const DISCOVERY_CATEGORY_HOST_BINARY = "/usr/local/bin/chase-sets-discovery-projections";
export const DISCOVERY_CATEGORY_HOST_BUILD_FILE = "/usr/local/share/chase-sets/discovery-projections.build";

/**
 * The TypeScript projection group the native host replaces. createProjectionDispatch
 * holds the live group to every field, and the host attests the same contract.
 */
export const DISCOVERY_CATEGORY_PROJECTION_BINDING: ProjectionBinding = Object.freeze({
  targetContextName: "discovery",
  projectionName: "discovery-category-projection",
  projectionRevision: 1,
  subscriptionName: "discovery.catalog-category-projection",
  sourceContextName: "catalog",
  subscriptionVersion: 2,
  checkpointKey: "discovery-category-projection:catalog:v2",
  order: 10,
  eventTypes: Object.freeze([
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
  ]),
});

/** Whether these groups include the category group the host replaces. */
export function hostsDiscoveryCategoryGroup(groups: readonly ContextProjectionGroup[]) {
  return groups.some(
    (group) =>
      group.targetContextName === DISCOVERY_CATEGORY_PROJECTION_BINDING.targetContextName &&
      group.projectionName === DISCOVERY_CATEGORY_PROJECTION_BINDING.projectionName,
  );
}

const DEPLOYED_BUILD = /^src-[0-9a-f]{40}$/u;
// What the host's fingerprint admits for a database or role name. A DigitalOcean
// transaction pool URL names its pool ("catalog-runtime"), never the database.
const IDENTIFIER = /^(?!pg_)[a-z0-9_]{1,63}$/u;
const SCHEMA = "public";
// The host drains an admitted pass (75 s envelope) before it exits on SIGTERM.
const STOP_GRACE_MS = 85_000;
/**
 * How long the worker waits for host.stop(). The host is stopped after the wake,
 * push and pump steps of the drain, so the pod's termination grace must cover
 * that whole sequence plus this, not this alone.
 */
export const DISCOVERY_CATEGORY_HOST_STOP_TIMEOUT_MS = STOP_GRACE_MS + 5_000;
/** The host verifies its three bindings (with retries) before it binds its socket. */
const READY_TIMEOUT_MS = 90_000;
const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 60_000;
// A host that ran this long before exiting starts its backoff over.
const HEALTHY_RUN_MS = 300_000;
/**
 * Inherited only to select the managed Postgres CA the way the host's connector
 * does (pod or CI runner), or to make it refuse (preview, disabled TLS checks).
 */
const TRUST_ENVIRONMENT = [
  "KUBERNETES_SERVICE_HOST",
  "GITHUB_ACTIONS",
  "RUNNER_TEMP",
  "DEPLOYMENT_ENVIRONMENT",
  "NODE_TLS_REJECT_UNAUTHORIZED",
] as const;

type HostLogger = Readonly<{
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
}>;

function refused(): never {
  // Never echo a URL: it carries credentials.
  throw new Error("Discovery category host configuration refused.");
}

type HostTarget = Readonly<{ url: string; database: CategoryHostDatabase }>;

/** The identity the host will verify for one context URL, derived without exposing it. */
export function categoryHostTarget(url: string | undefined): HostTarget {
  if (!url) refused();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    refused();
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.password) refused();
  let role: string;
  let database: string;
  try {
    role = decodeURIComponent(parsed.username);
    database = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    refused();
  }
  if (!IDENTIFIER.test(role) || !IDENTIFIER.test(database)) refused();
  return {
    url,
    database: { database, schema: SCHEMA, role, server: `${parsed.hostname}:${parsed.port || "5432"}` },
  };
}

export type DiscoveryCategoryHostUrls = Readonly<{ catalog?: string; discovery?: string; control?: string }>;

export function categoryHostTargets(urls: DiscoveryCategoryHostUrls) {
  const targets = {
    catalog: categoryHostTarget(urls.catalog),
    discovery: categoryHostTarget(urls.discovery),
    control: categoryHostTarget(urls.control),
  };
  const all = Object.values(targets).map((target) => target.database);
  // The host refuses shared roles or a shared database schema; fail here first.
  if (new Set(all.map((d) => d.role)).size !== 3 || new Set(all.map((d) => `${d.database}.${d.schema}`)).size !== 3)
    refused();
  return targets;
}

/** The host's whole environment: its socket, three bindings and the CA selectors, nothing else. */
export function categoryHostEnvironment(
  socket: string,
  targets: ReturnType<typeof categoryHostTargets>,
  inherited: Readonly<Record<string, string | undefined>> = process.env,
) {
  const env: Record<string, string> = { DISCOVERY_CATEGORY_SOCKET: socket };
  for (const name of TRUST_ENVIRONMENT) {
    const value = inherited[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, target] of [
    ["CATALOG", targets.catalog],
    ["DISCOVERY", targets.discovery],
    ["CONTROL", targets.control],
  ] as const) {
    env[`DISCOVERY_CATEGORY_${name}_URL`] = target.url;
    env[`DISCOVERY_CATEGORY_${name}_ROLE`] = target.database.role;
    env[`DISCOVERY_CATEGORY_${name}_DATABASE`] = target.database.database;
    env[`DISCOVERY_CATEGORY_${name}_SCHEMA`] = target.database.schema;
  }
  return env;
}

/** Only an image build id is accepted; a local "unversioned" host never serves a deployed worker. */
export async function readDeployedCategoryHostBuild(path = DISCOVERY_CATEGORY_HOST_BUILD_FILE, read = readFile) {
  const build = (await read(path, "utf8")).trim();
  if (!DEPLOYED_BUILD.test(build)) refused();
  return build;
}

export type DiscoveryCategoryHostOptions = Readonly<{
  urls: DiscoveryCategoryHostUrls;
  logger: HostLogger;
  binary?: string;
  buildFile?: string;
  spawnProcess?: typeof spawn;
  socketRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Where the worker's own exit is observed; the process unless a test substitutes it. */
  processEvents?: Pick<NodeJS.EventEmitter, "once" | "removeListener">;
}>;

/**
 * Runs the native category host as a supervised child on a private socket. An
 * unexpected exit restarts it with backoff; the fenced lease keeps a restarted
 * or duplicate host from overlapping a pass. stop() asks it to drain and exit.
 */
export async function startDiscoveryCategoryHost(options: DiscoveryCategoryHostOptions) {
  const targets = categoryHostTargets(options.urls);
  const build = await readDeployedCategoryHostBuild(options.buildFile);
  const binary = options.binary ?? DISCOVERY_CATEGORY_HOST_BINARY;
  const launch = options.spawnProcess ?? spawn;
  // mkdtemp creates the directory 0700 for this uid, which the host requires.
  const directory = await mkdtemp(join(options.socketRoot ?? tmpdir(), "chase-sets-category-"));
  const socket = join(directory, "host.sock");
  const env = categoryHostEnvironment(socket, targets, options.environment);
  let child: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let stopping = false;
  let failures = 0;
  let restarts = 0;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  // If the worker exits without stop() (a later startup failure, for example),
  // do not leave the host running unsupervised or its directory behind.
  const onProcessExit = () => {
    child?.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  };
  const processEvents = options.processEvents ?? process;
  processEvents.once("exit", onProcessExit);

  const run = () => {
    const current = launch(binary, [], { env, stdio: "ignore" });
    const startedAt = Date.now();
    child = current;
    exited = new Promise((resolve) => {
      // After a successful spawn an error (a failed kill, say) is not an exit;
      // only a spawn that never produced a process ends this child here.
      current.on("error", () => {
        if (current.pid === undefined) resolve(-1);
      });
      current.once("exit", (code) => resolve(code));
    });
    void exited.then(async (code) => {
      if (stopping || child !== current) return;
      child = undefined;
      if (Date.now() - startedAt >= HEALTHY_RUN_MS) failures = 0;
      failures += 1;
      restarts += 1;
      // Only this child could have bound here, and it has exited.
      await unlink(socket).catch(() => {});
      const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** Math.min(6, failures - 1));
      options.logger.error("Discovery category host exited; restarting.", {
        type: "discovery-category-host.exited",
        exitCode: code,
        restartInMs: delay,
      });
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        if (!stopping) run();
      }, delay);
      restartTimer.unref?.();
    });
  };
  run();
  options.logger.info("Discovery category host started.", { type: "discovery-category-host.started", build });

  return {
    build,
    socket,
    databases: {
      catalog: targets.catalog.database,
      discovery: targets.discovery.database,
      control: targets.control.database,
    },
    /** Resolves once the host has bound its socket, or false at the deadline. */
    async waitForSocket(timeoutMs: number) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !stopping) {
        if ((await stat(socket).catch(() => undefined))?.isSocket()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    },
    /** Whether a host process is running now, and how often it has been restarted. */
    status() {
      return { running: child !== undefined && !stopping, restarts };
    },
    /**
     * Resolves true only when the running host exited 0 within its drain grace.
     * A host that had already crashed, or was killed, is not a clean handback.
     */
    async stop() {
      stopping = true;
      clearTimeout(restartTimer);
      const current = child;
      let clean = false;
      if (current) {
        if (current.exitCode === null && current.signalCode === null) {
          current.kill("SIGTERM");
          const timer = setTimeout(() => current.kill("SIGKILL"), STOP_GRACE_MS);
          timer.unref?.();
          clean = (await exited) === 0;
          clearTimeout(timer);
        } else {
          clean = current.exitCode === 0;
        }
      }
      child = undefined;
      processEvents.removeListener("exit", onProcessExit);
      await rm(directory, { recursive: true, force: true });
      return clean;
    },
  };
}

export type DiscoveryCategoryHost = Awaited<ReturnType<typeof startDiscoveryCategoryHost>>;

/** The dispatcher that hands the category group to the native host. */
export function createDiscoveryCategoryDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    host: Pick<DiscoveryCategoryHost, "build" | "socket" | "databases">;
    control: PgQueryable;
    ownerId: string;
  }>,
): ProjectionDispatch {
  return createProjectionDispatch({
    projectionGroups: input.projectionGroups,
    binding: DISCOVERY_CATEGORY_PROJECTION_BINDING,
    port: admittedHostPort(
      createCategoryProjectionSocket(input.host.socket),
      admitHostPasses(createPostgresWorkerLeasePort(input.control), input.ownerId),
    ),
    publish: createProjectionReceiptPublisher(input.control),
    host: { build: input.host.build, databases: input.host.databases },
    leaseHeld: discoveryCategoryLeaseHeld(input.control),
  });
}

/**
 * Admits one native category pass, and with it the host's three direct database
 * sessions, at a time across the fleet. The connection budget counts exactly one
 * admitted pass. It is a resource bound only: the host's own lease and receipt
 * fences still decide which writes count.
 */
export const DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE =
  "projection-host-admission:" + createProjectionGroupRunnerName(DISCOVERY_CATEGORY_PROJECTION_BINDING);
/**
 * Outlasts one host pass, including its session setup and the socket's 75 s
 * envelope, so a lapsed admission never overlaps a pass still holding sessions.
 */
export const HOST_ADMISSION_TTL_MS = 90_000;
const HOST_ADMISSION_RENEW_MS = 10_000;

export type HostAdmission = <T>(
  signal: AbortSignal,
  work: () => Promise<T>,
) => Promise<Readonly<{ admitted: true; value: T }> | Readonly<{ admitted: false }>>;

export function admitHostPasses(
  leases: WorkerLeasePort,
  ownerId: string,
  options: Readonly<{ ttlMs?: number; renewIntervalMs?: number }> = {},
): HostAdmission {
  const ttlMs = options.ttlMs ?? HOST_ADMISSION_TTL_MS;
  const renewIntervalMs = options.renewIntervalMs ?? HOST_ADMISSION_RENEW_MS;
  return async (signal, work) => {
    if (signal.aborted) throw new Error("Discovery category host admission cancelled.");
    const lease = await leases.acquireLease({ leaseName: DISCOVERY_CATEGORY_HOST_ADMISSION_LEASE, ownerId, ttlMs });
    if (!lease) return { admitted: false };
    const renewal = setInterval(() => {
      leases.renewLease(lease, ttlMs).then(
        (renewed) => {
          if (!renewed) clearInterval(renewal);
        },
        () => clearInterval(renewal),
      );
    }, renewIntervalMs);
    renewal.unref?.();
    let replied = false;
    try {
      // A cancelled or failed request can leave the host finishing its pass, since
      // disconnecting does not cancel it. Only a reply proves the sessions closed.
      const value = signal.aborted ? await Promise.reject(new Error("cancelled")) : await work();
      replied = true;
      return { admitted: true, value };
    } finally {
      clearInterval(renewal);
      // Otherwise leave the lease to lapse rather than admit a pass beside it.
      if (replied) void leases.releaseLease(lease).catch(() => undefined);
    }
  };
}

/** Runs each host pass only once admitted; an unadmitted pass reports contention. */
export function admittedHostPort(port: ProjectionPort, admit: HostAdmission): ProjectionPort {
  return {
    ...port,
    run: async (fingerprint, signal) => {
      const result = await admit(signal, () => port.run(fingerprint, signal));
      return result.admitted ? result.value : { kind: "contended" };
    },
  };
}

/**
 * Whether another owner holds the category group's lease, so a pass can skip the
 * host and its three direct sessions. The dispatcher holds the live group to the
 * binding's names, so they name the same lease.
 */
export function discoveryCategoryLeaseHeld(control: PgQueryable) {
  const probe = createProjectionLeaseProbe(control);
  const runnerName = createProjectionGroupRunnerName(DISCOVERY_CATEGORY_PROJECTION_BINDING);
  return () => probe(runnerName);
}

/**
 * Starts the native host and its dispatcher when selected, or returns null. A
 * dispatcher the live projection groups refuse stops the host before failing.
 */
export async function startDiscoveryCategoryNative(
  input: Readonly<{
    mode: "off" | "native";
    projectionGroups: readonly ContextProjectionGroup[];
    urls: DiscoveryCategoryHostUrls;
    control: PgQueryable;
    /** This worker's lease owner id. */
    ownerId: string;
    logger: HostLogger;
    /** Test seams only; deployed wiring uses the image paths. */
    launch?: Pick<DiscoveryCategoryHostOptions, "buildFile" | "spawnProcess" | "socketRoot" | "environment"> &
      Readonly<{ readyTimeoutMs?: number }>;
  }>,
) {
  if (input.mode !== "native") return null;
  const host = await startDiscoveryCategoryHost({ ...input.launch, urls: input.urls, logger: input.logger });
  try {
    const dispatch = createDiscoveryCategoryDispatch({
      projectionGroups: input.projectionGroups,
      host,
      control: input.control,
      ownerId: input.ownerId,
    });
    // Fail the boot, not every later pass, when the host cannot verify its
    // bindings (wrong URLs, missing CA, a privileged role).
    if (!(await host.waitForSocket(input.launch?.readyTimeoutMs ?? READY_TIMEOUT_MS)))
      throw new Error("Discovery category host did not become ready.");
    return { host, dispatch };
  } catch (error) {
    await host.stop();
    throw error;
  }
}
