#!/usr/bin/env node
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const ADDRESS = "digitalocean_database_cluster.postgres[0]";
const CLUSTER_NAMES = new Map([
  ["staging", "chase-sets-staging-postgres"],
  ["production", "chase-sets-postgres"],
]);
const MAJOR = /^[1-9]\d{0,2}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const IDENTIFIER = String.raw`[\p{ID_Start}_][\p{ID_Continue}_-]*`;
const HEX = "[0-9a-fA-F]";
const BMP_SCALAR = String.raw`(?![dD][89a-fA-F])${HEX}{4}`;
const UNICODE_SCALAR = String.raw`(?:0000${BMP_SCALAR}|000[1-9a-fA-F]${HEX}{4}|0010${HEX}{4})`;
const QUOTED_KEY = String.raw`"(?:[^"\\$%\p{Cc}\p{Cs}]|[$%](?!\{)|\$\$\{|%%\{|\\(?:["\\nrt]|u${BMP_SCALAR}|U${UNICODE_SCALAR}))*"`;
const INDEX = String.raw`(?:\[(?:0|[1-9]\d*|${QUOTED_KEY})\])?`;
const MODULE_PREFIX = new RegExp(String.raw`^module\.${IDENTIFIER}${INDEX}\.`, "u");
const RESOURCE_IDENTITY = new RegExp(String.raw`^(${IDENTIFIER})\.(${IDENTIFIER})${INDEX}$`, "u");
const RESERVED_MANAGED_ROOTS = new Set([
  "arg",
  "count",
  "data",
  "each",
  "ephemeral",
  "lazy",
  "list",
  "local",
  "module",
  "path",
  "resource",
  "self",
  "template",
  "terraform",
  "var",
]);

function isResourceAddress({ address, mode, type, name } = {}) {
  if ((mode !== "managed" && mode !== "data") || typeof address !== "string") {
    return false;
  }
  // A module-only target cannot backtrack into a managed resource identity.
  while (address.startsWith("module.")) {
    const prefix = MODULE_PREFIX.exec(address);
    if (!prefix) return false;
    address = address.slice(prefix[0].length);
  }
  if (mode === "data") {
    if (!address.startsWith("data.")) return false;
    address = address.slice("data.".length);
  } else if (RESERVED_MANAGED_ROOTS.has(type)) {
    return false;
  }
  const match = RESOURCE_IDENTITY.exec(address);
  return match !== null && match[0] === address && match[1] === type && match[2] === name;
}

function absentOrEmptyArray(value) {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

export function postgresConvergenceReceipt(plan, { environment, major, clusterId }) {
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
  // Moves, imports, actions, and root output writes can make resource no-ops applyable.
  if (plan.applyable !== false) {
    throw new Error("Terraform did not establish that the targeted plan is non-applyable.");
  }

  const matches = plan.resource_changes.filter(
    (entry) =>
      entry?.address === ADDRESS || (entry?.type === "digitalocean_database_cluster" && entry.name === "postgres"),
  );
  const [cluster] = matches;
  if (
    matches.length !== 1 ||
    cluster.address !== ADDRESS ||
    cluster.type !== "digitalocean_database_cluster" ||
    cluster.name !== "postgres" ||
    cluster.mode !== "managed"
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
  if (!plan.resource_changes.every((entry) => isResourceAddress(entry ?? {}))) {
    throw new Error("The targeted plan contains a resource with an invalid address or mode.");
  }
  if (
    !plan.resource_changes.every(
      (entry) =>
        Array.isArray(entry?.change?.actions) &&
        entry.change.actions.length === 1 &&
        (entry.change.actions[0] === "no-op" || (entry.mode === "data" && entry.change.actions[0] === "read")),
    ) ||
    actions[0] !== "no-op"
  ) {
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
