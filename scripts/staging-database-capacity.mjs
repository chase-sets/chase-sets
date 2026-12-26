#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const CLUSTER_TYPE = "digitalocean_database_cluster";
const CLUSTER_ADDRESS = "digitalocean_database_cluster.postgres[0]";
const NAME = "chase-sets-staging-postgres";
const REGION = "nyc3";
const ENGINE = "pg";
const VERSION = "18";
const SIZE = "db-s-6vcpu-16gb";
const STORAGE_MIB = 296960;
const RESIZABLE_FROM = ["db-s-2vcpu-4gb", "db-s-4vcpu-8gb", SIZE];
const LIVE_ATTEMPTS = 10;
const LIVE_RETRY_MS = 15_000;
const CLUSTER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function hasActions(change, ...actions) {
  return isDeepStrictEqual(change?.actions, actions);
}

// Terraform writes the disk size as a string. Anything but plain digits is NaN, which no comparison admits.
function mib(value) {
  return ["string", "number"].includes(typeof value) && /^\d+$/.test(value) ? Number(value) : NaN;
}

function withoutCapacity({ size: _size, storage_size_mib: _storage, ...rest }) {
  return rest;
}

function isReviewedCluster({ address, mode, previous_address: previousAddress, deposed, change }) {
  const { before, after, importing } = change;
  return (
    address === CLUSTER_ADDRESS &&
    mode === "managed" &&
    (previousAddress ?? null) === null &&
    (deposed ?? null) === null &&
    (importing ?? null) === null &&
    typeof before?.id === "string" &&
    before.id.length > 0 &&
    before.id === after?.id &&
    before.name === NAME &&
    after.name === NAME &&
    after.size === SIZE &&
    after.node_count === 1 &&
    after.region === REGION &&
    after.engine === ENGINE &&
    after.version === VERSION
  );
}

function isReviewedTransition(change) {
  const { before, after } = change;
  if (hasActions(change, "no-op")) return isDeepStrictEqual(before, after);
  return (
    hasActions(change, "update") &&
    RESIZABLE_FROM.includes(before.size) &&
    mib(after.storage_size_mib) === STORAGE_MIB &&
    mib(before.storage_size_mib) <= STORAGE_MIB &&
    isDeepStrictEqual(withoutCapacity(before), withoutCapacity(after)) &&
    (before.size !== after.size || before.storage_size_mib !== after.storage_size_mib)
  );
}

/** A capacity change must be an isolated in-place increase, never a fresh cluster or a downgrade. */
export function isReviewedCapacityPlan(plan) {
  if (plan?.complete !== true || plan.errored !== false || !Array.isArray(plan.resource_changes)) return false;
  const clusters = plan.resource_changes.filter(({ type }) => type === CLUSTER_TYPE);
  return (
    clusters.length === 1 &&
    isReviewedCluster(clusters[0]) &&
    isReviewedTransition(clusters[0].change) &&
    plan.resource_changes.every(
      ({ address, change }) => address === CLUSTER_ADDRESS || hasActions(change, "no-op") || hasActions(change, "read"),
    )
  );
}

export function plansClusterId(plan, clusterId) {
  return plan.resource_changes.some(
    ({ address, change }) => address === CLUSTER_ADDRESS && change?.before?.id === clusterId,
  );
}

export function liveCapacityReason(databases, clusterId) {
  if (!Array.isArray(databases)) return "provider-shape";
  if (databases.length !== 1) return "provider-count";
  const [database] = databases;
  if (database === null || typeof database !== "object") return "provider-shape";
  if (database.id !== clusterId) return "id";
  if (database.name !== NAME) return "name";
  if (database.region !== REGION) return "region";
  if (database.engine !== ENGINE) return "engine";
  if (database.version !== VERSION) return "version";
  if (database.size !== SIZE) return "size";
  if (database.num_nodes !== 1) return "nodes";
  if (database.status !== "online") return "status";
  if (typeof database.storage_size_mib !== "number" || database.storage_size_mib < STORAGE_MIB) return "storage";
  return "ok";
}

function readLiveReason(clusterId, readDatabase) {
  const output = readDatabase(clusterId);
  if (output === null) return "provider-read";
  try {
    return liveCapacityReason(JSON.parse(output), clusterId);
  } catch {
    return "provider-shape";
  }
}

function readDatabaseWithDoctl(clusterId) {
  const result = spawnSync("doctl", ["databases", "get", clusterId, "--output", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout : null;
}

export async function verifyLiveCapacity(plan, clusterId, options = {}) {
  const { readDatabase = readDatabaseWithDoctl, sleep = delay, log = console.error } = options;
  if (!CLUSTER_ID.test(clusterId)) return "terraform-output";
  if (!plansClusterId(plan, clusterId)) return "terraform-plan";
  for (let attempt = 1; ; attempt += 1) {
    const reason = readLiveReason(clusterId, readDatabase);
    // A resize reports the new size before it is online and before the disk has grown.
    if ((reason !== "status" && reason !== "storage") || attempt === LIVE_ATTEMPTS) return reason;
    log(`Staging database capacity is settling; retrying provider check (attempt ${attempt + 1}/${LIVE_ATTEMPTS}).`);
    await sleep(LIVE_RETRY_MS);
  }
}

function readPlan(path) {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message quotes the plan, and this log is public.
    throw new Error("Staging database plan is not valid JSON.");
  }
}

async function main([command, planPath, clusterId]) {
  if (command === "check-plan" && planPath) {
    if (isReviewedCapacityPlan(readPlan(planPath))) return;
    throw new Error("Staging database plan is outside the reviewed capacity transition.");
  }
  if (command === "verify-live" && planPath && clusterId !== undefined) {
    const reason = await verifyLiveCapacity(readPlan(planPath), clusterId);
    if (reason === "ok") return;
    throw new Error(`Staging database capacity is not verified (reason=${reason}); refusing application deployment.`);
  }
  throw new Error("Usage: staging-database-capacity.mjs check-plan <plan.json> | verify-live <plan.json> <cluster id>");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
