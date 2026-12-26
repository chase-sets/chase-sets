#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";

const DURABLE_DATABASE_DESTRUCTIVE_RESOURCE_NAMES = new Map([
  ["digitalocean_database_cluster", new Set(["postgres"])],
  ["digitalocean_database_db", new Set(["contexts"])],
  ["digitalocean_database_user", new Set(["contexts", "wake_listeners"])],
  ["digitalocean_database_connection_pool", new Set(["contexts"])],
]);

const DESTRUCTIVE_APPROVAL_STATE_ACTIVE = "active";
const DESTRUCTIVE_APPROVAL_STATE_NONE = "no-active-approval";
const POSTGRES_CLUSTER_ADDRESS = "digitalocean_database_cluster.postgres";
const STAGING_PREVIEW_POOL_ADDRESS = "digitalocean_kubernetes_node_pool.preview[0]";
const DOKS_CLUSTER_ADDRESS = "digitalocean_kubernetes_cluster.platform";

function commandOutput(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 50 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        // Never stdout: it holds the plan, which may contain secrets.
        const message = stderr.trim() || error.message;
        const commandError = new Error(`${command} ${args.join(" ")} failed: ${message}`);
        Object.assign(commandError, { exitCode: error.code, signal: error.signal, stdout, stderr });
        reject(commandError);
        return;
      }

      resolve(stdout);
    });
  });
}

function readStringOption(argv, name, defaultValue = undefined) {
  const prefix = `${name}=`;
  return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? defaultValue;
}

export function terraformPlanSummary(plan, options = {}) {
  const maxResources = options.maxResources ?? 50;
  const changes = (plan.resource_changes ?? [])
    .map((resourceChange) => {
      const actions = resourceChange.change?.actions ?? [];
      return {
        address: resourceChange.address ?? `${resourceChange.type}.${resourceChange.name}`,
        actions,
      };
    })
    .filter(
      (change) => change.actions.length > 0 && change.actions.some((action) => !["no-op", "read"].includes(action)),
    );

  return {
    add: changes.filter((change) => change.actions.includes("create")).length,
    change: changes.filter((change) => change.actions.includes("update")).length,
    destroy: changes.filter((change) => change.actions.includes("delete")).length,
    resources: changes
      .sort((left, right) => left.address.localeCompare(right.address))
      .slice(0, maxResources)
      .map((change) => ({ ...change, actions: [...change.actions] })),
    omittedResources: Math.max(0, changes.length - maxResources),
  };
}

