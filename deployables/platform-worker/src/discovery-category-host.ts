import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createProjectionReceiptPublisher } from "@chase-sets/platform-runtime/control-plane";
import {
  createCategoryProjectionSocket,
  createProjectionDispatch,
  type CategoryHostDatabase,
  type ProjectionBinding,
  type ProjectionDispatch,
} from "@chase-sets/platform-runtime/worker";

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

const DEPLOYED_BUILD = /^src-[0-9a-f]{40}$/u;
const SCHEMA = "public";
// The host drains an admitted pass (75 s envelope) before it exits on SIGTERM.
const STOP_GRACE_MS = 85_000;
const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 60_000;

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

/** The host's whole environment: its socket and three bindings, nothing inherited. */
export function categoryHostEnvironment(socket: string, targets: ReturnType<typeof categoryHostTargets>) {
  const env: Record<string, string> = { DISCOVERY_CATEGORY_SOCKET: socket };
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
  const env = categoryHostEnvironment(socket, targets);
  let child: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let stopping = false;
  let failures = 0;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;

  const run = () => {
    const current = launch(binary, [], { env, stdio: "ignore" });
    child = current;
    exited = new Promise((resolve) => {
      current.once("error", () => resolve(-1));
      current.once("exit", (code) => resolve(code));
    });
    void exited.then(async (code) => {
      if (stopping || child !== current) return;
      child = undefined;
      failures += 1;
      // Only this child could have bound here, and it has exited.
      await unlink(socket).catch(() => {});
      const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** Math.min(6, failures - 1));
      options.logger.error("Discovery category host exited; restarting.", {
        type: "discovery-category-host.exited",
        exitCode: code,
        restartInMs: delay,
      });
      restartTimer = setTimeout(() => {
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
    /** Resolves true when the host exited cleanly within its drain grace. */
    async stop() {
      stopping = true;
      clearTimeout(restartTimer);
      const current = child;
      let clean = true;
      if (current && current.exitCode === null && current.signalCode === null) {
        current.kill("SIGTERM");
        const timer = setTimeout(() => current.kill("SIGKILL"), STOP_GRACE_MS);
        timer.unref?.();
        clean = (await exited) === 0;
        clearTimeout(timer);
      }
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
  }>,
): ProjectionDispatch {
  return createProjectionDispatch({
    projectionGroups: input.projectionGroups,
    binding: DISCOVERY_CATEGORY_PROJECTION_BINDING,
    port: createCategoryProjectionSocket(input.host.socket),
    publish: createProjectionReceiptPublisher(input.control),
    host: { build: input.host.build, databases: input.host.databases },
  });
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
    logger: HostLogger;
    /** Test seams only; deployed wiring uses the image paths. */
    launch?: Pick<DiscoveryCategoryHostOptions, "buildFile" | "spawnProcess" | "socketRoot">;
  }>,
) {
  if (input.mode !== "native") return null;
  const host = await startDiscoveryCategoryHost({ ...input.launch, urls: input.urls, logger: input.logger });
  try {
    const dispatch = createDiscoveryCategoryDispatch({
      projectionGroups: input.projectionGroups,
      host,
      control: input.control,
    });
    return { host, dispatch };
  } catch (error) {
    await host.stop();
    throw error;
  }
}
