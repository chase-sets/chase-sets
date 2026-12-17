#!/usr/bin/env node
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ADDRESS = "digitalocean_database_cluster.postgres[0]";
const CLUSTER_NAMES = new Map([
  ["staging", "chase-sets-staging-postgres"],
  ["production", "chase-sets-postgres"],
]);
const MAJOR = /^[1-9]\d{0,2}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function absentOrEmptyArray(value) {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

// The standby receipt covers this reviewed production inventory, not just whatever rows a plan returns.
export const standbyContexts = [
  "auth",
  "authenticity",
  "catalog",
  "channels",
  "checkout",
  "collections",
  "commercial-terms",
  "control",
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
  "reputation",
];

function unknownValue(mask) {
  if (mask === false) return false;
  return !mask || typeof mask !== "object" || Object.values(mask).some(unknownValue);
}

function standbyReceipt(plan, { environment, major, clusterId }) {
  if (
    environment !== "production" ||
    major !== "16" ||
    plan.applyable !== true ||
    !absentOrEmptyArray(plan.action_invocations) ||
    plan.resource_changes.length !== standbyContexts.length + 1
  ) {
    throw new Error("Expected the reviewed production standby proposal.");
  }
  const remaining = new Set(standbyContexts);
  let primary = false;
  for (const row of plan.resource_changes) {
    const { before, after, actions, after_unknown: mask } = row?.change ?? {};
    if (
      row?.mode !== "managed" ||
      ["module_address", "index_unknown", "previous_address", "deposed"].some((key) => Object.hasOwn(row, key)) ||
      row.change?.importing != null ||
      !before ||
      !after ||
      unknownValue(mask) ||
      !Array.isArray(actions) ||
      actions.length !== 1
    ) {
      throw new Error("Unexpected or incomplete standby plan entry.");
    }
    if (row.address === ADDRESS) {
      if (
        primary ||
        row.type !== "digitalocean_database_cluster" ||
        row.name !== "postgres" ||
        row.index !== 0 ||
        actions[0] !== "update" ||
        before.id !== clusterId ||
        before.name !== CLUSTER_NAMES.get(environment) ||
        before.engine !== "pg" ||
        before.version !== major ||
        before.region !== "nyc3" ||
        before.size !== "db-s-2vcpu-4gb" ||
        before.node_count !== 1 ||
        !isDeepStrictEqual(after, { ...before, node_count: 2 })
      ) {
        throw new Error("Expected only an in-place addition of one standby on the verified primary.");
      }
      primary = true;
      continue;
    }
    if (
      row.type !== "digitalocean_database_db" ||
      row.name !== "contexts" ||
      !remaining.delete(row.index) ||
      row.address !== `digitalocean_database_db.contexts[${JSON.stringify(row.index)}]` ||
      actions[0] !== "no-op" ||
      before.cluster_id !== clusterId ||
      !isDeepStrictEqual(before, after)
    ) {
      throw new Error("Expected unchanged production context databases on the same primary.");
    }
    const token = row.index === "platform-operations" ? "platform_ops" : row.index.replaceAll("-", "_");
    if (before.name !== `chase_sets_production_${token}`) throw new Error("Unexpected production database identity.");
  }
  if (!primary || remaining.size) throw new Error("Incomplete production standby inventory.");
  return `\n### Production standby proposal\n\n- Verified PostgreSQL 16 primary: in-place update, 1 to 2 nodes only\n- Unchanged context databases: ${standbyContexts.length}\n\nTargeted plan only. No approval, apply or state change.\n`;
}

export function postgresConvergenceReceipt(plan, { environment, major, clusterId, inspection = "convergence" }) {
  const name = CLUSTER_NAMES.get(environment);
  if (
    !name ||
    typeof major !== "string" ||
    !MAJOR.test(major) ||
    typeof clusterId !== "string" ||
    !UUID.test(clusterId)
  ) {
    throw new Error("Invalid convergence inputs.");
  }
  // Targeted plans are intentionally incomplete; missing or deferred resource evidence is not a pass.
  if (
    typeof plan?.format_version !== "string" ||
    !/^1\.\d+$/.test(plan.format_version) ||
    plan.errored !== false ||
    !Array.isArray(plan.resource_changes) ||
    !absentOrEmptyArray(plan.deferred_changes) ||
    !absentOrEmptyArray(plan.deferred_action_invocations)
  ) {
    throw new Error("Terraform plan is invalid, errored, or deferred.");
  }
  if (inspection === "standby") return standbyReceipt(plan, { environment, major, clusterId });
  if (inspection !== "convergence") throw new Error("Invalid PostgreSQL inspection.");
  // Moves, imports, actions, and root output writes can make resource no-ops applyable.
  if (plan.applyable !== false) {
    throw new Error("Terraform did not establish that the targeted plan is non-applyable.");
  }

  // The count-one root target and its provider have no resource dependencies.
  const [cluster] = plan.resource_changes;
  if (
    plan.resource_changes.length !== 1 ||
    !cluster ||
    cluster.address !== ADDRESS ||
    cluster.type !== "digitalocean_database_cluster" ||
    cluster.name !== "postgres" ||
    cluster.mode !== "managed" ||
    !Object.hasOwn(cluster, "index") ||
    cluster.index !== 0 ||
    Object.hasOwn(cluster, "module_address") ||
    Object.hasOwn(cluster, "index_unknown")
  ) {
    throw new Error("Expected exactly one managed PostgreSQL primary in the targeted plan.");
  }

  const { actions, before, after, after_unknown: unknown } = cluster.change ?? {};
  if (
    !unknown ||
    typeof unknown !== "object" ||
    Array.isArray(unknown) ||
    ["id", "name", "engine", "version"].some((key) => Object.hasOwn(unknown, key) && unknown[key] !== false)
  ) {
    throw new Error("Terraform did not establish a known PostgreSQL identity and version.");
  }
  if ([before, after].some((value) => value?.id !== clusterId || value?.name !== name || value?.engine !== "pg")) {
    throw new Error("The refreshed plan does not match the expected PostgreSQL primary.");
  }
  if (before.version !== major || after.version !== major) {
    throw new Error("The refreshed and planned PostgreSQL majors do not both match the requested major.");
  }
  if (!Array.isArray(actions) || actions.length !== 1 || actions[0] !== "no-op") {
    throw new Error("The targeted plan would change a resource.");
  }

  return `\n### Managed PostgreSQL convergence\n\n- Environment: \`${environment}\`\n- Expected primary: matched\n- PostgreSQL major: \`${major}\`\n- \`${ADDRESS}\`: \`no-op\`\n\nTargeted live refresh only; no apply or state change.\n`;
}

function main() {
  let plan;
  try {
    plan = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    // JSON.parse error text may contain plan data.
    console.error("Could not read Terraform plan JSON.");
    process.exitCode = 1;
    return;
  }
  try {
    process.stdout.write(
      postgresConvergenceReceipt(plan, {
        environment: process.env.TARGET_ENVIRONMENT,
        inspection: process.env.PG_INSPECTION,
        major: process.env.TARGET_MAJOR,
        clusterId: process.env.EXPECTED_CLUSTER_ID,
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