export function renderTerraformPlanSummaryMarkdown(plan, options = {}) {
  const title = options.title ?? "Terraform plan";
  const summary = terraformPlanSummary(plan, { maxResources: options.maxResources });
  const lines = [
    `### ${title}`,
    "",
    `- Add: ${summary.add}`,
    `- Change: ${summary.change}`,
    `- Destroy: ${summary.destroy}`,
    "",
  ];

  if (summary.resources.length === 0) {
    lines.push("No resource changes in this plan.");
  } else {
    lines.push("Changed resources:");
    for (const resource of summary.resources) {
      lines.push(`- \`${resource.address}\` (${resource.actions.join(", ")})`);
    }
    if (summary.omittedResources > 0) {
      lines.push(`- ... ${summary.omittedResources} additional resource change(s) omitted from the summary.`);
    }
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

function knownTerraformId(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function postgresClusterResourceId(resource) {
  if (resource?.type !== "digitalocean_database_cluster" || resource?.name !== "postgres") {
    return "";
  }

  return knownTerraformId(resource.values?.id);
}

function modulePostgresClusterId(module) {
  for (const resource of module?.resources ?? []) {
    const id = postgresClusterResourceId(resource);
    if (id) {
      return id;
    }
  }

  for (const childModule of module?.child_modules ?? []) {
    const id = modulePostgresClusterId(childModule);
    if (id) {
      return id;
    }
  }

  return "";
}

export function postgresClusterIdFromPlan(plan) {
  for (const resourceChange of plan.resource_changes ?? []) {
    if (resourceChange.type !== "digitalocean_database_cluster" || resourceChange.name !== "postgres") {
      continue;
    }

    const id =
      knownTerraformId(resourceChange.change?.after?.id) || knownTerraformId(resourceChange.change?.before?.id);
    if (id) {
      return id;
    }
  }

  return (
    modulePostgresClusterId(plan.planned_values?.root_module) ||
    modulePostgresClusterId(plan.prior_state?.values?.root_module)
  );
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPostgresClusterAddress(resource) {
  const address = resource?.address;
  return (
    address === POSTGRES_CLUSTER_ADDRESS ||
    (typeof address === "string" && address.startsWith(`${POSTGRES_CLUSTER_ADDRESS}[`))
  );
}

function excludesPostgresCluster(rows) {
  return (
    Array.isArray(rows) &&
    rows.every(
      (row) =>
        isObject(row) &&
        typeof row.address === "string" &&
        row.address.length > 0 &&
        row.address === row.address.trim() &&
        !isPostgresClusterAddress(row),
    )
  );
}

export function assertPostgresMajorUnchanged(plan) {
  const fail = (reason) => {
    throw new Error(`Cannot apply Terraform plan for ${POSTGRES_CLUSTER_ADDRESS}: ${reason}.`);
  };
  if (
    typeof plan?.format_version !== "string" ||
    !/^1\.\d+$/.test(plan.format_version) ||
    plan.complete !== true ||
    plan.errored !== false ||
    !Array.isArray(plan.resource_changes)
  ) {
    fail("expected a complete Terraform JSON plan");
  }

  const [cluster, duplicate] = plan.resource_changes.filter(isPostgresClusterAddress);
  if (
    duplicate ||
    cluster?.mode !== "managed" ||
    cluster.type !== "digitalocean_database_cluster" ||
    cluster.name !== "postgres" ||
    cluster.module_address !== undefined ||
    ![POSTGRES_CLUSTER_ADDRESS, `${POSTGRES_CLUSTER_ADDRESS}[0]`].includes(cluster.address)
  ) {
    fail("expected exactly one managed Postgres cluster change");
  }

  const { actions, before, after, after_unknown: unknown, importing } = cluster.change ?? {};
  if (!Array.isArray(actions)) {
    fail("unsupported cluster action");
  }
  if (
    (actions.length === 1 && actions[0] === "delete") ||
    (actions.length === 2 && actions.includes("delete") && actions.includes("create"))
  ) {
    return; // The existing destructive-change guard owns deletion and replacement approvals.
  }
  const [action] = actions;
  if (
    actions.length !== 1 ||
    !["no-op", "update", "create"].includes(action) ||
    importing !== undefined ||
    cluster.deposed !== undefined
  ) {
    fail("unsupported cluster action");
  }

  // The provider calls UpgradeMajorVersion on a raw version string change, so do not normalize it.
  const isMajor = (value) => typeof value === "string" && /^[1-9]\d*$/.test(value);
  const knownAfter = (key) => isObject(unknown) && (!Object.hasOwn(unknown, key) || unknown[key] === false);
  if (!isMajor(after?.version) || !knownAfter("version")) {
    fail("planned PostgreSQL major version is missing, unknown, or invalid");
  }
  if (action === "create") {
    const priorRoot = plan.prior_state?.values?.root_module;
    const { resources: prior = [] } = priorRoot ?? {};
    const { resource_drift: drift = [] } = plan;
    if (
      before !== null ||
      cluster.previous_address !== undefined ||
      (plan.prior_state !== undefined && !isObject(priorRoot)) ||
      ![prior, drift].every(excludesPostgresCluster)
    ) {
      fail("cluster creation does not prove a fresh bootstrap");
    }
    return;
  }
  if (!isMajor(before?.version)) {
    fail("existing PostgreSQL major version is missing or invalid");
  }
  if (before.version !== after.version) {
    fail("in-place PostgreSQL major version changes are not allowed in Platform Deploy");
  }
  if (
    typeof before.id !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(before.id) ||
    before.id !== after.id ||
    !knownAfter("id")
  ) {
    fail("existing cluster identity is missing, unknown, invalid, or changed");
  }
}

export function destructiveResourceChanges(plan) {
  return (plan.resource_changes ?? [])
    .filter((resourceChange) => {
      if (resourceChange.type === "terraform_data") {
        return false;
      }

      const actions = resourceChange.change?.actions ?? [];
      return actions.includes("delete");
    })
    .map((resourceChange) => ({
      address: resourceChange.address ?? `${resourceChange.type}.${resourceChange.name}`,
      type: resourceChange.type ?? "",
      name: resourceChange.name ?? "",
      actions: resourceChange.change?.actions ?? [],
    }));
}

function durableDatabaseDestructiveResource(change) {
  const names = DURABLE_DATABASE_DESTRUCTIVE_RESOURCE_NAMES.get(change.type);
  const baseName = change.name.split("[")[0];
  return names?.has(baseName) ?? false;
}

export function durableDatabaseDestructiveResourceChanges(plan) {
  return destructiveResourceChanges(plan).filter(durableDatabaseDestructiveResource);
}

function destructiveApprovalField(text, label) {
  return new RegExp(`^${label}:\\s*(.+?)\\s*$`, "m").exec(text)?.[1]?.trim() ?? "";
}

export function destructiveChangesApprovalFingerprint(changes) {
  const fingerprintInput = changes
    .map((change) => ({
      address: change.address,
      actions: [...change.actions].sort(),
    }))
    .sort((left, right) => left.address.localeCompare(right.address));

  return `sha256:${createHash("sha256").update(JSON.stringify(fingerprintInput)).digest("hex")}`;
}

export function destructiveChangeApprovalFromText(text) {
  const state = destructiveApprovalField(text, "Approval state");
  if (state === DESTRUCTIVE_APPROVAL_STATE_NONE) {
    return { state, planFingerprint: "", addresses: [] };
  }
  if (state !== DESTRUCTIVE_APPROVAL_STATE_ACTIVE) {
    throw new Error(
      "Production destructive-change approval must declare 'Approval state: active' or 'Approval state: no-active-approval'.",
    );
  }

  const planFingerprint = destructiveApprovalField(text, "Plan fingerprint");
  if (!/^sha256:[a-f0-9]{64}$/.test(planFingerprint)) {
    throw new Error("Active production destructive-change approval must include a current Plan fingerprint.");
  }

  const headingMatch = /^## Approved Destructive Changes\s*$/m.exec(text);
  if (!headingMatch) {
    throw new Error("Production destructive-change approval must include an 'Approved Destructive Changes' section.");
  }

  const sectionStart = headingMatch.index + headingMatch[0].length;
  const sectionTail = text.slice(sectionStart);
  const nextHeadingIndex = sectionTail.search(/\n##\s+/);
  const section = nextHeadingIndex >= 0 ? sectionTail.slice(0, nextHeadingIndex) : sectionTail;
  const addresses = section
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*-\s+`([^`]+)`\s*$/)?.[1])
    .filter((address) => typeof address === "string" && address.length > 0);

  if (addresses.length === 0) {
    throw new Error("Production destructive-change approval must list at least one exact Terraform resource address.");
  }

  return { state, planFingerprint, addresses: [...new Set(addresses)] };
}

export function approvedDestructiveChangeAddressesFromText(text) {
  return destructiveChangeApprovalFromText(text).addresses;
}

export function readDestructiveChangeAllowFile(filePath) {
  return destructiveChangeApprovalFromText(readFileSync(filePath, "utf8"));
}

export function assertNoDestructiveChanges(plan, options = {}) {
  const destructiveChanges = destructiveResourceChanges(plan);
  if (destructiveChanges.length === 0) {
    return destructiveChanges;
  }

  if (
    options.environment === "staging" &&
    destructiveChanges.every(
      (change) =>
        change.address === STAGING_PREVIEW_POOL_ADDRESS &&
        change.actions.length === 2 &&
        change.actions.includes("create"),
    )
  ) {
    console.warn("The only destructive change in this staging plan is replacement of the disposable preview pool.");
    return destructiveChanges;
  }

  const durableDatabaseChanges = destructiveChanges.filter(durableDatabaseDestructiveResource);
  const approval = options.destructiveChangeApproval;
  const allowedDestructiveAddresses = approval?.addresses ?? options.allowedDestructiveAddresses ?? [];

  if (allowedDestructiveAddresses.length > 0) {
    if (approval) {
      const expectedFingerprint = destructiveChangesApprovalFingerprint(destructiveChanges);
      if (approval.planFingerprint !== expectedFingerprint) {
        throw new Error(
          `Production destructive-change approval plan fingerprint does not match the current Terraform plan. Expected ${expectedFingerprint}.`,
        );
      }
    }

    const allowed = new Set(allowedDestructiveAddresses);
    const unapprovedChanges = destructiveChanges.filter((change) => !allowed.has(change.address));

    if (unapprovedChanges.length > 0) {
      const summary = unapprovedChanges.map((change) => `- ${change.address}: ${change.actions.join(",")}`).join("\n");
      throw new Error(
        `Production Terraform plan contains destructive changes not covered by the reviewed override marker:\n${summary}`,
      );
    }

    console.warn("Production destructive-change override marker is present for these resources:");
    for (const change of destructiveChanges) {
      console.warn(`- ${change.address}: ${change.actions.join(",")}`);
    }
    return destructiveChanges;
  }

  if (durableDatabaseChanges.length > 0) {
    const summary = durableDatabaseChanges
      .map((change) => `- ${change.address}: ${change.actions.join(",")}`)
      .join("\n");
    throw new Error(
      `Production Terraform plan would delete durable database resources without an audited resource-scoped emergency override:\n${summary}\nExpected paths: use profile gating or retained context provisioning for runtime posture changes, PITR/restore procedures for recovery, or a reviewed production destructive-change approval marker that names each exact resource address.`,
    );
  }

  if (options.allowDestructiveChanges) {
    console.warn("Production destructive-change override marker is present.");
    for (const change of destructiveChanges) {
      console.warn(`- ${change.address}: ${change.actions.join(",")}`);
    }
    return destructiveChanges;
  }

  const summary = destructiveChanges.map((change) => `- ${change.address}: ${change.actions.join(",")}`).join("\n");
  throw new Error(
    `Production Terraform plan contains destructive changes and no reviewed override marker was found:\n${summary}`,
  );
}

async function readSavedPlan(tfplanPath, options) {
  const output = await (options.commandOutput ?? commandOutput)("terraform", ["show", "-json", tfplanPath]);
  return parsePlanJson(() => output);
}

export async function readPostgresClusterIdFromPlan(tfplanPath, options = {}) {
  return postgresClusterIdFromPlan(await readSavedPlan(tfplanPath, options));
}

export async function assertTerraformPlanSafe(tfplanPath, options = {}) {
  return assertNoDestructiveChanges(await readSavedPlan(tfplanPath, options), options);
}

// Terraform mirrors nested collections in after_unknown, even when every leaf is known.
function knownPlanValue(mask) {
  return mask === false || ((isObject(mask) || Array.isArray(mask)) && Object.values(mask).every(knownPlanValue));
}

function assertIdlePreviewResize({ before, after, after_unknown: unknown }, clusterId) {
  if (before?.actual_node_count !== 0 || !Array.isArray(before.nodes) || before.nodes.length !== 0) {
    throw new Error("The staging preview pool must have zero actual nodes and an empty node inventory.");
  }
  if (
    !knownTerraformId(clusterId) ||
    !knownTerraformId(before.size) ||
    before.size === after?.size ||
    after?.size !== "s-8vcpu-16gb" ||
    !isObject(unknown)
  ) {
    throw new Error("Expected a staging preview pool size change to the reviewed 16 GB target on a known cluster.");
  }

  const fixed = {
    cluster_id: clusterId,
    name: "preview",
    auto_scale: true,
    min_nodes: 0,
    max_nodes: 3,
    labels: { "chase-sets.com/environment": "staging", "chase-sets.com/pool": "preview" },
    taint: [{ key: "chase-sets.com/preview-only", value: "true", effect: "NoSchedule" }],
  };
  for (const key of [...Object.keys(fixed), "size", "tags", "node_count"]) {
    if (Object.hasOwn(unknown, key) && !knownPlanValue(unknown[key])) {
      throw new Error("The staging preview pool has unknown configuration in the saved plan.");
    }
  }
  for (const pool of [before, after]) {
    if (
      Object.entries(fixed).some(([key, value]) => !isDeepStrictEqual(pool[key], value)) ||
      (pool.node_count ?? 0) !== 0 ||
      !Array.isArray(pool.tags) ||
      !pool.tags.every((tag) => typeof tag === "string")
    ) {
      throw new Error("The staging preview pool must preserve its identity, isolation and 0-3 autoscaling bounds.");
    }
  }
  if (!isDeepStrictEqual([...before.tags].sort(), [...after.tags].sort())) {
    throw new Error("The staging preview pool must preserve its tags.");
  }
}

// Terraform's human diff can omit computed drift. Report only schema names,
// never identifiers, labels, tag contents, arbitrary keys or provider values.
const clusterFields = new Set([
  "id",
  "name",
  "region",
  "version",
  "status",
  "created_at",
  "updated_at",
  "urn",
  "endpoint",
  "ipv4_address",
  "vpc_uuid",
  "worker_subnet_uuid",
  "cluster_subnet",
  "service_subnet",
  "auto_upgrade",
  "surge_upgrade",
  "ha",
  "registry_integration",
  "destroy_all_associated_resources",
  "tags",
  "maintenance_policy",
  "kubeconfig_expire_seconds",
  "control_plane_firewall",
  "routing_agent",
  "cluster_autoscaler_configuration",
  "sso",
  "coredns_autoscaler",
  "amd_gpu_device_plugin",
  "amd_gpu_device_metrics_exporter_plugin",
  "nvidia_gpu_device_plugin",
  "rdma_shared_device_plugin",
  "node_pool",
]);
const poolFields = new Set([
  "id",
  "name",
  "size",
  "auto_scale",
  "node_count",
  "actual_node_count",
  "min_nodes",
  "max_nodes",
  "tags",
  "labels",
  "taint",
  "nodes",
]);
const nodeFields = new Set(["id", "name", "droplet_id", "status", "created_at", "updated_at"]);

function clusterDriftFields(before, after) {
  const changed = new Set();
  function compare(left, right, fields, prefix) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const a = left[key];
      const b = right[key];
      if (Object.hasOwn(left, key) === Object.hasOwn(right, key) && isDeepStrictEqual(a, b)) continue;
      const label = prefix + (fields.has(key) ? key : "unrecognized");
      const children = label === "node_pool" ? poolFields : label === "node_pool.nodes" ? nodeFields : null;
      if (
        children &&
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every(isObject) &&
        b.every(isObject)
      ) {
        a.forEach((item, index) => compare(item, b[index], children, label + "."));
      } else {
        changed.add(label);
      }
    }
  }
  compare(before, after, clusterFields, "");
  return [...changed].sort().join(", ") || "unrecognized";
}

// DOKS refreshes the computed kube_config during plan. The sensitive root
// output must reflect exactly that refresh, never a planned cluster change.
function assertKubeconfigRefresh(plan, drift, output) {
  const refuse = (reason) => {
    throw new Error(`Preview-pool-only plan refused cluster refresh: ${reason}.`);
  };
  const clusters = plan.resource_changes.filter((resource) => resource.address === DOKS_CLUSTER_ADDRESS);
  const [cluster] = clusters;
  const { before, after } = drift.change;
  if (clusters.length !== 1 || cluster.mode !== "managed" || !isDeepStrictEqual(cluster.change.actions, ["no-op"])) {
    refuse("cluster action");
  }
  if (
    !isObject(before) ||
    !isObject(after) ||
    after.id !== plan.planned_values.outputs.cluster_id?.value ||
    after.name !== plan.planned_values.outputs.cluster_name.value
  ) {
    refuse("cluster identity");
  }
  if (!isDeepStrictEqual(cluster.change.before, after) || !isDeepStrictEqual(cluster.change.after, after)) {
    refuse("no-op snapshot");
  }
  const { kube_config: prior, updated_at: priorUpdatedAt, ...oldCluster } = before;
  const { kube_config: current, updated_at: currentUpdatedAt, ...newCluster } = after;
  if (!isDeepStrictEqual(oldCluster, newCluster)) {
    refuse(`other cluster fields (${clusterDriftFields(oldCluster, newCluster)})`);
  }
  if (
    !isDeepStrictEqual(output?.actions, ["update"]) ||
    output.before_sensitive !== true ||
    output.after_sensitive !== true ||
    output.after_unknown !== false ||
    output.before === output.after
  ) {
    refuse("output metadata");
  }
  if (
    ![prior, current].every(
      (config) =>
        Array.isArray(config) &&
        config.length === 1 &&
        typeof config[0]?.raw_config === "string" &&
        config[0].raw_config.length > 0,
    )
  )
    refuse("configuration shape");
  if (prior[0].raw_config !== output.before) refuse("prior output");
  if (current[0].raw_config !== output.after) refuse("current output");
}

export function assertStagingPreviewPoolOnly(plan) {
  if (
    plan?.variables?.environment?.value !== "staging" ||
    plan.complete !== true ||
    plan.errored !== false ||
    plan.applyable !== true ||
    !Array.isArray(plan.resource_changes) ||
    (plan.action_invocations !== undefined &&
      (!Array.isArray(plan.action_invocations) || plan.action_invocations.length > 0))
  ) {
    throw new Error("Expected a complete, applyable staging preview-pool plan with no action invocations.");
  }

  let replacement;
  for (const resource of plan.resource_changes) {
    const change = resource?.change;
    const address = resource?.address;
    const actions = change?.actions;
    if (
      typeof address !== "string" ||
      !address ||
      !Array.isArray(actions) ||
      resource.previous_address !== undefined ||
      resource.deposed !== undefined ||
      change.importing !== undefined
    ) {
      throw new Error("Preview-pool-only plan contains an incomplete or state-changing resource entry.");
    }

    if (address === STAGING_PREVIEW_POOL_ADDRESS) {
      const replacesPool =
        resource.mode === "managed" && actions.length === 2 && actions.includes("create") && actions.includes("delete");
      if (replacement || !replacesPool) {
        throw new Error("Expected exactly one replacement of the staging preview pool.");
      }
      replacement = change;
      continue;
    }

    const readOnly =
      actions.length === 1 && (actions[0] === "no-op" || (actions[0] === "read" && resource.mode === "data"));
    if (!readOnly) {
      throw new Error("Preview-pool-only plan would also change another resource.");
    }
  }

  if (!replacement) {
    throw new Error("Expected exactly one replacement of the staging preview pool.");
  }
  const plannedOutputs = plan.planned_values?.outputs;
  if (plannedOutputs?.cluster_name?.value !== "chase-sets-staging-doks") {
    throw new Error("The preview pool repair requires the staging cluster name in the saved plan.");
  }
  assertIdlePreviewResize(replacement, plannedOutputs.cluster_id?.value);

  const outputs = plan.output_changes === undefined ? {} : plan.output_changes;
  if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) {
    throw new Error("Preview-pool-only plan contains unreadable output changes.");
  }
  const drift = plan.resource_drift === undefined ? [] : plan.resource_drift;
  if (!Array.isArray(drift)) {
    throw new Error("Preview-pool-only plan contains unreadable resource drift.");
  }
  let refreshed = false;
  for (const resource of drift) {
    const actions = resource?.change?.actions;
    if (
      resource?.mode !== "managed" ||
      resource.previous_address !== undefined ||
      resource.deposed !== undefined ||
      resource.change?.importing !== undefined ||
      !Array.isArray(actions) ||
      actions.length !== 1 ||
      actions[0] !== "update"
    ) {
      throw new Error("Preview-pool-only plan would also record unrelated resource drift.");
    }
    if (resource.address === STAGING_PREVIEW_POOL_ADDRESS) continue;
    if (refreshed || resource.address !== DOKS_CLUSTER_ADDRESS) {
      throw new Error("Preview-pool-only plan would also record unrelated resource drift.");
    }
    assertKubeconfigRefresh(plan, resource, outputs.kubeconfig);
    refreshed = true;
  }
  for (const [name, change] of Object.entries(outputs)) {
    if (isDeepStrictEqual(change?.actions, ["no-op"])) continue;
    if (name === "preview_node_pool" && isDeepStrictEqual(change?.actions, ["update"])) continue;
    if (name === "kubeconfig" && refreshed) continue;
    throw new Error("Preview-pool-only plan would also change an unrelated output.");
  }
}

function readTerraformPlanJson(tfplanJsonPath) {
  return parsePlanJson(() => readFileSync(tfplanJsonPath, "utf8"));
}

function parsePlanJson(read) {
  try {
    return JSON.parse(read());
  } catch {
    // JSON parse errors can include excerpts from the plan, which may contain secrets.
    throw new Error("Could not read Terraform plan JSON.");
  }
}

export function readTerraformPlanSummaryMarkdown(tfplanJsonPath, options = {}) {
  return renderTerraformPlanSummaryMarkdown(readTerraformPlanJson(tfplanJsonPath), options);
}

async function main(argv) {
  const [command, ...args] = argv;

  if (command === "assert-staging-preview-pool-only") {
    if (args.length !== 1) {
      throw new Error(
        "Usage: node ./scripts/terraform-plan-inspection.mjs assert-staging-preview-pool-only <plan.json>",
      );
    }
    assertStagingPreviewPoolOnly(readTerraformPlanJson(args[0]));
    return;
  }

  if (command === "assert-no-destructive-changes") {
    const [tfplanPath, ...options] = args;
    if (!tfplanPath) {
      throw new Error(
        "Usage: node ./scripts/terraform-plan-inspection.mjs assert-no-destructive-changes <tfplan> [--allow-file=<path>] [--environment=<environment>]",
      );
    }

    const allowFilePath = options.find((option) => option.startsWith("--allow-file="))?.slice("--allow-file=".length);
    const destructiveChangeApproval =
      allowFilePath && existsSync(allowFilePath) ? readDestructiveChangeAllowFile(allowFilePath) : undefined;

    await assertTerraformPlanSafe(tfplanPath, {
      destructiveChangeApproval,
      environment: readStringOption(options, "--environment"),
    });
    return;
  }

  if (command === "assert-postgres-major-unchanged") {
    const [tfplanJsonPath] = args;
    if (!tfplanJsonPath || args.length !== 1) {
      throw new Error(
        "Usage: node ./scripts/terraform-plan-inspection.mjs assert-postgres-major-unchanged <tfplan-json>",
      );
    }
    assertPostgresMajorUnchanged(readTerraformPlanJson(tfplanJsonPath));
    return;
  }

  if (command === "summarize-plan") {
    const [tfplanJsonPath, ...options] = args;
    if (!tfplanJsonPath) {
      throw new Error(
        "Usage: node ./scripts/terraform-plan-inspection.mjs summarize-plan <tfplan-json> [--title=<title>]",
      );
    }

    process.stdout.write(
      readTerraformPlanSummaryMarkdown(tfplanJsonPath, {
        title: readStringOption(options, "--title") ?? "Terraform plan",
      }),
    );
    return;
  }

  if (command === "list-destructive-changes") {
    const [tfplanJsonPath] = args;
    if (!tfplanJsonPath) {
      throw new Error("Usage: node ./scripts/terraform-plan-inspection.mjs list-destructive-changes <tfplan-json>");
    }
    for (const change of destructiveResourceChanges(JSON.parse(readFileSync(tfplanJsonPath, "utf8")))) {
      console.log(change.address);
    }
    return;
  }

  if (command === "fingerprint-destructive-changes") {
    const [tfplanJsonPath] = args;
    if (!tfplanJsonPath) {
      throw new Error(
        "Usage: node ./scripts/terraform-plan-inspection.mjs fingerprint-destructive-changes <tfplan-json>",
      );
    }
    const changes = destructiveResourceChanges(JSON.parse(readFileSync(tfplanJsonPath, "utf8")));
    console.log(destructiveChangesApprovalFingerprint(changes));
    return;
  }

  if (command === "postgres-cluster-id") {
    const [tfplanPath] = args;
    if (!tfplanPath) {
      throw new Error("Usage: node ./scripts/terraform-plan-inspection.mjs postgres-cluster-id <tfplan>");
    }

    const clusterId = await readPostgresClusterIdFromPlan(tfplanPath);
    if (!clusterId) {
      throw new Error("Terraform plan did not expose digitalocean_database_cluster.postgres id.");
    }

    console.log(clusterId);
    return;
  }

  throw new Error(
    "Usage: node ./scripts/terraform-plan-inspection.mjs <assert-no-destructive-changes|assert-staging-preview-pool-only|assert-postgres-major-unchanged|list-destructive-changes|fingerprint-destructive-changes|postgres-cluster-id|summarize-plan>",
  );
}

if (process.argv[1]?.endsWith("terraform-plan-inspection.mjs")) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
